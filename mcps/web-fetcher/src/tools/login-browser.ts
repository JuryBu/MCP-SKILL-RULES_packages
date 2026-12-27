import type { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { touchActivity } from "../lifecycle.js";
import { runLoginBrowserSession, type LoginSessionResult } from "../login-session.js";
import { LoginBrowserInputSchema, loginBrowserDescription } from "../manual-login-input.js";
import { loginTarget } from "../manual-login-restore.js";
import { getRequestContext, remainingRequestMs } from "../request-context.js";
import {
    cancelBackgroundTask, listBackgroundTasks, startBackgroundTask, waitForBackgroundTask, type BackgroundTask,
} from "../background-tasks.js";
import { CLEANUP_PRIORITIES, registerCleanupHook } from "../runtime-registry.js";

type LoginBrowserInput = z.infer<typeof LoginBrowserInputSchema>;
const active = new Map<string, string>();

registerCleanupHook("manual-login", CLEANUP_PRIORITIES.humanBrowser, async () => {
    await Promise.allSettled([...active].map(([taskId, owner]) => cancelBackgroundTask(taskId, owner)));
});

function failure(code: string, message: string, hint: string, taskId?: string) {
    return {
        content: [{ type: "text" as const, text: `### 登录未确认（${code}）\n\n${message}\n\n${hint}` }],
        structuredContent: { ok: false, taskId, error: { code, message, hint, retryable: false } },
    };
}

async function formatLogin(result: LoginSessionResult): Promise<{ text: string; complete: boolean }> {
    const snapshot = result.snapshot;
    const saved = snapshot.savedCookieCount > 0 || snapshot.localStorageDomains.length > 0;
    const warnings = [...snapshot.errors];
    const labels = { saved: "已写入", empty: "读取为空", "capture-failed": "读取失败", "persist-failed": "写入失败", pending: "待确认" };
    const cookie = snapshot.cookieEvidence;
    if (saved || cookie?.deletedCount || cookie?.acceptedCount) {
        try {
            const { browserManager } = await import("../browser.js");
            await browserManager.refreshAuthState();
        } catch {
            warnings.push("共享浏览器登录态刷新失败，备份仍保留；下次访问需重新检查登录状态");
        }
    }
    const complete = saved && snapshot.recoveryComplete === true && result.browserClosed && !result.recoveryProfile && !warnings.length;
    const text = [
        result.timedOut ? "人工操作已达到指定期限，已尝试保存。" : "本次人工浏览器会话已结束。",
        result.browserClosed ? "本次浏览器已关闭。" : "⚠️ 浏览器退出尚未确认，已保留专用目录。",
        saved
            ? `会话期间已写入或核对 ${snapshot.savedCookieCount} 个 Cookie，localStorage ${snapshot.localStorageDomains.length} 个来源；最近确认 ${snapshot.savedAt ?? "未知"}。`
            : "本次尚未确认写入新的 Cookie/localStorage。",
        ...(cookie ? [`最终 Cookie：${labels[cookie.status]}，读取 ${cookie.keyCount} 项。`] : []),
        ...(cookie?.retainedSessionCount ? [`另有 ${cookie.retainedSessionCount} 个会话 Cookie 沿用关窗前已保存的值，不计入关窗后读取数。`] : []),
        ...(cookie?.unconfirmedCount ? [`另有 ${cookie.unconfirmedCount} 项无法确认，本次已写入 ${cookie.acceptedCount ?? 0} 项变更。`] : []),
        ...(snapshot.originEvidence ?? []).map(entry => `localStorage ${entry.origin}：${labels[entry.status]}，读取 ${entry.keyCount} 项。`),
        complete ? "关窗后的已知来源恢复已完成。请实际访问目标页面核对当前账号和页面。"
            : !saved && snapshot.recoveryComplete ? "已完成读取，但没有可确认的登录资料。请实际访问目标页面核对。"
            : "关窗后的完整恢复仍待确认，请查看具体来源和警告。",
        ...warnings.map(warning => `⚠️ ${warning}`),
        ...(result.recoveryProfile ? [`恢复来源已保留：${result.recoveryProfile}。请先核对保存结果，不要删除目录或重复扫码。`] : []),
        ...(snapshot.recoveryWorkingCopy ? ["恢复副本已保留，待核对退出和清理。"] : []),
    ].join("\n");
    return { text, complete };
}

function report(task: BackgroundTask | null) {
    if (!task || task.kind !== "web-login") {
        return failure("LOGIN_TASK_NOT_FOUND", "登录任务不存在、已过期或不属于当前调用者。", "请核对原 taskId、ownerId 和窗口状态，别重复打开。");
    }
    const taskId = task.id;
    if (task.status === "error" || task.cleanupStatus === "failed") {
        return failure("LOGIN_TASK_FAILED", "启动、保存或关闭未能确认。", "请核对原登录窗口和保留目录，先检查实际登录状态。", taskId);
    }
    if (task.status === "cancelled") {
        return failure("LOGIN_CANCELLED", "登录任务已取消。", "已结束本任务的等待，请核对实际保存状态。", taskId);
    }
    if (task.status === "done") {
        if (task.metadata?.complete !== true) {
            return failure("LOGIN_SAVE_INCOMPLETE", task.result ?? "保存未确认。", "先重新访问目标页核对，缺项时检查保留目录。", taskId);
        }
        return {
            content: [{ type: "text" as const, text: task.result ?? "本次登录窗口已结束。" }],
            structuredContent: { ok: true, taskId, status: task.status, storageConfirmed: true, accountVerified: false },
        };
    }
    const phase = task.status === "cancelling" ? "正在保存并关闭本次登录窗口。"
        : task.phase === "queued" ? "登录任务已排队，尚未打开窗口。"
        : String(task.metadata?.loginMessage ?? "登录任务运行中。人工操作没有倒计时，完成后可以关闭本次专用窗口。");
    return {
        content: [{ type: "text" as const, text: `${phase}\ntaskId: ${taskId}\n请沿用原 taskId 和 ownerId，每次 waitSeconds=30–45 查询，不用重复开窗。` }],
        structuredContent: { taskId, status: task.status, phase: task.phase, completed: false },
    };
}

export function registerLoginBrowser(server: McpServer, options?: { runSession?: typeof runLoginBrowserSession }): void {
    server.registerTool("web_login_browser", {
        title: "打开浏览器登录",
        description: loginBrowserDescription,
        inputSchema: LoginBrowserInputSchema.shape,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async (params: LoginBrowserInput) => {
        touchActivity();
        const owner = params.ownerId?.trim() || "global";
        const strictOwner = owner !== "global";
        if (params.cancel && (!params.taskId || !strictOwner)) {
            return failure("LOGIN_OWNER_REQUIRED", "取消需要原 taskId 和创建时的非 global ownerId。", "没有创建者标识时请手动关窗。");
        }
        const wait = (seconds: number) => Math.min(seconds, 45, Math.max(0, (remainingRequestMs(47000) - 1500) / 1000));
        if (params.taskId) {
            const existing = await waitForBackgroundTask(params.taskId, 0, owner);
            if (existing?.kind !== "web-login") return report(null);
            if (params.cancel) {
                if (!existing.strictOwner || existing.ownerId !== owner) return report(null);
                void cancelBackgroundTask(existing.id, owner).catch(() => undefined);
            }
            return report(await waitForBackgroundTask(existing.id, wait(params.waitSeconds ?? 0), owner));
        }
        const startUrl = params.startUrl || "about:blank";
        try {
            if (params.restoreState || startUrl !== "about:blank") loginTarget(startUrl);
        } catch {
            return failure("LOGIN_TARGET_REQUIRED", "恢复登录需要明确的 HTTP(S) 站点，网址不能包含账号密码。", "请核对 startUrl，空白新窗口请省略 restoreState。");
        }
        if (strictOwner) {
            const existing = listBackgroundTasks("web-login", owner).find(task => task.status === "running" || task.status === "cancelling");
            if (existing) return report(existing);
        }
        let running: Promise<LoginSessionResult> | undefined;
        const task = startBackgroundTask("web-login", async control => {
            const context = getRequestContext();
            if (context?.toolName === "web-login.background") context.deadline = Infinity;
            try {
                running = (options?.runSession ?? runLoginBrowserSession)(startUrl, {
                    restoreState: params.restoreState, signal: control.signal,
                    onProgress: loginMessage => control.updateMetadata({ loginMessage }),
                });
                const result = await running;
                const formatted = await formatLogin(result);
                control.updateMetadata({ complete: formatted.complete });
                return formatted.text;
            } catch {
                throw new Error("本人登录窗口未能完成，请核对专用目录和保存状态");
            } finally {
                active.delete(task.id);
            }
        }, {
            ownerId: owner, strictOwner,
            onCancel: async () => {
                active.delete(task.id);
                const result = await running;
                if (result && !result.browserClosed) throw new Error("登录窗口退出未确认");
            },
        });
        active.set(task.id, owner);
        if (params.background === false) return report(await waitForBackgroundTask(task.id, wait(params.waitSeconds ?? 30), owner));
        return report(task);
    });
}
