import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { deleteTool } from "./tool-definitions.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { touchActivity, appendTiming } from "../lifecycle.js";
import {
    findMemoryById,
    deleteMemoryFile,
    mutateWorkspaceIndex,
    syncGlobalIndexForWorkspace,
} from "../store.js";
import { formatToolError } from "../error-format.js";

/**
 * memory_delete — 删除记忆
 */
export function registerDelete(server: McpServer): void {
    server.tool(deleteTool.name, deleteTool.description, deleteTool.inputSchema, createDeleteToolHandler());
}

export function createDeleteToolHandler(): ToolCallback<typeof deleteTool.inputSchema> {
    return (
        async ({ id }) => {
            touchActivity();
            const startTime = Date.now();

            try {
                const found = findMemoryById(id);
                if (!found) {
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `❌ 记忆不存在: ${id}`,
                        }],
                    }, startTime);
                }

                const { hash, entry } = found;

                // 删除文件
                deleteMemoryFile(hash, id);

                // 更新索引（串行化读改写）
                await mutateWorkspaceIndex(hash, (wsIndex) => {
                    wsIndex.entries = wsIndex.entries.filter(e => e.id !== id);
                });
                await syncGlobalIndexForWorkspace(hash);

                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: `🗑️ 已删除记忆: [${id}] "${entry.title}"`,
                    }],
                }, startTime);
            } catch (error) {
                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: formatToolError("memory_delete", error, { id }),
                    }],
                }, startTime);
            }
        }
    );
}
