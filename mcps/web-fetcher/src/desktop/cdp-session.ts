import type { Page } from "playwright";
import type { ConnectControlledCdpParams, ControlledCdpConnection, CdpConnectionDiagnostics } from "../cdp-bridge.js";
import { CdpAttachError } from "../cdp-endpoint.js";
import { getRequestContext, remainingRequestMs, throwIfRequestExpired } from "../request-context.js";

export type CdpSessionParams = Pick<ConnectControlledCdpParams,
    "browser" | "userDataDir" | "endpoint" | "port" | "timeoutMs" | "signal"> & { ownerId?: string };

export type CdpConnector = (params: ConnectControlledCdpParams) => Promise<ControlledCdpConnection>;

export function verifyCdpSession(browser: Pick<ControlledCdpConnection["browser"], "isConnected">, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    throwIfRequestExpired();
    if (!browser.isConnected()) {
        throw new CdpAttachError({
            code: "ENDPOINT_UNREACHABLE", category: "network", retryable: true,
            message: "附着尚未完成，浏览器已断开。",
            hint: "请先检查浏览器和调试授权是否仍在，再决定是否重新连接。",
        });
    }
}

export async function acquireCdpSession(params: CdpSessionParams, connect: CdpConnector): Promise<ControlledCdpConnection> {
    throwIfRequestExpired();
    const requestSignal = getRequestContext()?.signal;
    const callerSignal = params.signal ?? requestSignal;
    callerSignal?.throwIfAborted();
    const timeoutMs = Math.min(90_000, Math.max(1_000, params.timeoutMs ?? 45_000), Math.floor(remainingRequestMs(120_000)) - 3000);
    const timeoutError = () => new CdpAttachError({
        code: "CONNECT_TIMEOUT", category: "timeout", retryable: true,
        message: "附着未能在请求期限内完成，未注册页面。",
        hint: "请检查浏览器和调试许可状态，不要并发重试。",
    });
    if (timeoutMs < 1000) throw timeoutError();
    const controller = new AbortController();
    const cancel = () => controller.abort(callerSignal?.reason);
    callerSignal?.addEventListener("abort", cancel, { once: true });
    const deadline = setTimeout(() => controller.abort(timeoutError()), timeoutMs + 250);
    try {
        const signal = controller.signal;
        const pending = connect({
            browser: params.browser, userDataDir: params.userDataDir, port: params.port,
            endpoint: params.endpoint, timeoutMs, signal, preserveBrowserDefaults: true,
        });
        const cancelled = new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        const connection = await Promise.race([pending, cancelled]).catch(error => {
            if (signal.aborted) void pending.then(late => late.dispose()).catch(() => undefined);
            throw error;
        });
        try {
            verifyCdpSession(connection.browser, signal);
            return connection;
        } catch (error) {
            await connection.dispose();
            throw error;
        }
    } finally {
        clearTimeout(deadline);
        callerSignal?.removeEventListener("abort", cancel);
    }
}

export function isPrivateAttachment(connection: ControlledCdpConnection): boolean {
    return connection.connectionMode !== "legacy-http" || !connection.defaultSyncStorage || connection.diagnostics.fromDevToolsActivePort;
}

export function publicCdpDiagnostics(connection: ControlledCdpConnection): CdpConnectionDiagnostics {
    const { diagnostics } = connection;
    return {
        ...diagnostics,
        defaultSyncStorage: !isPrivateAttachment(connection),
        skippedTargets: diagnostics.skippedTargets.map(({ reason }) => ({ reason })),
    };
}

export function pageListUrl(page: Page, metadataOnly: boolean): string {
    const url = page.url();
    if (!metadataOnly || url === "about:blank") return url;
    try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin + parsed.pathname;
        return parsed.protocol;
    } catch {
        return "";
    }
}

export function boundedPageRead<Result>(read: (page: Page) => Promise<Result>, waitMs = 800) {
    const pending = new WeakMap<Page, Promise<Result | undefined>>();
    return (page: Page): Promise<Result | undefined> => {
        const existing = pending.get(page);
        if (existing) return existing;
        const result = new Promise<Result | undefined>(resolve => {
            const timer = setTimeout(() => resolve(undefined), waitMs);
            void Promise.resolve().then(() => read(page)).then(resolve, () => resolve(undefined)).finally(() => {
                clearTimeout(timer);
                pending.delete(page);
            });
        });
        pending.set(page, result);
        return result;
    };
}

export const readPageTitle = boundedPageRead(page => page.title());
