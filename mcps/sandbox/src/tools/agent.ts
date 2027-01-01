import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AgentClient } from '../agent-client/client.js';
import { AgentFault, METHOD_SPECS, failure, validateParams, type AgentEvent, type JsonValue, type RpcResult } from '../agent-server/protocol.js';
import { compactTailEvents } from '../agent-server/rpc-observation.js';
import { formatRunCompactionLines, formatRunMetricsLines, readableRunResult } from '../agent-server/rpc-failure-artifact.js';
import { touchActivity } from '../lifecycle.js';
import { trackColdWorkerCall } from '../cold-worker-mode.js';

const actionNames = Object.keys(METHOD_SPECS) as [string, ...string[]];
export const AgentParamsSchema = z.object({
    action: z.enum(actionNames).describe('正式Agent Server方法；与CLI使用同一协议'),
    callerConversationId: z.string().min(1).max(256).describe('外部主调用方的稳定宿主会话ID，与新Agent会话ID分开'),
    callerHost: z.enum(['codex', 'antigravity', 'windsurf', 'claude-code', 'dsh', 'other']).describe('外部主调用方宿主'),
    params: z.record(z.unknown()).default({}).describe('action的方法参数；写操作需要稳定clientCommandId，重试先查原回执'),
}).strict();

interface ClientEntry {
    client: AgentClient;
    lastUsedAt: number;
    inFlight: number;
}

const clients = new Map<string, ClientEntry>();
const opening = new Map<string, Promise<ClientEntry>>();
let cleanupTimer: NodeJS.Timeout | null = null;

function identityFor(host: string, conversationId: string): string {
    return createHash('sha256').update(JSON.stringify([host, conversationId])).digest('hex');
}

async function getClient(host: string, conversationId: string): Promise<ClientEntry> {
    const key = identityFor(host, conversationId);
    const existing = clients.get(key);
    if (existing) { existing.lastUsedAt = Date.now(); return existing; }
    const pending = opening.get(key);
    if (pending) return pending;
    if (clients.size + opening.size >= 64) throw new AgentFault('CLIENT_CAPACITY', '客户端连接正在使用，请等待原调用结束', undefined, false, true);
    const work = (async () => {
        const { AgentClient: Client } = await import('../agent-client/client.js');
        const client = await Client.connect({ clientId: `mcp-${key}`, clientName: 'sandbox-agent-mcp' });
        const entry = { client, lastUsedAt: Date.now(), inFlight: 0 };
        clients.set(key, entry);
        if (!cleanupTimer) {
            cleanupTimer = setInterval(() => {
                for (const [clientKey, item] of clients) {
                    if (item.inFlight === 0 && Date.now() - item.lastUsedAt >= 120_000) {
                        clients.delete(clientKey);
                        void item.client.close();
                    }
                }
                if (clients.size === 0 && cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null; }
            }, 30_000);
            cleanupTimer.unref();
        }
        return entry;
    })().finally(() => { opening.delete(key); });
    opening.set(key, work);
    return work;
}

export async function cleanupAgentClients(): Promise<void> {
    if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null; }
    await Promise.allSettled(opening.values());
    const closing = [...clients.values()].map(entry => entry.client.close());
    clients.clear();
    await Promise.allSettled(closing);
}

export function validateAgentCallParams(action: string, input: Record<string, unknown>): Record<string, unknown> {
    const temporary = action === 'conversations.create' && input.retention !== null && typeof input.retention === 'object'
        && (input.retention as { mode?: unknown }).mode === 'temporary' && input.clientCommandId === undefined;
    const params = validateParams(action, temporary ? { ...input, clientCommandId: 'temporary-create-preflight' } : input);
    if (temporary) delete params.clientCommandId;
    return params;
}

export async function handleAgentCall(input: unknown): Promise<RpcResult> {
    let entry: ClientEntry | undefined;
    try {
        const call = AgentParamsSchema.parse(input);
        const params = validateAgentCallParams(call.action, call.params);
        if (call.action === 'runs.observe' && params.view === undefined) {
            params.view = 'tail';
        }
        if (call.action === 'conversations.create' || call.action === 'runs.start' || call.action === 'runs.startInteractive') {
            if (params.callerHost !== undefined && params.callerHost !== call.callerHost) {
                throw new AgentFault('INVALID_PARAMS', 'params.callerHost 与外层 callerHost 不一致，请保持同一调用方身份');
            }
            if (params.callerConversationId !== undefined && params.callerConversationId !== call.callerConversationId) {
                throw new AgentFault('INVALID_PARAMS', 'params.callerConversationId 与外层 callerConversationId 不一致，请保持同一调用方身份');
            }
            params.callerHost = call.callerHost;
            params.callerConversationId = call.callerConversationId;
        }
        entry = await getClient(call.callerHost, call.callerConversationId);
        entry.inFlight += 1;
        entry.lastUsedAt = Date.now();
        return await entry.client.request(call.action, params);
    } catch (error) {
        if (error instanceof z.ZodError) return failure(new AgentFault('INVALID_PARAMS', 'sandbox_agent参数不完整或含未知字段', {
            fields: error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) }));
        return failure(error);
    } finally {
        if (entry) { entry.inFlight -= 1; entry.lastUsedAt = Date.now(); }
    }
}

export interface PresentAgentResultContext {
    action?: string;
    params?: Record<string, unknown>;
}

const COMPACT_MCP_TARGET_BYTES = 8800;

function rec(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isAlertState(data: Record<string, unknown> | undefined, nestedRun: Record<string, unknown> | undefined): boolean {
    const check = (target: Record<string, unknown> | undefined): boolean => {
        if (!target) return false;
        return target.state === 'failed'
            || target.state === 'outcome_unknown'
            || target.resultStatus === 'unknown'
            || (target.state === 'paused' && target.stopReason === 'PROVIDER_TRUNCATED')
            || Boolean(target.failure);
    };
    return check(data) || check(nestedRun);
}

function previewPrefix(value: string, limit: number): string {
    if (limit <= 0) return '';
    if (value.length <= limit) return value;
    return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

function summarizeTailEventLine(event: AgentEvent): string {
    const payload = rec(event.payload);
    const seqTag = event.eventSeq ? `#${event.eventSeq}` : '';
    if (event.type === 'run.progress') {
        const partial = rec(payload.partial);
        const phase = typeof payload.phase === 'string' ? payload.phase : '';
        const coalesced = typeof payload.coalescedCount === 'number' && payload.coalescedCount > 1
            ? `×${payload.coalescedCount}` : '';
        const textPreview = typeof partial.textDelta === 'string' && partial.textDelta.trim()
            ? previewPrefix(partial.textDelta.replace(/\s+/g, ' ').trim(), 80) : '';
        const thoughtPreview = typeof partial.thoughtDelta === 'string' && partial.thoughtDelta.trim()
            ? `思考:${previewPrefix(partial.thoughtDelta.replace(/\s+/g, ' ').trim(), 50)}` : '';
        const stallMsg = typeof rec(payload.streamStallWarning).message === 'string'
            ? `告警:${previewPrefix(String(rec(payload.streamStallWarning).message), 80)}` : '';
        const detail = [phase, coalesced, stallMsg, textPreview, thoughtPreview].filter(Boolean).join(' · ');
        return `- [${seqTag}] ${event.type}${detail ? ` (${detail})` : ''}`;
    }
    const reason = typeof payload.stopReason === 'string' ? payload.stopReason
        : typeof payload.phase === 'string' ? payload.phase
            : typeof payload.stepId === 'string' ? `step=${payload.stepId}` : '';
    return `- [${seqTag}] ${event.type}${reason ? ` · ${reason}` : ''}`;
}

function fitsCompactMcpEnvelope(envelope: unknown): boolean {
    return Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= COMPACT_MCP_TARGET_BYTES;
}

function minimalObserveEnvelope(result: RpcResult, data: Record<string, unknown>, nestedRun: Record<string, unknown>, visibleChars: number, eventCount: number) {
    const artifacts = Array.isArray(data.resultArtifacts) ? data.resultArtifacts.map(rec) : [];
    const artifactRefs: Record<string, unknown>[] = [];
    const run: Record<string, unknown> = {};
    const serverPreviewTruncated = data.resultPreviewTruncated === true;
    const effectivePreviewTruncated = serverPreviewTruncated || visibleChars > 0
        ? true
        : (typeof data.resultPreviewTruncated === 'boolean' ? data.resultPreviewTruncated : undefined);
    const effectivePartial = true;
    const serverTotalChars = typeof data.resultTotalChars === 'number' && Number.isFinite(data.resultTotalChars)
        ? data.resultTotalChars : undefined;
    const structuredData: Record<string, unknown> = {
        run, view: data.view, source: 'runtime_event_log', final: data.final === true, partial: effectivePartial, hasMore: data.hasMore === true,
        mcpPreviewTruncated: true,
        ...(effectivePreviewTruncated !== undefined ? { resultPreviewTruncated: effectivePreviewTruncated } : {}),
        visibleTextOmitted: visibleChars > 0, visibleTextChars: visibleChars, visibleTextRenderedChars: 0, events: [], eventsOmitted: eventCount,
        resultArtifacts: artifactRefs, resultArtifactCount: artifacts.length,
    };
    const structuredContent: RpcResult = { ok: true, data: structuredData };
    const message = { type: 'text' as const, text: '执行观察超出预览上限，已保留执行定位和原件引用；可读原件或用 runs.observe 的 full 视图查完整内容。' };
    const envelope = { content: [message], structuredContent, isError: false };
    const keep = (target: Record<string, unknown>, key: string, value: unknown): boolean => {
        if (value === undefined) return false;
        target[key] = value;
        if (fitsCompactMcpEnvelope(envelope)) return true;
        delete target[key];
        return false;
    };
    for (const key of ['conversationId', 'runId', 'state', 'resultStatus', 'cleanupState'] as const) keep(run, key, nestedRun[key]);
    for (const key of ['resultRef', 'failureArtifact'] as const) {
        const reference = rec(data[key]);
        if (typeof reference.artifactId !== 'string') continue;
        if (!keep(structuredData, key, reference)) keep(structuredData, key, {
            method: 'conversations.readArtifact', conversationId: reference.conversationId ?? run.conversationId, artifactId: reference.artifactId,
        });
    }
    keep(structuredData, 'resultTotalChars', serverTotalChars);
    for (const key of ['nextCursor', 'snapshotCursor', 'textThroughCursor'] as const) keep(structuredData, key, data[key]);
    for (const artifact of artifacts.slice(0, 8)) {
        if (typeof artifact.artifactId !== 'string' || !artifact.artifactId) continue;
        const reference = { artifactId: artifact.artifactId };
        artifactRefs.push(reference);
        if (!fitsCompactMcpEnvelope(envelope)) { artifactRefs.pop(); break; }
        keep(reference, 'mime', artifact.mime);
    }
    keep(run, 'runEpoch', nestedRun.runEpoch);
    keep(run, 'phase', nestedRun.phase);
    keep(run, 'stopReason', nestedRun.stopReason);
    keep(structuredContent as unknown as Record<string, unknown>, 'eventCursor', result.eventCursor);
    const refs = [typeof run.runId === 'string' ? `runId=${run.runId}` : '',
        ...(['resultRef', 'failureArtifact'] as const).map(key => {
            const artifactId = rec(structuredData[key]).artifactId;
            return typeof artifactId === 'string' ? `${key}=${artifactId}` : '';
        })].filter(Boolean);
    if (refs.length) {
        const previous = message.text;
        message.text += '\n\n' + refs.join(' · ');
        if (!fitsCompactMcpEnvelope(envelope)) message.text = previous;
    }
    return fitsCompactMcpEnvelope(envelope) ? envelope : {
        content: [{ type: 'text' as const, text: '执行观察超出预览上限，请用原会话与执行号查询 full 视图。' }],
        structuredContent: {
            ok: true,
            data: {
                partial: true,
                mcpPreviewTruncated: true,
                ...(effectivePreviewTruncated !== undefined ? { resultPreviewTruncated: effectivePreviewTruncated } : {}),
                visibleTextOmitted: visibleChars > 0,
                visibleTextChars: visibleChars,
                visibleTextRenderedChars: 0,
                ...(serverTotalChars !== undefined ? { resultTotalChars: serverTotalChars } : {}),
                events: [],
            },
        },
        isError: false,
    };
}

function presentCompactObserveResult(result: RpcResult, data: Record<string, unknown>, nestedRun: Record<string, unknown>) {
    const view = data.view === 'tail' ? 'tail' : 'summary';
    const rawEvents = Array.isArray(data.events) ? data.events as AgentEvent[] : [];
    const compactedEvents = view === 'tail'
        ? compactTailEvents(rawEvents, { maxEvents: 10, maxBytes: 2200, maxDeltaChars: 240 })
        : [];
    const visibleRaw = typeof data.visibleText === 'string' ? data.visibleText : '';
    const serverPreviewTruncated = data.resultPreviewTruncated === true;
    const serverTotalChars = typeof data.resultTotalChars === 'number' && Number.isFinite(data.resultTotalChars)
        ? data.resultTotalChars : undefined;
    const artifacts = Array.isArray(data.resultArtifacts) ? data.resultArtifacts.map(rec) : [];
    const resultRef = rec(data.resultRef);
    const failureArtifact = rec(data.failureArtifact);

    const sliceVisible = (maxVisibleChars: number) => {
        const visiblePrefix = visibleRaw ? previewPrefix(visibleRaw, maxVisibleChars) : '';
        const renderedVisibleChars = visiblePrefix.length;
        const mcpVisibleTruncated = visibleRaw.length > 0 && renderedVisibleChars < visibleRaw.length;
        return { visiblePrefix, renderedVisibleChars, mcpVisibleTruncated };
    };

    const coveredEventCount = (items: AgentEvent[]): number => items.reduce((sum, ev) => {
        const coalesced = rec(ev.payload).coalescedCount;
        const count = typeof coalesced === 'number' && Number.isSafeInteger(coalesced) && coalesced > 1 ? coalesced : 1;
        return sum + count;
    }, 0);

    const sumProgressDeltaChars = (items: AgentEvent[]): { text: number; thought: number } => items.reduce((acc, ev) => {
        if (ev.type !== 'run.progress') return acc;
        const partial = rec(rec(ev.payload).partial);
        if (typeof partial.textDelta === 'string') acc.text += partial.textDelta.length;
        if (typeof partial.thoughtDelta === 'string') acc.thought += partial.thoughtDelta.length;
        return acc;
    }, { text: 0, thought: 0 });

    const rawCoveredCount = view === 'tail' ? coveredEventCount(rawEvents) : 0;
    const rawDeltaChars = view === 'tail' ? sumProgressDeltaChars(rawEvents) : { text: 0, thought: 0 };
    const compactedDeltaChars = view === 'tail' ? sumProgressDeltaChars(compactedEvents) : { text: 0, thought: 0 };
    const rawById = view === 'tail'
        ? new Map(rawEvents.map(ev => [ev.eventId, ev]))
        : new Map<string, AgentEvent>();
    const compactedShrunkContent = view === 'tail' && (
        compactedDeltaChars.text < rawDeltaChars.text
        || compactedDeltaChars.thought < rawDeltaChars.thought
        || compactedEvents.some(ev => {
            const p = rec(ev.payload);
            const orig = rawById.get(ev.eventId);
            const origP = orig ? rec(orig.payload) : {};
            return p.compactedForBudget === true && origP.compactedForBudget !== true;
        })
    );

    const buildText = (visible: ReturnType<typeof sliceVisible>, maxEventLines: number, eventsTruncated: boolean): string => {
        const state = typeof nestedRun.state === 'string' ? nestedRun.state : 'unknown';
        const phase = typeof nestedRun.phase === 'string' && nestedRun.phase ? nestedRun.phase : '';
        const stopReason = typeof nestedRun.stopReason === 'string' && nestedRun.stopReason ? nestedRun.stopReason : '';
        const runId = typeof nestedRun.runId === 'string' ? nestedRun.runId : '';
        const effectivePartial = Boolean(data.partial) || visible.mcpVisibleTruncated || eventsTruncated;
        const lines: string[] = [
            `### 执行观察（${view}）· ${state}${phase ? ` · ${phase}` : ''}${stopReason ? ` · ${stopReason}` : ''}`,
            [
                runId ? `runId=${runId}` : null,
                `final=${Boolean(data.final)}`,
                `partial=${effectivePartial}`,
                `hasMore=${Boolean(data.hasMore)}`,
                nestedRun.resultStatus !== undefined && nestedRun.resultStatus !== null ? `resultStatus=${String(nestedRun.resultStatus)}` : null,
            ].filter(Boolean).join(' · '),
        ];

        const compactionLines = formatRunCompactionLines(nestedRun.compaction);
        const metricsLines = formatRunMetricsLines(nestedRun.metrics);
        if (compactionLines.length) lines.push(...compactionLines);
        if (metricsLines.length) lines.push(...metricsLines);

        if (isAlertState(data, nestedRun)) {
            const rawPresText = result.presentation?.text
                ?? readableRunResult({ ok: true, data: nestedRun as unknown as JsonValue }).presentation?.text
                ?? '';
            if (rawPresText) {
                const alertText = rawPresText
                    .split('\n\n')
                    .filter((block: string) => !block.startsWith('执行统计：') && !block.startsWith('耗时分布：')
                        && !block.startsWith('Token 与缓存：') && !block.startsWith('压缩进度：'))
                    .join('\n\n')
                    .trim();
                if (alertText) lines.push(alertText);
            }
        }

        if (visibleRaw) {
            const totalHint = serverTotalChars !== undefined && serverTotalChars > visibleRaw.length
                ? `，原件共 ${serverTotalChars} 字符` : '';
            const refHint = typeof resultRef.artifactId === 'string' ? `，完整原件见 ${resultRef.artifactId}` : '';
            const snippet = visible.mcpVisibleTruncated
                ? `${visible.visiblePrefix}\n...（可见正文已裁剪至 ${visible.renderedVisibleChars}/${visibleRaw.length} 字符${totalHint}${refHint}）`
                : serverPreviewTruncated
                    ? `${visibleRaw}\n...（服务端预览已裁剪至 ${visibleRaw.length}${serverTotalChars !== undefined ? `/${serverTotalChars}` : ''} 字符${refHint}）`
                    : visibleRaw;
            lines.push(`#### 可见正文\n${snippet}`);
        } else if (serverPreviewTruncated && typeof resultRef.artifactId === 'string') {
            lines.push(`可见正文未内联展开，完整原件见 \`${resultRef.artifactId}\`。`);
        }

        if (artifacts.length) {
            const artLines = artifacts.slice(0, 8).map(art =>
                `- \`${String(art.artifactId ?? '')}\`${art.mime ? ` (${String(art.mime)})` : ''}${art.absolutePath ? ` · ${String(art.absolutePath)}` : ''}`);
            lines.push(`#### 产物摘要（${artifacts.length} 项）\n${artLines.join('\n')}`);
        }

        if (view === 'tail' && compactedEvents.length && maxEventLines > 0) {
            const shown = compactedEvents.slice(-maxEventLines);
            lines.push(`#### 最近事件（${shown.length} 条，已紧凑合并）\n${shown.map(summarizeTailEventLine).join('\n')}`);
        }

        const refs = [
            typeof data.snapshotCursor === 'string' ? `snapshotCursor=${data.snapshotCursor}` : null,
            typeof data.nextCursor === 'string' ? `nextCursor=${data.nextCursor}` : null,
            typeof resultRef.artifactId === 'string' ? `resultRef=${resultRef.artifactId}` : null,
            typeof failureArtifact.artifactId === 'string' ? `failureArtifact=${failureArtifact.artifactId}` : null,
        ].filter(Boolean);
        if (refs.length) lines.push(refs.join(' · '));
        return lines.join('\n\n');
    };

    const compactRunForStructured = (stripStepSamples: boolean): Record<string, unknown> => {
        const metrics = rec(nestedRun.metrics);
        if (!stripStepSamples || Object.keys(metrics).length === 0 || !Array.isArray(metrics.stepSamples)) {
            return nestedRun;
        }
        const { stepSamples: _samples, ...compactMetrics } = metrics;
        return { ...nestedRun, metrics: compactMetrics };
    };

    const buildStructured = (opts: {
        omitVisibleText: boolean;
        eventsForStruct: AgentEvent[];
        eventsOmitted: number;
        eventsTruncated: boolean;
        stripStepSamples: boolean;
        renderedVisibleChars: number;
        mcpVisibleTruncated: boolean;
    }) => {
        const { presentation: _ignoredPresentation, ...restResult } = result;
        const { visibleText: _vt, events: _ev, run: _run, partial: _partial, resultPreviewTruncated: _rpt, ...restData } = data;
        const effectiveResultPreviewTruncated = serverPreviewTruncated || opts.mcpVisibleTruncated
            ? true
            : (typeof data.resultPreviewTruncated === 'boolean' ? data.resultPreviewTruncated : undefined);
        const mcpPreviewTruncated = opts.mcpVisibleTruncated || opts.eventsTruncated;
        const effectivePartial = Boolean(data.partial) || mcpPreviewTruncated;
        const omitInStructured = opts.omitVisibleText && visibleRaw.length > 0;
        return {
            ...restResult,
            data: {
                ...restData,
                partial: effectivePartial,
                ...(effectiveResultPreviewTruncated !== undefined ? { resultPreviewTruncated: effectiveResultPreviewTruncated } : {}),
                mcpPreviewTruncated,
                run: compactRunForStructured(opts.stripStepSamples),
                events: opts.eventsForStruct,
                ...(opts.eventsOmitted > 0 ? { eventsOmitted: opts.eventsOmitted } : {}),
                ...(omitInStructured
                    ? {
                        visibleTextInContent: true,
                        visibleTextChars: visibleRaw.length,
                        visibleTextRenderedChars: opts.renderedVisibleChars,
                    }
                    : {
                        visibleText: visibleRaw,
                        ...(visibleRaw.length > 0 ? { visibleTextRenderedChars: opts.renderedVisibleChars } : {}),
                    }),
            },
        };
    };

    const computeEventTruncation = (maxEventLines: number, structEvents: number) => {
        const eventsForStruct = view === 'tail' && structEvents > 0 ? compactedEvents.slice(-structEvents) : [];
        const shownEvents = view === 'tail' && maxEventLines > 0 ? compactedEvents.slice(-maxEventLines) : [];
        const eventsOmitted = view === 'tail' ? Math.max(0, rawCoveredCount - coveredEventCount(eventsForStruct)) : 0;
        const textEventsOmitted = view === 'tail' ? Math.max(0, rawCoveredCount - coveredEventCount(shownEvents)) : 0;
        const eventsTruncated = view === 'tail' && (
            eventsOmitted > 0
            || textEventsOmitted > 0
            || compactedShrunkContent
            || (rawEvents.length > 0 && eventsForStruct.length === 0)
        );
        return { eventsForStruct, eventsOmitted, eventsTruncated };
    };

    const attempts: Array<{ maxVisible: number; maxEventLines: number; omitVisibleText: boolean; structEvents: number; stripSamples: boolean }> = [
        { maxVisible: Math.max(3200, visibleRaw.length), maxEventLines: 10, omitVisibleText: false, structEvents: 10, stripSamples: false },
        { maxVisible: 3200, maxEventLines: 10, omitVisibleText: true, structEvents: 10, stripSamples: true },
        { maxVisible: 2400, maxEventLines: 8, omitVisibleText: true, structEvents: 6, stripSamples: true },
        { maxVisible: 1600, maxEventLines: 5, omitVisibleText: true, structEvents: 3, stripSamples: true },
        { maxVisible: 900, maxEventLines: 3, omitVisibleText: true, structEvents: 1, stripSamples: true },
    ];

    for (const plan of attempts) {
        const visible = sliceVisible(plan.maxVisible);
        const ev = computeEventTruncation(plan.maxEventLines, plan.structEvents);
        const text = buildText(visible, plan.maxEventLines, ev.eventsTruncated);
        const structuredContent = buildStructured({
            omitVisibleText: plan.omitVisibleText,
            eventsForStruct: ev.eventsForStruct,
            eventsOmitted: ev.eventsOmitted,
            eventsTruncated: ev.eventsTruncated,
            stripStepSamples: plan.stripSamples,
            renderedVisibleChars: visible.renderedVisibleChars,
            mcpVisibleTruncated: visible.mcpVisibleTruncated,
        });
        const envelope = { content: [{ type: 'text' as const, text }], structuredContent, isError: false };
        if (fitsCompactMcpEnvelope(envelope)) return envelope;
    }

    const fallbackVisible = sliceVisible(600);
    const fallbackEv = computeEventTruncation(2, 0);
    const fallbackText = buildText(fallbackVisible, 2, fallbackEv.eventsTruncated);
    const fallbackStructured = buildStructured({
        omitVisibleText: true,
        eventsForStruct: fallbackEv.eventsForStruct,
        eventsOmitted: fallbackEv.eventsOmitted,
        eventsTruncated: fallbackEv.eventsTruncated,
        stripStepSamples: true,
        renderedVisibleChars: fallbackVisible.renderedVisibleChars,
        mcpVisibleTruncated: fallbackVisible.mcpVisibleTruncated,
    });
    const fallback = { content: [{ type: 'text' as const, text: fallbackText }], structuredContent: fallbackStructured, isError: false };
    return fitsCompactMcpEnvelope(fallback)
        ? fallback : minimalObserveEnvelope(result, data, nestedRun, visibleRaw.length, rawCoveredCount);
}

function presentExportResult(result: RpcResult, data: Record<string, unknown>) {
    const format = data.format === 'jsonl' ? 'jsonl' : 'markdown';
    const bodyText = format === 'jsonl'
        ? (typeof data.jsonl === 'string' ? data.jsonl : '')
        : (typeof data.markdown === 'string' ? data.markdown : '');
    const truncatedIds = Array.isArray(data.truncatedContentIds) ? data.truncatedContentIds.map(String) : [];
    const metaParts = [
        `format=${format}`,
        typeof data.conversationId === 'string' ? `conversationId=${data.conversationId}` : null,
        data.historyEpoch !== undefined ? `historyEpoch=${String(data.historyEpoch)}` : null,
        data.appendSeq !== undefined ? `appendSeq=${String(data.appendSeq)}` : null,
        data.viewRevision !== undefined ? `viewRevision=${String(data.viewRevision)}` : null,
        `hasMore=${Boolean(data.hasMore)}`,
        typeof data.nextCursor === 'string' && data.nextCursor ? `nextCursor=${data.nextCursor}` : null,
        `partial=${Boolean(data.partial)}`,
        truncatedIds.length ? `truncatedContentIds=${truncatedIds.join(',')}` : null,
    ].filter(Boolean);
    const footer = `导出元信息：${metaParts.join(' · ')}`;
    const text = format === 'jsonl'
        ? bodyText
        : (bodyText ? `${bodyText}\n\n---\n${footer}` : footer);

    const { presentation: _ignoredPresentation, ...restResult } = result;
    const { markdown: _md, jsonl: _jl, ...restData } = data;
    const structuredContent = {
        ...restResult,
        data: {
            ...restData,
            ...(format === 'jsonl'
                ? { jsonlInContent: true, jsonlChars: bodyText.length }
                : { markdownInContent: true, markdownChars: bodyText.length }),
        },
    };
    return { content: [{ type: 'text' as const, text }], structuredContent, isError: false };
}

export function presentAgentResult(result: RpcResult, context?: PresentAgentResultContext) {
    const data = result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : undefined;
    const nestedRun = data?.run && typeof data.run === 'object' && !Array.isArray(data.run) ? data.run as Record<string, unknown> : undefined;

    if (result.ok && data) {
        const isExport = context?.action === 'conversations.export'
            || (data.source === 'original_history' && (data.format === 'markdown' || data.format === 'jsonl') && typeof data.conversationId === 'string');
        if (isExport) return presentExportResult(result, data);

        const isCompactObserve = (context?.action === 'runs.observe' || data.source === 'runtime_event_log')
            && nestedRun !== undefined
            && (data.view === 'summary' || data.view === 'tail');
        if (isCompactObserve) return presentCompactObserveResult(result, data, nestedRun);
    }

    const stopReason = typeof data?.stopReason === 'string' && data.stopReason ? data.stopReason
        : typeof nestedRun?.stopReason === 'string' && nestedRun.stopReason ? nestedRun.stopReason : undefined;
    const useMarkdownPresentation = !result.ok || (Boolean(result.presentation?.text) && isAlertState(data, nestedRun));
    const presentation = useMarkdownPresentation
        ? (result.presentation?.text ?? (!result.ok ? `### 调用未完成\n\n${result.error?.message ?? '请查看原始错误。'}` : undefined))
        : undefined;
    const fields = { queryOk: result.ok, ...(data?.state !== undefined ? { executionState: data.state } : {}),
        ...(data?.resultStatus !== undefined ? { resultStatus: data.resultStatus } : {}),
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(data?.runId !== undefined ? { runId: data.runId } : {}),
        ...(!result.ok && result.error ? { error: result.error } : {}) };
    const text = presentation ? `${presentation}\n\n\`\`\`json\n${JSON.stringify(fields)}\n\`\`\`` : JSON.stringify(result);
    return { content: [{ type: 'text' as const, text }], structuredContent: { ...result }, isError: !result.ok };
}

export function registerAgent(server: McpServer): void {
    const description = '外部API模型会话入口，与人工sandbox_agent CLI共用独立Agent Server。'
        + '用户指定或任务确需外部模型时使用；普通辅助继续使用宿主原生子代理和工具。callerHost/callerConversationId显式标识外部主调用方，params.conversationId标识Agent会话。'
        + 'action为正式RPC方法，params按该方法schema填写，server.info返回实际已安装能力与异步终态事件配置，server.describeMethod可查任意方法嵌套字段与开箱示例（含profiles.put/models.declare等，usage.more返回如profiles.put#update等补充分页方法名）。创建须选temporary/ttl/archive，ttl须给时长。'
        + '开箱默认与最佳实践：1) 压缩模型不手配时服务端也会自动降思考档防慢烧；如需独立更快/更省的压缩模型或单对话压缩窗口，可在conversations.create/update的options中设compressionModelSelection与contextPolicy.localContextWindowTokens，并用conversations.context查看生效参数与调优提示；'
        + '2) 服务端已配event-hooks.json时，MCP发起的runs.start/runs.startInteractive默认自动发射6态终态/等待事件sandbox.run.<state>（succeeded/failed/cancelled/paused/outcome_unknown/waiting），无需每次手开；关闭传onTerminalEvent:{enabled:false}，定向分组传onTerminalEvent:{enabled:true,topic:"sandbox.run.<自定义>"}；订阅communication_events(provider="local_event",source={topic_pattern:"sandbox.run.*"})时匹配条件直接写顶层callerHost与callerConversationId（切勿加payload.前缀）；'
        + '3) 查结果或进度首选runs.observe（MCP入口省略view时默认走view="tail"防超10KiB落盘，显式传view="full"保留完整回放；view="summary"或"tail"自动合并碎progress并含run.metrics与run.compaction），查近期对话首选conversations.export(format="markdown",lastRounds=5)（默认omit省略思考、fold首尾折叠工具输出，需看思考传thoughtMode="fold"或"full"）；conversations.create支持顶层title或options.title，conversations.update自动保留options.parameters/contextPolicy同级字段，执行期目录过期且开启discovery时自动按需单飞刷新。'
        + '调用models.get可查看模型完整能力、上下文窗口与maxOutputTokens上限（生图模型含imageGeneration多参考图上限、分辨率与宽高比；目录过期时models.get/list附catalogGuidance提示按原profileId走models.refresh）；'
        + 'OpenAI官方direct openai_responses配置下白名单内gpt-image-2.6-sunburst/flare直接走Images API（免另配profile、文本窗口或maxOutputTokens，入口用runs.startInteractive且免传budget，正式runs.start只接受有界金额不直接塞costMode）：直生图将模型放options.modelId、设options.toolsEnabled:false、官方snake_case参数放options.parameters（如background:"transparent"/output_format:"png"/quality:"high"|"xhigh"|"max"/size:"1024x1024"/n:1，显式支持xhigh/max不默认提高，亦支持complexity/moderation及webp/jpeg的output_compression），本轮无附图走generations、明确附带图片走edits（最多16张参考图且守附件限额，不自动带回历史图），输出原图查artifact（SVG暂拒、GIF需预览权限）；文字主模型（须有完整上下文/工具声明）默认不开生图，需单次生图时仅当次显式传options.imageGeneration（如{model:"gpt-image-2.6-flare",action:"generate",background:"transparent",output_format:"png"}，且须当次同传options.toolsEnabled:true与options.tools:[]，图片费独立待核）。'
        + '传递多张本地参考图先调conversations.references.prepare(kind="file",source=本地路径)，再放进runs.start/startInteractive的input.references数组。'
        + 'Agent Server已运行时，server.info/server.describeMethod/server.tools.list/profiles.list|get|validate/models.list|get/budgets.listLimits|get/conversations.list等11项纯本地无副作用只读元信息查询由Rust原生直连（免启Node冷工，不受黄灯256MB冷桥排队阻塞），红灯低内存保护、服务未启动或非白名单/写/重调用仍走原有256MB冷桥接纳闸。'
        + '普通资料按当前账号权限读取，写入限批准根，危险动作交主调用方批准。内部子任务默认关闭，明确启用后最多一层，规则、模型、权限及预算由主调用方指定；内部模型禁止调用模型类MCP工具。'
        + '写命令保留稳定clientCommandId；临时新建省略时由共同客户端取得服务端命令号，显式旧号沿原号查询。控制租约由共同客户端取得，接管须显式takeover。'
        + '费用默认hard；只有新累计额度definition.amountMode=estimated与根budget.costMode=estimated同时显式时才按估计运行，单次实际费用可超过估计。estimated累计额度的未知费用保留原预留并阻止同额度新增预留和派发。'
        + '模型请求断线后，核心按条件查单或在预算内有限重连。仍未知时先查原回执、执行及预算，不重复提交工具动作。runs.cancel的acknowledgeUnknown=true仅在所属资源确认释放后结束本地等待，waitEnded=true时原结果和费用未知继续保留。'
        + '命令、规则选择、保存与恢复示例见包内src/agent-cli/README.md。';
    const handler = trackColdWorkerCall(async (params: unknown) => {
        touchActivity();
        const rawObj = rec(params);
        const action = typeof rawObj.action === 'string' ? rawObj.action : undefined;
        const callParams = rawObj.params && typeof rawObj.params === 'object' && !Array.isArray(rawObj.params)
            ? rawObj.params as Record<string, unknown> : undefined;
        const result = await handleAgentCall(params);
        return presentAgentResult(result, { action, params: callParams });
    });
    const compatible = server as unknown as {
        registerTool?: (name: string, config: { description: string; inputSchema: typeof AgentParamsSchema;
            annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean } }, callback: typeof handler) => unknown;
        tool?: (name: string, description: string, shape: typeof AgentParamsSchema.shape, callback: typeof handler) => unknown;
    };
    if (compatible.registerTool) compatible.registerTool('sandbox_agent', { description, inputSchema: AgentParamsSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } }, handler);
    else if (compatible.tool) compatible.tool('sandbox_agent', description, AgentParamsSchema.shape, handler);
    else throw new Error('MCP server lacks tool registration support');
}
