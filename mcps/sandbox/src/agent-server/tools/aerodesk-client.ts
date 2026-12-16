import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { AgentFault } from '../protocol.js';
import { AeroDeskRpcError, AeroDeskStdio, isAeroDeskObject, type AeroDeskBridgeCaller, type AeroDeskSpawn } from './aerodesk-stdio.js';
import type { BrokerMcpClient } from './broker-client.js';
import type { BoundToolContext } from './types.js';

type Owner = Pick<BoundToolContext, 'principalId' | 'conversationId'>;
type Run = Pick<BoundToolContext, 'runId' | 'runEpoch'>;

interface AeroDeskSessionsOptions {
    executable?: () => string | undefined;
    spawnBridge?: AeroDeskSpawn;
    probeTimeoutMs?: number;
    callTimeoutMs?: number;
    idleTimeoutMs?: number;
}

interface Session extends Run {
    caller: Extract<AeroDeskBridgeCaller, { kind: 'temporary' | 'bound' }>;
    controller: AbortController;
    predecessor?: Session;
    ready: Promise<void>;
    tail: Promise<void>;
    jobs: number;
    forgetting?: boolean;
    bridge?: AeroDeskStdio;
    idle?: NodeJS.Timeout;
    closing?: Promise<void>;
}

export function aeroDeskExecutable(): string | undefined {
    const root = process.env.LOCALAPPDATA;
    if (!root || !isAbsolute(root) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root))) return undefined;
    const exe = join(root, 'AeroDesk', 'bin', 'aerodesk.exe');
    try { return lstatSync(exe).isFile() ? exe : undefined; }
    catch { return undefined; }
}

function ownerKey(owner: Owner): string {
    return JSON.stringify([owner.principalId, owner.conversationId]);
}

function sameRun(left: Run, right: Run): boolean {
    return left.runId === right.runId && left.runEpoch === right.runEpoch;
}

function validId(value: unknown): value is string {
    return typeof value === 'string' && Boolean(value.trim());
}

function waitWithSignal<Result>(work: Promise<Result>, signal: AbortSignal): Promise<Result> {
    return new Promise((resolve, reject) => {
        const abort = (): void => {
            signal.removeEventListener('abort', abort);
            reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        work.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
            error => { signal.removeEventListener('abort', abort); reject(error); });
        if (signal.aborted) abort();
    });
}

function faultBeforeSend(error: unknown, signal?: AbortSignal): AgentFault {
    const cause = signal?.aborted ? signal.reason : error;
    if (cause instanceof AgentFault) return cause.mayHaveStarted
        ? new AgentFault(cause.code, cause.message, cause.details) : cause;
    if (signal?.aborted && !(cause instanceof Error && cause.name === 'TimeoutError')) {
        return new AgentFault('TOOL_CANCELLED', 'AeroDesk 请求在发出工具调用前已取消');
    }
    return new AgentFault('TOOL_SERVICE_UNAVAILABLE', 'AeroDesk 工具调用未发出；本地桥未就绪或无法写入',
        cause instanceof AeroDeskRpcError ? { rpcCode: cause.rpcCode } : undefined);
}

export class AeroDeskSessions {
    private readonly sessions = new Map<string, Session>();
    private readonly probes = new Set<AeroDeskStdio>();
    private readonly lifetime = new AbortController();
    private readonly executable: () => string | undefined;
    private readonly spawnBridge?: AeroDeskSpawn;
    private readonly probeTimeoutMs: number;
    private readonly callTimeoutMs: number;
    private readonly idleTimeoutMs: number;
    private closing?: Promise<void>;

    constructor(options: AeroDeskSessionsOptions = {}) {
        this.executable = options.executable ?? aeroDeskExecutable;
        this.spawnBridge = options.spawnBridge;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 5000;
        this.callTimeoutMs = options.callTimeoutMs ?? 120000;
        this.idleTimeoutMs = options.idleTimeoutMs ?? 120000;
    }

    async listTools(cursor?: string, signal?: AbortSignal): ReturnType<BrokerMcpClient['listTools']> {
        const budget = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.probeTimeoutMs), ...(signal ? [signal] : [])]);
        let probe: AeroDeskStdio | undefined;
        let page: Awaited<ReturnType<BrokerMcpClient['listTools']>>;
        try {
            budget.throwIfAborted();
            probe = this.open({ kind: 'discovery' }, () => {});
            this.probes.add(probe);
            await probe.initialize(budget);
            const result = await probe.request('tools/list', cursor === undefined ? {} : { cursor }, budget);
            if (!Array.isArray(result.tools) || (result.nextCursor !== undefined && typeof result.nextCursor !== 'string')) {
                throw new Error('AeroDesk 工具目录分页响应无效');
            }
            const tools = result.tools.map((tool: unknown) => {
                if (!isAeroDeskObject(tool) || typeof tool.name !== 'string' || !tool.name || !isAeroDeskObject(tool.inputSchema)) {
                    throw new Error('AeroDesk 工具目录定义不完整');
                }
                return { name: tool.name, inputSchema: tool.inputSchema };
            });
            page = { tools, ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }) };
        } catch (error) {
            if (probe) await this.closeProbe(probe).catch(() => {});
            throw faultBeforeSend(error, budget);
        }
        try { await this.closeProbe(probe); }
        catch { throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '无法确认 AeroDesk 工具目录探测进程已退出'); }
        if (this.lifetime.signal.aborted || signal?.aborted) throw faultBeforeSend(undefined, signal?.aborted ? signal : this.lifetime.signal);
        return page;
    }

    async invoke(name: string, args: Record<string, unknown>, context: BoundToolContext): Promise<unknown> {
        if (!validId(context?.principalId) || !validId(context.conversationId) || !validId(context.runId)
            || !Number.isSafeInteger(context.runEpoch) || context.runEpoch < 0
            || !context.signal || typeof context.assertCurrent !== 'function'
            || !['temporary', 'ttl', 'archive'].includes(context.retention?.mode)) {
            throw new AgentFault('TOOL_CONTEXT_REQUIRED', 'AeroDesk 工具调用需要可信的主体、会话、执行代次、保存方式及活动上下文检查');
        }
        if (context.signal.aborted || this.lifetime.signal.aborted) {
            throw faultBeforeSend(undefined, context.signal.aborted ? context.signal : this.lifetime.signal);
        }
        const key = ownerKey(context);
        const session = this.session(key, context);
        const signal = AbortSignal.any([context.signal, session.controller.signal]);
        const prior = session.tail;
        clearTimeout(session.idle);
        session.idle = undefined;
        session.jobs++;
        const call = waitWithSignal(prior, signal).then(
            () => this.dispatch(key, session, name, args, context, signal),
            error => { throw faultBeforeSend(error, signal); },
        );
        session.tail = Promise.allSettled([prior, call]).then(() => {});
        try { return await call; }
        finally {
            session.jobs--;
            if (!session.jobs && !session.closing && this.sessions.get(key) === session) {
                if (session.bridge) this.startIdleTimer(session);
                else if (session.predecessor) this.sessions.set(key, session.predecessor);
                else this.sessions.delete(key);
            }
        }
    }

    async release(context: BoundToolContext): Promise<void> {
        const session = this.sessions.get(ownerKey(context));
        if (session && sameRun(session, context)) {
            await this.retire(session, new AgentFault('TOOL_CANCELLED', 'AeroDesk 所属执行已释放'));
        } else if (session?.predecessor && sameRun(session.predecessor, context)) {
            await session.predecessor.closing;
        }
    }

    async forget(owner: Owner): Promise<void> {
        const key = ownerKey(owner);
        const session = this.sessions.get(key);
        if (!session) return;
        session.forgetting = true;
        await this.retire(session, new AgentFault('TOOL_CANCELLED', 'AeroDesk 所属会话已结束'));
        if (this.sessions.get(key) === session) this.sessions.delete(key);
    }

    close(): Promise<void> {
        if (this.closing) return this.closing;
        const reason = new AgentFault('TOOL_CANCELLED', 'AeroDesk 会话管理已关闭');
        this.lifetime.abort(reason);
        this.closing = Promise.allSettled([
            ...Array.from(this.sessions.values(), session => this.retire(session, reason)),
            ...Array.from(this.probes, probe => this.closeProbe(probe)),
        ]).then(results => {
            const failed = results.filter(result => result.status === 'rejected');
            if (failed.length) {
                this.closing = undefined;
                throw new AggregateError(failed.map(result => result.reason), '未确认所有 AeroDesk stdio 资源已退出');
            }
            this.sessions.clear();
        });
        return this.closing;
    }

    private session(key: string, run: BoundToolContext): Session {
        const previous = this.sessions.get(key);
        const temporary = run.retention.mode === 'temporary';
        if (previous && sameRun(previous, run)) {
            if (previous.controller.signal.aborted) throw faultBeforeSend(undefined, previous.controller.signal);
            if ((previous.caller.kind === 'temporary') !== temporary) {
                throw new AgentFault('TOOL_CONTEXT_REQUIRED', '会话保存方式已变，不能复用原 AeroDesk 桥');
            }
            return previous;
        }
        if (previous?.runId === run.runId && run.runEpoch < previous.runEpoch) {
            throw new AgentFault('STALE_RUN_EPOCH', '旧执行代次不能打开 AeroDesk 桥');
        }
        if (previous && (!previous.closing || previous.forgetting)) {
            throw new AgentFault('TOOL_SERVICE_BUSY', '该会话的 AeroDesk 桥仍属于另一执行；须先释放原执行');
        }
        const session: Session = {
            runId: run.runId, runEpoch: run.runEpoch, controller: new AbortController(),
            caller: temporary ? { kind: 'temporary' } : { kind: 'bound', clientId: createHash('sha256').update(key).digest('hex') },
            predecessor: previous, ready: previous?.closing ?? Promise.resolve(), tail: Promise.resolve(), jobs: 0,
        };
        this.sessions.set(key, session);
        return session;
    }

    private open(caller: AeroDeskBridgeCaller, onDisconnect: () => void): AeroDeskStdio {
        const exe = this.executable();
        if (!exe || !isAbsolute(exe)) throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', '本机未找到可用的 AeroDesk 安装');
        return new AeroDeskStdio(exe, caller, onDisconnect, this.spawnBridge);
    }

    private async dispatch(key: string, session: Session, name: string, args: Record<string, unknown>,
        context: BoundToolContext, signal: AbortSignal): Promise<unknown> {
        let sent = false;
        let opened = false;
        let toolSignal = signal;
        try {
            await waitWithSignal(session.ready, signal);
            let bridge = session.bridge;
            if (!bridge) {
                await this.assertCurrent(key, session, context, signal);
                signal.throwIfAborted();
                bridge = this.open(session.caller, () => {
                    void this.retire(session, new AgentFault('TOOL_SERVICE_UNAVAILABLE', 'AeroDesk 桥已断开，本执行不会重开'));
                });
                opened = true;
                session.bridge = bridge;
                session.predecessor = undefined;
                await bridge.initialize(AbortSignal.any([signal, AbortSignal.timeout(this.probeTimeoutMs)]));
            }
            await this.assertCurrent(key, session, context, signal);
            toolSignal = AbortSignal.any([signal, AbortSignal.timeout(this.callTimeoutMs)]);
            return await bridge.request('tools/call', { name, arguments: args }, toolSignal, () => { sent = true; });
        } catch (error) {
            const failure = faultBeforeSend(error, signal);
            if (sent || opened || context.signal.aborted) {
                void this.retire(session, new AgentFault('TOOL_SERVICE_UNAVAILABLE', 'AeroDesk 桥已结束，本执行不会重开'));
            }
            if (sent) {
                const reason = toolSignal.aborted && toolSignal.reason instanceof Error && toolSignal.reason.name === 'TimeoutError'
                    ? 'timeout' : (context.signal.aborted || failure.code === 'TOOL_CANCELLED') ? 'cancelled'
                        : error instanceof AeroDeskRpcError ? 'rpc_error' : 'disconnected';
                throw new AgentFault('TOOL_RESULT_UNKNOWN', 'AeroDesk 调用已写入本地桥，但未确认工具回执；不要重投',
                    { reason, ...(error instanceof AeroDeskRpcError ? { rpcCode: error.rpcCode } : {}) }, true);
            }
            throw failure;
        }
    }

    private async assertCurrent(key: string, session: Session, context: BoundToolContext, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        await waitWithSignal(Promise.resolve().then(() => {
            signal.throwIfAborted();
            return context.assertCurrent!();
        }), signal);
        signal.throwIfAborted();
        if (this.sessions.get(key) !== session || key !== ownerKey(context) || !sameRun(session, context)
            || (session.caller.kind === 'temporary') !== (context.retention.mode === 'temporary')) {
            throw new AgentFault('STALE_RUN_EPOCH', 'AeroDesk 动作所属会话或执行代次已变化');
        }
    }

    private startIdleTimer(session: Session): void {
        session.idle = setTimeout(() => {
            void this.retire(session, new AgentFault('TOOL_SERVICE_UNAVAILABLE', 'AeroDesk 桥空闲已回收，本执行不会重开'));
        }, this.idleTimeoutMs);
        session.idle.unref();
    }

    private retire(session: Session, reason: AgentFault): Promise<void> {
        if (session.closing) return session.closing;
        clearTimeout(session.idle);
        session.idle = undefined;
        const bridge = session.bridge;
        session.bridge = undefined;
        session.controller.abort(reason);
        const drained = Promise.all([session.ready, session.tail]).then(() => {});
        session.closing = bridge ? Promise.all([drained, bridge.close()]).then(() => {}) : drained;
        if (bridge) void bridge.exited.then(() => { session.closing = drained; });
        session.predecessor = undefined;
        void session.closing.catch(() => {});
        return session.closing;
    }

    private async closeProbe(probe: AeroDeskStdio): Promise<void> {
        await probe.close();
        this.probes.delete(probe);
    }
}
