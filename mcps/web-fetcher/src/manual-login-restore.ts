import { randomUUID } from "node:crypto";
import type { BrowserContext, Page, Route } from "playwright";
import type { StorageWriteState } from "./chrome-helper.js";

export function loginTarget(url?: string): URL {
    try {
        const target = new URL(url ?? "");
        if (["http:", "https:"].includes(target.protocol) && !target.username && !target.password) return target;
    } catch {}
    throw new Error("请提供不含账号或密码的 HTTP(S) 起始网址");
}

export function loginPageAvailable(context: BrowserContext, allowedUrl = "about:blank"): boolean {
    if (!allowedUrl) return false;
    const pages = context.pages();
    return pages.length === 0 || (pages.length === 1 && pages[0].url() === allowedUrl);
}

export async function restoreManualLogin(context: BrowserContext, target: URL, state: StorageWriteState): Promise<string> {
    if (!loginPageAvailable(context)) throw new Error("登录窗口已被使用，未导入旧值");
    const entries = state.storageForRestore(target);
    const cookies = state.cookiesForRestore(target);
    if (cookies.length) {
        let release!: () => void;
        let navigating = false;
        const prepared = new Promise<void>(resolve => { release = resolve; });
        const holdNavigation = async (route: Route) => {
            if (route.request().isNavigationRequest()) {
                navigating = true;
                await prepared;
            }
            await route.fallback().catch(() => undefined);
        };
        await context.route("**/*", holdNavigation);
        try {
            const existing = await context.cookies(target.href);
            if (navigating || existing.length || !loginPageAvailable(context)) return "";
            await context.addCookies(cookies);
        } finally {
            release();
            await context.unroute("**/*", holdNavigation);
        }
        if (navigating || !loginPageAvailable(context)) return "";
    }
    if (!entries || !Object.keys(entries).length) return "about:blank";
    const page: Page = context.pages()[0] ?? await context.newPage();
    if (!loginPageAvailable(context)) throw new Error("登录窗口已被使用，未覆盖当前页面");
    const url = new URL("/.web-fetcher-restore-" + randomUUID(), target.origin).href;
    let served = false;
    const serve = async (route: Route) => {
        const request = route.request();
        if (request.url() !== url || request.frame() !== page.mainFrame() || !request.isNavigationRequest()) {
            await route.abort();
            return;
        }
        served = true;
        await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>准备登录</title>",
            headers: { "cache-control": "no-store", "content-security-policy": "default-src 'none'" } });
    };
    await page.route(url, serve);
    try {
        if (!loginPageAvailable(context)) throw new Error("登录窗口已被使用，未覆盖当前页面");
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 5000 });
        if (!served || page.url() !== url) throw new Error("无法确认本次登录的恢复来源");
        await page.evaluate(({ expected, values }) => {
            if (location.href !== expected || window !== window.top) throw new Error("登录准备页已改变");
            for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
        }, { expected: url, values: entries });
        return url;
    } finally {
        await page.unroute(url, serve);
    }
}
