import { AgentFault } from './protocol.js';
import type { RunPhase } from './protocol.js';
import type { ExecutorContext } from './runtime.js';
import type { ProviderAttempt, ProviderPartial } from './providers/types.js';

export const DEFAULT_STREAM_STALL_THRESHOLD_MS = 60_000;

export interface RunStreamProgress {
    streamStartedAt: string;
    lastTransportAt: string;
    lastSemanticDeltaAt: string | null;
    keepAliveCount: number;
    keepAliveOnlyMs: number;
    stalled: boolean;
    stallThresholdMs: number;
}

export interface StreamStallWarning {
    keepAliveCount: number;
    keepAliveOnlyMs: number;
    lastSemanticDeltaAt: string | null;
    stallThresholdMs: number;
    message: string;
}

export interface StreamStepTelemetry {
    ttftFirstEventMs: number | null;
    ttftFirstVisibleContentMs: number | null;
    keepAliveCount: number;
}

export function createExecutionProgress(
    context: Pick<ExecutorContext, 'checkpoint' | 'assertCurrent' | 'signal'>,
    identity: { stepId: string; actionId: string },
    options?: { stallThresholdMs?: number; requestStartedMonoMs?: number },
) {
    const stallThresholdMs = typeof options?.stallThresholdMs === 'number'
        && Number.isFinite(options.stallThresholdMs) && options.stallThresholdMs > 0
        ? Math.floor(options.stallThresholdMs)
        : DEFAULT_STREAM_STALL_THRESHOLD_MS;
    let requestStartedMonoMs = typeof options?.requestStartedMonoMs === 'number' && Number.isFinite(options.requestStartedMonoMs)
        ? options.requestStartedMonoMs
        : performance.now();
    let firstEventMonoMs: number | null = null;
    let firstVisibleContentMonoMs: number | null = null;
    let totalKeepAliveCount = 0;
    let attemptId: string | undefined;
    let sequence = -1;
    let pending: { seq: number; textDelta: string; thoughtDelta?: string; receivedAt: string } | undefined;
    let writtenAt = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let queue: Promise<void> = Promise.resolve();
    let stateFailure: unknown;
    let disabled = false;
    let closed = false;
    let streamStartedAt: string | undefined;
    let lastTransportAt: string | undefined;
    let lastSemanticDeltaAt: string | null = null;
    let idleKeepAliveCount = 0;
    let stallWarned = false;
    let publishedAwaitingOrStalled = false;
    let pendingKeepAliveOnly = false;
    let pendingDeferredCoalesce = false;
    let pendingSemanticRecovery = false;
    let pendingWarning: StreamStallWarning | undefined;
    const seenAttempts = new Set<string>();
    const clearTimer = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
    };
    const serial = (operation: () => Promise<void>): Promise<void> => {
        const result = queue.then(async () => {
            if (stateFailure) throw stateFailure;
            await operation();
        });
        queue = result.catch(error => { stateFailure = error; });
        return result;
    };
    const hasDisplayDelta = (): boolean => Boolean(pending?.textDelta || pending?.thoughtDelta);
    const remaining = (): number => pendingWarning
        ? 0
        : Math.max(0, writtenAt + (hasDisplayDelta() || pendingSemanticRecovery ? 100 : 1000) - performance.now());
    const buildStreamProgress = (fallbackTimestamp: string): RunStreamProgress => {
        const started = streamStartedAt ?? fallbackTimestamp;
        const latest = lastTransportAt ?? fallbackTimestamp;
        const transportMs = Date.parse(latest);
        const startedMs = Date.parse(started);
        const semanticMs = lastSemanticDeltaAt !== null ? Date.parse(lastSemanticDeltaAt) : NaN;
        const anchorMs = lastSemanticDeltaAt !== null ? semanticMs : startedMs;
        const keepAliveOnlyMs = !Number.isFinite(transportMs) || !Number.isFinite(anchorMs)
            ? 0
            : lastSemanticDeltaAt !== null && Number.isFinite(semanticMs) && transportMs <= semanticMs
                ? 0
                : Math.max(0, transportMs - anchorMs);
        const stalled = idleKeepAliveCount > 0 && keepAliveOnlyMs >= stallThresholdMs;
        return {
            streamStartedAt: started,
            lastTransportAt: latest,
            lastSemanticDeltaAt,
            keepAliveCount: idleKeepAliveCount,
            keepAliveOnlyMs,
            stalled,
            stallThresholdMs,
        };
    };
    const formatStallWarning = (progress: RunStreamProgress): StreamStallWarning => {
        const waitSeconds = Math.max(1, Math.round(progress.keepAliveOnlyMs / 1000));
        const thresholdSeconds = Math.max(1, Math.round(progress.stallThresholdMs / 1000));
        const message = progress.lastSemanticDeltaAt === null
            ? `已连续 ${waitSeconds} 秒仅收到 ${progress.keepAliveCount} 次保活心跳，尚无实质模型输出（阈值 ${thresholdSeconds} 秒）`
            : `距上次实质模型输出已 ${waitSeconds} 秒，期间收到 ${progress.keepAliveCount} 次保活心跳（阈值 ${thresholdSeconds} 秒）`;
        return {
            keepAliveCount: progress.keepAliveCount,
            keepAliveOnlyMs: progress.keepAliveOnlyMs,
            lastSemanticDeltaAt: progress.lastSemanticDeltaAt,
            stallThresholdMs: progress.stallThresholdMs,
            message,
        };
    };
    const flushPending = async (): Promise<void> => {
        clearTimer();
        if (!pending || disabled || closed) return;
        const delay = remaining();
        if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, Math.ceil(delay)));
        if (context.signal.aborted) throw new AgentFault('INVALID_STATE', '流式进度所属执行已经停止');
        if (!pending || closed) return;
        const partial = pending;
        const hasDelta = Boolean(partial.textDelta || partial.thoughtDelta);
        const wasKeepAliveOnly = pendingKeepAliveOnly && !pendingDeferredCoalesce;
        const warning = pendingWarning;
        pending = undefined;
        pendingKeepAliveOnly = false;
        pendingDeferredCoalesce = false;
        pendingWarning = undefined;
        writtenAt = performance.now();
        const streamProgress = buildStreamProgress(partial.receivedAt);
        const phase: RunPhase = !hasDelta && lastSemanticDeltaAt === null && wasKeepAliveOnly
            ? 'awaiting_response'
            : 'streaming';
        try {
            await context.checkpoint(phase, {
                ...identity,
                attemptId,
                partial,
                streamProgress,
                ...(warning ? { streamStallWarning: warning } : {}),
            });
            pendingSemanticRecovery = false;
            publishedAwaitingOrStalled = phase === 'awaiting_response' || streamProgress.stalled || warning !== undefined;
        } catch (error) {
            if (context.signal.aborted) throw new AgentFault('INVALID_STATE', '流式进度所属执行已经停止');
            const stale = (failure: unknown): boolean => failure instanceof AgentFault
                && ['STALE_RUN_EPOCH', 'INVALID_STATE', 'CONTEXT_HISTORY_STALE', 'NOT_FOUND'].includes(failure.code);
            if (stale(error)) throw error;
            try { await context.assertCurrent?.(); }
            catch (currentError) { if (stale(currentError)) throw currentError; }
            if (context.signal.aborted) throw new AgentFault('INVALID_STATE', '流式进度所属执行已经停止');
            disabled = true;
        }
    };
    const flushDisplay = async (): Promise<void> => {
        clearTimer();
        if (!hasDisplayDelta() && !pendingWarning && !pendingSemanticRecovery) {
            pending = undefined;
            pendingKeepAliveOnly = false;
            pendingDeferredCoalesce = false;
        }
        await flushPending();
    };
    const schedule = (delayMs = Math.ceil(remaining())): void => {
        clearTimer();
        timer = setTimeout(() => {
            timer = undefined;
            void serial(flushPending).catch(() => undefined);
        }, Math.max(0, delayMs));
        timer.unref?.();
    };
    const onAbort = (): void => { clearTimer(); };
    context.signal.addEventListener('abort', onAbort, { once: true });
    return {
        get attemptId(): string | undefined { return attemptId; },
        onPartial(attempt: ProviderAttempt, partial: ProviderPartial): Promise<void> {
            // Capture monotonic arrival timestamp immediately at callback entry before entering the serialized queue
            const observedMono = performance.now();
            return serial(async () => {
                if (closed || partial.attemptId !== attempt.attemptId || attempt.snapshot.actionId !== identity.actionId
                    || !Number.isSafeInteger(partial.seq) || partial.seq < 0 || !Number.isFinite(Date.parse(partial.receivedAt))) return;
                if (attempt.attemptId !== attemptId) {
                    if (seenAttempts.has(attempt.attemptId)) return;
                    await flushDisplay();
                    attemptId = attempt.attemptId;
                    seenAttempts.add(attemptId);
                    sequence = -1;
                    writtenAt = -Infinity;
                    streamStartedAt = undefined;
                    lastTransportAt = undefined;
                    lastSemanticDeltaAt = null;
                    idleKeepAliveCount = 0;
                    stallWarned = false;
                    publishedAwaitingOrStalled = false;
                    pendingKeepAliveOnly = false;
                    pendingDeferredCoalesce = false;
                    pendingSemanticRecovery = false;
                    pendingWarning = undefined;
                }
                if (partial.seq <= sequence) return;
                sequence = partial.seq;
                const hasVisibleText = typeof partial.textDelta === 'string' && partial.textDelta.length > 0;
                const isKeepAlive = partial.keepAliveOnly === true;
                if (isKeepAlive) totalKeepAliveCount += 1;
                if (firstEventMonoMs === null && !isKeepAlive && partial.kind === 'event') {
                    firstEventMonoMs = observedMono;
                }
                if (firstVisibleContentMonoMs === null && hasVisibleText) {
                    firstVisibleContentMonoMs = observedMono;
                    if (firstEventMonoMs === null) firstEventMonoMs = observedMono;
                }
                if (disabled) return;
                if (streamStartedAt === undefined) streamStartedAt = partial.receivedAt;
                lastTransportAt = partial.receivedAt;
                const isSemantic = partial.semantic === true
                    || (typeof partial.textDelta === 'string' && partial.textDelta.length > 0)
                    || (typeof partial.thoughtDelta === 'string' && partial.thoughtDelta.length > 0);
                const isDeferredCoalesce = partial.coalesceWithEvent === true
                    && !isSemantic && partial.keepAliveOnly !== true
                    && !partial.textDelta && !partial.thoughtDelta;
                if (isSemantic) {
                    if (stallWarned || publishedAwaitingOrStalled) pendingSemanticRecovery = true;
                    lastSemanticDeltaAt = partial.receivedAt;
                    idleKeepAliveCount = 0;
                    stallWarned = false;
                    pendingWarning = undefined;
                } else if (partial.keepAliveOnly === true) {
                    idleKeepAliveCount += 1;
                }
                if (!isDeferredCoalesce) {
                    const progressNow = buildStreamProgress(partial.receivedAt);
                    if (progressNow.stalled && !stallWarned) {
                        stallWarned = true;
                        pendingWarning = formatStallWarning(progressNow);
                    }
                }
                const hadPending = pending !== undefined;
                if (isDeferredCoalesce) {
                    if (!hadPending) pendingKeepAliveOnly = true;
                    pendingDeferredCoalesce = true;
                } else {
                    pendingDeferredCoalesce = false;
                    pendingKeepAliveOnly = hadPending
                        ? (pendingKeepAliveOnly && partial.keepAliveOnly === true)
                        : partial.keepAliveOnly === true;
                }
                const thoughtDelta = (pending?.thoughtDelta ?? '') + (typeof partial.thoughtDelta === 'string' ? partial.thoughtDelta : '');
                pending = { seq: sequence, receivedAt: partial.receivedAt,
                    textDelta: (pending?.textDelta ?? '') + (typeof partial.textDelta === 'string' ? partial.textDelta : ''),
                    ...(thoughtDelta ? { thoughtDelta } : {}) };
                if (isDeferredCoalesce && !hasDisplayDelta() && !pendingWarning) {
                    schedule(Math.max(50, Math.ceil(remaining())));
                } else if (remaining() === 0) {
                    await flushPending();
                } else {
                    schedule();
                }
            });
        },
        flush(): Promise<void> { return serial(flushDisplay); },
        markRequestStarted(monoMs = performance.now()): void {
            requestStartedMonoMs = monoMs;
            firstEventMonoMs = null;
            firstVisibleContentMonoMs = null;
            totalKeepAliveCount = 0;
        },
        telemetry(): StreamStepTelemetry {
            return {
                ttftFirstEventMs: firstEventMonoMs !== null ? Math.max(0, Math.round(firstEventMonoMs - requestStartedMonoMs)) : null,
                ttftFirstVisibleContentMs: firstVisibleContentMonoMs !== null ? Math.max(0, Math.round(firstVisibleContentMonoMs - requestStartedMonoMs)) : null,
                keepAliveCount: totalKeepAliveCount,
            };
        },
        close(): void {
            closed = true;
            clearTimer();
            pending = undefined;
            pendingKeepAliveOnly = false;
            pendingDeferredCoalesce = false;
            pendingSemanticRecovery = false;
            publishedAwaitingOrStalled = false;
            pendingWarning = undefined;
            context.signal.removeEventListener('abort', onAbort);
        },
    };
}
