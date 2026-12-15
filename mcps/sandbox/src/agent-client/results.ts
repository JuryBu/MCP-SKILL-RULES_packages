import { AgentFault, type RpcResult } from '../agent-server/protocol.js';
import { renderHistoryExport } from '../agent-server/rpc-history-export.js';
import { formatContextConfigurationLines, formatRunCompactionLines, formatRunMetricsLines } from '../agent-server/rpc-failure-artifact.js';
import type { HistoryPage } from '../agent-server/storage/port.js';
import { readCatalogVersion } from '../agent-server/models/catalog-state.js';

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function safeText(value: unknown): string {
    return String(value ?? '').replace(/\x1b[\]P_^][\s\S]*?(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

export function formatLocalTimestamp(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) return '未提供';
    if (value.endsWith('（本机时间）')) return safeText(value);
    const instant = Date.parse(value);
    if (!Number.isFinite(instant)) return '未提供，原时间格式无效';
    return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
        minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(instant)) + '（本机时间）';
}

export function getCatalogVersion(source: unknown): string | null | undefined {
    const root = record(source), data = record(root.data);
    const versions = [root, data, record(root.catalog), record(data.catalog)].map(value => value.catalogVersion)
        .filter((value): value is string | null => value === null || typeof value === 'string');
    if (new Set(versions).size > 1) throw new AgentFault('PROTOCOL_MISMATCH', '模型目录返回了不同版本，请重新读取原目录后操作');
    return readCatalogVersion(root) ?? readCatalogVersion(data) ?? (versions.includes(null) ? null : undefined);
}

export function resultReferenceLines(source: unknown): string[] {
    const labels: Record<string, string> = { code: '原错误码', sourceCode: '原传输码', stopReason: '停止原因', conversationId: '对话', runId: '执行', runEpoch: '执行代次',
        attemptId: '请求尝试', actionId: '动作', clientCommandId: '原命令', targetClientCommandId: '目标命令', recoveryMethod: '恢复查询', requestId: '原请求', receiptId: '回执',
        quotaLimitId: '总限额ID', profileId: '配置ID',
        artifactId: '原件', responseArtifactId: '供应商原件', resultContentId: '结果原件', rawResponseArtifactId: '响应原件',
        rawResponseRef: '响应原件', rawBodyRef: '供应商原件', eventCursor: '事件游标', nextCursor: '下一页游标', snapshotCursor: '快照游标',
        textThroughCursor: '正文水位', operationPhase: '阶段', attempt: '本次连接尝试', maxAttempts: '最多连接尝试', elapsedMs: '已等待毫秒', retryAfterMs: '建议等待毫秒' };
    const numeric = new Set(['runEpoch', 'attempt', 'maxAttempts', 'elapsedMs', 'retryAfterMs']);
    const nested = ['data', 'run', 'failure', 'error', 'details', 'result', 'response', 'raw', 'recoveryParams', 'artifact', 'artifacts', 'rawResponse', 'rawResponseRef', 'rawBodyRef', 'rawRef', 'responseRef', 'artifactRefs', 'rawError', 'resultRef', 'failureArtifact'];
    const lines = new Set<string>();
    const pending: { value: unknown; depth: number }[] = [{ value: source, depth: 0 }];
    const seen = new Set<object>();
    while (pending.length) {
        const item = pending.shift()!;
        if (!item.value || typeof item.value !== 'object' || seen.has(item.value)) continue;
        seen.add(item.value);
        if (Array.isArray(item.value)) {
            if (item.depth < 5) for (const value of item.value.slice(0, 32)) pending.push({ value, depth: item.depth + 1 });
            continue;
        }
        const value = record(item.value);
        for (const [key, label] of Object.entries(labels)) if (typeof value[key] === 'string' && value[key] !== '' || numeric.has(key) && Number.isSafeInteger(value[key])) {
            lines.add(`${label}：${safeText(value[key])}`);
        }
        if (value.partial === true || value.truncated === true || value.hasMore === true) lines.add('读取范围：部分内容，沿原游标或原件继续读取');
        if (item.depth < 5) for (const key of nested) if (value[key] && typeof value[key] === 'object') pending.push({ value: value[key], depth: item.depth + 1 });
    }
    return [...lines];
}

function formatMicrosAmount(micros: unknown, currency: unknown): string | null {
    if (typeof micros !== 'number' || !Number.isFinite(micros)) return null;
    const unit = typeof currency === 'string' && currency.trim() ? `${currency.trim()} ` : '';
    return `${unit}${(micros / 1_000_000).toFixed(4).replace(/\.?0+$/, '')}`;
}

export function errorExplanationLines(source: unknown): string[] {
    const error = record(source), details = record(error.details);
    const message = safeText(error.message || '失败原因尚未提供');
    const lines = [message];
    const code = String(error.code ?? '');
    const codes = `${code} ${details.providerCode ?? ''} ${details.rpcCode ?? ''} ${message}`;
    if (/unsupported.{0,30}(?:country|region)|(?:country|region).{0,30}(?:restrict|not supported)|地区|区域限制/i.test(codes)) {
        lines.push('服务商限制了当前地区或账号，请检查服务商的地区准入与账号条件');
    } else if (['AUTH_FAILED', 'E_CREDENTIALS_INVALID', 'E_AUTHENTICATION_FAILED'].includes(code)) {
        lines.push('请检查当前配置的账号与凭据状态，再沿原请求核对结果');
    } else if (code === 'VERSION_CONFLICT') {
        lines.push('先重新读取当前版本，再确认要应用的修改（新建不存在的文件可省略 expectedVersion，已有文件仍须先读再改）');
    } else if (code === 'E_GLOBAL_BUDGET_EXCEEDED' || code === 'E_GLOBAL_BUDGET_HALTED') {
        const currency = details.currency;
        const summaryParts = [
            typeof details.quotaLimitId === 'string' ? `总限额 ${safeText(details.quotaLimitId)}` : '',
            formatMicrosAmount(details.maxCostMicros, currency) ? `上限 ${formatMicrosAmount(details.maxCostMicros, currency)}` : '',
            formatMicrosAmount(details.spentMicros, currency) ? `已用 ${formatMicrosAmount(details.spentMicros, currency)}` : '',
            formatMicrosAmount(details.heldMicros, currency) ? `冻结 ${formatMicrosAmount(details.heldMicros, currency)}` : '',
        ].filter(Boolean);
        if (summaryParts.length) lines.push(`当前总限额账本：${summaryParts.join(' · ')}`);
        lines.push('说明：该配置关联的本地历史总限额已满或被历史预留占满。可用 budgets.listLimits（CLI：budget limits）查看明细；如需解绑旧限额，可用 profile edit <profileId> --clear-quota-limit（或 /providers 菜单解除绑定），原费用账本会完整保留；或按新 limitId 新建总限额。');
    } else if (['E_PROFILE_EXPIRED', 'E_PROFILE_DISABLED', 'E_PROFILE_COST_LIMIT', 'E_PROFILE_COST_UNRESOLVED'].includes(code)) {
        const maxCumulativeCost = record(details.maxCumulativeCost);
        const spend = record(details.spend);
        const limitMicros = typeof maxCumulativeCost.amountMicros === 'number' ? maxCumulativeCost.amountMicros : details.limitMicros;
        const limitCurrency = typeof maxCumulativeCost.currency === 'string' ? maxCumulativeCost.currency : details.currency;
        const spentMicros = typeof spend.amountMicros === 'number' ? spend.amountMicros : details.spentMicros;
        const spentCurrency = typeof spend.currency === 'string' ? spend.currency : limitCurrency;
        const extra = [
            typeof details.expiresAt === 'string' ? `到期时间 ${formatLocalTimestamp(details.expiresAt)}` : '',
            typeof limitMicros === 'number' ? `停止额 ${formatMicrosAmount(limitMicros, limitCurrency) ?? limitMicros}` : '',
            typeof spentMicros === 'number' ? `已累计 ${formatMicrosAmount(spentMicros, spentCurrency) ?? spentMicros}` : '',
            typeof spend.status === 'string' && spend.status !== 'known' ? `费用核实状态 ${safeText(spend.status)}` : '',
        ].filter(Boolean);
        if (extra.length) lines.push(`配置停发条件详情：${extra.join(' · ')}`);
        lines.push('说明：当前 API 配置的本地停发策略（dispatchPolicy）已触发。请在 /providers 菜单的「停止新请求的条件」或 profiles.put 中调整/清空到期时间与累计费用停止额后再试。');
    } else if (code === 'RECEIPT_UNKNOWN') {
        if (details.inFlight === true) lines.push('当前状态：原写命令仍在服务端处理中，请稍后复查原回执，切勿更换命令ID重发');
        if (typeof details.reason === 'string' && details.reason.trim()) lines.push(`补充原因：${safeText(details.reason)}`);
        const recovery = record(details.recoveryParams);
        if (typeof recovery.targetClientCommandId === 'string' && recovery.targetClientCommandId) {
            lines.push(typeof recovery.conversationId === 'string' && recovery.conversationId
                ? `恢复建议：请携带原 conversationId 与 targetClientCommandId 查询 server.getReceipt，并核对 conversations.get`
                : '恢复建议：请按原 targetClientCommandId 查询 server.getReceipt');
        }
    } else if (code === 'MODEL_RULES_INVALID' || code === 'MODEL_RULES_REQUIRED') {
        if (typeof details.resolvedPath === 'string') lines.push(`解析路径：${safeText(details.resolvedPath)}`);
        if (Array.isArray(details.availableTaskKinds) && details.availableTaskKinds.length) {
            lines.push(`当前已配置可用的 taskKind：${details.availableTaskKinds.map(v => safeText(v)).join('、')}`);
        }
        if (typeof details.hint === 'string' && details.hint.trim()) lines.push(`修复指引：${safeText(details.hint)}`);
    }
    return lines;
}

export function rpcFailureLines(result: RpcResult): string[] {
    if (result.ok) return [];
    const error = record(result.error);
    const explanation = errorExplanationLines(error);
    return [resultPresentationText(result) ?? '请求未完成：' + explanation[0], ...explanation.slice(1),
        error.mayHaveStarted === true ? '受理状态：原操作可能已经开始，按原命令或执行ID查询结果，保留原请求身份'
            : error.mayHaveStarted === false ? '受理状态：本次操作尚未开始' : '受理状态：尚未提供',
        ...resultReferenceLines(result)];
}

export function resultPresentationText(result: RpcResult): string | undefined {
    const presentation = result.presentation;
    return presentation?.format === 'markdown' && typeof presentation.text === 'string' && presentation.text.trim()
        ? safeText(presentation.text) : undefined;
}

export function agentResultMarkdown(method: string, result: RpcResult): string {
    return resultMarkdown(method, result, 0);
}

function providerTruncatedGuidanceLines(target: Record<string, unknown>): string[] {
    const budget = record(target.budget);
    const maxOutputTokens = typeof budget.maxOutputTokens === 'number' && Number.isSafeInteger(budget.maxOutputTokens) && budget.maxOutputTokens > 0
        ? budget.maxOutputTokens : undefined;
    const resultContentId = typeof target.resultContentId === 'string' && target.resultContentId ? safeText(target.resultContentId) : undefined;
    const lastCommand = record(target.lastCommand);
    const hasLastCommand = Object.keys(lastCommand).length > 0;
    const hasRecordedTools = typeof target.recordedToolCount === 'number' && target.recordedToolCount > 0;
    const lines = [
        '### 模型达到输出上限（已暂停）',
        `${maxOutputTokens !== undefined ? `当前输出上限为 ${maxOutputTokens} tokens，` : ''}原输入与上下文已保留。`,
    ];
    if (hasLastCommand || hasRecordedTools) {
        const exitDetail = hasLastCommand && lastCommand.exitCode !== null && lastCommand.exitCode !== undefined
            ? `（退出码 ${safeText(lastCommand.exitCode)}）`
            : !hasLastCommand && hasRecordedTools
                ? `（已记录 ${target.recordedToolCount} 次工具结果）`
                : '';
        lines.push(`注意：此前的命令或工具调用已经执行${exitDetail}，请先核对记录，不要重复执行。`);
    }
    lines.push(
        '如需提高输出上限，请调用 `conversations.update` 传入 `{ conversationId, expectedRevision, clientCommandId, options: { parameters: { ...原有parameters, maxOutputTokens: <目标值> } } }`（实际值请不超过 `models.get` 公布的该模型 `maxOutputTokens` 上限，例如支持 128K+ 的长思考模型可设为 `131072`；注意 `options` 为浅合并，修改 `parameters` 时须保留 `reasoningEffort` 等已有参数）。',
        '新上限对下一条新任务 `runs.startInteractive` 生效；`runs.resume` 仍沿用原冻结上限。另 `runs.start` 仅接受绑定 `quotaLimitId` 的有界预算，不接受 `costMode=metered`。',
    );
    if (resultContentId) {
        lines.push(`已生成的截断前内容原件为 \`${resultContentId}\`，可通过 \`runs.observe(view="summary")\` 或 \`conversations.readArtifact\` 读取。`);
    }
    return lines;
}

function resultMarkdown(method: string, result: RpcResult, depth: number): string {
    if (!result.ok) return rpcFailureLines(result).join('\n\n');
    const data = record(result.data), run = record(data.run ?? data);
    const presentation = resultPresentationText(result);
    if (presentation) {
        const lines = [['runs.get', 'runs.observe'].includes(method) ? '查询已完成' : `请求已完成：${safeText(method)}`, presentation];
        lines.push(...errorExplanationLines(record(run.failure).error).slice(1));
        if (typeof run.state === 'string') lines.push(`目标执行状态：${safeText(run.state)}`);
        if (!presentation.includes('压缩进度：')) lines.push(...formatRunCompactionLines(run.compaction));
        if (!presentation.includes('执行统计：')) lines.push(...formatRunMetricsLines(run.metrics));
        if (run.resultStatus === 'partial' || data.partial === true) lines.push('结果范围：部分内容');
        if (typeof data.visibleText === 'string' && data.visibleText) lines.push(safeText(data.visibleText));
        lines.push(...resultReferenceLines(result));
        return lines.join('\n\n');
    }
    if (method === 'conversations.context') {
        const lines = ['上下文与整理配置已读取'];
        const history = record(data.history);
        if (Number.isSafeInteger(history.historyEpoch) || Number.isSafeInteger(history.appendSeq)) {
            lines.push(`历史水位：代次 ${String(history.historyEpoch ?? '未知')} · 序号 ${String(history.appendSeq ?? '未知')}${Number.isSafeInteger(history.viewRevision) ? ` · 摘要版本 ${String(history.viewRevision)}` : ''}`);
        }
        const estimate = record(data.estimate);
        if (typeof estimate.totalTokens === 'number' && Number.isFinite(estimate.totalTokens)) {
            lines.push(`估算占用：${Math.round(estimate.totalTokens)} tokens（置信度：${safeText(data.estimateConfidence ?? '未知')}）`);
        }
        lines.push(...formatContextConfigurationLines(data.configuration));
        const candidate = record(data.candidate);
        if (typeof candidate.candidateId === 'string' && candidate.candidateId) {
            lines.push(...formatRunCompactionLines({
                candidateId: candidate.candidateId,
                state: candidate.state,
                reason: candidate.reason,
                completedChunks: candidate.completedChunks,
                inFlight: candidate.pendingAttemptId ? 1 : 0,
            }));
        }
        const unavailable = record(data.unavailable);
        if (typeof unavailable.message === 'string' && unavailable.message) {
            lines.push(`说明：${safeText(unavailable.message)}`);
        }
        lines.push(...resultReferenceLines(result));
        return lines.join('\n\n');
    }
    if (method === 'server.readBatch' && Array.isArray(data.results) && depth === 0) {
        const lines = [`批量查询已完成：${data.results.length} 项，每项状态分别保留`];
        for (const entry of data.results.slice(0, 16)) {
            const item = record(entry), value = record(item.result);
            lines.push(`### 项目 ${Number.isSafeInteger(item.index) ? Number(item.index) + 1 : '未知'} · ${safeText(item.method ?? '未提供方法')}`);
            lines.push(typeof value.ok === 'boolean' ? resultMarkdown(String(item.method), value as unknown as RpcResult, depth + 1)
                : '该项目缺少完整结果，保留原返回核对');
        }
        if (data.results.length > 16) lines.push('本次仅展开前16项，完整项目继续按原返回读取');
        return lines.join('\n\n');
    }
    if (method === 'conversations.readHistory' && Array.isArray(data.items) && Number.isSafeInteger(data.historyEpoch)
        && Number.isSafeInteger(data.appendSeq) && Number.isSafeInteger(data.viewRevision)) {
        const page = data as unknown as HistoryPage;
        const first = record(page.items[0]);
        const rendered = renderHistoryExport(page, { conversationId: String(data.conversationId ?? first.conversationId ?? ''),
            snapshotCursor: result.eventCursor ?? '', observedAt: typeof data.observedAt === 'string' ? data.observedAt : '', truncatedContentIds: [], thoughtMode: 'omit' });
        return ['历史读取已完成', rendered.markdown, ...resultReferenceLines(result)].filter(Boolean).join('\n\n');
    }
    if (method === 'server.getReceipt') {
        const lines = [data.found === true ? '原命令回执已查到' : '原命令回执暂未查到'];
        if (data.inFlight === true || data.state === 'executing') lines.push('执行进度：原命令仍在服务端处理中，请稍后按原命令ID复查，切勿换号重发');
        if (data.scopeMismatch === true) {
            const matched = Array.isArray(data.matchedConversationIds) ? data.matchedConversationIds.map(v => safeText(v)).filter(Boolean) : [];
            const inFlightCids = Array.isArray(data.inFlightConversationIds) ? data.inFlightConversationIds.map(v => safeText(v)).filter(Boolean) : [];
            lines.push(`作用域提示：该命令属于会话级回执，查询时需补充 conversationId${matched.length ? `（命中会话：${matched.join('、')}）` : ''}${inFlightCids.length ? `（进行中会话：${inFlightCids.join('、')}）` : ''}`);
        }
        if (typeof data.hint === 'string' && data.hint.trim()) lines.push(`建议：${safeText(data.hint)}`);
        lines.push(...resultReferenceLines(result));
        return lines.join('\n\n');
    }
    const failure = record(run.failure);
    const failedRun = ['failed', 'outcome_unknown', 'cancelled'].includes(String(run.state));
    const truncatedTarget = data.state === 'paused' && data.stopReason === 'PROVIDER_TRUNCATED'
        ? data
        : method === 'runs.observe' && record(data.run).state === 'paused' && record(data.run).stopReason === 'PROVIDER_TRUNCATED'
            ? record(data.run)
            : undefined;
    const lines = [failedRun ? `查询已完成，目标执行状态：${safeText(run.state)}` : `请求已完成：${safeText(method)}`];
    if (Object.keys(failure).length) lines.push(...errorExplanationLines(failure.error));
    if (typeof run.state === 'string' && !failedRun) lines.push(`执行状态：${safeText(run.state)}`);
    if (truncatedTarget) lines.push(...providerTruncatedGuidanceLines(truncatedTarget));
    lines.push(...formatRunCompactionLines(run.compaction));
    lines.push(...formatRunMetricsLines(run.metrics));
    if (typeof data.final === 'boolean') lines.push(data.final ? '执行水位：最终状态' : '执行水位：当前片段');
    if (typeof data.updatedAt === 'string') lines.push(`执行更新时间：${formatLocalTimestamp(data.updatedAt)}`);
    if (typeof data.observedAt === 'string') lines.push(`读取时间：${formatLocalTimestamp(data.observedAt)}`);
    if (typeof data.text === 'string' && data.text) lines.push(safeText(data.text));
    if (typeof data.visibleText === 'string' && data.visibleText) lines.push(safeText(data.visibleText));
    if (typeof data.markdown === 'string' && data.markdown) lines.push(safeText(data.markdown));
    if (typeof data.jsonl === 'string' && data.jsonl) lines.push(safeText(data.jsonl));
    const items = Array.isArray(data.items) ? data.items : Array.isArray(data.entries) ? data.entries : undefined;
    if (items && method !== 'conversations.export') {
        lines.push(`本页 ${items.length} 项`);
        for (const item of items.slice(0, 50).map(record)) {
            const options = record(item.options);
            const title = item.title ?? options.title ?? item.displayName ?? item.label ?? item.modelId ?? item.runId ?? item.conversationId ?? item.artifactId ?? item.toolId;
            const state = item.state;
            if (typeof title === 'string') lines.push(`- ${safeText(title)}${typeof state === 'string' ? ' · ' + safeText(state) : ''}`);
        }
        if (items.length > 50) lines.push('本次仅展开前50项，完整项目继续按原返回读取');
    }
    if (method === 'events.read' && Array.isArray(data.events)) {
        const text = data.events.map(record).filter(event => event.type === 'run.progress')
            .map(event => record(record(event.payload).partial).textDelta).filter((value): value is string => typeof value === 'string').join('');
        if (text) lines.push(safeText(text));
        lines.push(`本页 ${data.events.length} 条事件`);
    }
    if (run.resultStatus === 'partial' || data.partial === true) lines.push('结果范围：部分内容');
    lines.push(...resultReferenceLines(result));
    return lines.join('\n\n');
}
