import { z } from "zod";

const dedicatedProfile = z.literal("google").optional().describe("使用同一 ownerId 的 Google 专用系统浏览器资料。默认打开 Gmail，关闭保留，不导入或导出共享登录，不能同时启用 restoreState。");
const profileRef = z.string().optional().describe("首次专用登录返回的私有资料引用，重开须与原 ownerId 同时提供，不是文件路径。");
const restoreState = z.boolean().optional().describe("设为 true 可在打开网页前加载起始站点已有登录，用于增补账号；需给定 HTTP(S) startUrl。默认空白新窗口。");
const ownerId = z.string().trim().min(1).optional().describe("持久资源所有者标识；共享后端请用稳定的对话 ID，后续查询和取消沿用同一标识。");

export const LoginBrowserInputSchema = z.object({
    dedicatedProfile,
    profileRef,
    startUrl: z.string().url().optional().describe("可选，登录窗口打开的 HTTP(S) 网址，默认 about:blank"),
    restoreState,
    ownerId,
    background: z.boolean().optional().describe("默认立即返回 taskId。false 时可短等本次结果，超出短等时间仍返回原任务。"),
    taskId: z.string().optional().describe("查询已有登录任务，避免重复开窗"),
    waitSeconds: z.number().int().min(0).max(600).optional().describe("单次查询最多等 45 秒，旧参数自动截短，不限制人工操作时长"),
    cancel: z.boolean().optional().describe("结束自己的登录任务并先尝试保存，须提供原 taskId 和创建时的非 global ownerId"),
});

export const loginBrowserDescription = `打开专用系统 Chrome 供用户登录，周期性保存 Cookie 与 localStorage。人工登录没有倒计时，完成后请手动关窗。
如要给同一站点增补账号，请提供明确 startUrl 并设 restoreState=true。默认返回 taskId，用原 taskId、ownerId 和 waitSeconds=30–45 查询，勿重复启动。
Google 专用登录请设 dedicatedProfile="google" 和稳定非 global 的 ownerId。首次新建会返回私有 profileRef，务必保管，之后增补登录传回同一引用。仅本人在系统 Chrome 登录，正常关窗保留本机资料，不同步通用备份。登录终态回执的 reopen 是 web_human_browser_open 的完整私有参数，可直接用它无头重开。
普通临时窗口关闭后从其目录的阻网副本补读，列出已保存项目、未确认项和恢复情况；失败保留恢复来源。保存成功不代表目标账号已经登录，须重新访问目标页核实。`;

export const HumanBrowserOpenInputSchema = z.object({
    dedicatedProfile,
    profileRef,
    headless: z.boolean().optional().describe("Google 专用资料默认无头重开；仅显式 false 显示窗口。普通窗口只支持可见方式。"),
    startUrl: z.string().optional().describe("打开真实 Chrome 后进入的 URL；默认 about:blank"),
    restoreState,
    ownerId,
    waitMs: z.number().int().min(500).max(15000).optional().describe("等待 CDP 端点就绪的毫秒数，默认 2500"),
    background: z.boolean().optional().describe("Codex 侧可设为 true：后台启动 Chrome 并返回 taskId"),
    taskId: z.string().optional().describe("查询后台 open 任务的 taskId"),
    waitSeconds: z.number().int().min(0).max(600).optional().describe("单次查询最多等 45 秒，旧参数自动截短，不限制人工操作时长"),
});

export const humanOpenDescription = `打开一个可见的专用 Chrome 供用户登录、验证或处理弹窗。人工登录不倒计时。增补账号时请传明确 startUrl 和 restoreState=true。
返回 humanSessionId，后续可列出页面、查看保存状态、注册为 sessionId 继续交互。后台打开先返回 taskId，用相同 ownerId 查询。使用结束后关闭本次受管窗口；不自动接管日常浏览器。
Google 专用模式：dedicatedProfile="google"、专用登录返回的 profileRef、原 ownerId，默认 headless=true。只允许 Gmail 或 Google 账号首页。pages[].landing 区分账号选择、挑战、登录和邮箱域名；mail-origin 仅表示到达该域，并非登录证明。用明确 pageId 注册，后续网页工具传 sessionId 和 ownerId=返回的 pageOwnerId。web_human_browser_close 用原 ownerId 关窗保留资料；需登录或验证时交还本人。`;

export const humanCloseDescription = "关闭受管 Chrome 并返回最终保存和恢复状态；未确认时保留恢复资料。Google 专用模式保留独立目录，不同步到通用备份。外部附着只释放连接，不关闭外部浏览器。";
