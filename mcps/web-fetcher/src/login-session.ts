import { touchActivity } from "./lifecycle.js";
import {
    launchSystemChrome, connectCDP, waitForChromeClose, terminateOwnedChrome, cleanupTempProfile, releaseChromeRegistration,
    recoverClosedChromeStorage, StorageWriteState, type BrowserStorageSnapshotResult,
    type ChromeLaunchResult,
} from "./chrome-helper.js";
import { StorageSnapshotTracker } from "./storage-snapshot-tracker.js";
import { mergeStorageSnapshots } from "./storage-snapshot.js";
import { loginPageAvailable, loginTarget, restoreManualLogin } from "./manual-login-restore.js";
import { cookiesForOrigin } from "./storage-delta.js";

export interface LoginSessionResult {
    snapshot: BrowserStorageSnapshotResult;
    timedOut: boolean;
    recoveryProfile?: string;
    browserClosed: boolean;
}

async function bounded<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    try {
        return await Promise.race([promise, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("login operation deadline")), Math.max(1, timeoutMs));
        })]);
    } finally {
        clearTimeout(timer!);
    }
}

interface LoginSessionOptions {
    initialCookies?: any[]; profilePrefix?: string; maxRunMs?: number;
    restoreState?: boolean;
    signal?: AbortSignal;
    onProgress?: (message: string) => void;
}

interface LoginSessionDependencies {
    launch?: typeof launchSystemChrome;
    connect?: typeof connectCDP;
    createTracker?: (context: any) => StorageSnapshotTracker;
}

async function runSession(startUrl: string, options: LoginSessionOptions | undefined, dependencies: LoginSessionDependencies): Promise<LoginSessionResult> {
    options?.signal?.throwIfAborted();
    const restoreTarget = options?.restoreState ? loginTarget(startUrl) : undefined;
    const maxRunMs = options?.maxRunMs === undefined ? undefined : Math.max(1, Math.min(600_000, options.maxRunMs));
    const prefix = options?.profilePrefix === "mcp-chrome-uav" ? "mcp-chrome-uav" : "mcp-chrome-login";
    const writeState = new StorageWriteState();
    const launching = (dependencies.launch ?? launchSystemChrome)({ startUrl: "about:blank", profilePrefix: prefix, storageWriteState: writeState });
    let chrome: ChromeLaunchResult;
    try {
        chrome = await bounded(launching, 15_000);
    } catch (error) {
        void launching.then(lateChrome => {
            terminateOwnedChrome(lateChrome);
            releaseChromeRegistration(lateChrome);
        }).catch(() => undefined);
        throw error;
    }
    const deadline = maxRunMs === undefined ? Infinity : Date.now() + maxRunMs;
    const closed = waitForChromeClose(chrome.process);
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<"timeout" | "cancelled">(resolve => {
        if (maxRunMs !== undefined) timeoutTimer = setTimeout(() => resolve("timeout"), maxRunMs);
        onAbort = () => resolve("cancelled");
        if (options?.signal?.aborted) onAbort();
        else options?.signal?.addEventListener("abort", onAbort, { once: true });
    });
    const heartbeat = setInterval(touchActivity, 20_000);
    heartbeat.unref();
    let browser: any;
    let tracker: StorageSnapshotTracker | undefined;
    let timedOut = false;
    let snapshot: BrowserStorageSnapshotResult = { reason: "login", cookieCount: 0, savedCookieCount: 0, cookies: [], localStorageDomains: [], errors: [] };
    const warnings: string[] = [];
    let finalStateSaved = false;
    let recoveryClosed = true;
    try {
      try {
        const attachDeadline = Math.min(deadline, Date.now() + 10_000);
        while (!options?.signal?.aborted && Date.now() < attachDeadline && chrome.process.exitCode === null && chrome.process.signalCode === null) {
            try {
                browser = await (dependencies.connect ?? connectCDP)(chrome.cdpPort, Math.min(1000, attachDeadline - Date.now()));
                break;
            } catch {
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        }
        if (browser?.contexts()[0]) {
            const context = browser.contexts()[0];
            let preparedUrl = "about:blank";
            if (!loginPageAvailable(context)) {
                warnings.push("登录窗口已开始操作，未导入旧值或跳转页面。");
            } else if (restoreTarget) {
                try {
                    preparedUrl = await restoreManualLogin(context, restoreTarget, writeState);
                    if (!preparedUrl) warnings.push("登录窗口已开始操作，未继续导入或跳转。");
                } catch {
                    warnings.push("未能完整恢复原登录信息，请在本次窗口核对账号。");
                }
            } else if (options?.initialCookies) {
                const initial = cookiesForOrigin(options.initialCookies, loginTarget(startUrl));
                await bounded(context.addCookies(initial), 3000).catch(() => {
                    warnings.push("初始 Cookie 导入失败，人工窗口继续保留，可直接完成登录");
                });
            }
            tracker = dependencies.createTracker?.(context) ?? new StorageSnapshotTracker(context, {
                reasonPrefix: prefix, intervalMs: 2000, writeState,
                live: () => chrome.process.exitCode === null && chrome.process.signalCode === null
                    && browser.isConnected() && context.pages().some((page: any) => !page.isClosed()),
            });
            await tracker.start();
            if (!options?.signal?.aborted && startUrl !== "about:blank" && loginPageAvailable(context, preparedUrl)) {
                const page = context.pages()[0] ?? await bounded<any>(context.newPage(), 1000);
                if (loginPageAvailable(context, preparedUrl)) {
                    await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: Math.max(1, Math.min(5000, deadline - Date.now())) })
                        .catch(() => options?.onProgress?.("目标网页尚未确认打开，请在本次窗口内检查或手动访问。"));
                }
            }
        } else {
            warnings.push("CDP 未连接，请在本次专用窗口手动访问目标页；关闭后尝试恢复，尚未确认保存");
        }
      } catch {
          warnings.push("登录采样准备失败，人工窗口继续保留；关闭后尝试恢复本次专用 profile");
      }
        if (warnings.length) options?.onProgress?.(warnings.join(" "));
        const outcome = await Promise.race([closed.then(() => "closed" as const), interrupted]);
        timedOut = outcome === "timeout";
        if (tracker) {
            try {
                snapshot = await tracker.stop(outcome === "closed" ? undefined : `login-${outcome}-before-close`);
            } catch {
                warnings.push("最终采样失败，将保留未确认的恢复来源");
            }
        }
    } finally {
        clearTimeout(timeoutTimer);
        if (onAbort) options?.signal?.removeEventListener("abort", onAbort);
        clearInterval(heartbeat);
        if (chrome.process.exitCode === null && chrome.process.signalCode === null) {
            if (browser) {
                try {
                    const session = await bounded<any>(browser.newBrowserCDPSession(), 1000);
                    await bounded(session.send("Browser.close"), 2000);
                } catch { }
            }
            await bounded(closed, 7500).catch(() => undefined);
            if (chrome.process.exitCode === null && chrome.process.signalCode === null) terminateOwnedChrome(chrome);
            await bounded(closed, 3000).catch(() => undefined);
        }
        if (browser) await bounded(Promise.resolve(browser.close()), 1000).catch(() => undefined);
    }
    const originalClosed = chrome.process.exitCode !== null || chrome.process.signalCode !== null;
    if (originalClosed) {
        const liveIncomplete = snapshot.errors.length > 0;
        const recovered = await recoverClosedChromeStorage(chrome, startUrl, {
            origins: snapshot.observedOrigins,
            originTrackingComplete: snapshot.originTrackingComplete ?? false,
            writeState,
        });
        snapshot = mergeStorageSnapshots(snapshot, recovered);
        recoveryClosed = recovered.recoveryBrowserClosed !== false;
        finalStateSaved = !liveIncomplete && snapshot.recoveryComplete === true && snapshot.errors.length === 0 && recoveryClosed
            && Boolean(snapshot.savedAt || snapshot.originTrackingComplete);
    }
    snapshot.errors.push(...warnings);
    const browserClosed = originalClosed && recoveryClosed;
    let profileRemoved = false;
    if (browserClosed && finalStateSaved && snapshot.errors.length === 0) {
        profileRemoved = cleanupTempProfile(chrome.tempProfile);
        if (!profileRemoved) snapshot.errors.push("recovery: cleanup failed (original-profile-retained)");
    }
    if (browserClosed) releaseChromeRegistration(chrome);
    return {
        snapshot, timedOut, browserClosed,
        recoveryProfile: profileRemoved ? undefined : chrome.tempProfile,
    };
}

export function createLoginSessionRunner(dependencies: LoginSessionDependencies = {}) {
    return (startUrl: string, options?: LoginSessionOptions) => runSession(startUrl, options, dependencies);
}

export const runLoginBrowserSession = createLoginSessionRunner();
