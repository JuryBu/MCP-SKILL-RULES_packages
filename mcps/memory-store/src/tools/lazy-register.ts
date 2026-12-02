import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import {
    writeTool,
    queryTool,
    readTool,
    updateTool,
    deleteTool,
    batchTool,
    statsTool,
    conversationTool,
    goldenExtractTool,
    recordTool,
    stageGuardTool,
    backgroundTaskStatusTool,
    backgroundTaskCancelTool,
} from "./tool-definitions.js";

type ToolDefinition<Schema extends ZodRawShapeCompat> = {
    name: string;
    description: string;
    inputSchema: Schema;
};

export function registerLazyTool<Schema extends ZodRawShapeCompat>(
    server: McpServer,
    tool: ToolDefinition<Schema>,
    load: () => Promise<ToolCallback<Schema>>,
): void {
    let loading: Promise<ToolCallback<Schema>> | undefined;
    const invoke = async (...args: Parameters<ToolCallback<Schema>>) => {
        const handler = await (loading ??= load().catch(error => {
            loading = undefined;
            throw error;
        }));
        return Reflect.apply(handler, undefined, args);
    };
    server.tool(tool.name, tool.description, tool.inputSchema, invoke as ToolCallback<Schema>);
}

export function registerMemoryTools(server: McpServer): void {
    registerLazyTool(server, writeTool, () => import("./write.js").then(module => module.createWriteToolHandler()));
    registerLazyTool(server, queryTool, () => import("./query.js").then(module => module.createQueryToolHandler()));
    registerLazyTool(server, readTool, () => import("./read.js").then(module => module.createReadToolHandler()));
    registerLazyTool(server, updateTool, () => import("./update.js").then(module => module.createUpdateToolHandler()));
    registerLazyTool(server, deleteTool, () => import("./delete.js").then(module => module.createDeleteToolHandler()));
    registerLazyTool(server, batchTool, () => import("./batch.js").then(module => module.createBatchToolHandler()));
    registerLazyTool(server, statsTool, () => import("./stats.js").then(module => module.createStatsToolHandler()));
    registerLazyTool(server, conversationTool, () => import("./conversation.js").then(module => module.createConversationToolHandler()));
    registerLazyTool(server, goldenExtractTool, () => import("./golden-extract.js").then(module => module.createGoldenExtractToolHandler()));
    registerLazyTool(server, recordTool, () => import("./record.js").then(module => module.createRecordToolHandler()));
    registerLazyTool(server, stageGuardTool, () => import("./stage-guard.js").then(module => module.createStageGuardToolHandler()));
    registerLazyTool(server, backgroundTaskStatusTool, () => import("./background-task.js").then(module => module.createBackgroundTaskStatusToolHandler()));
    registerLazyTool(server, backgroundTaskCancelTool, () => import("./background-task.js").then(module => module.createBackgroundTaskCancelToolHandler()));
}
