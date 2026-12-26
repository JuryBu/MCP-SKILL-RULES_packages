import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { touchActivity, appendTiming, ensureModelVisibleToolResult, buildBusinessToolError } from "../lifecycle.js";
import {
    createSession,
    execInSession,
    getSessionStatus,
    canAccessSession,
    closeSessionForOwner,
    getSessionLimits,
    listSessions,
} from "../session-manager.js";
import { normalizeOwnerId, ownerMismatchText } from "../owner.js";
import { serializeResourceAdmissionError } from "../resource-admission-runtime.js";
import { PROCESS_TREE_MAX_MEMORY_MB } from "../memory-limits.js";

/**
 * sandbox_session 工具 — 持久 REPL 会话
 */

const SessionParamsSchema = z.object({
    action: z.enum(["start", "exec", "status", "close", "list"]).optional()
        .describe("操作：start/exec(默认)/status/close/list"),
    sessionId: z.string().optional()
        .describe("会话ID（exec/status/close时使用）"),
    language: z.enum(["python", "node"]).optional()
        .describe("语言：python(默认)/node（start时使用）"),
    code: z.string().optional()
        .describe("要执行的代码（exec时使用）"),
    cwd: z.string().optional()
        .describe("工作目录（start时使用）"),
    env: z.string().optional()
        .describe("环境（start时使用）"),
    timeout: z.number().int().min(1000).optional()
        .describe("单次执行超时(ms)，默认15000"),
    maxMemoryMB: z.number().int().min(16).max(PROCESS_TREE_MAX_MEMORY_MB).optional()
        .describe(`会话内存上限(MB)，默认256、服务端最高${PROCESS_TREE_MAX_MEMORY_MB}`),
    memoryRequestMB: z.number().int().min(16).max(PROCESS_TREE_MAX_MEMORY_MB).optional()
        .describe("会话启动预计内存(MB)，16～maxMemoryMB；显式24MB按24MB。省略时按硬上限约四分之一推导，下限64但不超过硬上限；仍计入Session局部额度"),
    maxLines: z.number().min(1).optional()
        .describe("兼容的内联行数预算，不再硬限制为200"),
    maxOutput: z.number().min(100).optional()
        .describe("调用方希望的内联字符预算，默认1MiB"),
    deliveryMode: z.enum(["auto", "inline", "file", "manifest"]).optional()
        .describe("交付模式，默认auto"),
    ownerId: z.string().optional()
        .describe("会话归属 ID；未传时优先使用当前 MCP session 身份"),
});

export function registerSession(server: McpServer): void {
    const limits = getSessionLimits();
    server.tool(
        "sandbox_session",
        `管理持久 REPL 会话。变量状态跨调用保持，适合交互式开发和调试。

action:
- start: 创建新会话（返回 sessionId）
- exec: 在会话中执行代码（默认，需要 sessionId + code）
- status: 查看会话状态
- close: 关闭会话
- list: 列出所有活跃会话

默认限制：同一MCP进程内最多${limits.maxSessions}个并发会话、请求量合计${limits.maxTotalMemoryMB}MB、单会话硬上限${limits.defaultMemoryMB}MB、空闲${Math.round(limits.idleTimeoutMs / 60000)}分钟自动关闭，可通过SANDBOX_SESSION_*调整。
这是持久会话局部限制，1.18实时水位模式没有移除它；会话名额/额度耗尽不等于整机内存不足。普通短命令优先sandbox_exec/batch，不必创建持久会话。
新会话仍按实时水位接纳；admission_timeout先看admissionDecision.blockedBy，显式ownerId，不为腾额度关闭他人的会话。`,
        SessionParamsSchema.shape,
        async (params, extra) => {
            const startTime = Date.now();
            touchActivity();

            const parsed = SessionParamsSchema.safeParse(params);
            if (!parsed.success) {
                return {
                    content: [{ type: "text" as const, text: `❌ 参数错误: ${parsed.error.message}` }],
                };
            }

            const { action = "exec", sessionId, language, code, cwd, env, timeout, maxMemoryMB, memoryRequestMB, maxLines, maxOutput, deliveryMode, ownerId } = parsed.data;
            const requestOwner = normalizeOwnerId(ownerId ?? extra.sessionId);

            try {
                switch (action) {
                    case "start": {
                        const result = await createSession(language || "python", cwd, maxMemoryMB, env, requestOwner, extra.signal, memoryRequestMB);
                        if ("error" in result) {
                            return {
                                content: [{ type: "text" as const, text: `❌ ${result.error}` }],
                            };
                        }
                        const output = {
                            content: [{
                                type: "text" as const,
                                text: `✅ 会话已创建\nID: ${result.session.id}\nownerId: ${result.session.ownerId}\n语言: ${result.session.language}\n工作目录: ${result.session.cwd}\n调度请求: ${result.session.reservationMB}MB\n内存硬上限: ${result.session.maxMemoryMB}MB`,
                            }],
                        };
                        return appendTiming(output, startTime);
                    }

                    case "exec": {
                        if (!sessionId) {
                            return {
                                content: [{ type: "text" as const, text: "❌ exec 操作需要 sessionId" }],
                            };
                        }
                        if (!code) {
                            return {
                                content: [{ type: "text" as const, text: "❌ exec 操作需要 code" }],
                            };
                        }

                        const result = await execInSession(sessionId, code, timeout, requestOwner, extra.signal, deliveryMode, maxLines, maxOutput);

                        // maxLines 行数截断
                        let stdout = result.stdout;
                        if (maxLines && maxLines > 0 && stdout) {
                            const lines = stdout.split("\n");
                            if (lines.length > maxLines) {
                                const headCount = Math.min(5, Math.floor(maxLines / 3));
                                const tailCount = Math.min(15, maxLines - headCount);
                                const head = lines.slice(0, headCount);
                                const tail = lines.slice(-tailCount);
                                const omitted = lines.length - headCount - tailCount;
                                stdout = head.join("\n") + `\n... (省略 ${omitted} 行，共 ${lines.length} 行)\n` + tail.join("\n");
                            }
                        }

                        const parts: string[] = [];

                        const errorType = result.killReason === "timeout" ? "execution_timeout" : undefined;
                        const statusIcon = result.killed ? "💀" : "✅";
                        parts.push(`${statusIcon} ${errorType ? `${errorType}（命令已启动后运行超时）` : result.killed ? `被杀 (${result.killReason})` : "执行完成"} | ${result.elapsed}`);

                        if (stdout) {
                            parts.push("");
                            parts.push(stdout);
                        }

                        if (result.stderr) {
                            parts.push("");
                            parts.push(`⚠️ ${result.stderr}`);
                        }

                        const delivery = result.outputDelivery;
                        const artifact = delivery?.artifact;
                        if (delivery && artifact) {
                            parts.push("");
                            parts.push(`📦 输出交付: ${delivery.mode} | complete=${delivery.complete} | status=${delivery.status}`);
                            parts.push(`  artifactId: ${artifact.artifactId}`);
                            parts.push(`  manifest: ${artifact.manifestPath}`);
                            parts.push(`  stdout: ${delivery.stats.stdout.rawBytes} bytes / ${delivery.stats.stdout.lines} lines / sha256=${delivery.stats.stdout.sha256}`);
                            parts.push(`  stderr: ${delivery.stats.stderr.rawBytes} bytes / ${delivery.stats.stderr.lines} lines / sha256=${delivery.stats.stderr.sha256}`);
                            parts.push(`  estimatedTokens: ${delivery.stats.combined.estimatedTokens} | expiresAt: ${artifact.expiresAt}`);
                            if (delivery.reasons.length > 0) parts.push(`  reasons: ${delivery.reasons.join(", ")}`);
                            if (delivery.readHint) parts.push(`  readHint: ${delivery.readHint}`);
                        }

                        const output = {
                            content: [{ type: "text" as const, text: parts.join("\n") }],
                            ...((result.killed || result.outputDelivery?.artifact) ? { structuredContent: {
                                errorType,
                                commandStarted: true,
                                totalMs: Date.now() - startTime,
                                killed: result.killed,
                                killReason: result.killReason,
                                artifact: result.outputDelivery?.artifact ?? null,
                            } } : {}),
                        };
                        return appendTiming(output, startTime);
                    }

                    case "status": {
                        if (!sessionId) {
                            return {
                                content: [{ type: "text" as const, text: "❌ status 操作需要 sessionId" }],
                            };
                        }

                        const status = await getSessionStatus(sessionId);
                        if (!status) {
                            return {
                                content: [{ type: "text" as const, text: `❌ 会话 ${sessionId} 不存在` }],
                            };
                        }

                        if (!canAccessSession(sessionId, requestOwner)) {
                            return {
                                content: [{ type: "text" as const, text: ownerMismatchText("会话", sessionId) }],
                            };
                        }

                        const output = {
                            content: [{
                                type: "text" as const,
                                text: `📊 会话 ${status.id}\nownerId: ${status.ownerId}\n状态: ${status.alive ? "🟢 活跃" : "🔴 已死亡"}\n语言: ${status.language}\n内存: ${status.memoryMB}MB\n运行时间: ${status.uptime}\n执行次数: ${status.execCount}`,
                            }],
                        };
                        return appendTiming(output, startTime);
                    }

                    case "close": {
                        if (!sessionId) {
                            return {
                                content: [{ type: "text" as const, text: "❌ close 操作需要 sessionId" }],
                            };
                        }

                        const closeResult = await closeSessionForOwner(sessionId, requestOwner);
                        if (closeResult.error) {
                            return {
                                content: [{ type: "text" as const, text: closeResult.error }],
                            };
                        }
                        const output = {
                            content: [{
                                type: "text" as const,
                                text: closeResult.closed ? `✅ 会话 ${sessionId} 已关闭` : `❌ 会话 ${sessionId} 不存在`,
                            }],
                        };
                        return appendTiming(output, startTime);
                    }

                    case "list": {
                        const sessions = await listSessions(requestOwner);
                        if (sessions.length === 0) {
                            const output = {
                                content: [{ type: "text" as const, text: "📋 当前没有活跃会话" }],
                            };
                            return appendTiming(output, startTime);
                        }

                        const lines = ["📋 活跃会话:"];
                        for (const s of sessions) {
                            lines.push(`  ${s.id} | owner=${s.ownerId} | ${s.language} | ${s.memoryMB}MB | 运行 ${s.uptime} | 执行 ${s.execCount} 次`);
                        }

                        const output = {
                            content: [{ type: "text" as const, text: lines.join("\n") }],
                        };
                        return appendTiming(output, startTime);
                    }

                    default:
                        return ensureModelVisibleToolResult(buildBusinessToolError({
                            code: "invalid_action",
                            message: `未知操作: ${action}`,
                            text: `❌ 未知操作: ${action}`,
                        }));
                }
            } catch (err) {
                const admissionError = serializeResourceAdmissionError(err);
                if (admissionError) {
                    return ensureModelVisibleToolResult({
                        structuredContent: { ok: false, error: admissionError },
                        content: [{ type: "text" as const, text: `❌ ${admissionError.type}: Session 尚未启动；等待 ${admissionError.queueWaitMs}ms 后仍无资源，建议 ${admissionError.retryAfterMs}ms 后重试` }],
                    });
                }
                const message = err instanceof Error ? err.message : String(err);
                return ensureModelVisibleToolResult(buildBusinessToolError({
                    code: "session_error",
                    message,
                    text: `❌ 异常: ${message}`,
                }));
            }
        }
    );
}
