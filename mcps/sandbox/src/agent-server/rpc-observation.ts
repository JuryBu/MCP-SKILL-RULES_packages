import { AgentFault, METHOD_SPECS, canonicalJson, failure, readBatchItemSchema, validateParams } from './protocol.js';
import type { AgentEvent, ClientIdentity, RpcResult } from './protocol.js';
import type { RunData } from './runtime.js';
import type { RunCompactionProgress, RunProcessMetrics, RunStepMetricSample } from './run-metrics.js';
import { isTerminal } from './state-machine.js';
import { failureArtifactReference } from './rpc-failure-artifact.js';

export type { RunCompactionProgress, RunProcessMetrics, RunStepMetricSample };

const batchReadMethods = new Set([
    'server.info', 'server.describeMethod', 'server.getReceipt', 'server.readCommandResult',
    'conversations.get', 'conversations.list', 'conversations.readHistory', 'conversations.readArtifact',
    'conversations.listArtifacts', 'conversations.context', 'conversations.export',
    'runs.get', 'runs.list', 'runs.observe', 'inputs.list', 'events.read',
    'profiles.list', 'profiles.get', 'models.list', 'models.get', 'budgets.get', 'budgets.listLimits',
]);

const BATCH_ITEM_OVERHEAD_BYTES = 128;
const DEFAULT_TAIL_MAX_EVENTS = 20;
const DEFAULT_TAIL_MAX_BYTES = 4096;
const DEFAULT_TAIL_MAX_DELTA_CHARS = 400;

function bytes(value: unknown): number { return Buffer.byteLength(canonicalJson(value)); }

function object(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function clampTailPreview(text: string, maxChars: number): { text: string; truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    const tail = text.slice(-Math.max(1, maxChars - 1)).replace(/^[\uDC00-\uDFFF]/u, '');
    return { text: maxChars <= 1 ? tail : `…${tail}`, truncated: true };
}

function progressMergeKey(event: AgentEvent): string {
    const payload = object(event.payload);
    const stepId = typeof payload.stepId === 'string' ? payload.stepId : '';
    const attemptId = typeof payload.attemptId === 'string' ? payload.attemptId : '';
    const actionId = typeof payload.actionId === 'string' ? payload.actionId : '';
    return JSON.stringify([event.conversationId, event.runId ?? '', event.runEpoch ?? '', stepId, attemptId, actionId]);
}

function coalesceProgressGroup(group: AgentEvent[], maxDeltaChars: number): AgentEvent {
    const first = group[0];
    const last = group[group.length - 1];
    let textDelta = '';
    let thoughtDelta = '';
    let latestStallWarning: unknown = undefined;
    let latestStreamProgress: unknown = undefined;
    let latestPhase: unknown = undefined;
    let latestPartialSeq: unknown = undefined;
    let latestReceivedAt: unknown = undefined;
    let hasPartial = false;
    let covered = 0;
    let textTruncated = false;
    let thoughtTruncated = false;

    for (const item of group) {
        const payload = object(item.payload);
        const count = payload.coalescedCount;
        covered += typeof count === 'number' && Number.isSafeInteger(count) && count > 1 ? count : 1;
        if (payload.phase !== undefined) latestPhase = payload.phase;
        if (payload.streamProgress !== undefined) latestStreamProgress = payload.streamProgress;
        if (payload.streamStallWarning !== undefined) latestStallWarning = payload.streamStallWarning;
        const partial = object(payload.partial);
        if (Object.keys(partial).length > 0) {
            hasPartial = true;
            textTruncated ||= partial.textTruncated === true;
            thoughtTruncated ||= partial.thoughtTruncated === true;
            if (typeof partial.textDelta === 'string') textDelta += partial.textDelta;
            if (typeof partial.thoughtDelta === 'string') thoughtDelta += partial.thoughtDelta;
            if (partial.seq !== undefined) latestPartialSeq = partial.seq;
            if (typeof partial.receivedAt === 'string') latestReceivedAt = partial.receivedAt;
        }
    }

    const lastPayload = object(last.payload);
    const nextPayload: Record<string, unknown> = { ...lastPayload };
    if (latestPhase !== undefined) nextPayload.phase = latestPhase;
    if (latestStreamProgress !== undefined) nextPayload.streamProgress = latestStreamProgress;
    if (latestStallWarning !== undefined && !(object(latestStreamProgress).stalled === false && lastPayload.streamStallWarning === undefined)) {
        nextPayload.streamStallWarning = latestStallWarning;
    }

    if (hasPartial) {
        const clampedText = clampTailPreview(textDelta, maxDeltaChars);
        const clampedThought = clampTailPreview(thoughtDelta, maxDeltaChars);
        const nextPartial: Record<string, unknown> = {
            ...(latestPartialSeq !== undefined ? { seq: latestPartialSeq } : {}),
            ...(typeof latestReceivedAt === 'string' ? { receivedAt: latestReceivedAt } : {}),
            textDelta: clampedText.text,
            ...(thoughtDelta ? { thoughtDelta: clampedThought.text } : {}),
        };
        if (textTruncated || clampedText.truncated) nextPartial.textTruncated = true;
        if (thoughtTruncated || clampedThought.truncated) nextPartial.thoughtTruncated = true;
        nextPayload.partial = nextPartial;
    }

    if (group.length > 1) {
        const firstPayload = object(first.payload);
        nextPayload.coalescedCount = covered;
        nextPayload.firstOccurredAt = typeof firstPayload.firstOccurredAt === 'string' ? firstPayload.firstOccurredAt : first.occurredAt;
        nextPayload.lastOccurredAt = typeof lastPayload.lastOccurredAt === 'string' ? lastPayload.lastOccurredAt : last.occurredAt;
    }

    return {
        ...last,
        occurredAt: first.occurredAt,
        payload: nextPayload,
    };
}

function shrinkSingleEvent(event: AgentEvent, maxBytes: number): AgentEvent {
    if (bytes([event]) <= maxBytes) return event;
    if (event.type === 'run.progress') {
        for (const limit of [160, 80, 32, 0]) {
            const payload = object(event.payload);
            const partial = object(payload.partial);
            const nextPartial: Record<string, unknown> = { ...partial };
            if (typeof partial.textDelta === 'string') {
                nextPartial.textDelta = limit === 0 ? '' : clampTailPreview(partial.textDelta, limit).text;
                if (partial.textDelta.length > limit) nextPartial.textTruncated = true;
            }
            if (typeof partial.thoughtDelta === 'string') {
                nextPartial.thoughtDelta = limit === 0 ? '' : clampTailPreview(partial.thoughtDelta, limit).text;
                if (partial.thoughtDelta.length > limit) nextPartial.thoughtTruncated = true;
            }
            const candidate: AgentEvent = { ...event, payload: { ...payload, partial: nextPartial } };
            if (bytes([candidate]) <= maxBytes) return candidate;
        }
        const payload = object(event.payload);
        return {
            ...event,
            payload: {
                ...(typeof payload.phase === 'string' ? { phase: payload.phase } : {}),
                ...(typeof payload.stepId === 'string' ? { stepId: payload.stepId } : {}),
                ...(typeof payload.attemptId === 'string' ? { attemptId: payload.attemptId } : {}),
                ...(typeof payload.coalescedCount === 'number' ? { coalescedCount: payload.coalescedCount } : {}),
                compactedForBudget: true,
            },
        };
    }
    return event;
}

export interface CompactTailEventsOptions {
    maxEvents?: number;
    maxBytes?: number;
    maxDeltaChars?: number;
}

export function compactTailEvents(events: AgentEvent[], options: CompactTailEventsOptions = {}): AgentEvent[] {
    if (!Array.isArray(events) || events.length === 0) return [];
    const maxEvents = typeof options.maxEvents === 'number' && Number.isSafeInteger(options.maxEvents) && options.maxEvents >= 1
        ? options.maxEvents : DEFAULT_TAIL_MAX_EVENTS;
    const maxBytes = typeof options.maxBytes === 'number' && Number.isSafeInteger(options.maxBytes) && options.maxBytes >= 128
        ? options.maxBytes : DEFAULT_TAIL_MAX_BYTES;
    const maxDeltaChars = typeof options.maxDeltaChars === 'number' && Number.isSafeInteger(options.maxDeltaChars) && options.maxDeltaChars >= 16
        ? options.maxDeltaChars : DEFAULT_TAIL_MAX_DELTA_CHARS;

    const merged: AgentEvent[] = [];
    let pendingGroup: AgentEvent[] = [];
    let pendingKey: string | null = null;

    const flushGroup = () => {
        if (pendingGroup.length > 0) {
            merged.push(coalesceProgressGroup(pendingGroup, maxDeltaChars));
            pendingGroup = [];
            pendingKey = null;
        }
    };

    for (const event of events) {
        if (event.type === 'run.progress') {
            const key = progressMergeKey(event);
            if (pendingGroup.length > 0 && key === pendingKey) {
                pendingGroup.push(event);
            } else {
                flushGroup();
                pendingGroup = [event];
                pendingKey = key;
            }
        } else {
            flushGroup();
            merged.push(event);
        }
    }
    flushGroup();

    const windowed = merged.length > maxEvents ? merged.slice(merged.length - maxEvents) : merged;
    if (bytes(windowed) <= maxBytes) return windowed;

    const keptReversed: AgentEvent[] = [];
    let usedBytes = 2; // '[]'
    for (let index = windowed.length - 1; index >= 0; index -= 1) {
        let candidate = windowed[index];
        let itemBytes = bytes(candidate) + (keptReversed.length > 0 ? 1 : 0);
        if (usedBytes + itemBytes > maxBytes && keptReversed.length === 0) {
            candidate = shrinkSingleEvent(candidate, maxBytes);
            itemBytes = bytes(candidate);
        }
        if (usedBytes + itemBytes > maxBytes) {
            if (keptReversed.length > 0) break;
            break;
        }
        keptReversed.push(candidate);
        usedBytes += itemBytes;
    }
    return keptReversed.reverse();
}

export async function readBatch(params: Record<string, unknown>, client: ClientIdentity,
    dispatch: (method: string, params: Record<string, unknown>) => Promise<RpcResult>): Promise<RpcResult> {
    if (!client?.principalId || typeof client.principalId !== 'string' || !client.clientId || typeof client.clientId !== 'string') {
        throw new AgentFault('AUTH_FAILED', '缺少可信客户端身份');
    }
    params = validateParams('server.readBatch', params);
    const requests = params.requests as unknown[];
    const maxBytes = Number(params.maxBytes ?? 256 * 1024);
    const results: { index: number; method: string | null; result: RpcResult }[] = [];
    const data = { results, source: 'read_dispatch', observedAt: new Date().toISOString() };
    for (const [index, raw] of requests.entries()) {
        let method: string | null = null;
        let result: RpcResult;
        const available = maxBytes - bytes({ ok: true, data }) - (requests.length - index) * 1024;
        try {
            const parsed = readBatchItemSchema.safeParse(raw);
            if (!parsed.success) throw new AgentFault('INVALID_PARAMS', '批量项目须包含method及可选params', { index });
            method = parsed.data.method;
            if (!batchReadMethods.has(method) || !Object.hasOwn(METHOD_SPECS, method) || METHOD_SPECS[method].writes) {
                throw new AgentFault('READ_BATCH_METHOD_NOT_ALLOWED', '批量查询仅接纳明确只读方法，写入、控制和递归批量须单独调用', { method });
            }
            const query = validateParams(method, parsed.data.params ?? {});
            if (method === 'events.read' && Number(query.waitMs ?? 0) !== 0) {
                throw new AgentFault('READ_BATCH_METHOD_NOT_ALLOWED', '批量事件读取不接受长等待');
            }
            if (available < 1) throw new AgentFault('READ_BATCH_BUDGET_EXHAUSTED', '本次批量返回预算已用尽，请单独读取该项目');
            if (['events.read', 'conversations.readHistory', 'conversations.readArtifact',
                'conversations.listArtifacts', 'runs.observe', 'conversations.export'].includes(method)) {
                if ((method === 'runs.observe' || method === 'conversations.export') && available < 4096 + BATCH_ITEM_OVERHEAD_BYTES) {
                    throw new AgentFault('READ_BATCH_BUDGET_EXHAUSTED', '剩余预算不足以读取该项目，请单独读取');
                }
                query.maxBytes = Math.min(Number(query.maxBytes ?? 64 * 1024), Math.max(1, available - BATCH_ITEM_OVERHEAD_BYTES));
            }
            canonicalJson(query);
            result = await dispatch(method, query);
            if (bytes({ index, method, result }) > available) throw new AgentFault('READ_BATCH_ITEM_TOO_LARGE',
                '该项目超过本次批量预算，请通过原方法分页读取', { method, requiredBytes: bytes(result) });
        } catch (error) { result = failure(error); }
        results.push({ index, method, result });
    }
    const result = { ok: true, data };
    if (bytes(result) > maxBytes) throw new AgentFault('FRAME_TOO_LARGE', '批量项目错误信息超过返回预算，请减少项目数');
    return result;
}

export type ObservedResultArtifact = {
    artifactId: string;
    type?: string;
    mime?: string;
    byteLength?: number;
    path?: string;
    absolutePath?: string;
    uri?: string;
};

export interface RunObservation {
    run: RunData & { revision: number; metrics?: RunProcessMetrics; compaction?: RunCompactionProgress | null };
    visibleText: string;
    textMode: 'delta' | 'result';
    textSource: 'run.progress' | 'executor_result' | 'none';
    textThroughCursor: string;
    events: AgentEvent[];
    snapshotCursor: string;
    nextCursor: string;
    hasMore: boolean;
    partial: boolean;
    final: boolean;
    source: 'runtime_event_log';
    observedAt: string;
    updatedAt: string;
    resultRef: { method: 'conversations.readArtifact'; conversationId: string; artifactId: string } | null;
    failureArtifact: ReturnType<typeof failureArtifactReference> | null;
    view?: 'full' | 'tail' | 'summary';
    resultPreviewTruncated?: boolean;
    resultTotalChars?: number;
    resultArtifacts?: ObservedResultArtifact[];
}

export function runObservation(input: {
    run: RunObservation['run']; events: AgentEvent[]; snapshotCursor: string; nextCursor: string;
    hasMore: boolean; observedAt: string; resultText?: string; resultPartial?: boolean;
    view?: 'full' | 'tail' | 'summary';
    resultPreviewTruncated?: boolean;
    resultTotalChars?: number;
    resultArtifacts?: ObservedResultArtifact[];
}): RunObservation {
    const { run, events, snapshotCursor, nextCursor, hasMore, observedAt } = input;
    const final = isTerminal(run) && run.effectState !== 'unknown' && run.resultStatus !== 'unknown';
    const deltas = events.filter(event => event.runId === run.runId && event.type === 'run.progress')
        .map(event => event.payload.partial as { textDelta?: unknown } | undefined)
        .map(partial => typeof partial?.textDelta === 'string' ? partial.textDelta : '').join('');
    const resultVisible = input.resultText !== undefined;
    return { run, visibleText: resultVisible ? input.resultText! : deltas,
        textMode: resultVisible ? 'result' : 'delta', textSource: resultVisible ? 'executor_result' : deltas ? 'run.progress' : 'none',
        textThroughCursor: resultVisible ? snapshotCursor : nextCursor, events, snapshotCursor, nextCursor, hasMore,
        partial: !final || hasMore || Boolean(input.resultPartial), final, source: 'runtime_event_log', observedAt,
        updatedAt: run.updatedAt, resultRef: run.resultContentId ? { method: 'conversations.readArtifact',
            conversationId: run.conversationId, artifactId: run.resultContentId } : null,
        failureArtifact: run.failure?.attemptId ? failureArtifactReference(run.conversationId, run.failure.attemptId) : null,
        ...(input.view !== undefined ? { view: input.view } : {}),
        ...(input.resultPreviewTruncated !== undefined ? { resultPreviewTruncated: input.resultPreviewTruncated } : {}),
        ...(input.resultTotalChars !== undefined ? { resultTotalChars: input.resultTotalChars } : {}),
        ...(input.resultArtifacts !== undefined ? { resultArtifacts: input.resultArtifacts } : {}) };
}

export function observationBytes(value: unknown): number { return bytes(value); }

export interface FinalContextSnapshot {
    source: 'context_service';
    capturedAt: string;
    eventCursor: string;
    partial: boolean;
    status: Record<string, unknown>;
}

export function finalContextSnapshot(status: Record<string, unknown>, capturedAt: string, eventCursor: string): FinalContextSnapshot {
    if (bytes(status) <= 64 * 1024) return { source: 'context_service', capturedAt, eventCursor, partial: status.snapshotUnavailable === true, status };
    const history = status.history;
    return { source: 'context_service', capturedAt, eventCursor, partial: true,
        status: { conversationId: status.conversationId, history, estimateConfidence: status.estimateConfidence,
            execution: status.execution, cleanupExecution: status.cleanupExecution,
            unavailable: { code: 'FINAL_CONTEXT_TRUNCATED', message: '最终上下文状态超过保存预算，历史水位和原文读取入口继续保留' } } };
}
