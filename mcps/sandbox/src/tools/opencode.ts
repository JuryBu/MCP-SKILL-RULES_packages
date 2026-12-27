import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { trackColdWorkerCall } from "../cold-worker-mode.js";
import { buildBusinessToolError, ensureModelVisibleToolResult, touchActivity } from "../lifecycle.js";
import { openCodeDescription, openCodeShape, OpenCodeFault, parseCommand } from "../opencode/contract.js";
import { OpenCodeController, type View } from "../opencode/controller.js";
import { terminal } from "../opencode/receipts.js";

const controller = new OpenCodeController();

function resultView({ task, replayed }: View, responseOffset = 0) {
    const done = terminal(task.state);
    const elapsedMs = Math.max(0, (task.finishedAt ?? Date.now()) - task.createdAt);
    const full = (task.text ?? "")
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
        .replace(/[\uD800-\uDFFF]/gu, "\ufffd");
    const stable = done && task.state !== "unknown";
    if (responseOffset > 0 && (!stable || responseOffset >= full.length || /^[\uDC00-\uDFFF]/u.test(full.slice(responseOffset)))) {
        throw new OpenCodeFault("OPENCODE_OUTPUT_OFFSET", "本次回复还未固定，或续读位置无效。", "先查原 taskId，用上一页的 nextResponseOffset 继续。");
    }
    const answer = full ? full.slice(responseOffset, responseOffset + 6_000).replace(/[\uD800-\uDBFF]$/u, "") : undefined;
    const end = responseOffset + (answer?.length ?? 0);
    const truncated = end < full.length;
    const nextResponseOffset = stable && truncated ? end : null;
    const headline = (task.phase.startsWith("OpenCode ") ? "" : "OpenCode · ") + task.phase + " · " + task.model + " · " + (elapsedMs / 1000).toFixed(1) + " 秒";
    const completedEdits = Number(task.stats.completedEdits);
    const failedEdits = Number(task.stats.failedEdits);
    const failedTools = Number(task.stats.failedTools);
    const count = typeof task.stats.modelSteps === "number"
        ? "模型步骤 " + task.stats.modelSteps + "，工具操作 " + task.stats.toolCalls
            + (failedTools > 0 ? "（失败 " + failedTools + " 次）" : "")
            + (completedEdits > 0 ? "，文件修改成功 " + completedEdits + " 次" : "")
            + (failedEdits > 0 ? "，文件修改失败 " + failedEdits + " 次" : "")
            + "，已生成摘要 " + task.stats.compactionsCompleted
            + (Number(task.stats.compactionsFailed) > 0 ? "，摘要失败 " + task.stats.compactionsFailed : "")
            + (done && task.stats.nativeRetry ? "；OpenCode 曾自动重试" + (task.stats.nativeRetryStatus ? "（HTTP " + task.stats.nativeRetryStatus + "）" : "") : "")
        : "";
    const repeated = Number(task.stats.repeatedReads);
    const reading = repeated >= 3 ? "本轮已有 " + repeated + " 次读取与先前的请求和返回内容相同。"
        + (!done ? "若反复原地查看，可先检查进展再决定是否停止。" : "") : "";
    const changed = !done || !(completedEdits > 0) ? "" : task.state === "succeeded"
        ? "已收到修改回执。此入口不开放命令行，改动未运行验证，请在原项目中实测后再交付。"
        : "已收到 " + completedEdits + " 次文件修改成功回执。请先核对改动，再沿原会话补未完成的部分。";
    const submitted = task.submittedAt !== undefined;
    const accepted = task.acceptedAt !== undefined || task.stats.recoveredByMessage === true;
    const confirmedSession = accepted || task.stats.canContinueSession === true;
    const showSession = confirmedSession || submitted || !stable;
    const sessionLine = confirmedSession ? "\n会话：" + task.sessionId : showSession
        ? "\n待确认的会话编号：" + task.sessionId + "（仅供核对，请先查原任务，不要重发。）" : "";
    const retention = task.stats.inputRetentionUnconfirmed
        ? "首次回复前已压缩，未确认本次提问的原文是否保留。请核对答复和实际产物，遗漏部分可拆短续做。" : "";
    const interrupted = task.stats.discardedPartial
        ? "前一次尝试在回复中途断开，已将那段文字与当前回答分开。" : "";
    const lastReceipt = task.stats.lastReceipt;
    const checked = task.state === "unknown" && lastReceipt
        ? "已查原消息，最后一条记录是" + (lastReceipt === "compaction" ? "整理对话" : lastReceipt === "assistant" ? "模型回复" : "收到提问")
            + "，没有结束回执。这不代表任务仍在运行。" : "";
    const blocked = Number(task.stats.policyBlocks) > 0 ? "有工具调用被会话权限或服务策略拒绝。请核对允许的操作和目录。" : "";
    const missing = stable && completedEdits === 0 && (failedEdits > 0 || task.mode === "workspace" && task.state === "succeeded")
        ? "本轮没有文件修改成功回执。若要求写文件，请先核对实际文件，不要仅凭回复判断。" : "";
    const lines = [headline, count, blocked + missing, changed, interrupted, reading, retention, checked, replayed ? "这是原来的任务，没有重新发送。" : "",
        "任务：" + task.taskId + sessionLine,
        task.fault?.hint ?? (done ? "" : "用相同 ownerId 和 taskId 查询（status）或停止（cancel）。"),
        answer && task.state !== "succeeded" ? "以下是未完成的回复片段：" : "", answer,
        nextResponseOffset === null ? "" : "还有下文。用原 ownerId 和 taskId 查询 status，带 responseOffset=" + nextResponseOffset + "。"];
    const text = lines.filter(Boolean).join("\n");
    const output = {
        taskId: task.taskId, state: task.state, phase: task.phase, requestId: task.requestId, model: task.model,
        ...(showSession ? { sessionId: task.sessionId } : {}), messageId: task.messageId, elapsedMs, stats: { ...task.stats }, done,
        submitted, accepted,
        replayed: Boolean(replayed), response: answer, truncated, responseOffset, nextResponseOffset,
    };
    if (task.fault) return buildBusinessToolError({ ...task.fault, text, extra: output });
    return { content: [{ type: "text" as const, text }], structuredContent: { ok: true, ...output } };
}

export async function handleOpenCodeCall(raw: unknown, signal?: AbortSignal, target = controller) {
    touchActivity();
    try {
        const command = parseCommand(raw);
        return ensureModelVisibleToolResult(resultView(await target.invoke(command, signal), command.responseOffset));
    }
    catch (error) {
        const fault = error instanceof OpenCodeFault ? error : signal?.aborted
            ? new OpenCodeFault("OPENCODE_CANCELLED", "调用已取消。", "用原 ownerId 调 action=status，传原 taskId 或发起时的 requestId。不要用 run 查单。")
            : new OpenCodeFault("OPENCODE_UNAVAILABLE", "无法确定 OpenCode 当前状态。", "请检查安装、工作目录及任务记录，不要重复发送原任务。");
        return ensureModelVisibleToolResult(buildBusinessToolError({ code: fault.code, message: fault.message, hint: fault.hint, retryable: fault.retryable }));
    }
}

export function registerOpenCode(server: McpServer, target = controller): void {
    const handler = trackColdWorkerCall((input: unknown, extra: { signal?: AbortSignal }) => handleOpenCodeCall(input, extra.signal, target));
    server.registerTool("sandbox_opencode", {
        description: openCodeDescription, inputSchema: openCodeShape,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, handler);
}

export function activeOpenCodeTasks(): number { return controller.active; }
export async function cleanupOpenCode(): Promise<void> { await controller.close(); }
