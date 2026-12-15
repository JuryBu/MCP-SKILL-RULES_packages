import { formatLocalTimestamp } from '../agent-client/results.js';
import type { AgentError } from '../agent-server/protocol.js';
import type { CommandExecution } from './commands.js';
import { terminalSafeText } from './renderer.js';
import { usageOverviewLines, type UsageOverview } from './usage-view.js';

function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function nonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatIsoTime(value: unknown): string | undefined {
    const raw = nonEmptyString(value);
    if (!raw) return undefined;
    const formatted = formatLocalTimestamp(raw);
    return formatted.startsWith('未提供') ? terminalSafeText(raw) : terminalSafeText(formatted);
}

export function formatServerInfoLines(source: unknown): string[] | undefined {
    const data = asRecord(source);
    if (!Object.keys(data).length) return undefined;
    const serverVersion = nonEmptyString(data.serverVersion);
    const protocolVersion = positiveInt(data.protocolVersion);
    const accepting = typeof data.accepting === 'boolean' ? data.accepting : undefined;
    const headerParts = [
        serverVersion ? `Agent Server v${terminalSafeText(serverVersion)}` : 'Agent Server',
        protocolVersion !== undefined ? `协议 v${protocolVersion}` : undefined,
        accepting !== undefined ? (accepting ? '接收请求中' : '停止接收新请求') : undefined,
    ].filter(Boolean);
    const lines: string[] = [headerParts.join(' · ')];

    const instanceId = nonEmptyString(data.serverInstanceId);
    const pid = positiveInt(data.pid);
    const startedAt = formatIsoTime(data.startedAt ?? data.processStartedAt);
    const identityParts = [
        instanceId ? `实例 ${terminalSafeText(instanceId)}` : undefined,
        pid !== undefined ? `PID ${pid}` : undefined,
        startedAt ? `启动时间 ${startedAt}` : undefined,
    ].filter(Boolean);
    if (identityParts.length) lines.push(`实例信息：${identityParts.join(' · ')}`);

    const runCountFields: Array<[string, string]> = [
        ['activeRunCount', '活跃'],
        ['pendingApprovalCount', '待批准'],
        ['unknownRunCount', '结果待核实'],
        ['pausedRunCount', '已暂停'],
        ['trackedRunCount', '跟踪总计'],
    ];
    const runCountParts: string[] = [];
    for (const [key, label] of runCountFields) {
        const count = nonNegativeInt(data[key]);
        if (count !== undefined) runCountParts.push(`${label} ${count}`);
    }
    if (runCountParts.length) lines.push(`运行统计：${runCountParts.join(' · ')}`);

    const capabilities = asRecord(data.capabilities);
    const capParts: string[] = [];
    if (typeof capabilities.executor === 'boolean') {
        const activation = nonEmptyString(capabilities.executorActivation);
        capParts.push(`执行器 ${capabilities.executor ? '已启用' : activation === 'on_profile_run' ? '按配置按需启用' : '未启用'}`);
    }
    if (typeof capabilities.automaticModelExecution === 'boolean') {
        capParts.push(`自动模型执行 ${capabilities.automaticModelExecution ? '支持' : '未启用'}`);
    }
    if (typeof capabilities.terminalEventNotify === 'boolean') {
        capParts.push(`终态事件通知 ${capabilities.terminalEventNotify ? '支持' : '未启用'}`);
    }
    if (Array.isArray(data.methods)) capParts.push(`已注册方法 ${data.methods.length} 个`);
    if (capParts.length) lines.push(`核心能力：${capParts.join(' · ')}`);

    const controlLeaseMs = positiveInt(data.controlLeaseMs);
    if (controlLeaseMs !== undefined) {
        lines.push(`控制租约时长：${Math.max(1, Math.round(controlLeaseMs / 1000))} 秒`);
    }

    const quickStart = nonEmptyString(asRecord(data.quickStartHints).quickStart);
    if (quickStart) lines.push(`使用指引：${terminalSafeText(quickStart)}`);

    return lines;
}

export function formatUsageOverviewLines(source: unknown): string[] | undefined {
    const data = asRecord(source);
    if (!data.account || typeof data.account !== 'object' || Array.isArray(data.account)) return undefined;
    if (!data.conversation || typeof data.conversation !== 'object' || Array.isArray(data.conversation)) return undefined;
    if (!data.providerUsage || typeof data.providerUsage !== 'object' || Array.isArray(data.providerUsage)) return undefined;
    return usageOverviewLines(data as unknown as UsageOverview, '', { details: true }).map(terminalSafeText);
}

function resolveHolderLabel(details: Record<string, unknown>): string | undefined {
    const holderObj = asRecord(details.holder ?? details.owner ?? details.currentHolder);
    const clientId = nonEmptyString(
        details.holderClientId
        ?? details.ownerClientId
        ?? details.currentClientId
        ?? details.holdingClientId
        ?? holderObj.clientId
        ?? (typeof details.holder === 'string' ? details.holder : undefined)
        ?? (typeof details.owner === 'string' ? details.owner : undefined)
        ?? details.clientId,
    );
    const callerHost = nonEmptyString(details.holderCallerHost ?? details.ownerCallerHost ?? holderObj.callerHost ?? details.callerHost);
    const principalId = nonEmptyString(details.holderPrincipalId ?? details.ownerPrincipalId ?? holderObj.principalId);
    if (clientId && callerHost) return `客户端 ${terminalSafeText(clientId)}（宿主 ${terminalSafeText(callerHost)}）`;
    if (clientId) return `客户端 ${terminalSafeText(clientId)}`;
    if (callerHost && principalId) return `主体 ${terminalSafeText(principalId)}（宿主 ${terminalSafeText(callerHost)}）`;
    if (callerHost) return `宿主 ${terminalSafeText(callerHost)}`;
    if (principalId) return `主体 ${terminalSafeText(principalId)}`;
    return undefined;
}

function resolveRemainingSeconds(details: Record<string, unknown>, now = Date.now()): number | undefined {
    const seconds = finiteNumber(details.remainingSeconds ?? details.ttlRemainingSeconds ?? details.expiresInSeconds);
    if (seconds !== undefined) return Math.max(0, Math.ceil(seconds));
    const remainingMs = finiteNumber(details.remainingMs ?? details.ttlRemainingMs ?? details.expiresInMs);
    if (remainingMs !== undefined) return Math.max(0, Math.ceil(remainingMs / 1000));
    const expiresAt = nonEmptyString(details.expiresAt ?? details.leaseExpiresAt);
    if (expiresAt) {
        const parsed = Date.parse(expiresAt);
        if (Number.isFinite(parsed)) return Math.max(0, Math.ceil((parsed - now) / 1000));
    }
    return undefined;
}

export function formatConflictDiagnosticLines(errorSource: AgentError | Record<string, unknown> | undefined, now = Date.now()): string[] {
    const error = asRecord(errorSource);
    const code = nonEmptyString(error.code);
    if (code !== 'CONTROL_CONFLICT' && code !== 'STALE_RUN_EPOCH') return [];
    const details = asRecord(error.details);
    const lines: string[] = [];

    if (code === 'CONTROL_CONFLICT') {
        const holder = resolveHolderLabel(details);
        const epoch = nonNegativeInt(details.controlEpoch ?? details.currentControlEpoch);
        const remainingSeconds = resolveRemainingSeconds(details, now);
        const expiresAt = formatIsoTime(details.expiresAt ?? details.leaseExpiresAt);
        const scope = nonEmptyString(details.scope);
        const conversationId = nonEmptyString(details.conversationId);

        const diagParts = [
            holder ? `当前持有者：${holder}` : undefined,
            epoch !== undefined ? `当前控制代次：${epoch}` : undefined,
            remainingSeconds !== undefined ? `租约约 ${remainingSeconds} 秒后到期` : undefined,
            expiresAt ? `到期时间：${expiresAt}` : undefined,
        ].filter(Boolean);
        if (diagParts.length) lines.push(`冲突诊断：${diagParts.join(' · ')}`);

        const takeoverCmd = conversationId
            ? `sandbox_agent control claim --conversation ${terminalSafeText(conversationId)} --takeover`
            : scope === 'server'
                ? 'sandbox_agent control claim --scope server --takeover'
                : 'sandbox_agent control claim --takeover';
        lines.push(`操作指引：若仅需只读查看请追加 --observe；若确认原持有者已离开，可执行 ${takeoverCmd} 显式接管${remainingSeconds !== undefined && remainingSeconds > 0 ? `，或等待约 ${remainingSeconds} 秒待租约到期后重试` : ''}。`);
        return lines;
    }

    const currentEpoch = nonNegativeInt(details.currentRunEpoch ?? details.actualRunEpoch ?? details.runEpoch);
    const expectedEpoch = nonNegativeInt(details.expectedRunEpoch ?? details.providedRunEpoch ?? details.requestedRunEpoch);
    const runId = nonEmptyString(details.runId);
    const conversationId = nonEmptyString(details.conversationId);
    const state = nonEmptyString(details.currentState ?? details.state);
    const phase = nonEmptyString(details.currentPhase ?? details.phase);

    const diagParts = [
        currentEpoch !== undefined ? `当前执行代次：${currentEpoch}` : undefined,
        expectedEpoch !== undefined ? `请求携带代次：${expectedEpoch}` : undefined,
        state ? `当前状态：${terminalSafeText(state)}${phase ? '/' + terminalSafeText(phase) : ''}` : undefined,
    ].filter(Boolean);
    if (diagParts.length) lines.push(`代次诊断：${diagParts.join(' · ')}`);

    const inspectCmd = runId && conversationId
        ? `sandbox_agent runs get ${terminalSafeText(runId)} --conversation ${terminalSafeText(conversationId)}`
        : runId
            ? `sandbox_agent runs get ${terminalSafeText(runId)} --conversation <conversationId>`
            : 'sandbox_agent runs get <runId> --conversation <conversationId>';
    const retryHint = currentEpoch !== undefined
        ? `核对状态后请携带最新 --run-epoch ${currentEpoch} 重新提交，勿盲目重发写命令。`
        : '核对最新 runEpoch 与状态后再携带新代次重试，勿盲目重发写命令。';
    lines.push(`操作指引：先执行 ${inspectCmd} 查看当前执行状态；${retryHint}`);
    return lines;
}

export function formatCliResultText(execution: CommandExecution): string | undefined {
    if (!execution.result.ok) return undefined;
    if (execution.method === 'server.info' && execution.result.data && typeof execution.result.data === 'object') {
        const data = asRecord(execution.result.data);
        if (!('product' in data && 'modelRequestPerformed' in data)) {
            const lines = formatServerInfoLines(data);
            if (lines?.length) return lines.join('\n');
        }
    }
    if (execution.method === 'usage.overview') {
        const lines = formatUsageOverviewLines(execution.result.data);
        if (lines?.length) return lines.join('\n');
    }
    return undefined;
}
