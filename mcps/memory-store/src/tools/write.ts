import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { writeTool } from "./tool-definitions.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import path from "path";
import { touchActivity, appendTiming } from "../lifecycle.js";
import { trackManagedWorkerWork } from "../managed-worker-activity.js";
import {
    ensureWorkspace,
    generateMemoryId,
    buildMemoryFile,
    writeMemoryFile,
    mutateWorkspaceIndex,
    syncGlobalIndexForWorkspace,
    countLines,
    readConfig,
    type MemoryFrontmatter,
} from "../store.js";
import { type MemoryIndexEntry } from "../cache.js";
import { checkDuplicates } from "../search.js";
import {
    captureAutoSummaryFileSnapshot,
    type AutoSummarySnapshot,
} from "../auto-summary-snapshot.js";
import { resolveModelOnlyChainSplit, type Chain } from "../chain.js";
import { formatToolError } from "../error-format.js";
import { modelChainInputSchema } from "./schema-utils.js";

/**
 * memory_write — 写入新记忆
 * 自动检测相似记忆并提醒（不阻止写入）
 * v1.5: 写入后异步调用 Flash 生成 autoSummary
 */
export function registerWrite(server: McpServer): void {
    server.tool(writeTool.name, writeTool.description, writeTool.inputSchema, createWriteToolHandler());
}

export function createWriteToolHandler(): ToolCallback<typeof writeTool.inputSchema> {
    return (
        async ({ title, content, searchSummary, tags, workspace, category, conversationId, pinned, chain, modelChain }) => {
            touchActivity();
            const startTime = Date.now();

            try {
                // 内容大小检查
                const config = readConfig();
                const contentSize = Buffer.byteLength(content, "utf-8");
                if (contentSize > config.maxEntrySize) {
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `❌ 内容过大: ${(contentSize / 1024).toFixed(1)} KB（上限 ${(config.maxEntrySize / 1024).toFixed(1)} KB）\n请精简内容后重试。`,
                        }],
                    }, startTime);
                }

                // 确定目标工作区
                const wsPath = workspace || "general";
                let hash: string;

                if (wsPath === "general") {
                    hash = "general";
                } else {
                    const ws = ensureWorkspace(wsPath);
                    hash = ws.hash;
                }

                // 生成 ID
                const id = generateMemoryId(title);

                // 构建 frontmatter（searchSummary 默认空字符串）
                const now = new Date().toISOString();
                const actualSearchSummary = searchSummary || "";
                const frontmatter: MemoryFrontmatter = {
                    id,
                    title,
                    tags,
                    category: category || "general",
                    created: now,
                    updated: now,
                    workspace: wsPath,
                    conversationId,
                    searchSummary: actualSearchSummary,
                    pinned,
                };

                // 构建并写入文件
                const fileContent = buildMemoryFile(frontmatter, content);
                writeMemoryFile(hash, id, fileContent);
                const autoSummarySnapshot = captureAutoSummaryFileSnapshot(fileContent, title, tags)!;

                // 更新索引（串行化读改写，防并发丢条目）
                const indexEntry: MemoryIndexEntry = {
                    id,
                    title,
                    searchSummary: actualSearchSummary,
                    tags,
                    category: category || "general",
                    createdAt: now,
                    updatedAt: now,
                    lastAccessed: now,
                    sizeBytes: Buffer.byteLength(fileContent, "utf-8"),
                    lineCount: countLines(fileContent),
                    conversationId,
                    pinned,
                };
                let existingEntries: MemoryIndexEntry[] = [];
                await mutateWorkspaceIndex(hash, (wsIndex) => {
                    wsIndex.entries.push(indexEntry);
                    existingEntries = wsIndex.entries.filter(e => e.id !== id); // 去重检测基线
                });

                // 同步全局索引（在 per-hash 锁外、用独立全局锁串行化，避免锁嵌套死锁）
                await syncGlobalIndexForWorkspace(hash);

                // 去重检测
                let dedupWarning = "";
                const duplicates = checkDuplicates(existingEntries, title, actualSearchSummary, 0.2, hash);
                if (duplicates.length > 0) {
                    dedupWarning = "\n\n⚠️ 发现相似记忆：\n" +
                        duplicates.slice(0, 3).map(d =>
                            `- [${d.entry.id}] "${d.entry.title}" (相似度: ${d.score.toFixed(2)})\n  如需合并请用 memory_update(id="${d.entry.id}", append="...")`
                        ).join("\n");
                }

                const wsName = wsPath === "general" ? "通用记忆" : `${path.basename(wsPath)} (${hash})`;
                const pinnedMark = pinned ? " 📌" : "";
                const searchSummaryNote = actualSearchSummary ? "" : "\n🤖 autoSummary 正在后台生成...";

                // v1.5: 异步生成 autoSummary（不阻塞返回）
                void trackManagedWorkerWork("pendingAutoSummaries", () => triggerAutoSummary(
                    hash, id, autoSummarySnapshot, resolveModelOnlyChainSplit({ chain, modelChain }).modelChain,
                )).catch(() => {});

                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: `✅ 记忆已保存${pinnedMark}\nID: ${id}\n标题: ${title}\n工作区: ${wsName}\n大小: ${(contentSize / 1024).toFixed(1)} KB | ${indexEntry.lineCount} 行${searchSummaryNote}${dedupWarning}`,
                    }],
                }, startTime);
            } catch (error) {
                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: formatToolError("memory_write", error, { workspace, category }),
                    }],
                }, startTime);
            }
        }
    );
}

/**
 * 异步触发 autoSummary 生成（写入后台火并忘）
 * 成功后更新记忆文件和索引
 */
async function triggerAutoSummary(
    hash: string,
    memoryId: string,
    snapshot: AutoSummarySnapshot,
    chain: Chain
): Promise<void> {
    try {
        const { generateAutoSummaryResult, writeAutoSummaryIfUnchanged } = await import("../auto-summary.js");
        const generated = await generateAutoSummaryResult(snapshot.title, snapshot.tags, snapshot.body, chain);
        const summary = generated.summary;

        const result = await writeAutoSummaryIfUnchanged({
            hash,
            memoryId,
            summary: summary ?? undefined,
            expectedFingerprint: snapshot.fingerprint,
            fallbackTitle: snapshot.title,
            fallbackTags: snapshot.tags,
            expectedSummary: snapshot.expectedSummary,
            expectedSourceFingerprint: snapshot.sourceFingerprint,
            provenance: generated.provenance,
        });
        if (!summary) {
            console.error(`[memory-store] autoSummary 生成失败状态已记录: ${memoryId} (${result}; provider=${generated.provenance.provider || "unknown"}; model=${generated.provenance.model || "unknown"})`);
            return;
        }
        if (result === "written" && summary) {
            console.error(`[memory-store] ✅ autoSummary 已生成: ${memoryId} (${summary.length}字)`);
            return;
        }

        if (result !== "existing") {
            console.error(`[memory-store] autoSummary 已跳过: ${memoryId} (${result})`);
        }
    } catch (err) {
        console.error(`[memory-store] autoSummary 生成失败: ${err instanceof Error ? err.message : String(err)}`);
    }
}

