import { createHash } from 'node:crypto';
import { AgentFault } from './protocol.js';
import type { RpcResult } from './protocol.js';
import { canonicalJsonByteChunks } from './media/payload-codec.js';
import type { RawProviderResponse, RawProviderResponseRef } from './providers/types.js';
import type { PersistedProviderAttempt } from './storage/provider-journal.js';
import type { ArtifactChunk } from './storage/port.js';

export type ColdRawObjectReader = (
    rawRef: RawProviderResponseRef,
) => Promise<string | Partial<RawProviderResponse> | Record<string, unknown> | undefined>;

export interface ReadAttemptArtifactAsyncOptions {
    conversationId: string;
    attemptId: string;
    offset: number;
    maxBytes: number;
    readRawObject?: ColdRawObjectReader;
    coldRawBody?: string;
}

function object(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isRawRef(value: unknown): value is RawProviderResponseRef {
    const rec = object(value);
    return typeof rec.artifactId === 'string' && rec.artifactId.length > 0
        && typeof rec.objectHash === 'string' && rec.objectHash.length > 0;
}

function hydrateRawPayload(
    raw: Record<string, unknown>,
    coldValue: string | Partial<RawProviderResponse> | Record<string, unknown> | undefined,
): Record<string, unknown> {
    if (coldValue === undefined) return raw;
    if (typeof coldValue === 'string') {
        try {
            const parsed = JSON.parse(coldValue) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const parsedObj = parsed as Record<string, unknown>;
                if (typeof parsedObj.body === 'string' && (parsedObj.httpStatus !== undefined || parsedObj.headers !== undefined)) {
                    return {
                        ...raw,
                        ...(parsedObj.headers !== undefined && raw.headers === undefined ? { headers: parsedObj.headers } : {}),
                        body: parsedObj.body,
                        ...(parsedObj.json !== undefined && raw.json === undefined ? { json: parsedObj.json } : {}),
                    };
                }
            }
        } catch {
            // Cold payload is plain body text rather than wrapped envelope
        }
        return { ...raw, body: coldValue };
    }
    const coldObj = object(coldValue);
    return {
        ...raw,
        ...(coldObj.headers !== undefined && raw.headers === undefined ? { headers: coldObj.headers } : {}),
        ...(typeof coldObj.body === 'string' ? { body: coldObj.body } : {}),
        ...(coldObj.json !== undefined && raw.json === undefined ? { json: coldObj.json } : {}),
    };
}

function sliceAttemptArtifact(
    record: PersistedProviderAttempt,
    input: { conversationId: string; attemptId: string; offset: number; maxBytes: number },
    original: unknown,
): ArtifactChunk {
    const value = { source: 'provider_attempt_journal', conversationId: input.conversationId,
        runId: record.attempt.snapshot.runId, attemptId: input.attemptId, original };
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (const chunk of canonicalJsonByteChunks(value, { maxBytes: 64 * 1024 * 1024 })) {
        hash.update(chunk);
        const start = Math.max(0, input.offset - totalBytes);
        const end = Math.min(chunk.length, input.offset + input.maxBytes - totalBytes);
        if (end > start) chunks.push(chunk.subarray(start, end));
        totalBytes += chunk.length;
    }
    if (input.offset > totalBytes) throw new AgentFault('INVALID_PARAMS', '原件读取offset超过完整大小', { totalBytes });
    const end = Math.min(totalBytes, input.offset + input.maxBytes);
    return { artifactId: `attempt:${input.attemptId}`, mime: 'application/json', offset: input.offset, totalBytes,
        sha256: hash.digest('hex'), dataBase64: Buffer.concat(chunks).toString('base64'),
        nextOffset: end < totalBytes ? end : null, complete: end === totalBytes };
}

export function failureArtifactReference(conversationId: string, attemptId: string) {
    return { method: 'conversations.readArtifact', conversationId, artifactId: `attempt:${attemptId}`,
        source: 'provider_attempt_journal', availability: 'lookup_required' };
}

export function readAttemptArtifact(record: PersistedProviderAttempt | undefined, input: {
    conversationId: string; attemptId: string; offset: number; maxBytes: number;
}): ArtifactChunk {
    if (!record || record.attempt.attemptId !== input.attemptId || record.attempt.snapshot.conversationId !== input.conversationId) {
        throw new AgentFault('NOT_FOUND', '找不到该会话内的原供应商尝试');
    }
    const original = record.failure ?? record.response?.raw;
    if (!original) throw new AgentFault('NOT_FOUND', '原尝试尚无可读取的失败或响应原件');
    return sliceAttemptArtifact(record, input, original);
}

export async function readAttemptArtifactAsync(
    record: PersistedProviderAttempt | undefined,
    input: ReadAttemptArtifactAsyncOptions,
): Promise<ArtifactChunk> {
    if (!record || record.attempt.attemptId !== input.attemptId || record.attempt.snapshot.conversationId !== input.conversationId) {
        throw new AgentFault('NOT_FOUND', '找不到该会话内的原供应商尝试');
    }
    const rawOriginal = record.failure ?? record.response?.raw;
    if (!rawOriginal) throw new AgentFault('NOT_FOUND', '原尝试尚无可读取的失败或响应原件');

    let resolved: unknown = rawOriginal;
    const loadCold = async (rawObj: Record<string, unknown>): Promise<Record<string, unknown>> => {
        if (typeof rawObj.body === 'string' || !isRawRef(rawObj.rawRef)) return rawObj;
        if (typeof input.coldRawBody === 'string') return hydrateRawPayload(rawObj, input.coldRawBody);
        if (!input.readRawObject) return rawObj;
        try {
            const loaded = await input.readRawObject(rawObj.rawRef);
            return hydrateRawPayload(rawObj, loaded);
        } catch {
            return rawObj;
        }
    };

    if (record.failure) {
        const failureObj = object(record.failure);
        const failureRaw = object(failureObj.rawResponse);
        if (Object.keys(failureRaw).length > 0 && typeof failureRaw.body !== 'string' && isRawRef(failureRaw.rawRef)) {
            resolved = { ...failureObj, rawResponse: await loadCold(failureRaw) };
        }
    } else if (record.response?.raw) {
        const responseRaw = object(record.response.raw);
        if (typeof responseRaw.body !== 'string' && isRawRef(responseRaw.rawRef)) {
            resolved = await loadCold(responseRaw);
        }
    }

    return sliceAttemptArtifact(record, input, resolved);
}

export function formatDurationMetric(ms: unknown): string {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '未知';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds.toFixed(2).replace(/\.?0+$/, '')}s`;
    const mins = Math.floor(seconds / 60);
    const rem = seconds - mins * 60;
    return `${mins}m${rem.toFixed(1).replace(/\.?0+$/, '')}s`;
}

export function formatTpsMetric(tps: unknown): string {
    if (typeof tps !== 'number' || !Number.isFinite(tps) || tps < 0) return '未知';
    return `${tps.toFixed(1)} tok/s`;
}

export function formatRateMetric(rate: unknown): string {
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) return '未知';
    return `${(rate * 100).toFixed(1)}%`;
}

function finiteNonNegInt(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

const COMPACTION_STATE_LABELS: Record<string, string> = {
    pending: '等待中',
    snapshotting: '正在准备对话内容',
    generating: '分块压缩中',
    publishing: '正在应用摘要',
    discarded: '摘要未采用',
    unknown: '压缩结果待核实',
    running: '压缩进行中',
    summarizing: '正在摘要分块',
    draining: '正在收尾',
    ready: '摘要已就绪，等待应用',
    published: '已发布',
    completed: '已完成',
    cancelled: '已取消',
    failed: '失败',
};

const COMPACTION_REASON_LABELS: Record<string, string> = {
    background: '后台自动整理',
    hard: '触及硬阈值整理',
    manual: '手动整理',
    fold: '摘要合并整理',
};

export function formatRunCompactionLines(compaction: unknown): string[] {
    const rec = object(compaction);
    if (typeof rec.candidateId !== 'string' || !rec.candidateId) return [];
    const state = rec.stopNewChunks === true && (rec.state === 'generating' || rec.state === 'snapshotting')
        ? '正在收尾' : typeof rec.state === 'string' ? (COMPACTION_STATE_LABELS[rec.state] ?? rec.state) : '状态未知';
    const reason = typeof rec.reason === 'string' ? (COMPACTION_REASON_LABELS[rec.reason] ?? rec.reason) : '上下文整理';
    const completed = finiteNonNegInt(rec.completedChunks);
    const inFlightNum = finiteNonNegInt(rec.inFlight);
    const inFlightText = inFlightNum !== null
        ? `进行中 ${inFlightNum} 块`
        : rec.inFlight === true
            ? '进行中 1 块'
            : null;
    const progressParts = [
        completed !== null ? `已完成 ${completed} 块` : null,
        inFlightText,
        rec.stopNewChunks === true ? '不再开始新分块' : null,
    ].filter(Boolean);
    return [
        `压缩进度：${state}（${reason}）${progressParts.length ? ` · ${progressParts.join(' / ')}` : ''} · 候选 \`${rec.candidateId}\``,
    ];
}

export function formatRunMetricsLines(metrics: unknown, options: { compact?: boolean } = {}): string[] {
    const rec = object(metrics);
    if (Object.keys(rec).length === 0) return [];
    const hasCoreField = ['modelCalls', 'toolCalls', 'wallMs', 'ttftFirstEventMs', 'ttftFirstVisibleContentMs',
        'outputTps', 'cacheReadRate', 'inputTokens', 'outputTokens', 'effectiveOutputTokens', 'preparingMs', 'streamingMs', 'toolMs', 'compactionWallMs']
        .some(key => Object.hasOwn(rec, key));
    if (!hasCoreField) return [];

    const modelCalls = finiteNonNegInt(rec.modelCalls);
    const toolCalls = finiteNonNegInt(rec.toolCalls);
    const ttftEvent = formatDurationMetric(rec.ttftFirstEventMs);
    const ttftVisible = formatDurationMetric(rec.ttftFirstVisibleContentMs);
    const tps = formatTpsMetric(rec.outputTps);
    const knownSteps = finiteNonNegInt(rec.cacheReadKnownSteps);
    const totalSteps = finiteNonNegInt(rec.cacheReadTotalSteps);
    const cacheRate = rec.cacheReadRate !== null && rec.cacheReadRate !== undefined
        ? formatRateMetric(rec.cacheReadRate)
        : (rec.cacheReadKnownRate !== null && rec.cacheReadKnownRate !== undefined && knownSteps !== null && totalSteps !== null && knownSteps > 0 && totalSteps > 0)
            ? `${formatRateMetric(rec.cacheReadKnownRate)}（仅已知 ${knownSteps}/${totalSteps}）`
            : formatRateMetric(rec.cacheReadRate);

    const wall = formatDurationMetric(rec.wallMs);
    const preparing = formatDurationMetric(rec.preparingMs);
    const streaming = formatDurationMetric(rec.streamingMs);
    const tool = formatDurationMetric(rec.toolMs);
    const compactionWall = formatDurationMetric(rec.compactionWallMs);
    const retryBackoff = finiteNonNegInt(rec.retryBackoffMs);

    if (options.compact) {
        const parts = [
            modelCalls !== null ? `模型 ${modelCalls}次` : null,
            toolCalls !== null && toolCalls > 0 ? `工具 ${toolCalls}次` : null,
            `首事件 ${ttftEvent}`,
            `首可见 ${ttftVisible}`,
            `吞吐 ${tps}`,
            `缓存命中率 ${cacheRate}`,
            `总耗时 ${wall}`,
        ].filter(Boolean);
        return [`执行统计：${parts.join(' · ')}`];
    }

    const lines: string[] = [];
    const callParts = [
        modelCalls !== null ? `模型调用 ${modelCalls} 次` : null,
        toolCalls !== null ? `工具调用 ${toolCalls} 次` : null,
        `首事件 ${ttftEvent}`,
        `首可见正文 ${ttftVisible}`,
        `有效吞吐 ${tps}`,
    ].filter(Boolean);
    lines.push(`执行统计：${callParts.join(' · ')}`);

    const timingParts = [
        `准备 ${preparing}`,
        `流式 ${streaming}`,
        `工具 ${tool}`,
        `压缩 ${compactionWall}`,
        retryBackoff !== null && retryBackoff > 0 ? `重试等待 ${formatDurationMetric(retryBackoff)}` : null,
    ].filter(Boolean);
    lines.push(`耗时分布：总计 ${wall}（${timingParts.join(' · ')}）`);

    const inputTokens = finiteNonNegInt(rec.inputTokens);
    const outputTokens = finiteNonNegInt(rec.outputTokens);
    const effectiveOutput = finiteNonNegInt(rec.effectiveOutputTokens);
    const thoughtTokens = finiteNonNegInt(rec.thoughtTokens);
    const cacheRead = finiteNonNegInt(rec.cacheReadTokens);
    const cacheWrite = finiteNonNegInt(rec.cacheWriteTokens);
    const compactionCount = finiteNonNegInt(rec.compactionCount);

    const tokenParts = [
        inputTokens !== null ? `输入 ${inputTokens}` : null,
        outputTokens !== null
            ? `输出 ${outputTokens}${effectiveOutput !== null || thoughtTokens !== null
                ? `（${[effectiveOutput !== null ? `有效 ${effectiveOutput}` : null, thoughtTokens !== null && thoughtTokens > 0 ? `思考 ${thoughtTokens}` : null].filter(Boolean).join('，')}）`
                : ''}`
            : effectiveOutput !== null ? `有效输出 ${effectiveOutput}` : null,
        cacheRead !== null ? `缓存读取 ${cacheRead}（命中率 ${cacheRate}）` : `缓存命中率 ${cacheRate}`,
        cacheWrite !== null && cacheWrite > 0 ? `缓存写入 ${cacheWrite}` : null,
        compactionCount !== null && compactionCount > 0 ? `触发压缩 ${compactionCount} 次` : null,
    ].filter(Boolean);
    if (tokenParts.length) lines.push(`Token 与缓存：${tokenParts.join(' · ')}`);
    return lines;
}

const MODEL_SOURCE_LABELS: Record<string, string> = {
    conversation: '当前会话独立指定',
    global: '全局配置指定',
    current: '沿用当前聊天模型（默认自动降思考档防慢烧）',
};

export function formatContextConfigurationLines(configuration: unknown): string[] {
    const cfg = object(configuration);
    if (Object.keys(cfg).length === 0) return [];
    const lines: string[] = [];
    const modelId = typeof cfg.modelId === 'string' && cfg.modelId ? cfg.modelId : undefined;
    const modelSource = typeof cfg.modelSource === 'string' ? (MODEL_SOURCE_LABELS[cfg.modelSource] ?? cfg.modelSource) : undefined;
    if (modelId || modelSource) {
        lines.push(`整理模型：${modelId ?? '未指定'}${modelSource ? ` · 来源：${modelSource}` : ''}`);
    }
    const effort = typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort
        ? cfg.reasoningEffort
        : cfg.reasoningEffort === null ? '已关闭/未设独立高思考档' : '默认';
    const maxOut = finiteNonNegInt(cfg.maxOutputTokens);
    const limits = object(cfg.limits);
    const policy = object(cfg.policy);
    const ctxWin = finiteNonNegInt(limits.contextWindow);
    const localWin = finiteNonNegInt(policy.localContextWindowTokens);
    const paramParts = [
        `思考档位：${effort}`,
        maxOut !== null ? `整理输出上限：${maxOut} tokens` : null,
        ctxWin !== null ? `有效上下文窗口：${ctxWin} tokens` : null,
        localWin !== null ? `单对话窗口覆盖：${localWin} tokens` : null,
    ].filter(Boolean);
    if (paramParts.length) lines.push(`整理参数：${paramParts.join(' · ')}`);
    if (typeof cfg.adjustmentHint === 'string' && cfg.adjustmentHint.trim()) {
        lines.push(`调优提示：${cfg.adjustmentHint.trim()}`);
    }
    return lines;
}

const RUN_STATE_HEADINGS: Record<string, string> = {
    accepted: '执行已受理',
    queued: '执行排队中',
    running: '执行进行中',
    waiting: '执行等待批准/答复',
    stopping: '执行正在停止',
    paused: '执行已暂停',
    recovering: '执行恢复核对中',
    succeeded: '执行已完成',
    cancelled: '执行已取消',
};

function nextStepHintForFailure(code: string | undefined, state: string, acceptance: string | undefined): string | null {
    if (state === 'outcome_unknown' || acceptance === 'unknown') {
        return '下一步建议：请先调用 `runs.observe(view="summary")` 或 `budgets.get` 核对原请求实际结果与费用，切勿直接换号重发。';
    }
    if (code === 'CONTEXT_CONFIG_INVALID') {
        return '下一步建议：请用 `conversations.context` 查看生效窗口与压缩配置，并通过 `conversations.update` 调整 `options.contextPolicy.localContextWindowTokens` 或 `options.compressionModelSelection`。';
    }
    if (code === 'E_QUOTA' || code === 'E_RATE_LIMIT' || code === 'E_PROVIDER_TEMPORARY') {
        return '下一步建议：稍后重试，或调用 `conversations.update` 切换其他可用服务商/模型后再发起新任务（原对话上下文完整保留）。';
    }
    if (code === 'E_GLOBAL_BUDGET_EXCEEDED' || code === 'E_GLOBAL_BUDGET_HALTED') {
        return '下一步建议：先调 `budgets.listLimits` 查看已用与冻结余额；如需解除旧限额绑定，可在服务商配置中清空 `quotaLimitId` 或配置新限额。';
    }
    return null;
}

export function readableRunResult(result: RpcResult): RpcResult {
    if (!result.ok || !result.data || typeof result.data !== 'object') return result;
    const run = result.data as Record<string, unknown>;
    const original = run.failure as { error?: { code?: string; message?: string }; acceptance?: string; attemptId?: string } | null | undefined;
    const metricsLines = formatRunMetricsLines(run.metrics);
    const compactionLines = formatRunCompactionLines(run.compaction);
    const extraLines = [...compactionLines, ...metricsLines];

    if (!original && run.resultStatus !== 'unknown' && run.state === 'paused' && run.stopReason === 'PROVIDER_TRUNCATED') {
        const budget = run.budget && typeof run.budget === 'object' && !Array.isArray(run.budget)
            ? run.budget as Record<string, unknown> : undefined;
        const maxOutputTokens = typeof budget?.maxOutputTokens === 'number' && Number.isSafeInteger(budget.maxOutputTokens) && budget.maxOutputTokens > 0
            ? budget.maxOutputTokens : undefined;
        const resultContentId = typeof run.resultContentId === 'string' && run.resultContentId ? run.resultContentId : undefined;
        const lastCommand = run.lastCommand && typeof run.lastCommand === 'object' && !Array.isArray(run.lastCommand)
            ? run.lastCommand as Record<string, unknown> : undefined;
        const hasLastCommand = Boolean(lastCommand && Object.keys(lastCommand).length > 0);
        const hasRecordedTools = typeof run.recordedToolCount === 'number' && run.recordedToolCount > 0;
        const lines = [
            '### 模型达到输出上限（已暂停）',
            `${maxOutputTokens !== undefined ? `当前输出上限为 ${maxOutputTokens} tokens，` : ''}原输入与上下文已保留。`,
        ];
        if (hasLastCommand || hasRecordedTools) {
            const exitDetail = hasLastCommand && lastCommand!.exitCode !== null && lastCommand!.exitCode !== undefined
                ? `（退出码 ${String(lastCommand!.exitCode)}）`
                : !hasLastCommand && hasRecordedTools
                    ? `（已记录 ${run.recordedToolCount} 次工具结果）`
                    : '';
            lines.push(`注意：此前的命令或工具调用已经执行${exitDetail}，请先核对记录，不要重复执行。`);
        }
        lines.push(
            '如需提高输出上限，请调用 `conversations.update` 传入 `{ conversationId, expectedRevision, clientCommandId, options: { parameters: { ...原有parameters, maxOutputTokens: <目标值> } } }`（具体数值请不超过 `models.get` 公布的该模型 `maxOutputTokens` 上限，例如支持 128K+ 的长思考模型可设为 `131072`；注意 `options` 为浅合并，修改 `parameters` 时须保留 `reasoningEffort` 等已有参数）。',
            '新上限对下一条新任务 `runs.startInteractive` 生效；`runs.resume` 仍沿用原冻结上限。另 `runs.start` 仅接受绑定 `quotaLimitId` 的有界预算，不接受 `costMode=metered`。',
        );
        if (resultContentId) {
            lines.push(`已生成的截断前内容原件为 \`${resultContentId}\`，可通过 \`runs.observe(view="summary")\` 或 \`conversations.readArtifact\` 读取。`);
        }
        if (extraLines.length) lines.push(...extraLines);
        return { ...result, presentation: { format: 'markdown', text: lines.join('\n\n') } };
    }

    if (!original && !['failed', 'outcome_unknown'].includes(String(run.state)) && run.resultStatus !== 'unknown') {
        if (!extraLines.length) return result;
        const heading = RUN_STATE_HEADINGS[String(run.state)] ?? `执行状态：${String(run.state ?? '未知')}`;
        const lines = [`### ${heading}`, ...extraLines];
        return { ...result, presentation: { format: 'markdown', text: lines.join('\n\n') } };
    }

    const state = run.resultStatus === 'unknown' || run.state === 'outcome_unknown' ? '原执行结果待核实'
        : run.state === 'failed' ? '原执行失败' : `原执行状态：${String(run.state)}`;
    const acceptance = original?.acceptance === 'not_sent' ? '本次停止处的下一条模型请求未发送；此前请求、已写文件和费用记录仍保留。' : original?.acceptance === 'rejected'
        ? '供应商已拒绝原请求。' : original?.acceptance === 'accepted' ? '供应商已受理原请求。' : '原请求的受理情况继续按原回执核对。';
    const reference = typeof original?.attemptId === 'string' && typeof run.conversationId === 'string'
        ? failureArtifactReference(run.conversationId, original.attemptId) : null;
    const hint = nextStepHintForFailure(original?.error?.code, String(run.state), original?.acceptance);
    const sections = [
        `### ${state}`,
        original?.error?.message ?? String(run.stopReason ?? '请查看原执行状态。'),
        acceptance,
        ...(hint ? [hint] : []),
        ...extraLines,
        ...(reference ? [`原件：\`${reference.artifactId}\`，可通过 conversations.readArtifact 分片读取。`] : []),
    ];
    return {
        ...result,
        data: { ...run, ...(reference ? { failureArtifact: reference } : {}) },
        presentation: { format: 'markdown', text: sections.join('\n\n') },
    };
}
