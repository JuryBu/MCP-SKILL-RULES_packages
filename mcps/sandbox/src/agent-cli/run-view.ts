import { terminalSafeText } from './renderer.js';
import { errorExplanationLines, resultReferenceLines } from '../agent-client/results.js';

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function pausedWithUnknownResult(run: Record<string, unknown>): boolean {
    return run.state === 'paused' && (run.resultStatus === 'unknown' || run.effectState === 'unknown');
}

export function runFailureLines(run: Record<string, unknown>): string[] {
    const failure = record(run.failure);
    const command = record(run.lastCommand);
    const previous = command.actionId ? '之前的命令已经执行' + (typeof command.exitCode === 'number' ? '（退出码 ' + command.exitCode + '）' : '') + '。'
        : Number(run.recordedToolCount) > 0 ? '这轮已有工具返回结果。' : '';
    const inspect = previous ? previous + '用 /status --json 核对记录，别重复执行。' : '';
    if (run.state === 'paused' && run.stopReason === 'PROVIDER_TRUNCATED') {
        return ['模型已达到本次输出上限。', inspect || '原输入已保留。可在 /settings 调高输出上限（对下一条新任务生效；继续原任务仍沿用原冻结上限），或分几步完成。'];
    }
    if (pausedWithUnknownResult(run)) {
        return ['已暂停，刚才的请求可能已经执行。', '用 /queue 核对原请求或仅结束本地等待。前文和费用记录都会保留。',
            ...(inspect ? [inspect] : []), ...resultReferenceLines(run)];
    }
    if (!Object.keys(failure).length && !['failed', 'outcome_unknown'].includes(String(run.state))) {
        return inspect && ['cancelled', 'paused'].includes(String(run.state)) ? [run.state === 'paused' ? '已暂停' : '已取消', inspect] : [];
    }
    const error = record(failure.error);
    const explanation = errorExplanationLines(error);
    const message = terminalSafeText(explanation[0]);
    const acceptance = String(failure.acceptance ?? 'unknown');
    const details = record(error.details);
    const busy = error.code === 'E_PROVIDER_TEMPORARY' && details.httpStatus === 503 && details.nativeCode === 'UNAVAILABLE';
    const quotaLimited = error.code === 'E_QUOTA' && acceptance === 'rejected';
    if ((busy || error.code === 'E_RETRY_DEADLINE' || quotaLimited) && acceptance === 'rejected') {
        const performed = record(details.executionProgress).confirmedToolEffects;
        const next = Array.isArray(performed) && performed.length
            ? '前面已有操作完成。用 /status --json 查看记录，再从未完成的地方继续。'
            : quotaLimited
                ? '刚才的话和前文还在。可等配额恢复后再试，或按 Alt+M 切换其他服务商/模型继续。'
                : '刚才的话和前文还在。稍后再试，或按 Alt+M 换模型继续。';
        if (quotaLimited) {
            const retryAfterMs = typeof details.retryAfterMs === 'number' && Number.isFinite(details.retryAfterMs) && details.retryAfterMs > 0
                ? details.retryAfterMs : undefined;
            const retryHint = retryAfterMs !== undefined
                ? `预计约 ${Math.max(1, Math.ceil(retryAfterMs / 60_000))} 分钟后恢复`
                : '';
            const headline = details.nativeCode === 'GoUsageLimitError'
                ? `OpenCode Go 当前时段配额已用满${retryHint ? '（' + retryHint + '）' : ''}，本次未扣费、未自动重发`
                : message + (retryHint ? `（${retryHint}）` : '');
            return [headline, inspect || next, ...resultReferenceLines(run)];
        }
        return [busy ? 'Gemini 仍然很忙，已停止自动重试' : message, inspect || next, ...resultReferenceLines(run)];
    }
    const transmission = acceptance === 'not_sent' ? '明确未发送到供应商'
        : acceptance === 'rejected' ? '供应商已拒绝本次请求'
        : acceptance === 'accepted' ? '供应商已受理，保留原回执核对结果'
        : '结果待核实，保留原回执';
    return [`执行未完成：${message}`, ...(inspect ? [inspect] : []), ...explanation.slice(1), `请求状态：${transmission}`,
        ...(run.resultStatus === 'partial' ? ['结果范围：部分内容，已接片段保留'] : []),
        ...resultReferenceLines(run), '原输入与已接片段保留，未自动重新发送', '/status --json 查看完整状态'];
}
