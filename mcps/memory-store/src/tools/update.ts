import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { updateTool } from "./tool-definitions.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { touchActivity, appendTiming } from "../lifecycle.js";
import { trackManagedWorkerWork } from "../managed-worker-activity.js";
import { describeUnavailableMemory } from "../memory-availability.js";
import {
    findMemoryById,
    writeMemoryFile,
    mutateWorkspaceIndex,
    syncGlobalIndexForWorkspace,
    readMemoryFile,
    parseMemoryFile,
    buildMemoryFile,
    countLines,
    readConfig,
    type MemoryFrontmatter,
    withMemoryLock,
} from "../store.js";
import {
    captureAutoSummaryFileSnapshot,
    shouldGenerateAutoSummaryForUpdate,
    type AutoSummarySnapshot,
} from "../auto-summary-snapshot.js";
import { resolveModelOnlyChainSplit, type Chain } from "../chain.js";
import { formatToolError } from "../error-format.js";
import { modelChainInputSchema } from "./schema-utils.js";
import { parseAutoSummaryProvenance, pendingAutoSummaryProvenance } from "../auto-summary-provenance.js";

/**
 * memory_update — 更新/追加记忆
 * 支持 content 替换 / append 追加 / title/searchSummary/tags 更新
 */
export function registerUpdate(server: McpServer): void {
    server.tool(updateTool.name, updateTool.description, updateTool.inputSchema, createUpdateToolHandler());
}

export function createUpdateToolHandler(): ToolCallback<typeof updateTool.inputSchema> {
    return (
        async ({ id, content, append, title, searchSummary, tags, removeTags, category, pinned, chain, modelChain }) => {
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

                return await withMemoryLock(found.hash, id, async () => {
                const currentFound = findMemoryById(id);
                if (!currentFound || currentFound.hash !== found.hash) {
                    return appendTiming({ content: [{ type: "text" as const, text: `❌ 记忆已移动或删除: ${id}` }] }, startTime);
                }
                const { hash, entry } = currentFound;
                const fileContent = readMemoryFile(hash, id);
                if (fileContent === null) {
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: describeUnavailableMemory(hash, id),
                        }],
                    }, startTime);
                }

                // 解析现有文件
                const parsed = parseMemoryFile(fileContent);
                if (!parsed) {
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `❌ 记忆文件格式异常，无法解析: ${id}`,
                        }],
                    }, startTime);
                }

                const fm = parsed.frontmatter;
                let body = parsed.body;
                const now = new Date().toISOString();
                const changes: string[] = [];

                // 检查大小（提前读取配置，避免双重调用 M7）
                const config = readConfig();

                if (content !== undefined) {
                    if (Buffer.byteLength(content, "utf-8") > config.maxEntrySize) {
                        return appendTiming({
                            content: [{
                                type: "text" as const,
                                text: `❌ 内容过大（上限 ${(config.maxEntrySize / 1024).toFixed(1)} KB）`,
                            }],
                        }, startTime);
                    }
                    body = content;
                    changes.push("正文已替换");
                }

                // 追加正文
                if (append !== undefined) {
                    const conversationId = fm.conversationId || "";
                    const appendBlock = `\n\n---\n**追加于 ${new Date().toLocaleString("zh-CN")}**${conversationId ? ` (对话 ${String(conversationId).slice(0, 8)})` : ""}\n\n${append}`;
                    body = body + appendBlock;

                    // 检查追加后大小（复用已读取的 config）
                    if (Buffer.byteLength(body, "utf-8") > config.maxEntrySize) {
                        return appendTiming({
                            content: [{
                                type: "text" as const,
                                text: `❌ 追加后内容过大（上限 ${(config.maxEntrySize / 1024).toFixed(1)} KB）`,
                            }],
                        }, startTime);
                    }
                    changes.push("已追加内容");
                }

                // 更新 frontmatter 字段
                if (title !== undefined) {
                    fm.title = title;
                    changes.push(`标题更新为: ${title}`);
                }
                if (searchSummary !== undefined) {
                    fm.searchSummary = searchSummary;
                    changes.push("搜索摘要已更新");
                }
                if (tags && tags.length > 0) {
                    const existingTags = Array.isArray(fm.tags) ? fm.tags as string[] : [];
                    const mergedTags = [...new Set([...existingTags, ...tags])];
                    fm.tags = mergedTags;
                    changes.push(`标签新增: [${tags.join(", ")}]`);
                }
                if (removeTags && removeTags.length > 0) {
                    const existingTags = Array.isArray(fm.tags) ? fm.tags as string[] : [];
                    fm.tags = existingTags.filter(t => !removeTags.includes(t));
                    changes.push(`标签移除: [${removeTags.join(", ")}]`);
                }
                if (category !== undefined) {
                    fm.category = category;
                    changes.push(`分类更新为: ${category}`);
                }
                if (pinned !== undefined) {
                    fm.pinned = pinned;
                    changes.push(pinned ? "📌 已置顶" : "已取消置顶");
                }

                fm.updated = now;

                // 重建文件
                const contentChanged = (content !== undefined) || (append !== undefined);
                const existingAutoSummary = typeof fm.autoSummary === "string" ? fm.autoSummary : undefined;
                const shouldGenerateAutoSummary = shouldGenerateAutoSummaryForUpdate({
                    contentChanged,
                    titleChanged: title !== undefined,
                    tagsChanged: Boolean(tags?.length) || Boolean(removeTags?.length),
                    existingAutoSummary,
                    existingSummaryPending: parseAutoSummaryProvenance(fm.autoSummaryProvenance)?.status === "pending",
                });
                const newFrontmatter: MemoryFrontmatter = {
                    id: String(fm.id || id),
                    title: String(fm.title || entry.title),
                    tags: (Array.isArray(fm.tags) ? fm.tags : entry.tags) as string[],
                    category: String(fm.category || entry.category),
                    created: String(fm.created || entry.createdAt),
                    updated: now,
                    workspace: String(fm.workspace || "general"),
                    conversationId: fm.conversationId ? String(fm.conversationId) : undefined,
                    searchSummary: typeof fm.searchSummary === "string" ? fm.searchSummary : entry.searchSummary,
                    autoSummary: existingAutoSummary,
                    autoSummaryProvenance: shouldGenerateAutoSummary
                        ? pendingAutoSummaryProvenance(fm.autoSummaryProvenance, now)
                        : typeof fm.autoSummaryProvenance === "string" ? fm.autoSummaryProvenance : entry.autoSummaryProvenance,
                    pinned: fm.pinned !== undefined ? Boolean(fm.pinned) : entry.pinned,
                };
                const newContent = buildMemoryFile(newFrontmatter, body);
                const autoSummarySnapshot = shouldGenerateAutoSummary
                    ? captureAutoSummaryFileSnapshot(newContent, newFrontmatter.title, newFrontmatter.tags)
                    : null;
                writeMemoryFile(hash, id, newContent);

                // 更新索引（串行化读改写）
                await mutateWorkspaceIndex(hash, (wsIndex) => {
                    const indexEntry = wsIndex.entries.find(e => e.id === id);
                    if (indexEntry) {
                        if (title !== undefined) indexEntry.title = title;
                        if (searchSummary !== undefined) indexEntry.searchSummary = searchSummary;
                        if (tags !== undefined) indexEntry.tags = [...new Set([...indexEntry.tags, ...tags])];
                        if (removeTags !== undefined) indexEntry.tags = indexEntry.tags.filter(t => !removeTags.includes(t));
                        if (category !== undefined) indexEntry.category = category;
                        if (pinned !== undefined) indexEntry.pinned = pinned;
                        indexEntry.updatedAt = now;
                        indexEntry.lastAccessed = now;
                        indexEntry.sizeBytes = Buffer.byteLength(newContent, "utf-8");
                        indexEntry.lineCount = countLines(newContent);
                        indexEntry.autoSummary = newFrontmatter.autoSummary;
                        indexEntry.autoSummaryProvenance = newFrontmatter.autoSummaryProvenance;
                    }
                });
                await syncGlobalIndexForWorkspace(hash);

                // v1.19: 摘要输入变化，或当前仍缺摘要时重新生成，避免旧请求 stale 后无人补跑。
                if (shouldGenerateAutoSummary) {
                    changes.push("🤖 autoSummary 正在后台重新生成...");
                    void trackManagedWorkerWork("pendingAutoSummaries", () => triggerAutoSummaryUpdate(
                        hash,
                        id,
                        autoSummarySnapshot!,
                        resolveModelOnlyChainSplit({ chain, modelChain }).modelChain,
                    )).catch(() => {});
                }

                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: `✅ 记忆已更新: [${id}] "${newFrontmatter.title}"\n${changes.join("\n")}`,
                    }],
                }, startTime);
                });
            } catch (error) {
                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: formatToolError("memory_update", error, { id, category }),
                    }],
                }, startTime);
            }
        }
    );
}

/**
 * 异步触发 autoSummary 重新生成（update 内容变化后）
 */
async function triggerAutoSummaryUpdate(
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
            console.error(`[memory-store] ✅ autoSummary 已重新生成: ${memoryId} (${summary.length}字)`);
            return;
        }

        if (result !== "existing") {
            console.error(`[memory-store] autoSummary 重新生成已跳过: ${memoryId} (${result})`);
        }
    } catch (err) {
        console.error(`[memory-store] autoSummary 重新生成失败: ${err instanceof Error ? err.message : String(err)}`);
    }
}
