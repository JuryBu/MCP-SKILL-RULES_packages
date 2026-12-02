import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { backgroundTaskStatusTool, backgroundTaskCancelTool } from "./tool-definitions.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
    cancelBackgroundTask,
    formatBackgroundTask,
    getRecordSchedulerProjectionHint,
    waitForBackgroundTask,
} from "../background-tasks.js";
import { touchActivity } from "../lifecycle.js";
import { isTerminalTaskState } from "../record-scheduler-contracts.js";
import { recordMutationReadinessBarrier, waitForRecordMutationReadiness } from "../record-startup-barrier.js";

function textResponse(text: string) {
    return {
        content: [{ type: "text" as const, text }],
    };
}

function schedulerProjectionRepairRequired(task: { id: string; kind: string }): string {
    return `⚠️ Record scheduler ${task.kind} ${task.id} 的持久 projection 仍存在，但权威 scheduler ledger 不可读取；拒绝回退 generic status/cancel，需按 RepairRequired 处理`;
}



export async function handleBackgroundTaskStatus(
    taskId: string,
    waitSeconds?: number,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
    touchActivity({ skipRecordAutoCheck: true });
    const { getRecordSchedulerRuntime, formatRecordSchedulerTaskStatus } = await import("../record-scheduler-runtime.js");
    const runtime = getRecordSchedulerRuntime();
    const schedulerStatus = runtime.status(taskId);
    if (schedulerStatus) {
        const settled = await runtime.waitForTerminal(taskId, waitSeconds || 0);
        const persistedTask = await waitForBackgroundTask(taskId, settled && isTerminalTaskState(settled.state) ? 1 : 0);
        return textResponse(formatRecordSchedulerTaskStatus(settled, persistedTask?.error));
    }
    const projectionHint = getRecordSchedulerProjectionHint(taskId);
    if (projectionHint) {
        return textResponse(schedulerProjectionRepairRequired(projectionHint));
    }
    const immediate = await waitForBackgroundTask(taskId, 0);
    const task = waitSeconds ? await waitForBackgroundTask(taskId, waitSeconds) : immediate;
    return textResponse(formatBackgroundTask(task));
}

export async function handleBackgroundTaskCancel(
    taskId: string,
    reason?: string,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
    touchActivity({ skipRecordAutoCheck: true });
    if (recordMutationReadinessBarrier.snapshot().state === "recovering"
        && (taskId.startsWith("record-scheduler-") || taskId.startsWith("record-update-") || taskId.startsWith("record-batch-update-"))) {
        await waitForRecordMutationReadiness();
    }
    const { getRecordSchedulerRuntime, formatRecordSchedulerCancel } = await import("../record-scheduler-runtime.js");
    const scheduler = await getRecordSchedulerRuntime().cancel(taskId);
    if (scheduler) return textResponse(formatRecordSchedulerCancel(scheduler));
    const projectionHint = getRecordSchedulerProjectionHint(taskId);
    if (projectionHint) {
        return textResponse(schedulerProjectionRepairRequired(projectionHint));
    }
    const task = cancelBackgroundTask(taskId, reason || "用户取消");
    return textResponse(formatBackgroundTask(task));
}

export function registerBackgroundTask(server: McpServer): void {
    server.tool(backgroundTaskStatusTool.name, backgroundTaskStatusTool.description, backgroundTaskStatusTool.inputSchema, createBackgroundTaskStatusToolHandler());
    server.tool(backgroundTaskCancelTool.name, backgroundTaskCancelTool.description, backgroundTaskCancelTool.inputSchema, createBackgroundTaskCancelToolHandler());
}

export function createBackgroundTaskStatusToolHandler(): ToolCallback<typeof backgroundTaskStatusTool.inputSchema> {
    return async ({ taskId, waitSeconds }) => handleBackgroundTaskStatus(taskId, waitSeconds);
}

export function createBackgroundTaskCancelToolHandler(): ToolCallback<typeof backgroundTaskCancelTool.inputSchema> {
    return async ({ taskId, reason }) => handleBackgroundTaskCancel(taskId, reason);
}
