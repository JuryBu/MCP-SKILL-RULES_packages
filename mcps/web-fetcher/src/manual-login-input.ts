import { z } from "zod";

const restoreState = z.boolean().optional().describe("设为 true 可在打开网页前加载起始站点已有登录，用于增补账号；需给定 HTTP(S) startUrl。默认空白新窗口。");
const ownerId = z.string().trim().min(1).optional().describe("持久资源所有者标识；共享后端请用稳定的对话 ID，后续查询和取消沿用同一标识。");

export const LoginBrowserInputSchema = z.object({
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
关闭后从本次专用目录的阻网副本补读，列出已保存项目、未确认项和恢复情况；失败保留恢复来源。保存成功不代表目标账号已经登录，须重新访问目标页核实。`;

export const HumanBrowserOpenInputSchema = z.object({
    startUrl: z.string().optional().describe("打开真实 Chrome 后进入的 URL；默认 about:blank"),
    restoreState,
    ownerId,
    waitMs: z.number().int().min(500).max(15000).optional().describe("等待 CDP 端点就绪的毫秒数，默认 2500"),
    background: z.boolean().optional().describe("Codex 侧可设为 true：后台启动 Chrome 并返回 taskId"),
    taskId: z.string().optional().describe("查询后台 open 任务的 taskId"),
    waitSeconds: z.number().int().min(0).max(600).optional().describe("单次查询最多等 45 秒，旧参数自动截短，不限制人工操作时长"),
});

export const humanOpenDescription = `打开一个可见的专用 Chrome 供用户登录、验证或处理弹窗。人工登录不倒计时。增补账号时请传明确 startUrl 和 restoreState=true。
返回 humanSessionId，后续可列出页面、查看保存状态、注册为 sessionId 继续交互。后台打开先返回 taskId，用相同 ownerId 查询。使用结束后关闭本次受管窗口；不自动接管日常浏览器。`;

export const humanCloseDescription = "关闭受管 Chrome 并返回最终保存和恢复状态；未确认时保留恢复资料。外部附着只释放连接，不关闭外部浏览器。";
