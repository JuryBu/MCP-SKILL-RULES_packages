import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { appendTiming } from "../constants.js";
import { touchActivity } from "../lifecycle.js";
import { getRequestContext } from "../request-context.js";
import { humanBrowserManager } from "../human-browser/manager.js";
import { startBackgroundTask, waitForBackgroundTask, formatBackgroundTask } from "../background-tasks.js";
import { CDP_BROWSER_CHANNELS, formatCdpAttachErrorResult } from "../cdp-endpoint.js";
import { HumanBrowserOpenInputSchema, humanOpenDescription, humanCloseDescription } from "../manual-login-input.js";
import { loginTarget } from "../manual-login-restore.js";
import { dedicatedTarget, DedicatedProfileError } from "../dedicated-profile.js";

const OwnerSchema = z.string().optional().describe("持久资源所有者标识；Antigravity/Codex 共享 MCP 后端时建议显式传入");

const HumanBrowserAttachInputSchema = z.object({
    endpoint: z.string().optional().describe("已有 Chrome/CDP endpoint（支持 http://127.0.0.1:9222、ws://.../devtools/browser/<id> 或通道名如 chrome / msedge）；新版 Chrome 内置调试返回 /json/version 404 时会自动匹配同端口 DevToolsActivePort"),
    port: z.number().int().min(1).max(65535).optional().describe("本机 CDP 端口；自动探测 /json/version，若遇新版 Chrome 内置调试 404 则自动匹配同端口 DevToolsActivePort"),
    browser: z.enum(CDP_BROWSER_CHANNELS).optional().describe("显式指定本机浏览器通道（chrome/chrome-beta/chrome-dev/chrome-canary/msedge 等），从其用户目录读取 DevToolsActivePort"),
    userDataDir: z.string().min(1).optional().describe("可选：显式指定包含 DevToolsActivePort 的浏览器用户数据目录"),
    timeoutMs: z.number().int().min(1000).max(90000).optional().describe("附着总超时毫秒数（含等待 Chrome 确认弹窗），默认 45000，上限 90000"),
    ownerId: OwnerSchema,
});

const HumanBrowserSessionInputSchema = z.object({
    humanSessionId: z.string().min(1).describe("web_human_browser_open 或 web_human_browser_attach 返回的 humanSessionId"),
    ownerId: OwnerSchema,
});

const HumanBrowserRegisterInputSchema = HumanBrowserSessionInputSchema.extend({
    pageId: z.string().optional().describe("web_human_browser_list_pages 返回的 pageId；外部附着（storageSync=disabled）必须显式传入 pageId，托管窗口未传时默认选第一个非 about:blank 页面"),
});

function jsonText(value: unknown): string {
    return JSON.stringify(value, null, 2);
}

function formatHumanSessionBusinessError(toolName: string, error: unknown, startMs: number) {
    if (error instanceof DedicatedProfileError) {
        const retryable = error.code === "PROFILE_BUSY";
        const reason = { code: error.code, category: "profile", message: error.message, retryable };
        return appendTiming({
            content: [{ type: "text" as const, text: `### ${toolName} 未能执行（${error.code}）\n\n${error.message}` }],
            structuredContent: { ok: false as const, error: reason },
        }, startMs);
    }
    const detail = error instanceof Error ? error.message : String(error);
    const notFound = /不存在|已关闭|ownerId 不匹配/.test(detail);
    const needsPageId = !notFound && /pageId|选择页面|页面列表/.test(detail);
    const message = notFound ? "会话或页面不存在、已关闭或 ownerId 不匹配。"
        : needsPageId ? "借用浏览器时需要明确指定仍在打开的页面。"
        : toolName === "web_human_browser_open" ? detail
        : "本次操作未能确认，请先检查原窗口和保存状态。";
    const code = needsPageId ? "PAGE_ID_REQUIRED" : notFound ? "SESSION_OR_PAGE_NOT_FOUND" : "HUMAN_BROWSER_ERROR";
    const category = needsPageId ? "validation" : notFound ? "not_found" : "state";
    const hint = needsPageId
        ? "请先调用 web_human_browser_list_pages 查看当前页面列表，并显式传入目标 pageId 后重试。"
        : notFound
            ? "请核对 humanSessionId、pageId 与 ownerId 是否一致，或重新附着/打开浏览器。"
            : "请检查当前人工浏览器会话状态后重试。";
    return appendTiming({
        content: [{
            type: "text" as const,
            text: [
                `### ${toolName} 未能执行（${code}）`,
                "",
                `- **原因**：${message}`,
                `- **分类**：\`${category}\` ｜ **可重试**：${needsPageId ? "是（补齐 pageId）" : "视会话状态而定"}`,
                `- **下一步建议**：${hint}`,
            ].join("\n"),
        }],
        structuredContent: {
            ok: false as const,
            error: { code, category, retryable: needsPageId, message, hint },
        },
    }, startMs);
}

export function registerHumanBrowserTools(server: McpServer): void {
    server.registerTool(
        "web_human_browser_open",
        {
            title: "打开人工辅助浏览器",
            description: humanOpenDescription,
            inputSchema: HumanBrowserOpenInputSchema.shape,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        async (params: z.infer<typeof HumanBrowserOpenInputSchema>) => {
            touchActivity();
            const start = Date.now();
            try {
                if (params.taskId) {
                    const task = await waitForBackgroundTask(params.taskId, Math.min(45, params.waitSeconds ?? 0), params.ownerId);
                    if (!task || task.kind !== "human-browser-open") {
                        return formatHumanSessionBusinessError("web_human_browser_open", new Error("任务不存在、已关闭或 ownerId 不匹配"), start);
                    }
                    if (task.metadata?.dedicatedProfile && (task.status === "error" || task.cleanupStatus === "failed")) {
                        return formatHumanSessionBusinessError("web_human_browser_open", DedicatedProfileError.fromCode(task.metadata.profileError), start);
                    }
                    return appendTiming({ content: [{ type: "text" as const, text: formatBackgroundTask(task) }] }, start);
                }
                if (params.dedicatedProfile !== undefined || params.profileRef !== undefined) {
                    dedicatedTarget(params);
                    if (!params.profileRef) throw new DedicatedProfileError("PROFILE_REFERENCE_REQUIRED");
                } else if (params.headless) throw new DedicatedProfileError("PROFILE_OPTIONS_INVALID");
                else if (params.restoreState) loginTarget(params.startUrl);
                if (params.background) {
                    let pending: ReturnType<typeof humanBrowserManager.open> | undefined;
                    const task = startBackgroundTask(
                        "human-browser-open",
                        async control => {
                            pending = humanBrowserManager.open({ ...params, signal: control.signal });
                            try {
                                return jsonText(await pending);
                            } catch (error) {
                                if (!params.dedicatedProfile) throw error;
                                const failure = error instanceof DedicatedProfileError ? error : new DedicatedProfileError("PROFILE_BROWSER_FAILED");
                                control.updateMetadata({ profileError: failure.code });
                                throw failure;
                            }
                        },
                        {
                            ownerId: params.ownerId, strictOwner: Boolean(params.ownerId && params.ownerId !== "global"),
                            metadata: params.dedicatedProfile ? { dedicatedProfile: params.dedicatedProfile } : undefined,
                            maxRunMs: (params.waitMs ?? 2500) + 55_000,
                            onCancel: async () => {
                                const opened = await pending?.catch(() => undefined);
                                if (opened) await humanBrowserManager.close(opened.humanSessionId, params.ownerId);
                            },
                        },
                    );
                    return appendTiming({
                        ...(params.dedicatedProfile ? { structuredContent: { taskId: task.id, completed: false } } : {}),
                        content: [{
                            type: "text" as const,
                            text: [
                                "🚀 人工辅助浏览器正在后台启动",
                                `🆔 taskId: ${task.id}`,
                                "随后调用 web_human_browser_open(taskId=\"...\", waitSeconds=30-45) 查询 humanSessionId。",
                            ].join("\n"),
                        }],
                    }, start);
                }
                const session = await humanBrowserManager.open({ ...params, signal: getRequestContext()?.signal });
                return appendTiming({ content: [{ type: "text" as const, text: jsonText(session) }] }, start);
            } catch (error) {
                if (error instanceof DedicatedProfileError) return formatHumanSessionBusinessError("web_human_browser_open", error, start);
                const message = error instanceof Error && error.message.startsWith("请提供不含账号")
                    ? error.message : "打开人工窗口或恢复起始站点失败，请核对系统浏览器与保留资料";
                return formatHumanSessionBusinessError("web_human_browser_open", new Error(message), start);
            }
        },
    );

    server.registerTool(
        "web_human_browser_attach",
        {
            title: "附着人工辅助浏览器 CDP",
            description: "单连接附着到已有 Chrome/Chromium CDP 端点。Chrome 144+ 开启 chrome://inspect/#remote-debugging 后直接传 browser=\"chrome\" 或 port=9222 即可自动读取 DevToolsActivePort（无需手工查文件或拼 ws://）；公开工具附着默认不同步站点存储、不扫描其它页正文，关闭/断开不会终止外部浏览器。",
            inputSchema: {
                endpoint: HumanBrowserAttachInputSchema.shape.endpoint,
                port: HumanBrowserAttachInputSchema.shape.port,
                browser: HumanBrowserAttachInputSchema.shape.browser,
                userDataDir: HumanBrowserAttachInputSchema.shape.userDataDir,
                timeoutMs: HumanBrowserAttachInputSchema.shape.timeoutMs,
                ownerId: HumanBrowserAttachInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        async (params: z.infer<typeof HumanBrowserAttachInputSchema>) => {
            touchActivity();
            const start = Date.now();
            try {
                return appendTiming({ content: [{ type: "text" as const, text: jsonText(await humanBrowserManager.attach({ ...params, allowStorageSync: false })) }] }, start);
            } catch (error) {
                return formatCdpAttachErrorResult(error, start);
            }
        },
    );

    server.registerTool(
        "web_human_browser_status",
        {
            title: "查询人工辅助浏览器状态",
            description: "查询 human browser session 的存活状态与页面列表；托管窗口返回 URL/title、Cookie 数量与 challenge 检测，外部附着（storageSync=disabled）仅返回脱敏页面元数据以保护隐私。",
            inputSchema: {
                humanSessionId: HumanBrowserSessionInputSchema.shape.humanSessionId,
                ownerId: HumanBrowserSessionInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (params: z.infer<typeof HumanBrowserSessionInputSchema>) => {
            touchActivity();
            const start = Date.now();
            try {
                return appendTiming({ content: [{ type: "text" as const, text: jsonText(await humanBrowserManager.describe(params.humanSessionId, params.ownerId)) }] }, start);
            } catch (error) {
                return formatHumanSessionBusinessError("web_human_browser_status", error, start);
            }
        },
    );

    server.registerTool(
        "web_human_browser_list_pages",
        {
            title: "列出人工辅助浏览器页面",
            description: "列出 human browser session 中当前可注册/可操作的 CDP 页面。",
            inputSchema: {
                humanSessionId: HumanBrowserSessionInputSchema.shape.humanSessionId,
                ownerId: HumanBrowserSessionInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (params: z.infer<typeof HumanBrowserSessionInputSchema>) => {
            touchActivity();
            const start = Date.now();
            try {
                return appendTiming({ content: [{ type: "text" as const, text: jsonText(await humanBrowserManager.describe(params.humanSessionId, params.ownerId)) }] }, start);
            } catch (error) {
                return formatHumanSessionBusinessError("web_human_browser_list_pages", error, start);
            }
        },
    );

    server.registerTool(
        "web_human_browser_register_page",
        {
            title: "注册人工辅助浏览器页面",
            description: "把 human browser session 的指定 CDP page（外部附着 storageSync=disabled 时必传 pageId）注册为 borrowed web sessionId，之后可用 web_fetch_page / web_fetch_rich / web_fetch_screenshot(sessionId=...) 只读提取正文截图，或用 web_interact / web_pipeline 操作。",
            inputSchema: {
                humanSessionId: HumanBrowserRegisterInputSchema.shape.humanSessionId,
                pageId: HumanBrowserRegisterInputSchema.shape.pageId,
                ownerId: HumanBrowserRegisterInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (params: z.infer<typeof HumanBrowserRegisterInputSchema>) => {
            touchActivity();
            const start = Date.now();
            try {
                return appendTiming({
                    content: [{ type: "text" as const, text: jsonText(await humanBrowserManager.registerPage(params.humanSessionId, params.pageId, params.ownerId)) }],
                }, start);
            } catch (error) {
                return formatHumanSessionBusinessError("web_human_browser_register_page", error, start);
            }
        },
    );

    server.registerTool(
        "web_human_browser_detach",
        {
            title: "断开人工辅助浏览器会话",
            description: "仅断开 MCP/CDP 引用并移除 bridged session，不主动关闭真实 Chrome 或清理 managed profile。",
            inputSchema: {
                humanSessionId: HumanBrowserSessionInputSchema.shape.humanSessionId,
                ownerId: HumanBrowserSessionInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        },
        async (params: z.infer<typeof HumanBrowserSessionInputSchema>) => {
            touchActivity();
            const start = Date.now();
            try {
                return appendTiming({ content: [{ type: "text" as const, text: jsonText({ detached: await humanBrowserManager.detach(params.humanSessionId, params.ownerId) }) }] }, start);
            } catch (error) {
                return formatHumanSessionBusinessError("web_human_browser_detach", error, start);
            }
        },
    );

    server.registerTool(
        "web_human_browser_close",
        {
            title: "关闭人工辅助浏览器会话",
            description: humanCloseDescription,
            inputSchema: {
                humanSessionId: HumanBrowserSessionInputSchema.shape.humanSessionId,
                ownerId: HumanBrowserSessionInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        },
        async (params: z.infer<typeof HumanBrowserSessionInputSchema>) => {
            touchActivity();
            const start = Date.now();
            try {
                const result = await humanBrowserManager.closeWithReport(params.humanSessionId, params.ownerId);
                const snapshot = result.storageSnapshot;
                if (snapshot && (snapshot.errors.length || result.profileRetained || snapshot.recoveryComplete !== true)) {
                    const message = "窗口已关闭，但登录资料尚未全部确认，请先重新访问目标页面核对，并保留本次恢复目录。";
                    return appendTiming({
                        content: [{ type: "text" as const, text: `### 人工窗口保存待确认\n\n${message}\n\n${jsonText(result)}` }],
                        structuredContent: { ...result, ok: false, error: { code: "LOGIN_SAVE_INCOMPLETE", message, retryable: false } },
                    }, start);
                }
                return appendTiming({ content: [{ type: "text" as const, text: jsonText(result) }] }, start);
            } catch (error) {
                return formatHumanSessionBusinessError("web_human_browser_close", error, start);
            }
        },
    );
}
