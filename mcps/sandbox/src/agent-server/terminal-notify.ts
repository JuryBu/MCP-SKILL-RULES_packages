import { execFile } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AgentEvent } from './protocol.js';

export const TERMINAL_RUN_EVENT_TYPES = new Set([
    'run.succeeded',
    'run.failed',
    'run.cancelled',
    'run.paused',
    'run.outcome_unknown',
    'run.waiting',
]);

export type TerminalEventState = 'succeeded' | 'failed' | 'cancelled' | 'paused' | 'outcome_unknown' | 'waiting';

export interface RunTerminalNotifyConfig {
    enabled?: boolean;
    sink?: string;
    topic?: string;
    events?: TerminalEventState[];
    traceId?: string;
    metadata?: Record<string, string | number | boolean>;
}

export interface RunTerminalMeta {
    conversationId: string;
    runId: string;
    callerHost: string | null;
    callerConversationId: string | null;
    modelId: string | null;
    profileId: string | null;
    artifactCount: number | null;
    notify?: RunTerminalNotifyConfig;
}

export interface TerminalEventEnvelope {
    schemaVersion: 1;
    eventId: string;
    eventType: string;
    topic: string;
    title: string;
    summary: string;
    traceId: string;
    occurredAt: string;
    payload: {
        conversationId: string;
        runId: string;
        runEpoch: number;
        state: TerminalEventState;
        stopReason: string | null;
        callerHost: string | null;
        callerConversationId: string | null;
        modelId: string | null;
        profileId: string | null;
        artifactCount: number | null;
        errorCode: string | null;
        metadata?: Record<string, string | number | boolean>;
    };
}

export interface CommandHookSink {
    type: 'command';
    command: string;
    args: string[];
    timeoutMs?: number;
}

export interface HttpHookSink {
    type: 'http';
    url: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
}

export type EventHookSink = CommandHookSink | HttpHookSink;

export interface TerminalNotifierStats {
    logPath: string;
    emitterConfigured: boolean;
    registeredSinks: string[];
    defaultTopicPrefix: string;
    jsonlWritten: number;
    hooksAttempted: number;
    hooksDelivered: number;
    hooksFailed: number;
    dropped: number;
}

export interface TerminalNotifierOptions {
    dataDir: string;
    env?: NodeJS.ProcessEnv;
    sinks?: Record<string, EventHookSink>;
    maxLogBytes?: number;
    maxQueue?: number;
    maxConcurrency?: number;
    resolveMeta?: (conversationId: string, runId: string) => Promise<RunTerminalMeta | null> | RunTerminalMeta | null;
    onError?: (context: string, error: unknown) => void;
}

const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_QUEUE = 256;
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_HOOK_TIMEOUT_MS = 5_000;
const TOPIC_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function isLoopbackHttpUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
        const host = parsed.hostname.toLowerCase();
        return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    } catch {
        return false;
    }
}

export function loadConfiguredSinks(env: NodeJS.ProcessEnv = process.env, dataDir?: string): Record<string, EventHookSink> {
    const sinks: Record<string, EventHookSink> = {};
    const configCandidates = [
        env.SANDBOX_AGENT_EVENT_HOOK_CONFIG?.trim(),
        dataDir ? join(resolve(dataDir), 'event-hooks.json') : undefined,
        dataDir ? join(resolve(dataDir), 'runtime', 'event-hooks.json') : undefined,
    ].filter((value): value is string => Boolean(value));
    for (const configPath of configCandidates) {
        try {
            const raw = JSON.parse(readFileSync(resolve(configPath), 'utf8').replace(/^\uFEFF/, '')) as unknown;
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                const table = (raw as { sinks?: unknown }).sinks ?? raw;
                if (table && typeof table === 'object' && !Array.isArray(table)) {
                    for (const [name, entry] of Object.entries(table as Record<string, unknown>)) {
                        if (sinks[name] || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
                        const rec = entry as Record<string, unknown>;
                        if (rec.type === 'command' && typeof rec.command === 'string' && rec.command.trim() && Array.isArray(rec.args) && rec.args.every(a => typeof a === 'string')) {
                            const timeoutMs = typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs) ? Math.min(15_000, Math.max(500, Math.floor(rec.timeoutMs))) : DEFAULT_HOOK_TIMEOUT_MS;
                            sinks[name] = { type: 'command', command: rec.command.trim(), args: [...rec.args], timeoutMs };
                        } else if (rec.type === 'http' && typeof rec.url === 'string' && isLoopbackHttpUrl(rec.url.trim())) {
                            const timeoutMs = typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs) ? Math.min(15_000, Math.max(500, Math.floor(rec.timeoutMs))) : DEFAULT_HOOK_TIMEOUT_MS;
                            const headers: Record<string, string> = {};
                            if (rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)) {
                                for (const [hk, hv] of Object.entries(rec.headers as Record<string, unknown>)) {
                                    if (typeof hv === 'string') headers[hk] = hv;
                                }
                            }
                            sinks[name] = { type: 'http', url: rec.url.trim(), headers, timeoutMs };
                        }
                    }
                }
            }
        } catch {
            // Missing or invalid external hook config must never prevent Agent Server startup.
        }
    }
    const emitScript = env.SANDBOX_AGENT_EVENT_EMIT_SCRIPT?.trim();
    if (emitScript && !sinks.default) {
        sinks.default = {
            type: 'command',
            command: process.execPath,
            args: [
                resolve(emitScript),
                '--topic', '{topic}',
                '--title', '{title}',
                '--summary', '{summary}',
                '--event-id', '{eventId}',
                '--trace-id', '{traceId}',
                '--payload', '{payloadJson}',
                '--caller-id', 'sandbox-agent-core',
            ],
            timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
        };
    }
    return sinks;
}

function stateFromEventType(type: string): TerminalEventState | null {
    switch (type) {
        case 'run.succeeded': return 'succeeded';
        case 'run.failed': return 'failed';
        case 'run.cancelled': return 'cancelled';
        case 'run.paused': return 'paused';
        case 'run.outcome_unknown': return 'outcome_unknown';
        case 'run.waiting': return 'waiting';
        default: return null;
    }
}

const SENSITIVE_META_KEY = /(?:path|dir|file|secret|token|key|password|auth|prompt|content|body|text|summary|note|desc|label|memo|url|uri|cookie|credential|message|input|output)/i;
const SENSITIVE_META_VALUE = /(?:[a-zA-Z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|etc|tmp)\/|\.env\b|AIza[0-9A-Za-z_-]{15,}|gh[pousr]_[0-9A-Za-z_]{10,}|github_pat_[0-9A-Za-z_]{10,}|sk-[a-zA-Z0-9]{10,}|Bearer\s+[a-zA-Z0-9._-]+|[?&](?:key|token|secret|auth)=)/i;
const SAFE_SCALAR_META_VALUE = /^[a-zA-Z0-9._:-]{1,64}$/;

function sanitizeShortToken(value: unknown, maxLength: number): string | null {
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/[\r\n\t\x00-\x1f]/g, ' ').trim();
    if (!cleaned) return null;
    if (SENSITIVE_META_VALUE.test(cleaned)) return 'REDACTED';
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function sanitizeMetadata(raw: unknown): Record<string, string | number | boolean> | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out: Record<string, string | number | boolean> = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (count >= 16) break;
        const key = sanitizeShortToken(k, 64);
        if (!key || SENSITIVE_META_KEY.test(key)) continue;
        if (typeof v === 'string') {
            const safe = sanitizeShortToken(v, 64);
            if (!safe || safe === 'REDACTED' || !SAFE_SCALAR_META_VALUE.test(safe)) continue;
            out[key] = safe;
        } else if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
        else if (typeof v === 'boolean') out[key] = v;
        else continue;
        count += 1;
    }
    if (count === 0) return undefined;
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > 1024) return undefined;
    return out;
}

function minimalHookEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    const allow = new Set([
        'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'ComSpec',
        'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'TMP', 'TEMP', 'LOCALAPPDATA', 'APPDATA',
    ]);
    for (const [key, value] of Object.entries(sourceEnv)) {
        if (value === undefined) continue;
        if (allow.has(key) || key.startsWith('COMMUNICATION_CORE_')) out[key] = value;
    }
    return out;
}

function interpolateArg(template: string, envelope: TerminalEventEnvelope): string {
    const replacements: Record<string, string> = {
        '{eventId}': envelope.eventId,
        '{eventType}': envelope.eventType,
        '{topic}': envelope.topic,
        '{title}': envelope.title,
        '{summary}': envelope.summary,
        '{traceId}': envelope.traceId,
        '{occurredAt}': envelope.occurredAt,
        '{payloadJson}': JSON.stringify(envelope.payload),
        '{envelopeJson}': JSON.stringify(envelope),
        '{conversationId}': envelope.payload.conversationId,
        '{runId}': envelope.payload.runId,
        '{state}': envelope.payload.state,
        '{callerHost}': envelope.payload.callerHost ?? '',
        '{callerHostOrDefault}': envelope.payload.callerHost ?? 'antigravity',
        '{callerConversationId}': envelope.payload.callerConversationId ?? '',
        '{callerConversationIdOrDefault}': envelope.payload.callerConversationId ?? 'sandbox-agent-core',
    };
    return template.replace(/\{[a-zA-Z0-9_]+\}/g, token => Object.hasOwn(replacements, token) ? replacements[token] : token);
}

export class TerminalEventNotifier {
    private readonly logPath: string;
    private readonly maxLogBytes: number;
    private readonly maxQueue: number;
    private readonly maxConcurrency: number;
    private readonly sinks: Record<string, EventHookSink>;
    private readonly hookEnv: NodeJS.ProcessEnv;
    private readonly resolveMeta?: TerminalNotifierOptions['resolveMeta'];
    private readonly onError?: TerminalNotifierOptions['onError'];
    private readonly queue: AgentEvent[] = [];
    private readonly seenEventIds = new Set<string>();
    private activeWorkers = 0;
    private logChain: Promise<void> = Promise.resolve();
    private closing = false;
    private closed = false;
    private stats = { jsonlWritten: 0, hooksAttempted: 0, hooksDelivered: 0, hooksFailed: 0, dropped: 0 };
    private readonly activeControllers = new Set<AbortController>();
    private drainResolvers: Array<() => void> = [];

    constructor(options: TerminalNotifierOptions) {
        this.logPath = join(resolve(options.dataDir), 'runtime', 'run-terminal-events.jsonl');
        this.maxLogBytes = Math.max(64 * 1024, options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES);
        this.maxQueue = Math.max(8, options.maxQueue ?? DEFAULT_MAX_QUEUE);
        this.maxConcurrency = Math.max(1, Math.min(8, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
        this.sinks = options.sinks ?? loadConfiguredSinks(options.env, options.dataDir);
        this.hookEnv = minimalHookEnv(options.env ?? process.env);
        this.resolveMeta = options.resolveMeta;
        this.onError = options.onError;
    }

    getStats(): TerminalNotifierStats {
        const registeredSinks = Object.keys(this.sinks);
        return {
            logPath: this.logPath,
            emitterConfigured: registeredSinks.length > 0,
            registeredSinks,
            defaultTopicPrefix: 'sandbox.run.',
            ...this.stats,
        };
    }

    observe(event: AgentEvent): void {
        if (this.closing || this.closed) return;
        if (!TERMINAL_RUN_EVENT_TYPES.has(event.type)) return;
        if (!event.conversationId || !event.runId) return;
        if (this.queue.length >= this.maxQueue) {
            this.queue.shift();
            this.stats.dropped += 1;
        }
        this.queue.push(event);
        this.pump();
    }

    private pump(): void {
        while (!this.closed && this.activeWorkers < this.maxConcurrency && this.queue.length > 0) {
            const next = this.queue.shift()!;
            this.activeWorkers += 1;
            void this.processEvent(next).catch(err => {
                this.onError?.('process', err);
            }).finally(() => {
                this.activeWorkers -= 1;
                if (this.queue.length > 0 && !this.closed) this.pump();
                else if (this.activeWorkers === 0) {
                    const resolvers = this.drainResolvers.splice(0);
                    for (const fn of resolvers) fn();
                }
            });
        }
    }

    private async processEvent(event: AgentEvent): Promise<void> {
        if (this.closed) return;
        const state = stateFromEventType(event.type);
        if (!state || !event.runId) return;
        const runEpoch = typeof event.runEpoch === 'number' && Number.isSafeInteger(event.runEpoch) ? event.runEpoch : 1;
        const eventId = `sandbox-run:${event.runId}:${runEpoch}:${state}`;
        if (this.seenEventIds.has(eventId)) return;
        this.seenEventIds.add(eventId);
        if (this.seenEventIds.size > 4096) {
            const oldest = this.seenEventIds.values().next().value;
            if (oldest !== undefined) this.seenEventIds.delete(oldest);
        }

        let meta: RunTerminalMeta | null = null;
        if (this.resolveMeta) {
            try { meta = await this.resolveMeta(event.conversationId, event.runId); }
            catch (err) { this.onError?.('resolveMeta', err); }
        }
        if (this.closed) return;

        const payloadRec = (event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload))
            ? event.payload as Record<string, unknown> : {};
        const failureRec = (payloadRec.failure && typeof payloadRec.failure === 'object' && !Array.isArray(payloadRec.failure))
            ? payloadRec.failure as Record<string, unknown> : undefined;
        const errorRec = (failureRec?.error && typeof failureRec.error === 'object' && !Array.isArray(failureRec.error))
            ? failureRec.error as Record<string, unknown> : undefined;

        const stopReason = sanitizeShortToken(payloadRec.stopReason, 128) ?? sanitizeShortToken(payloadRec.reason, 128);
        const errorCode = sanitizeShortToken(errorRec?.code ?? payloadRec.errorCode, 128);
        const modelId = sanitizeShortToken(meta?.modelId, 128);
        const profileId = sanitizeShortToken(meta?.profileId, 128);
        const callerHost = sanitizeShortToken(meta?.callerHost, 64);
        const callerConversationId = sanitizeShortToken(meta?.callerConversationId, 256);
        const notify = meta?.notify;
        const customTopic = typeof notify?.topic === 'string' && TOPIC_PATTERN.test(notify.topic.trim()) ? notify.topic.trim() : null;
        const topic = customTopic ?? `sandbox.run.${state}`;
        const traceId = sanitizeShortToken(notify?.traceId, 128) ?? event.runId;
        const metadata = sanitizeMetadata(notify?.metadata);
        const artifactCount = typeof meta?.artifactCount === 'number' && Number.isSafeInteger(meta.artifactCount) ? meta.artifactCount : null;

        const title = `Sandbox Run ${state}${modelId ? ` (${modelId})` : ''}`;
        const summaryParts = [
            `run=${event.runId.slice(0, 8)}`,
            `state=${state}`,
            ...(stopReason ? [`stop=${stopReason}`] : []),
            ...(errorCode ? [`err=${errorCode}`] : []),
            ...(artifactCount !== null ? [`artifacts=${artifactCount}`] : []),
        ];
        const summary = summaryParts.join(' ');

        const envelope: TerminalEventEnvelope = {
            schemaVersion: 1,
            eventId,
            eventType: event.type,
            topic,
            title,
            summary,
            traceId,
            occurredAt: typeof event.occurredAt === 'string' ? event.occurredAt : new Date().toISOString(),
            payload: {
                conversationId: event.conversationId,
                runId: event.runId,
                runEpoch,
                state,
                stopReason,
                callerHost,
                callerConversationId,
                modelId,
                profileId,
                artifactCount,
                errorCode,
                ...(metadata ? { metadata } : {}),
            },
        };

        // 1. Always append sanitized metadata line to local JSONL stream (zero-coupling local_file source)
        if (this.closed) return;
        await this.appendJsonl(envelope);
        if (this.closed) return;

        // 2. Optionally fire external hook sink (strictly fire-and-forget, never mutating run state)
        if (notify?.enabled === false) return;
        if (Array.isArray(notify?.events) && notify.events.length > 0 && !notify.events.includes(state)) return;
        const sinkName = typeof notify?.sink === 'string' && notify.sink.trim() ? notify.sink.trim() : 'default';
        const sink = this.sinks[sinkName];
        if (!sink) return;
        // Without explicit onTerminalEvent.enabled=true, only auto-dispatch for MCP callers (having callerConversationId)
        if (notify?.enabled !== true && !callerConversationId) return;
        if (this.closed) return;

        this.stats.hooksAttempted += 1;
        const ok = await this.dispatchSink(sink, envelope);
        if (ok) this.stats.hooksDelivered += 1;
        else this.stats.hooksFailed += 1;
    }

    private appendJsonl(envelope: TerminalEventEnvelope): Promise<void> {
        const line = JSON.stringify(envelope) + '\n';
        const task = this.logChain.then(async () => {
            try {
                await fs.mkdir(dirname(this.logPath), { recursive: true });
                let existingSize: number | null = null;
                try {
                    const st = await fs.stat(this.logPath);
                    existingSize = st.size;
                } catch {
                    existingSize = null;
                }
                if (existingSize !== null && existingSize + Buffer.byteLength(line, 'utf8') > this.maxLogBytes) {
                    const rotated = this.logPath.replace(/\.jsonl$/, '.1.jsonl');
                    try {
                        await fs.rename(this.logPath, rotated);
                    } catch {
                        try {
                            await fs.rm(rotated, { force: true });
                            await fs.rename(this.logPath, rotated);
                        } catch (rotateErr) {
                            this.onError?.('jsonl-rotate', rotateErr);
                        }
                    }
                }
                await fs.appendFile(this.logPath, line, 'utf8');
                this.stats.jsonlWritten += 1;
            } catch (err) {
                this.onError?.('jsonl', err);
            }
        });
        this.logChain = task.catch(() => {});
        return task;
    }

    private async dispatchSink(sink: EventHookSink, envelope: TerminalEventEnvelope): Promise<boolean> {
        const controller = new AbortController();
        this.activeControllers.add(controller);
        const timeoutMs = sink.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref();
        try {
            if (sink.type === 'http') {
                if (!isLoopbackHttpUrl(sink.url)) return false;
                const response = await fetch(sink.url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', ...(sink.headers ?? {}) },
                    body: JSON.stringify(envelope),
                    signal: controller.signal,
                });
                return response.ok;
            }
            const resolvedArgs = sink.args.map(arg => interpolateArg(arg, envelope));
            return await new Promise<boolean>(resolvePromise => {
                execFile(sink.command, resolvedArgs, {
                    shell: false,
                    windowsHide: true,
                    timeout: timeoutMs,
                    maxBuffer: 64 * 1024,
                    env: this.hookEnv,
                    signal: controller.signal,
                }, error => {
                    if (error) {
                        this.onError?.('commandSink', error);
                        resolvePromise(false);
                    } else {
                        resolvePromise(true);
                    }
                });
            });
        } catch (err) {
            this.onError?.('sink', err);
            return false;
        } finally {
            clearTimeout(timer);
            this.activeControllers.delete(controller);
        }
    }

    async flush(timeoutMs = 1500): Promise<void> {
        const deadline = Date.now() + Math.max(0, timeoutMs);
        if (this.activeWorkers > 0 || this.queue.length > 0) {
            let onDrain: (() => void) | undefined;
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    new Promise<void>(resolvePromise => {
                        if (this.activeWorkers === 0 && this.queue.length === 0) {
                            resolvePromise();
                            return;
                        }
                        onDrain = resolvePromise;
                        this.drainResolvers.push(resolvePromise);
                    }),
                    new Promise<void>(resolvePromise => {
                        timer = setTimeout(resolvePromise, Math.max(0, deadline - Date.now()));
                    }),
                ]);
            } finally {
                if (timer) clearTimeout(timer);
                if (onDrain) {
                    const idx = this.drainResolvers.indexOf(onDrain);
                    if (idx !== -1) this.drainResolvers.splice(idx, 1);
                }
            }
        }
        const remainingMs = Math.max(0, deadline - Date.now());
        if (remainingMs === 0) return;
        let logTimer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                this.logChain,
                new Promise<void>(resolvePromise => {
                    logTimer = setTimeout(resolvePromise, remainingMs);
                }),
            ]);
        } finally {
            if (logTimer) clearTimeout(logTimer);
        }
    }

    async close(graceMs = 1500): Promise<void> {
        if (this.closed) return;
        this.closing = true;
        await this.flush(graceMs);
        this.closed = true;
        if (this.queue.length > 0) {
            this.stats.dropped += this.queue.length;
            this.queue.length = 0;
        }
        for (const controller of this.activeControllers) controller.abort();
        this.activeControllers.clear();
    }
}

export function createTerminalEventNotifier(options: TerminalNotifierOptions): TerminalEventNotifier {
    return new TerminalEventNotifier(options);
}
