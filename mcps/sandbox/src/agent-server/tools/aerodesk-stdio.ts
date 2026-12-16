import { spawn, type ChildProcessByStdio, type SpawnOptionsWithStdioTuple } from 'node:child_process';
import { dirname } from 'node:path';
import type { Readable, Writable } from 'node:stream';

type BridgeProcess = ChildProcessByStdio<Writable, Readable, null>;
type BridgeSpawnOptions = SpawnOptionsWithStdioTuple<'pipe', 'pipe', 'ignore'>;
export type AeroDeskSpawn = (exe: string, args: string[], options: BridgeSpawnOptions) => BridgeProcess;
export type AeroDeskBridgeCaller = { kind: 'discovery' } | { kind: 'temporary' } | { kind: 'bound'; clientId: string };

const protocolVersions = ['2025-06-18', '2025-03-26', '2024-11-05'];
const maxLineBytes = 64 * 1024 * 1024;
const closeGraceMs = 1000;

export function isAeroDeskObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class AeroDeskRpcError extends Error {
    constructor(readonly rpcCode: number) { super('AeroDesk 返回 JSON-RPC 错误'); }
}

interface PendingRequest {
    id: number;
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: unknown) => void;
}

function bridgeEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ['LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
        const value = process.env[name];
        if (value) env[name] = value;
    }
    return env;
}

export class AeroDeskStdio {
    private readonly child: BridgeProcess;
    readonly exited: Promise<void>;
    private readonly decoder = new TextDecoder('utf-8', { fatal: true });
    private parts: Buffer[] = [];
    private buffered = 0;
    private nextId = 1;
    private pending?: PendingRequest;
    private failure?: Error;
    private closing?: Promise<void>;

    constructor(exe: string, private readonly caller: AeroDeskBridgeCaller, onDisconnect: () => void, spawnBridge: AeroDeskSpawn = spawn) {
        const args = ['mcp', '--host', 'sandbox-agent', '--display-name', 'SandboxAgent'];
        if (caller.kind === 'discovery') args.push('--read-only');
        if (caller.kind === 'bound') args.push('--client-id', caller.clientId);
        this.child = spawnBridge(exe, args, {
            cwd: dirname(exe), env: bridgeEnvironment(), windowsHide: true, shell: false,
            stdio: ['pipe', 'pipe', 'ignore'],
        });
        const fail = (error: Error): void => {
            if (this.disconnect(error)) onDisconnect();
        };
        this.exited = new Promise(resolve => {
            this.child.once('close', () => {
                this.closing = Promise.resolve();
                resolve();
                fail(new Error('AeroDesk stdio 子进程已退出'));
            });
        });
        this.child.on('error', fail);
        this.child.stdin.on('error', fail);
        this.child.stdout.on('error', fail);
        this.child.stdout.once('end', () => fail(new Error('AeroDesk stdout 已关闭')));
        this.child.stdout.on('data', (chunk: Buffer) => {
            if (this.failure) return;
            try { this.read(chunk); }
            catch (error) { fail(error instanceof Error ? error : new Error('AeroDesk stdio 响应无法读取')); }
        });
    }

    async initialize(signal: AbortSignal): Promise<void> {
        const result = await this.request('initialize', {
            protocolVersion: protocolVersions[0], capabilities: {},
            clientInfo: { name: 'SandboxAgent', version: '1' },
        }, signal);
        if (typeof result.protocolVersion !== 'string' || !protocolVersions.includes(result.protocolVersion)
            || !isAeroDeskObject(result.capabilities) || !isAeroDeskObject(result.capabilities.tools)) {
            throw new Error('AeroDesk MCP 协商未确认工具能力');
        }
        this.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n', signal);
    }

    request(method: 'initialize' | 'tools/list' | 'tools/call', params: Record<string, unknown>,
        signal: AbortSignal, beforeWrite?: () => void): Promise<Record<string, unknown>> {
        return new Promise((resolve, reject) => {
            if (this.caller.kind === 'discovery' && method === 'tools/call') {
                reject(new Error('AeroDesk 目录探测桥禁止执行工具'));
                return;
            }
            if (this.pending) { reject(new Error('AeroDesk stdio 同时只接受一个请求')); return; }
            const id = this.nextId++;
            const wire = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
            const settle = (): void => {
                signal.removeEventListener('abort', abort);
                this.pending = undefined;
            };
            const abort = (): void => {
                settle();
                reject(signal.reason);
            };
            this.pending = {
                id,
                resolve: value => { settle(); resolve(value); },
                reject: error => { settle(); reject(error); },
            };
            signal.addEventListener('abort', abort, { once: true });
            try { this.write(wire, signal, beforeWrite); }
            catch (error) { this.pending?.reject(error); }
        });
    }

    private write(wire: string, signal: AbortSignal, beforeWrite?: () => void): void {
        signal.throwIfAborted();
        if (this.failure) throw this.failure;
        if (!this.child.stdin.writable || this.child.stdout.readableEnded
            || this.child.exitCode !== null || this.child.signalCode !== null) {
            throw new Error('AeroDesk stdio 不可写');
        }
        beforeWrite?.();
        this.child.stdin.write(wire);
    }

    private read(chunk: Buffer): void {
        let offset = 0;
        while (offset < chunk.length && !this.failure) {
            const newline = chunk.indexOf(10, offset);
            const end = newline === -1 ? chunk.length : newline;
            this.buffered += end - offset;
            if (this.buffered > maxLineBytes) throw new Error('AeroDesk stdio 单条响应超过大小限制');
            if (end > offset) this.parts.push(chunk.subarray(offset, end));
            if (newline === -1) return;
            const line = this.decoder.decode(Buffer.concat(this.parts, this.buffered)).trim();
            this.parts = [];
            this.buffered = 0;
            if (line) this.receive(JSON.parse(line) as unknown);
            offset = end + 1;
        }
    }

    private receive(message: unknown): void {
        if (!isAeroDeskObject(message) || message.jsonrpc !== '2.0') {
            throw new Error('AeroDesk stdio 返回无效 JSON-RPC 消息');
        }
        const pending = this.pending;
        if (!pending || pending.id !== message.id) return;
        if ('method' in message) throw new Error('AeroDesk stdio 回执与请求编号相冲突');
        if ('result' in message && !('error' in message) && isAeroDeskObject(message.result)) {
            pending.resolve(message.result);
            return;
        }
        if ('error' in message && !('result' in message) && isAeroDeskObject(message.error)
            && typeof message.error.code === 'number' && typeof message.error.message === 'string') {
            pending.reject(new AeroDeskRpcError(message.error.code));
            return;
        }
        throw new Error('AeroDesk stdio 未返回完整的响应');
    }

    private disconnect(error: Error): boolean {
        if (this.failure) return false;
        this.failure = error;
        this.parts = [];
        this.buffered = 0;
        this.pending?.reject(error);
        return true;
    }

    close(): Promise<void> {
        if (this.closing) return this.closing;
        this.disconnect(new Error('AeroDesk stdio 已关闭'));
        this.closing = this.reap();
        return this.closing;
    }

    private async reap(): Promise<void> {
        this.child.stdin.end();
        if (await this.waitExit()) return;
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
        if (await this.waitExit()) return;
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
        if (await this.waitExit()) return;
        throw new Error('未确认本次 AeroDesk stdio 子进程退出');
    }

    private async waitExit(): Promise<boolean> {
        let timer: NodeJS.Timeout | undefined;
        const elapsed = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), closeGraceMs); });
        try { return await Promise.race([this.exited.then(() => true), elapsed]); }
        finally { clearTimeout(timer); }
    }
}
