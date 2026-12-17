import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SUMMARY_CHAIN_VALUES } from "./constants.js";
import { withRequestStage } from "./request-context.js";
import { viewportSchema } from "./viewport.js";

/**
 * 33 个 MCP 工具的零重依赖轻量 Schema 注册表（v7.5.0）
 *
 * 启动阶段仅加载 zod / constants / viewport，绝不静态导入 playwright / jsdom / sharp /
 * turndown / readability / epub / inspector 等重依赖。
 * 当某工具首次被实际调用时，才按需动态 import 对应 tools/*.js 并单飞捕获真实 handler。
 */

type LazyToolHandler = (args: any, extra?: any) => any;
type ToolModuleKey =
    | "fetch-page"
    | "fetch-html"
    | "fetch-screenshot"
    | "fetch-rich"
    | "list-cookies"
    | "login-browser"
    | "interact"
    | "extract-links"
    | "record-video"
    | "pipeline"
    | "sessions"
    | "fetch-download"
    | "convert-tool"
    | "batch-screenshot"
    | "extract-tables"
    | "inspect"
    | "desktop"
    | "human-browser"
    | "human-verification";

const moduleLoaders: Record<ToolModuleKey, () => Promise<(server: McpServer) => void>> = {
    "fetch-page": async () => (await import("./tools/fetch-page.js")).registerFetchPage,
    "fetch-html": async () => (await import("./tools/fetch-html.js")).registerFetchHtml,
    "fetch-screenshot": async () => (await import("./tools/fetch-screenshot.js")).registerFetchScreenshot,
    "fetch-rich": async () => (await import("./tools/fetch-rich.js")).registerFetchRich,
    "list-cookies": async () => (await import("./tools/list-cookies.js")).registerListCookies,
    "login-browser": async () => (await import("./tools/login-browser.js")).registerLoginBrowser,
    "interact": async () => (await import("./tools/interact.js")).registerInteract,
    "extract-links": async () => (await import("./tools/extract-links.js")).registerExtractLinks,
    "record-video": async () => (await import("./tools/record-video.js")).registerRecordVideo,
    "pipeline": async () => (await import("./tools/pipeline.js")).registerPipeline,
    "sessions": async () => (await import("./tools/sessions.js")).registerSessionTools,
    "fetch-download": async () => (await import("./tools/fetch-download.js")).registerFetchDownload,
    "convert-tool": async () => (await import("./tools/convert-tool.js")).registerConvertTool,
    "batch-screenshot": async () => (await import("./tools/batch-screenshot.js")).registerBatchScreenshot,
    "extract-tables": async () => (await import("./tools/extract-tables.js")).registerExtractTables,
    "inspect": async () => (await import("./tools/inspect.js")).registerInspect,
    "desktop": async () => (await import("./tools/desktop.js")).registerDesktopTools,
    "human-browser": async () => (await import("./tools/human-browser.js")).registerHumanBrowserTools,
    "human-verification": async () => (await import("./tools/human-verification.js")).registerHumanVerification,
};

function createLazyModuleDispatcher() {
    const loadedModules = new Map<ToolModuleKey, Promise<Map<string, LazyToolHandler>>>();
    const settledModules = new Set<ToolModuleKey>();

    const loadModuleHandlers = (moduleKey: ToolModuleKey): Promise<Map<string, LazyToolHandler>> => {
        const existing = loadedModules.get(moduleKey);
        if (existing) return existing;
        const pending = (async () => {
            const registerFn = await moduleLoaders[moduleKey]();
            const captured = new Map<string, LazyToolHandler>();
            const captureServer = {
                registerTool(name: string, _config: unknown, handler: LazyToolHandler) {
                    captured.set(name, handler);
                },
                tool(...args: any[]) {
                    if (args.length === 4 && typeof args[3] === "function") {
                        captured.set(args[0], args[3]);
                    }
                },
            } as unknown as McpServer;
            registerFn(captureServer);
            settledModules.add(moduleKey);
            return captured;
        })().catch((error) => {
            if (loadedModules.get(moduleKey) === pending) {
                loadedModules.delete(moduleKey);
            }
            settledModules.delete(moduleKey);
            throw error;
        });
        loadedModules.set(moduleKey, pending);
        return pending;
    };

    return (moduleKey: ToolModuleKey, toolName: string): LazyToolHandler => {
        return async (args: any, extra?: any) => {
            const handlers = settledModules.has(moduleKey)
                ? await loadModuleHandlers(moduleKey)
                : await withRequestStage("tool.load", () => loadModuleHandlers(moduleKey));
            const handler = handlers.get(toolName);
            if (!handler) {
                throw new Error(`Lazy tool handler not found: ${toolName} (${moduleKey})`);
            }
            return handler(args, extra);
        };
    };
}

// ========== 1. web_fetch_page ==========
const FetchPageInputSchema = z.object({
    viewport: viewportSchema.optional(),
    sessionId: z.string().optional().describe("已有页面会话 ID；与 url 至少提供一个，借用页面不导航"),
    ownerId: z.string().optional().describe("会话所属 ownerId；使用 sessionId 时须与创建会话时一致"),
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .optional()
        .describe("要抓取的网页 URL（支持 file:// 本地文件）"),
    waitFor: z
        .string()
        .optional()
        .describe("可选的 CSS 选择器，等待该元素出现后再提取内容"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("页面加载超时时间（毫秒），默认 30000"),
    scrollCount: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe("页面滚动次数，用于加载懒加载内容（如评论区），默认 0 不滚动"),
    outputMode: z
        .enum(["summary", "full", "compact", "minimal", "headings", "ai_summary"])
        .optional()
        .describe(
            "输出模式控制返回内容量:\n" +
            "- summary (默认): 完整内容写入临时文件，只返回前1500字摘要+文件路径，最省上下文\n" +
            "- full: 完整内容直接返回(最多50000字)\n" +
            "- compact: 压缩到8000字，保留标题+每段3行\n" +
            "- minimal: 压缩到3000字，保留标题+每段1行\n" +
            "- headings: 只保留标题大纲(1500字)\n" +
            "- ai_summary: 🤖 AI 智能摘要，按模型链路优先级尝试 Antigravity/Codex/Claude Code"
        ),
    modelChain: z
        .enum(SUMMARY_CHAIN_VALUES)
        .optional()
        .describe("AI Summary 模型链路选择，仅 outputMode=ai_summary 时生效。未填时回退到 chain，再默认 auto"),
    model: z.string().trim().min(1).max(200).optional().describe("仅ai_summary：显式模型名称、slug或M编号；固定本次型号，失败时不替换模型或跨链路；不明确的名称请同时指定modelChain"),
    chain: z
        .enum(SUMMARY_CHAIN_VALUES)
        .optional()
        .describe("兼容旧参数：AI Summary 模型链路选择。modelChain 未填时使用；未填默认 auto"),
    background: z
        .boolean()
        .optional()
        .describe("ai_summary 模式可设为 true，先返回 taskId，后续用 taskId 查询摘要结果"),
    taskId: z
        .string()
        .optional()
        .describe("查询 ai_summary 后台任务的 taskId"),
    waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .describe("查询后台任务时等待秒数，任务完成时提前返回"),
});

// ========== 2. web_fetch_html ==========
const FetchHtmlInputSchema = z.object({
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .describe("要抓取的网页 URL"),
    selector: z
        .string()
        .optional()
        .describe("可选的 CSS 选择器，只获取指定元素的 HTML"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("页面加载超时时间（毫秒），默认 30000"),
    scrollCount: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe("页面滚动次数，用于加载懒加载内容，默认 0 不滚动"),
});

// ========== 3. web_fetch_screenshot ==========
const FetchScreenshotInputSchema = z.object({
    viewport: viewportSchema.optional(),
    sessionId: z.string().optional().describe("已有网页会话 ID；借用当前页截图，不导航、不读取缓存"),
    ownerId: z.string().optional().describe("会话所属 ownerId"),
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .optional()
        .describe("要截图的网页 URL（支持 http/https/file 协议，如 file:///C:/path/to/file.pdf）"),
    fullPage: z
        .boolean()
        .optional()
        .default(false)
        .describe("是否截取完整页面（包括滚动区域），默认 false"),
    selector: z
        .string()
        .optional()
        .describe("可选的 CSS 选择器，只截取指定元素"),
    target: z
        .string()
        .optional()
        .describe("按文本内容语义定位目标元素，并截取目标周边区域；与 selector 互斥"),
    scale: z
        .number()
        .min(1.0)
        .max(3.0)
        .optional()
        .describe("target 局域截图放大比例，默认 1.4"),
    diff: z
        .string()
        .optional()
        .refine(s => !s || /^(https?|file):\/\//i.test(s), "diff 必须是有效 URL（支持 http/https/file 协议）")
        .describe("对比基准 URL；提供后返回当前 URL 与 diff URL 的差异高亮截图"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("页面加载超时时间（毫秒），默认 30000"),
    scrollCount: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe("截图前页面滚动次数，用于加载懒加载内容，默认 0 不滚动"),
    quality: z
        .enum(["hd", "clear", "default", "compact", "fast"])
        .optional()
        .describe("图片质量: hd(~400KB高清)/clear(~180KB清晰)/default(~80KB标准)/compact(~40KB概览)/fast(~20KB缩略)，默认 default"),
    saveMode: z
        .enum(["file", "inline"])
        .optional()
        .describe("输出模式: inline(默认，直接返回图片+文本，最多10张且base64总长12MiB)/file(显式选择后返回临时文件路径)"),
    page: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("PDF/Office文件的页码（默认1），如 page:3 截取第3页"),
    pages: z
        .string()
        .optional()
        .describe("PDF/Office文件的多页截取，支持: \"all\"(全部), \"1-5\"(范围), \"1,4,5\"(指定), \"1-3,6-9,18\"(混合)。与 page 互斥，优先使用 pages"),
    autoSplit: z
        .boolean()
        .optional()
        .default(true)
        .describe("是否自动分片超大截图（默认 true）。IDE 限制图片任何维度不能超过 8000px，开启时超限图片会自动切割为多张。设为 false 可保留原始完整图片（用于保存到文件等场景）"),
});

// ========== 4. web_fetch_rich ==========
const FetchRichInputSchema = z.object({
    viewport: viewportSchema.optional(),
    sessionId: z.string().optional().describe("已有网页会话 ID；借用当前页，不导航、不使用缓存"),
    ownerId: z.string().optional().describe("会话所属 ownerId"),
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .optional()
        .describe("要抓取的网页 URL"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("页面加载超时时间（毫秒），默认 30000"),
    scrollCount: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe("截图/提取前滚动次数，默认 0"),
    compact: z
        .enum(["full", "compact", "minimal", "headings", "ai_summary"])
        .optional()
        .describe("文本压缩模式: full(完整)/compact(8000字)/minimal(3000字)/headings(纯标题)/ai_summary(🤖AI智能摘要)，默认 compact"),
    modelChain: z
        .enum(SUMMARY_CHAIN_VALUES)
        .optional()
        .describe("AI Summary 模型链路选择，仅 compact=ai_summary 时生效。未填时回退到 chain，再默认 auto"),
    model: z.string().trim().min(1).max(200).optional().describe("仅ai_summary：显式模型名称、slug或M编号；固定本次型号，不自动替换或跨平台"),
    chain: z
        .enum(SUMMARY_CHAIN_VALUES)
        .optional()
        .describe("兼容旧参数：AI Summary 模型链路选择。modelChain 未填时使用；未填默认 auto"),
    quality: z
        .enum(["hd", "clear", "default", "compact", "fast"])
        .optional()
        .describe("图片质量: hd/clear/default/compact/fast，默认 default"),
    saveMode: z
        .enum(["file", "inline"])
        .optional()
        .describe("截图输出模式: inline(默认，直接图片+文本)/file(显式返回临时文件路径)"),
    page: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("PDF/Office文件的页码（默认1），如 page:3 截取第3页"),
    pages: z
        .string()
        .optional()
        .describe("PDF/Office多页截取: \"all\"/\"1-5\"/\"1,4,5\"/\"1-3,6-9,18\"。多页截图建议用 web_fetch_screenshot"),
});

// ========== 5. web_list_cookies ==========
const ListCookiesInputSchema = z.object({
    domain: z
        .string()
        .optional()
        .describe("可选，过滤特定域名的 Cookie（如 'zhihu.com'）"),
});

// ========== 6. web_login_browser ==========
const LoginBrowserInputSchema = z.object({
    startUrl: z.string().url().optional().describe("可选，启动后打开的网址"),
    background: z.boolean().optional().describe("推荐 true：返回 taskId，人工登录不占用同步 MCP 调用"),
    taskId: z.string().optional().describe("查询已有后台登录任务"),
    waitSeconds: z.number().int().min(0).max(600).optional().describe("轮询等待秒数，建议 30–45 秒"),
});

// ========== 7. web_interact ==========
const InteractInputSchema = z.object({
    waitForEvents: z.boolean().optional().describe("click 时是否等待并收集下载/新窗口，默认 true（最长约 8 秒探测）；已知普通控件无此副作用时传 false 快速返回，不自动收集稍后发生的下载/弹窗，也不等待页面业务更新"),
    viewport: viewportSchema.optional(),
    fullPage: z.boolean().optional().describe("screenshot/snapshot 截取整个滚动页面，默认 false；不改变 CSS viewport；frame 截图仍限于指定 iframe 元素"),
    saveMode: z.enum(["inline", "file"]).optional().describe("截图/快照输出：inline 默认直接返回图片与文本；file 显式返回临时文件路径"),
    sessionId: z
        .string()
        .optional()
        .describe("可选的会话 ID。如不提供，则基于 url 创建新页面；操作完后返回新的 sessionId 以便后续复用"),
    ownerId: z
        .string()
        .optional()
        .describe("会话所有者标识。未传时使用 global；访问或关闭已有 sessionId 时会按 owner 校验"),
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .optional()
        .describe("要打开的 URL（当不使用 sessionId 时必须提供）"),
    action: z.enum(["click", "type", "scroll", "wait", "screenshot", "content", "visible", "snapshot", "find", "press", "evaluate", "close"])
        .describe("要执行的操作类型"),
    selector: z
        .string()
        .optional()
        .describe("CSS 选择器，用于 click / type / scroll（滚动到元素）/ content（只提取该区域）操作"),
    value: z
        .string()
        .optional()
        .describe("输入值，用于 type 操作；搜索关键词，用于 find 操作"),
    scrollCount: z
        .number()
        .int()
        .min(-20)
        .max(20)
        .optional()
        .default(3)
        .describe("scroll 操作的滚动次数，默认 3。正数向下滚，负数向上滚（如 -5 表示向上滚5次，用于加载 SPA 页面顶部懒加载内容）"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("超时毫秒数，默认 30000"),
    frame: z
        .string()
        .optional()
        .describe("v6.7: iframe 的 CSS 选择器（如 'iframe.cls' 或 'iframe[src*=ide]'），操作将在该 iframe 内部执行。支持嵌套：用 ' >> ' 分隔多层 iframe"),
});

// ========== 8. web_extract_links ==========
const ExtractLinksInputSchema = z.object({
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .describe("要提取链接的网页 URL"),
    selector: z
        .string()
        .optional()
        .describe("可选的 CSS 选择器，只从指定区域提取链接"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("页面加载超时时间（毫秒），默认 30000"),
    scrollCount: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe("提取前页面滚动次数，默认 0"),
});

// ========== 9. web_record_video ==========
const RecordVideoInputSchema = z.object({
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .describe("要录制的网页 URL 或本地视频文件路径"),
    duration: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .default(5)
        .describe("录制时长（秒），默认 5 秒，最长 30 秒"),
    scrollCount: z
        .number()
        .int()
        .min(0)
        .max(10)
        .optional()
        .default(0)
        .describe("录制期间滚动页面的次数，默认 0 不滚动"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("页面加载超时时间（毫秒），默认 30000"),
    savePath: z
        .string()
        .optional()
        .describe("可选，保存视频到指定文件路径（.webm）。不指定则保存到临时目录"),
    fps: z
        .number()
        .min(1)
        .max(10)
        .optional()
        .default(2)
        .describe("本地视频帧提取速率（帧/秒），默认 2"),
});

// ========== 10. web_pipeline ==========
const PipelineStepSchema = z.object({
    waitForEvents: z.boolean().optional().describe("click 默认等待并收集下载/新窗口（最长约 8 秒探测）；确认普通控件无此副作用时传 false 快速返回，不自动收集延迟下载/弹窗；需要内容更新时追加 wait 步骤"),
    action: z.enum([
        "screenshot", "scroll", "content", "visible",
        "snapshot", "click", "type", "wait", "links", "find", "evaluate",
    ]).describe("操作类型"),
    selector: z
        .string()
        .optional()
        .describe("CSS 选择器（click/type/scroll/wait/content 用）"),
    value: z
        .string()
        .optional()
        .describe("输入值（type 用）"),
    scrollCount: z
        .number()
        .int()
        .min(-20)
        .max(20)
        .optional()
        .describe("scroll 滚动次数（无 selector 时），默认 3。负数向上滚（如 -5）"),
    waitMs: z
        .number()
        .int()
        .min(0)
        .max(30000)
        .optional()
        .describe("此步执行完后等待的毫秒数"),
    fullPage: z
        .boolean()
        .optional()
        .describe("screenshot/snapshot 时是否截全页，默认 false；不改变 CSS 视口"),
});

const PipelineInputSchema = z.object({
    viewport: viewportSchema.optional(),
    saveMode: z.enum(["inline", "file"]).optional().describe("截图/快照输出：inline 默认直接返回多张图片与文本；file 返回临时文件路径"),
    sessionId: z
        .string()
        .optional()
        .describe("可选的已有会话 ID。提供后复用该页面执行 pipeline，不再新建页面"),
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .optional()
        .describe("要操作的网页 URL。不提供 sessionId 时必须提供"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("页面加载超时时间（毫秒），默认 30000"),
    keepSession: z
        .boolean()
        .optional()
        .default(false)
        .describe("pipeline 完成后是否保留会话（返回 sessionId 供后续 web_interact 使用），默认 false"),
    ownerId: z
        .string()
        .optional()
        .describe("会话所有者标识。未传时使用 global；保留会话后需用同一 ownerId 继续操作"),
    steps: z
        .array(PipelineStepSchema)
        .min(1)
        .max(20)
        .describe("要按顺序执行的操作列表（最多 20 步）"),
    compact: z
        .enum(["full", "compact", "minimal", "headings"])
        .optional()
        .describe("文本压缩模式: full(完整)/compact(8000字)/minimal(3000字)/headings(纯标题)，默认 compact"),
});

// ========== 11. web_list_sessions / web_close_sessions ==========
const ListSessionsInputSchema = z.object({
    ownerId: z
        .string()
        .optional()
        .describe("会话所有者标识。未传时只列出 global owner 的会话"),
    includeAllOwners: z
        .boolean()
        .optional()
        .default(false)
        .describe("是否列出所有 ownerId 的会话。用于排查最大并发页面占用，默认 false"),
});

const CloseSessionsInputSchema = z.object({
    sessionId: z
        .string()
        .optional()
        .describe("要关闭的单个 sessionId。未传时可配合 closeAllForOwner=true 关闭当前 owner 的所有会话"),
    ownerId: z
        .string()
        .optional()
        .describe("会话所有者标识。关闭 session 时会按 ownerId 校验，未传时使用 global"),
    closeAllForOwner: z
        .boolean()
        .optional()
        .default(false)
        .describe("是否关闭指定 ownerId 下的所有会话。不会跨 owner 关闭"),
});

// ========== 12. web_download ==========
const FetchDownloadInputSchema = z.object({
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .describe("要下载的文件 URL"),
    savePath: z
        .string()
        .optional()
        .describe("可选，保存到指定路径。不指定则保存到临时目录"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("超时毫秒数，默认 30000"),
});

// ========== 13. web_convert ==========
const ConvertInputSchema = z.object({
    input: z
        .string()
        .describe("输入文件的绝对路径"),
    format: z
        .enum(["pdf", "html", "txt"])
        .describe("目标格式: pdf / html / txt"),
    savePath: z
        .string()
        .optional()
        .describe("可选，保存到指定路径。不指定则保存到临时目录"),
});

// ========== 14. web_batch_screenshot ==========
const BatchItemSchema = z.object({
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL")
        .describe("文件或网页 URL"),
    pages: z
        .string()
        .optional()
        .describe("PDF/Office 多页: \"all\"/\"1-3\"/\"1,4,5\""),
});

const BatchScreenshotInputSchema = z.object({
    items: z
        .array(BatchItemSchema)
        .min(1)
        .max(20)
        .describe("要截图的文件/网页列表（最多20项）"),
    quality: z
        .enum(["hd", "clear", "default", "compact", "fast"])
        .optional()
        .default("default")
        .describe("图片质量，默认 default"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("每项超时毫秒数，默认 30000"),
});

// ========== 15. web_extract_tables ==========
const ExtractTablesInputSchema = z.object({
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL")
        .describe("要提取表格的网页 URL"),
    selector: z
        .string()
        .optional()
        .describe("可选 CSS 选择器，只从指定区域提取表格"),
    format: z
        .enum(["markdown", "csv", "json"])
        .optional()
        .default("markdown")
        .describe("输出格式: markdown(默认) / csv / json"),
    timeout: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("超时毫秒数，默认 30000"),
    scrollCount: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe("提取前滚动次数，默认 0"),
});

// ========== 16. web_inspect ==========
const InspectInputSchema = z.object({
    viewport: viewportSchema.optional(),
    saveMode: z.enum(["inline", "file"]).optional().describe("检查附图输出：inline 默认返回图片与报告；file 显式保留截图路径。后台 check 也可指定"),
    action: z
        .enum(["check"])
        .optional()
        .describe("后台任务查询动作；传 check 时需提供 taskId"),
    taskId: z
        .string()
        .optional()
        .describe("后台 ai_review/all 任务 ID"),
    waitSeconds: z
        .number()
        .int()
        .min(1)
        .max(600)
        .optional()
        .describe("check 时等待任务完成的秒数"),
    url: z
        .string()
        .refine(s => /^(https?|file):\/\//i.test(s), "请提供有效的 URL（支持 http/https/file 协议）")
        .optional()
        .describe("要检查的网页/文件 URL"),
    mode: z
        .enum(["structure", "detect", "ai_review", "all"])
        .optional()
        .describe("检查模式：structure=结构提取, detect=异常检测, ai_review=AI审查, all=全部"),
    page: z
        .union([z.number().int().min(1), z.literal("all")])
        .optional()
        .describe("页码(数字)或'all'，适用于 PDF/PPTX"),
    detect: z
        .array(z.enum(["overlap", "overflow", "readability", "alignment"]))
        .optional()
        .describe("检测项目列表，默认全部"),
    autoScreenshot: z
        .boolean()
        .optional()
        .default(true)
        .describe("自动为检测到的问题生成局域截图"),
    scale: z
        .number()
        .min(1.0)
        .max(3.0)
        .optional()
        .default(1.4)
        .describe("局域截图放大倍率，默认 1.4"),
    modelChain: z
        .enum(SUMMARY_CHAIN_VALUES)
        .optional()
        .describe("AI 模型链路，ai_review 时使用。未填时回退到 chain，再默认 auto"),
    chain: z
        .enum(SUMMARY_CHAIN_VALUES)
        .optional()
        .describe("兼容旧参数：AI 模型链路，ai_review 时使用。modelChain 未填时使用"),
    model: z.string().trim().min(1).optional().describe("本次 AI 审查使用的模型；平台识别与回退约束由模型链路统一处理"),
    background: z
        .boolean()
        .optional()
        .describe("后台执行，支持 ai_review 和 all；结构提取也在后台进行"),
    batchSize: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .default(5)
        .describe("AI 批量并发上限；antigravity/auto 按单执行位逐页审查"),
    thresholds: z
        .object({
            smallFontPx: z.number().positive().optional(),
            smallFontPt: z.number().positive().optional(),
            contrastRatio: z.number().positive().optional(),
            titleTopVarianceEmu: z.number().positive().optional(),
            sizeVarianceRatio: z.number().positive().optional(),
            gapVarianceRatio: z.number().positive().optional(),
        })
        .optional()
        .describe("可读性/一致性阈值覆盖，未提供时使用默认值"),
});

// ========== 17. desktop_* (8 tools) ==========
const PersistentOwnerSchema = z.string().optional().describe("持久资源所有者标识；Antigravity/Codex 共享 MCP 后端时建议显式传入");

const DesktopLaunchInputSchema = z.object({
    kind: z.enum(["electron", "native"]).describe("目标类型：electron=Electron 应用；native=普通 Windows exe"),
    executablePath: z.string().min(1).describe("要启动的 Electron 或 exe 可执行文件路径"),
    args: z.array(z.string()).optional().describe("启动参数"),
    cwd: z.string().optional().describe("工作目录"),
    env: z.record(z.string()).optional().describe("额外环境变量"),
    ownerId: PersistentOwnerSchema,
    timeout: z.number().int().min(500).max(120000).optional().describe("启动/等待窗口超时毫秒数"),
});

const CDP_BROWSER_CHANNELS = [
    "chrome",
    "chrome-beta",
    "chrome-dev",
    "chrome-canary",
    "msedge",
    "msedge-beta",
    "msedge-dev",
    "msedge-canary",
] as const;

const DesktopConnectCdpInputSchema = z.object({
    endpoint: z.string().optional().describe("CDP endpoint（支持 http://127.0.0.1:9222、ws://.../devtools/browser/<id> 或通道名如 chrome / msedge）；新版 Chrome 内置调试返回 /json/version 404 时会自动匹配同端口 DevToolsActivePort"),
    port: z.number().int().min(1).max(65535).optional().describe("本机 CDP 端口；自动探测 /json/version，若遇新版 Chrome 内置调试 404 则自动匹配同端口 DevToolsActivePort"),
    browser: z.enum(CDP_BROWSER_CHANNELS).optional().describe("显式指定本机浏览器通道（chrome/chrome-beta/chrome-dev/chrome-canary/msedge 等），从其用户目录读取 DevToolsActivePort"),
    userDataDir: z.string().min(1).optional().describe("可选：显式指定包含 DevToolsActivePort 的浏览器用户数据目录"),
    timeoutMs: z.number().int().min(1000).max(90000).optional().describe("附着总超时毫秒数（含等待 Chrome 确认弹窗），默认 45000，上限 90000"),
    ownerId: PersistentOwnerSchema,
});

const DesktopSessionInputSchema = z.object({
    desktopSessionId: z.string().min(1).describe("desktop_launch 或 desktop_connect_cdp 返回的桌面会话 ID"),
    ownerId: PersistentOwnerSchema,
});

const DesktopWindowInputSchema = DesktopSessionInputSchema.extend({
    windowId: z.string().min(1).describe("desktop_list_windows 返回的窗口 ID"),
});

const DesktopInspectInputSchema = DesktopWindowInputSchema.extend({
    saveMode: z.enum(["inline", "file"]).optional().describe("visual 附图：inline 默认返回图片与结构；file 返回截图路径"),
    mode: z.enum(["structure", "accessibility", "native", "visual", "all"])
        .optional()
        .default("structure")
        .describe("检查模式：renderer/CDP 支持 structure/accessibility/all；native 支持 native/visual/all"),
});

const DesktopScreenshotInputSchema = DesktopWindowInputSchema.extend({
    saveMode: z.enum(["inline", "file"]).optional().describe("inline 默认直接返回图片与文本；file 显式返回临时文件路径"),
    fullPage: z.boolean().optional().default(false).describe("renderer/CDP 目标是否截完整页面"),
});

const DesktopInteractInputSchema = DesktopWindowInputSchema.extend({
    action: z.enum(["click", "type", "press", "scroll", "wait", "evaluate"]).describe("交互动作"),
    selector: z.string().optional().describe("renderer/CDP CSS 选择器"),
    value: z.string().optional().describe("输入文本、快捷键或 evaluate 代码"),
    x: z.number().optional().describe("屏幕/窗口坐标 x；native fallback 或 renderer 坐标点击使用"),
    y: z.number().optional().describe("屏幕/窗口坐标 y；native fallback 或 renderer 坐标点击使用"),
    name: z.string().optional().describe("native UI Automation 控件 Name 模糊匹配"),
    automationId: z.string().optional().describe("native UI Automation AutomationId 精确匹配"),
    timeout: z.number().int().min(500).max(120000).optional().describe("等待超时毫秒数"),
});

// ========== 18. web_human_browser_* (7 tools) ==========
const HumanBrowserOpenInputSchema = z.object({
    startUrl: z.string().optional().describe("打开真实 Chrome 后进入的 URL；默认 about:blank"),
    ownerId: PersistentOwnerSchema,
    waitMs: z.number().int().min(500).max(15000).optional().describe("等待 CDP 端点就绪的毫秒数，默认 2500"),
    background: z.boolean().optional().describe("Codex 侧可设为 true：后台启动 Chrome 并返回 taskId"),
    taskId: z.string().optional().describe("查询后台 open 任务的 taskId"),
    waitSeconds: z.number().int().min(0).max(600).optional().describe("查询后台任务时等待秒数，最大 600 秒"),
});

const HumanBrowserAttachInputSchema = z.object({
    endpoint: z.string().optional().describe("已有 Chrome/CDP endpoint（支持 http://127.0.0.1:9222、ws://.../devtools/browser/<id> 或通道名如 chrome / msedge）；新版 Chrome 内置调试返回 /json/version 404 时会自动匹配同端口 DevToolsActivePort"),
    port: z.number().int().min(1).max(65535).optional().describe("本机 CDP 端口；自动探测 /json/version，若遇新版 Chrome 内置调试 404 则自动匹配同端口 DevToolsActivePort"),
    browser: z.enum(CDP_BROWSER_CHANNELS).optional().describe("显式指定本机浏览器通道（chrome/chrome-beta/chrome-dev/chrome-canary/msedge 等），从其用户目录读取 DevToolsActivePort"),
    userDataDir: z.string().min(1).optional().describe("可选：显式指定包含 DevToolsActivePort 的浏览器用户数据目录"),
    timeoutMs: z.number().int().min(1000).max(90000).optional().describe("附着总超时毫秒数（含等待 Chrome 确认弹窗），默认 45000，上限 90000"),
    ownerId: PersistentOwnerSchema,
});

const HumanBrowserSessionInputSchema = z.object({
    humanSessionId: z.string().min(1).describe("web_human_browser_open 或 web_human_browser_attach 返回的 humanSessionId"),
    ownerId: PersistentOwnerSchema,
});

const HumanBrowserRegisterInputSchema = HumanBrowserSessionInputSchema.extend({
    pageId: z.string().optional().describe("web_human_browser_list_pages 返回的 pageId；外部附着（storageSync=disabled）必须显式传入 pageId，托管窗口未传时默认选第一个非 about:blank 页面"),
});

/**
 * 在 McpServer 上零重依赖注册全部 33 个工具（保持与旧入口完全一致的顺序、名称、Schema、描述与注释）。
 */
export function registerAllLazyTools(server: McpServer): void {
    const lazy = createLazyModuleDispatcher();

    // 1. web_fetch_page
    server.registerTool(
        "web_fetch_page",
        {
            title: "抓取网页内容",
            description: `使用带 Cookie 的浏览器抓取网页，返回 Markdown 格式的正文内容。
适用于需要登录态才能查看的页面（如知乎、X/推特、B站等）。
会自动提取页面正文，去除导航栏、广告等噪音。
支持 file:// 协议打开本地文件（如 HTML）。

参数:
  - url (string, 可选): 要抓取的网页 URL（支持 http/https/file 协议）；与 sessionId 至少提供一个
  - sessionId (string, 可选): 从已有网页会话的当前页面继续读取，不导航、不使用缓存；不支持文档路线
  - ownerId (string, 可选): 借用会话的 ownerId
- waitFor (string, 可选): CSS 选择器，等待该元素出现后再提取
- viewport (object, 可选): 网页 CSS 视口 {width,height}；仅响应式布局，非设备 UA/触摸模拟，文件预览不适用
- timeout (number, 可选): 超时毫秒数，默认 30000
- scrollCount (number, 可选): 滚动次数，用于加载评论区等懒加载内容，默认 0
- outputMode (string, 可选): 输出模式 summary(默认)/full/compact/minimal/headings/ai_summary
- modelChain (string, 可选): 仅 ai_summary 生效，可选 auto/antigravity/codex/claude-code；未填回退到 chain，再默认 auto
- model (string, 可选): 仅 ai_summary 生效，显式型号保持固定，不自动换模型或平台
- chain (string, 可选): 兼容旧参数，仅 ai_summary 生效；modelChain 未填时使用

⚠️ 注意: PPTX 文本提取可能为空（幻灯片内容多为图形化排版），建议用 web_fetch_screenshot 截图查看 PPTX 内容。DOCX 文本提取正常。

返回: 取决于 outputMode:
  - summary: 摘要 + 临时文件路径（用 view_file 查看完整内容）
  - full: 完整内容直接返回(最多50000字)
  - compact: 压缩到8000字，保留标题+每段3行
  - minimal: 压缩到3000字，保留标题+每段1行
  - headings: 只保留标题大纲(1500字)
  - ai_summary: 🤖 AI 智能摘要（支持 Antigravity LS / Codex / Claude Code 三链路），精炼中文概括+完整内容临时文件路径`,
            inputSchema: {
                viewport: FetchPageInputSchema.shape.viewport,
                url: FetchPageInputSchema.shape.url,
                sessionId: FetchPageInputSchema.shape.sessionId,
                ownerId: FetchPageInputSchema.shape.ownerId,
                waitFor: FetchPageInputSchema.shape.waitFor,
                timeout: FetchPageInputSchema.shape.timeout,
                scrollCount: FetchPageInputSchema.shape.scrollCount,
                outputMode: FetchPageInputSchema.shape.outputMode,
                modelChain: FetchPageInputSchema.shape.modelChain,
                model: FetchPageInputSchema.shape.model,
                chain: FetchPageInputSchema.shape.chain,
                background: FetchPageInputSchema.shape.background,
                taskId: FetchPageInputSchema.shape.taskId,
                waitSeconds: FetchPageInputSchema.shape.waitSeconds,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("fetch-page", "web_fetch_page"),
    );

    // 2. web_fetch_html
    server.registerTool(
        "web_fetch_html",
        {
            title: "获取网页 HTML",
            description: `使用带 Cookie 的浏览器获取网页的原始 HTML。
可选只获取指定 CSS 选择器匹配元素的 HTML。
支持 file:// 协议打开本地文件。

参数:
  - url (string, 必须): 要抓取的网页 URL（支持 http/https/file 协议）
  - selector (string, 可选): CSS 选择器，只返回匹配元素的 HTML
  - timeout (number, 可选): 超时毫秒数，默认 30000
  - scrollCount (number, 可选): 滚动次数，用于加载懒加载内容，默认 0

⚠️ 注意: PDF/DOCX/PPTX 等文件经 pdf.js 渲染为 canvas，DOM 中无语义 HTML 元素，selector 参数对这类文件无效。提取 Office 文件文本请用 web_fetch_page。

返回: 原始 HTML 字符串`,
            inputSchema: {
                url: FetchHtmlInputSchema.shape.url,
                selector: FetchHtmlInputSchema.shape.selector,
                timeout: FetchHtmlInputSchema.shape.timeout,
                scrollCount: FetchHtmlInputSchema.shape.scrollCount,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("fetch-html", "web_fetch_html"),
    );

    // 3. web_fetch_screenshot
    server.registerTool(
        "web_fetch_screenshot",
        {
            title: "网页截图",
            description: `使用带 Cookie 的浏览器对网页截图。
支持全页截图和指定元素截图。
支持按文本内容语义定位局域截图，以及与另一 URL 做截图差异对比。
支持 file:// 协议打开本地文件（HTML、PDF、DOCX、PPTX、XLSX、图片等）进行截图。

参数:
  - url (string, 可选): 要截图的网页 URL（支持 http/https/file 协议）；与 sessionId 至少提供一个
  - sessionId (string, 可选): 从已有网页会话当前页截图，不导航；不支持文档与 diff 路线
  - ownerId (string, 可选): 借用会话的 ownerId
  - fullPage (boolean, 可选): 是否全页截图，默认 false
  - viewport (object, 可选): 网页 CSS 视口 {width,height}，如 {width:390,height:844}；优先于 quality 的旧默认宽度，不模拟设备 UA/触摸。fullPage 只扩大截图滚动范围，不改变布局宽高
  - selector (string, 可选): CSS 选择器，截取指定元素
  - target (string, 可选): 按文本内容定位局域截图，与 selector 互斥
  - scale (number, 可选): target 局域截图放大比例，默认 1.4
  - diff (string, 可选): 对比基准 URL，返回差异高亮图
  - timeout (number, 可选): 超时毫秒数，默认 30000
  - scrollCount (number, 可选): 截图前滚动次数，默认 0
  - quality (string, 可选): 图片质量 hd/clear/default/compact/fast，默认 default
  - saveMode (string, 可选): inline(默认，直接图片+文本)/file(显式返回临时文件地址)
  - page (number, 可选): PDF/Office文件的页码（默认1），截取指定页
  - pages (string, 可选): PDF/Office多页截取: "all"(全部), "1-5"(范围), "1,4,5"(指定), "1-3,6-9,18"(混合)

返回: 
  - file 模式: 临时文件路径 + 元信息（用 view_file 查看图片）
  - inline 模式（默认）: 图片+文本；超大图片按行列有序分片，每维不超过7800像素
  - 多页模式: 按页码直接返回有序多图；file 模式保持路径/清单
  - inline 单次最多10张（含分片），base64总长不超过12MiB；超限请缩小范围或显式选择file`,
            inputSchema: {
                viewport: FetchScreenshotInputSchema.shape.viewport,
                url: FetchScreenshotInputSchema.shape.url,
                sessionId: FetchScreenshotInputSchema.shape.sessionId,
                ownerId: FetchScreenshotInputSchema.shape.ownerId,
                fullPage: FetchScreenshotInputSchema.shape.fullPage,
                selector: FetchScreenshotInputSchema.shape.selector,
                target: FetchScreenshotInputSchema.shape.target,
                scale: FetchScreenshotInputSchema.shape.scale,
                diff: FetchScreenshotInputSchema.shape.diff,
                timeout: FetchScreenshotInputSchema.shape.timeout,
                scrollCount: FetchScreenshotInputSchema.shape.scrollCount,
                quality: FetchScreenshotInputSchema.shape.quality,
                saveMode: FetchScreenshotInputSchema.shape.saveMode,
                page: FetchScreenshotInputSchema.shape.page,
                pages: FetchScreenshotInputSchema.shape.pages,
                autoSplit: FetchScreenshotInputSchema.shape.autoSplit,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("fetch-screenshot", "web_fetch_screenshot"),
    );

    // 4. web_fetch_rich
    server.registerTool(
        "web_fetch_rich",
        {
            title: "截图+文本一次获取",
            description: `一次调用同时获取网页截图和 Markdown 文本内容。
减少往返次数，适合需要"看一眼页面 + 拿到可搜索文本"的常见场景。
支持 file:// 协议打开本地文件（HTML、PDF、DOCX 等）。

参数:
  - url (string, 可选): 要抓取的网页 URL（支持 http/https/file 协议）；与 sessionId 至少提供一个
  - sessionId (string, 可选): 从已有网页会话当前页读取，不导航；不支持文档路线
  - ownerId (string, 可选): 借用会话的 ownerId
  - timeout (number, 可选): 超时毫秒数，默认 30000
  - scrollCount (number, 可选): 滚动次数，默认 0
  - compact (string, 可选): 文本压缩模式 full/compact/minimal/headings/ai_summary，默认 compact
  - modelChain (string, 可选): 仅 ai_summary 生效，可选 auto/antigravity/codex/claude-code；未填回退到 chain，再默认 auto
  - model (string, 可选): 仅 ai_summary 生效，显式型号保持固定，不自动换模型或平台
  - chain (string, 可选): 兼容旧参数，仅 ai_summary 生效；modelChain 未填时使用
  - quality (string, 可选): 图片质量 hd/clear/default/compact/fast，默认 default
  - viewport (object, 可选): 网页 CSS 视口 {width,height}，显式指定时不会被 quality 重设；不模拟设备 UA/触摸，文件预览不适用
  - saveMode (string, 可选): inline(默认，直接图片+文本，最多10张含分片、base64总长12MiB)/file(显式返回临时文件路径)
  - page (number, 可选): PDF/Office文件的页码（默认1），截取指定页
  - pages (string, 可选): PDF/Office多页截取: "all"/"1-5"/"1,4,5"/"1-3,6-9,18"

返回: 同时包含截图和 Markdown 文本`,
            inputSchema: {
                viewport: FetchRichInputSchema.shape.viewport,
                url: FetchRichInputSchema.shape.url,
                sessionId: FetchRichInputSchema.shape.sessionId,
                ownerId: FetchRichInputSchema.shape.ownerId,
                timeout: FetchRichInputSchema.shape.timeout,
                scrollCount: FetchRichInputSchema.shape.scrollCount,
                compact: FetchRichInputSchema.shape.compact,
                modelChain: FetchRichInputSchema.shape.modelChain,
                model: FetchRichInputSchema.shape.model,
                chain: FetchRichInputSchema.shape.chain,
                quality: FetchRichInputSchema.shape.quality,
                saveMode: FetchRichInputSchema.shape.saveMode,
                page: FetchRichInputSchema.shape.page,
                pages: FetchRichInputSchema.shape.pages,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("fetch-rich", "web_fetch_rich"),
    );

    // 5. web_list_cookies
    server.registerTool(
        "web_list_cookies",
        {
            title: "列出浏览器 Cookie",
            description: `列出浏览器中存储的 Cookie 概要信息（不显示实际值）。
用于调试和确认特定网站的登录态是否有效。

参数:
  - domain (string, 可选): 过滤特定域名，如 'zhihu.com'

返回: Cookie 列表，包含域名、名称、过期时间等，隐藏实际值`,
            inputSchema: {
                domain: ListCookiesInputSchema.shape.domain,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        lazy("list-cookies", "web_list_cookies"),
    );

    // 6. web_login_browser
    server.registerTool(
        "web_login_browser",
        {
            title: "打开浏览器登录",
            description: `打开专用系统 Chrome 窗口供用户手动登录，周期性保存 Cookie 与 localStorage。
同步与后台模式都给予最多 600 秒人工操作时间，截止后先保存再关闭；手动关闭后会有界恢复本次专用 profile，失败则保留恢复来源。
建议 background=true，取得 taskId 后每次 waitSeconds=30–45 轮询，不必让同步调用等待几分钟。
返回每个 HTTP(S) 来源的读取/写入状态、失败阶段和恢复完整性；只包含来源地址，不返回存储内容或网址查询参数。
关窗恢复读取自有 profile 的隔离副本，启动即阻网，使用受控空白页读取；原件保留到范围完整且退出确认。请实际访问目标页面核对账号和登录状态。
后台任务可能在人工操作结束后短暂继续保存和清理，最终返回结果及警告。`,
            inputSchema: LoginBrowserInputSchema.shape,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        lazy("login-browser", "web_login_browser"),
    );

    // 7. web_interact
    server.registerTool(
        "web_interact",
        {
            title: "页面交互",
            description: `在网页上执行简单交互操作（点击、输入、滚动等），支持会话复用。

操作类型:
  - click: 点击指定 CSS 选择器的元素
  - type: 在指定元素中输入文字（fill模式，会替换原内容）
  - scroll: 滚动页面（无 selector 时向下滚动 scrollCount 次；有 selector 时滚动到该元素可见）
  - wait: 等待指定选择器出现
  - screenshot: 对当前页面截图
  - content: 提取正文内容（有 selector 时只提取该区域）
  - visible: 提取当前视口可见的文本（不滚动，只取屏幕上能看到的内容）
  - snapshot: 一次返回当前视口图片、可见文本和 DOM 摘要；saveMode=file 返回旧截图路径
  - find: 在页面中搜索文本（需要 value 参数），返回匹配数量和上下文
  - press: v6.8 键盘操作。快捷键用 value="Control+z" 等；增量输入用 value="文字内容"。有 selector 时先点击获取焦点。支持 frame 穿透
  - evaluate: v6.9 在页面上下文中执行 JS。value 为本地 .js 文件路径时自动读取文件内容执行（绕过 AI 输出长度限制）；否则作为内联 JS 直接执行。支持 async/await，返回 evaluate 结果。支持 frame 穿透
  - close: 关闭当前会话

使用方式:
  1. 首次调用提供 url，返回 sessionId
  2. 后续调用提供 sessionId 复用同一页面
  3. 操作完毕调用 action="close" 关闭会话

参数:
  - sessionId (string, 可选): 复用会话
  - viewport (object, 可选): 网页 CSS 视口 {width,height}；仅明确指定时调整已有会话，不模拟设备 UA/触摸
  - fullPage (boolean, 可选): screenshot/snapshot 是否包括滚动区域，默认 false，不改变 CSS 视口
  - ownerId (string, 可选): 会话所有者标识，未传兼容 global
  - url (string, 可选): 新页面 URL
  - action (string): click / type / scroll / wait / screenshot / content / visible / snapshot / find / press / evaluate / close
  - selector (string, 可选): CSS 选择器
  - value (string, 可选): 输入值
  - scrollCount (number, 可选): 滚动次数，默认 3
  - timeout (number, 可选): 超时毫秒数
   - frame (string, 可选): iframe CSS 选择器，操作在 iframe 内执行`,
            inputSchema: {
                viewport: InteractInputSchema.shape.viewport,
                fullPage: InteractInputSchema.shape.fullPage,
                saveMode: InteractInputSchema.shape.saveMode,
                sessionId: InteractInputSchema.shape.sessionId,
                ownerId: InteractInputSchema.shape.ownerId,
                url: InteractInputSchema.shape.url,
                action: InteractInputSchema.shape.action,
                selector: InteractInputSchema.shape.selector,
                value: InteractInputSchema.shape.value,
                scrollCount: InteractInputSchema.shape.scrollCount,
                timeout: InteractInputSchema.shape.timeout,
                frame: InteractInputSchema.shape.frame,
                waitForEvents: InteractInputSchema.shape.waitForEvents,
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: true,
            },
        },
        lazy("interact", "web_interact"),
    );

    // 8. web_extract_links
    server.registerTool(
        "web_extract_links",
        {
            title: "提取页面链接",
            description: `提取网页中的所有链接（<a href>），返回结构化的链接列表。
方便 AI 进行链式跳转和内容探索。

参数:
  - url (string, 必须): 要提取链接的网页 URL（支持 http/https/file 协议）
  - selector (string, 可选): CSS 选择器，只从指定区域提取
  - timeout (number, 可选): 超时毫秒数，默认 30000
  - scrollCount (number, 可选): 提取前滚动次数，默认 0

返回: 链接列表（文本 + URL），按出现顺序排列`,
            inputSchema: {
                url: ExtractLinksInputSchema.shape.url,
                selector: ExtractLinksInputSchema.shape.selector,
                timeout: ExtractLinksInputSchema.shape.timeout,
                scrollCount: ExtractLinksInputSchema.shape.scrollCount,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("extract-links", "web_extract_links"),
    );

    // 9. web_record_video
    server.registerTool(
        "web_record_video",
        {
            title: "录制网页/查看视频",
            description: `录制网页短视频片段 或 提取本地视频文件的关键帧。

功能模式:
  1. 网页录制（http/https URL）: 录制 WebM 视频保存到临时文件
  2. 本地视频查看（file:// .mp4/.webm）: 提取关键帧为独立 JPEG 文件序列

参数:
  - url (string, 必须): 网页 URL 或 file:// 本地视频路径
  - duration (number, 可选): 录制时长/提取时长（秒），默认 5，最长 30
  - scrollCount (number, 可选): 录制期间滚动次数，默认 0
  - timeout (number, 可选): 超时毫秒数，默认 30000
  - savePath (string, 可选): 保存路径（.webm），不指定则保存到临时目录
  - fps (number, 可选): 本地视频帧提取速率（帧/秒），默认 2，最高 10

返回:
  - 网页录制: WebM 文件路径
  - 本地视频: 关键帧 JPEG 文件路径列表，用 view_file 逐帧查看理解视频内容`,
            inputSchema: {
                url: RecordVideoInputSchema.shape.url,
                duration: RecordVideoInputSchema.shape.duration,
                scrollCount: RecordVideoInputSchema.shape.scrollCount,
                timeout: RecordVideoInputSchema.shape.timeout,
                savePath: RecordVideoInputSchema.shape.savePath,
                fps: RecordVideoInputSchema.shape.fps,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("record-video", "web_record_video"),
    );

    // 10. web_pipeline
    server.registerTool(
        "web_pipeline",
        {
            title: "批量管道操作",
            description: `一次调用按顺序执行多个网页操作，减少往返次数。
支持截图、滚动、文本提取、点击、输入等所有操作。

每步 action 类型:
  - screenshot: 截图（可选 fullPage）
  - scroll: 滚动（有 selector 时滚动到元素；无则滚动 scrollCount 次，正数向下负数向上）
  - content: 提取文本（有 selector 时只提取该区域）
  - visible: 提取当前视口可见文本
  - snapshot: 一次返回当前视口图片、可见文本和 DOM 摘要；saveMode=file 返回旧截图路径
  - click: 点击元素（需要 selector）
  - type: 输入文本（需要 selector + value）
  - wait: 等待元素出现（需要 selector）或纯等待（用 waitMs）
  - links: 提取页面链接列表
  - find: 在页面中搜索文本（需要 value），返回匹配数量和上下文

每步可选 waitMs 参数，执行完后额外等待指定毫秒。

参数:
  - sessionId (string, 可选): 复用已有 web_interact / desktop_register_window session
  - url (string, 可选): 目标网页 URL（支持 http/https/file 协议）；不传 sessionId 时必须提供
  - timeout (number, 可选): 页面加载超时，默认 30000
  - keepSession (boolean, 可选): 完成后是否保留会话，默认 false
  - viewport (object, 可选): 网页 CSS 视口 {width,height}；全管道开始前显式调整一次，省略不改变复用会话，不模拟设备 UA/触摸
  - ownerId (string, 可选): 会话所有者标识，未传兼容 global
  - steps (array, 必须): 操作步骤列表，最多 20 步

返回: 所有步骤的结果按顺序排列（文本/截图混合）
如果某步失败，返回已完成的结果 + 错误信息`,
            inputSchema: {
                viewport: PipelineInputSchema.shape.viewport,
                saveMode: PipelineInputSchema.shape.saveMode,
                sessionId: PipelineInputSchema.shape.sessionId,
                url: PipelineInputSchema.shape.url,
                timeout: PipelineInputSchema.shape.timeout,
                keepSession: PipelineInputSchema.shape.keepSession,
                ownerId: PipelineInputSchema.shape.ownerId,
                compact: PipelineInputSchema.shape.compact,
                steps: PipelineInputSchema.shape.steps,
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: true,
            },
        },
        lazy("pipeline", "web_pipeline"),
    );

    // 11. web_list_sessions & web_close_sessions
    server.registerTool(
        "web_list_sessions",
        {
            title: "列出网页会话",
            description: `列出 web_interact / web_pipeline / desktop_register_window 保留的页面会话。

用于排查已有 sessionId、最大并发页面占用、弹窗 session 和 Electron renderer 注册后的 web session。
默认只列出当前 ownerId（未传为 global）；需要诊断共享 broker 下的占用时可传 includeAllOwners=true。
非 Antigravity LS 环境中，共享后端空闲一小时且没有执行中请求会休眠，由 broker 在下次调用时自动唤醒；本工具同时返回当前生命周期诊断，休眠期间可用 npm run runtime:status 只读检查。`,
            inputSchema: {
                ownerId: ListSessionsInputSchema.shape.ownerId,
                includeAllOwners: ListSessionsInputSchema.shape.includeAllOwners,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        lazy("sessions", "web_list_sessions"),
    );

    server.registerTool(
        "web_close_sessions",
        {
            title: "关闭网页会话",
            description: `关闭 web_interact / web_pipeline 保留的页面会话。

可关闭单个 sessionId，也可传 closeAllForOwner=true 清理指定 ownerId 下的所有会话。不会跨 ownerId 强制关闭。`,
            inputSchema: {
                sessionId: CloseSessionsInputSchema.shape.sessionId,
                ownerId: CloseSessionsInputSchema.shape.ownerId,
                closeAllForOwner: CloseSessionsInputSchema.shape.closeAllForOwner,
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: false,
            },
        },
        lazy("sessions", "web_close_sessions"),
    );

    // 12. web_download
    server.registerTool(
        "web_download",
        {
            title: "下载文件",
            description: `通过浏览器下载文件（自动携带 Cookie），保存到本地。
适用于下载需要登录态的文件（如知乎导出、Google Drive 等）。
也支持 file:// 协议复制本地文件。

参数:
  - url (string, 必须): 要下载的文件 URL（支持 http/https/file 协议）
  - savePath (string, 可选): 保存到指定路径。不指定则保存到临时目录
  - timeout (number, 可选): 超时毫秒数，默认 30000

返回: 文件路径 + 大小 + 耗时`,
            inputSchema: {
                url: FetchDownloadInputSchema.shape.url,
                savePath: FetchDownloadInputSchema.shape.savePath,
                timeout: FetchDownloadInputSchema.shape.timeout,
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("fetch-download", "web_download"),
    );

    // 13. web_convert
    server.registerTool(
        "web_convert",
        {
            title: "文件格式转换",
            description: `将文件转换为其他格式。

支持的转换:
  - Office (DOCX/PPTX/XLSX) → PDF（通过 LibreOffice）
  - Office → HTML（通过 LibreOffice）
  - Office → TXT（通过 LibreOffice）
  - HTML/Markdown → PDF（通过 Playwright 渲染）

参数:
  - input (string, 必须): 输入文件的绝对路径
  - format (string, 必须): 目标格式 pdf / html / txt
  - savePath (string, 可选): 保存到指定路径。不指定则保存到临时目录

返回: 输出文件路径 + 大小 + 耗时`,
            inputSchema: {
                input: ConvertInputSchema.shape.input,
                format: ConvertInputSchema.shape.format,
                savePath: ConvertInputSchema.shape.savePath,
            },
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        lazy("convert-tool", "web_convert"),
    );

    // 14. web_batch_screenshot
    server.registerTool(
        "web_batch_screenshot",
        {
            title: "批量截图",
            description: `一次性对多个文件/网页进行截图。
适合需要同时截取多个文件的场景（MCP 串行执行，批量比逐个调用更高效）。

参数:
  - items (array, 必须): 要截图的列表，每项含 url 和可选的 pages
  - quality (string, 可选): 图片质量 hd/clear/default/compact/fast，默认 default
  - timeout (number, 可选): 每项超时毫秒数，默认 30000

返回: 所有截图的清单（文件路径+大小），用 view_file 查看`,
            inputSchema: {
                items: BatchScreenshotInputSchema.shape.items,
                quality: BatchScreenshotInputSchema.shape.quality,
                timeout: BatchScreenshotInputSchema.shape.timeout,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("batch-screenshot", "web_batch_screenshot"),
    );

    // 15. web_extract_tables
    server.registerTool(
        "web_extract_tables",
        {
            title: "提取网页表格",
            description: `智能识别并提取网页中的 HTML 表格。

支持输出为 Markdown 表格、CSV 或 JSON 格式。
适合从网页报表、数据页面中批量提取结构化数据。

参数:
  - url (string, 必须): 要提取表格的网页 URL（支持 http/https/file 协议）
  - selector (string, 可选): CSS 选择器，只从指定区域提取
  - format (string, 可选): 输出格式 markdown/csv/json，默认 markdown
  - timeout (number, 可选): 超时毫秒数，默认 30000
  - scrollCount (number, 可选): 提取前滚动次数，默认 0

返回: 提取的表格数据（完整数据保存到文件，返回每表预览：表头+前3行）`,
            inputSchema: {
                url: ExtractTablesInputSchema.shape.url,
                selector: ExtractTablesInputSchema.shape.selector,
                format: ExtractTablesInputSchema.shape.format,
                timeout: ExtractTablesInputSchema.shape.timeout,
                scrollCount: ExtractTablesInputSchema.shape.scrollCount,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("extract-tables", "web_extract_tables"),
    );

    // 16. web_inspect
    server.registerTool(
        "web_inspect",
        {
            title: "检查网页/文档结构与视觉问题",
            description: `检查网页或文档的结构、重叠、溢出、可读性、一致性与 AI 视觉审查。

支持 DOM、PDF、PPTX 与 EPUB 静态结构路线的 structure/detect/ai_review/all；AI Review 会打包截图、结构树与几何检测结果，并支持后台批量处理。
规则检测区分可证实覆盖与几何候选：issue.metadata 的 confidence/assessment/evidenceKind/reasonCodes 描述证据，不把矩形相交直接认定为排版错误。structure.metadata.inspectionLimitations 记录未检查范围，零 issue 不等于视觉验收通过。DOM alignment 不跨无关布局组推断，需视觉复核。

参数:
  - url (string, 必须): 要检查的网页/文件 URL（支持 http/https/file 协议）
  - mode (string, 必须): structure/detect/ai_review/all
  - action (string, 可选): check，用于查询后台任务
  - taskId (string, 可选): 后台任务 ID
  - waitSeconds (number, 可选): check 等待秒数
  - page (number|string, 可选): 页码或 "all"，适用于 PDF/PPTX
  - detect (array, 可选): overlap/overflow/readability/alignment，默认全部
  - autoScreenshot (boolean, 可选): DOM/PDF 问题局域截图，默认 true；有数量/像素预算，未附图会明确报告。PPTX detect 返回原生结构证据，需另用截图工具或 ai_review 看图
  - scale (number, 可选): 局域截图放大倍率，默认 1.4
  - modelChain (string, 可选): AI 模型链路，auto/antigravity/codex/claude-code；未填回退到 chain，再默认 auto
  - chain (string, 可选): 兼容旧参数，AI 模型链路；modelChain 未填时使用
  - model (string, 可选): 本次 AI 审查的模型
  - background (boolean, 可选): 后台执行，默认 false
  - batchSize (number, 可选): AI 批量并发上限，默认 5；antigravity/auto 逐页执行
  - thresholds (object, 可选): smallFontPx/smallFontPt/contrastRatio/titleTopVarianceEmu/sizeVarianceRatio/gapVarianceRatio 阈值覆盖`,
            inputSchema: {
                viewport: InspectInputSchema.shape.viewport,
                saveMode: InspectInputSchema.shape.saveMode,
                url: InspectInputSchema.shape.url,
                mode: InspectInputSchema.shape.mode,
                action: InspectInputSchema.shape.action,
                taskId: InspectInputSchema.shape.taskId,
                waitSeconds: InspectInputSchema.shape.waitSeconds,
                page: InspectInputSchema.shape.page,
                detect: InspectInputSchema.shape.detect,
                autoScreenshot: InspectInputSchema.shape.autoScreenshot,
                scale: InspectInputSchema.shape.scale,
                modelChain: InspectInputSchema.shape.modelChain,
                chain: InspectInputSchema.shape.chain,
                model: InspectInputSchema.shape.model,
                background: InspectInputSchema.shape.background,
                batchSize: InspectInputSchema.shape.batchSize,
                thresholds: InspectInputSchema.shape.thresholds,
            },
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        lazy("inspect", "web_inspect"),
    );

    // 17. desktop_* (8 tools)
    server.registerTool(
        "desktop_launch",
        {
            title: "启动桌面应用",
            description: `启动 Electron 或普通 Windows exe，并返回 desktopSessionId 与可操作窗口列表。

这是 web-fetcher 的桌面扩展入口，不改变现有 web_fetch_* 工具语义。Electron renderer 会作为 Playwright Page 管理；普通 exe 走 Windows UI Automation / 视觉 fallback。`,
            inputSchema: {
                kind: DesktopLaunchInputSchema.shape.kind,
                executablePath: DesktopLaunchInputSchema.shape.executablePath,
                args: DesktopLaunchInputSchema.shape.args,
                cwd: DesktopLaunchInputSchema.shape.cwd,
                env: DesktopLaunchInputSchema.shape.env,
                ownerId: DesktopLaunchInputSchema.shape.ownerId,
                timeout: DesktopLaunchInputSchema.shape.timeout,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        lazy("desktop", "desktop_launch"),
    );

    server.registerTool(
        "desktop_connect_cdp",
        {
            title: "连接 CDP 桌面目标",
            description: "连接已开启 Chrome DevTools Protocol 远程调试端口的 Electron/Chromium/Chrome（兼容新版 Chrome chrome://inspect/#remote-debugging 与 DevToolsActivePort），返回 desktopSessionId 与窗口列表。",
            inputSchema: {
                endpoint: DesktopConnectCdpInputSchema.shape.endpoint,
                port: DesktopConnectCdpInputSchema.shape.port,
                browser: DesktopConnectCdpInputSchema.shape.browser,
                userDataDir: DesktopConnectCdpInputSchema.shape.userDataDir,
                timeoutMs: DesktopConnectCdpInputSchema.shape.timeoutMs,
                ownerId: DesktopConnectCdpInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        lazy("desktop", "desktop_connect_cdp"),
    );

    server.registerTool(
        "desktop_list_windows",
        {
            title: "列出桌面会话窗口",
            description: "列出 desktop session 下当前可操作的 renderer/CDP/native 窗口。",
            inputSchema: {
                desktopSessionId: DesktopSessionInputSchema.shape.desktopSessionId,
                ownerId: DesktopSessionInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        lazy("desktop", "desktop_list_windows"),
    );

    server.registerTool(
        "desktop_register_window",
        {
            title: "注册桌面窗口为网页会话",
            description: "把 renderer/CDP 窗口注册成现有 web_interact 可复用的 sessionId。native 窗口不能注册为网页会话。",
            inputSchema: {
                desktopSessionId: DesktopWindowInputSchema.shape.desktopSessionId,
                windowId: DesktopWindowInputSchema.shape.windowId,
                ownerId: DesktopWindowInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        lazy("desktop", "desktop_register_window"),
    );

    server.registerTool(
        "desktop_inspect",
        {
            title: "检查桌面窗口结构",
            description: "检查 renderer DOM、CDP Accessibility/DOMSnapshot、Windows UI Automation 控件树或截图式 visual fallback。",
            inputSchema: {
                desktopSessionId: DesktopInspectInputSchema.shape.desktopSessionId,
                windowId: DesktopInspectInputSchema.shape.windowId,
                ownerId: DesktopInspectInputSchema.shape.ownerId,
                mode: DesktopInspectInputSchema.shape.mode,
                saveMode: DesktopInspectInputSchema.shape.saveMode,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        lazy("desktop", "desktop_inspect"),
    );

    server.registerTool(
        "desktop_screenshot",
        {
            title: "桌面窗口截图",
            description: "截取 renderer/CDP 页面或 native 窗口截图，默认直接返回图片与文本；saveMode=file 返回本地图片路径。",
            inputSchema: {
                desktopSessionId: DesktopScreenshotInputSchema.shape.desktopSessionId,
                windowId: DesktopScreenshotInputSchema.shape.windowId,
                ownerId: DesktopScreenshotInputSchema.shape.ownerId,
                fullPage: DesktopScreenshotInputSchema.shape.fullPage,
                saveMode: DesktopScreenshotInputSchema.shape.saveMode,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        lazy("desktop", "desktop_screenshot"),
    );

    server.registerTool(
        "desktop_interact",
        {
            title: "桌面窗口交互",
            description: "对 renderer/CDP/native 窗口执行点击、输入、快捷键、等待、滚动或 renderer evaluate。",
            inputSchema: {
                desktopSessionId: DesktopInteractInputSchema.shape.desktopSessionId,
                windowId: DesktopInteractInputSchema.shape.windowId,
                ownerId: DesktopInteractInputSchema.shape.ownerId,
                action: DesktopInteractInputSchema.shape.action,
                selector: DesktopInteractInputSchema.shape.selector,
                value: DesktopInteractInputSchema.shape.value,
                x: DesktopInteractInputSchema.shape.x,
                y: DesktopInteractInputSchema.shape.y,
                name: DesktopInteractInputSchema.shape.name,
                automationId: DesktopInteractInputSchema.shape.automationId,
                timeout: DesktopInteractInputSchema.shape.timeout,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        lazy("desktop", "desktop_interact"),
    );

    server.registerTool(
        "desktop_close",
        {
            title: "关闭桌面会话",
            description: "关闭 desktop session，清理 Electron/CDP/native 资源与已注册的 web session。",
            inputSchema: {
                desktopSessionId: DesktopSessionInputSchema.shape.desktopSessionId,
                ownerId: DesktopSessionInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        lazy("desktop", "desktop_close"),
    );

    // 18. web_human_browser_* (7 tools)
    server.registerTool(
        "web_human_browser_open",
        {
            title: "打开人工辅助浏览器",
            description: `打开一个可见系统 Chrome，供用户手动完成登录、人机验证或异常弹窗处理。

这是 Plan 7 的显式旁路能力，默认不会影响 web_fetch_page / web_interact / web_pipeline 的 URL 主链路。
返回 humanSessionId；后续可 list/register，把页面注册成普通 sessionId 后继续用 web_interact 操作。`,
            inputSchema: {
                startUrl: HumanBrowserOpenInputSchema.shape.startUrl,
                ownerId: HumanBrowserOpenInputSchema.shape.ownerId,
                waitMs: HumanBrowserOpenInputSchema.shape.waitMs,
                background: HumanBrowserOpenInputSchema.shape.background,
                taskId: HumanBrowserOpenInputSchema.shape.taskId,
                waitSeconds: HumanBrowserOpenInputSchema.shape.waitSeconds,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        lazy("human-browser", "web_human_browser_open"),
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
        lazy("human-browser", "web_human_browser_attach"),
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
        lazy("human-browser", "web_human_browser_status"),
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
        lazy("human-browser", "web_human_browser_list_pages"),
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
        lazy("human-browser", "web_human_browser_register_page"),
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
        lazy("human-browser", "web_human_browser_detach"),
    );

    server.registerTool(
        "web_human_browser_close",
        {
            title: "关闭人工辅助浏览器会话",
            description: "关闭 human browser session。managed Chrome 会被终止并清理临时 profile；attach 外部浏览器只释放 MCP/CDP 引用。",
            inputSchema: {
                humanSessionId: HumanBrowserSessionInputSchema.shape.humanSessionId,
                ownerId: HumanBrowserSessionInputSchema.shape.ownerId,
            },
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        },
        lazy("human-browser", "web_human_browser_close"),
    );

    // 19. web_human_verification
    server.registerTool(
        "web_human_verification",
        {
            title: "人工验证任务与原页面续接",
            description: "start短返回taskId，后台打开人工窗口，窗口就绪后给予600秒。status短轮询返回cached状态，不反复导出存储。ready后使用sessionId继续原只读抓取；保留窗口，读完close。cancel/close仅清理本owner任务资源，不自动重放点击、提交或脚本。后端重启后旧taskId失效，不会自动重开窗口。",
            inputSchema: {
                action: z.enum(["start", "status", "cancel", "close"]),
                ownerId: z.string().trim().min(1).describe("必须与创建任务的稳定ownerId一致，不可使用global"),
                url: z.string().url().optional().describe("start时必填原目标URL"),
                waitFor: z.string().optional().describe("可选目标正文CSS选择器，不把未出现的选择器算验证成功"),
                taskId: z.string().optional(),
                waitSeconds: z.number().int().min(0).max(45).optional().describe("status最多45秒，默认0，不承载600秒人工等待"),
                humanSessionId: z.string().optional().describe("可选已有人工浏览器session，避免另开窗口；必须同owner"),
                pageId: z.string().optional().describe("已有人工浏览器的明确页面ID；外部附着（storageSync=disabled）或多窗口场景必须显式指定"),
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        lazy("human-verification", "web_human_verification"),
    );
}
