import { randomUUID } from "crypto";
import { openDedicatedBrowser, type DedicatedBrowser } from "../dedicated-browser.js";
import { dedicatedLanding, DedicatedProfileError, type DedicatedOptions } from "../dedicated-profile.js";
import { registerDedicatedPage } from "../page-access.js";
import {
    cleanupTempProfile,
    connectCDP,
    launchSystemChrome,
    recoverClosedChromeStorage,
    releaseChromeRegistration,
    terminateOwnedChrome,
    type BrowserStorageSnapshotResult,
    type ChromeLaunchResult,
} from "../chrome-helper.js";
import { StorageSnapshotTracker } from "../storage-snapshot-tracker.js";
import { mergeStorageSnapshots, type OriginStorageEvidence, type StorageSnapshotIssue, type StorageCaptureEvidence } from "../storage-snapshot.js";
import { desktopManager } from "../desktop/manager.js";
import { connectControlledCdp, type ControlledCdpConnection, type CdpConnectionDiagnostics } from "../cdp-bridge.js";
import {
    acquireCdpSession, boundedPageRead, isPrivateAttachment, pageListUrl, publicCdpDiagnostics, readPageTitle,
    verifyCdpSession, type CdpConnector, type CdpSessionParams,
} from "../desktop/cdp-session.js";
import { normalizeOwnerId, sessionManager } from "../session.js";
import { getRequestContext } from "../request-context.js";
import { CLEANUP_PRIORITIES, registerCleanupHook } from "../runtime-registry.js";
import { detectHumanVerificationSignals, type HumanVerificationDetection } from "../human-verification.js";
import { logHumanVerificationAudit } from "../human-audit.js";
import { loginPageAvailable, loginTarget, restoreManualLogin } from "../manual-login-restore.js";

export interface HumanBrowserPageInfo {
    humanSessionId: string;
    pageId: string;
    title?: string;
    url?: string;
    landing?: ReturnType<typeof dedicatedLanding>["landing"];
    registeredSessionId?: string;
    alive: boolean;
    challenge?: HumanVerificationDetection;
}

export interface HumanBrowserSessionInfo {
    humanSessionId: string;
    ownerId: string;
    desktopSessionId?: string;
    source: "managed-chrome" | "cdp-attach";
    cdpPort?: number;
    endpoint?: string;
    connectionMode?: ControlledCdpConnection["connectionMode"];
    diagnostics?: CdpConnectionDiagnostics;
    storageSync: "enabled" | "disabled";
    dedicatedProfile?: "google";
    accountVerified?: false;
    preparationWarning?: string;
    createdAt: number;
    lastAccess: number;
    alive: boolean;
    cookieCount?: number;
    storageSnapshot?: {
        cookieCount: number;
        mergedCookieCount?: number;
        savedCookieCount?: number;
        savedAt?: string;
        capturedAt?: string;
        recoveryPending?: boolean;
        localStorageDomains: Array<{ domain: string; keyCount: number }>;
        errors: string[];
        cookieEvidence?: StorageCaptureEvidence;
        originEvidence?: OriginStorageEvidence[];
        issues?: StorageSnapshotIssue[];
        recoveryComplete?: boolean;
    };
    pages: HumanBrowserPageInfo[];
}

interface HumanBrowserSession {
    id: string;
    ownerId: string;
    desktopSessionId?: string;
    source: "managed-chrome" | "cdp-attach";
    chrome?: ChromeLaunchResult;
    dedicated?: DedicatedBrowser;
    pageOwnerId?: string;
    cdpBrowser: any;
    cdpPort?: number;
    endpoint?: string;
    createdAt: number;
    lastAccess: number;
    pages: Map<string, any>;
    registeredSessionIds: Map<string, string>;
    tracker?: StorageSnapshotTracker;
    connection?: ControlledCdpConnection;
    startUrl: string;
    recovery?: Promise<void>;
    recoveredSnapshot?: BrowserStorageSnapshotResult;
    recoveryPending: boolean;
    profileRetained?: boolean;
    preparationWarning?: string;
    removeListeners: () => void;
    closing?: Promise<boolean>;
}

export class HumanBrowserManager {
    private sessions = new Map<string, HumanBrowserSession>();
    private readonly readChallenge = boundedPageRead(page => this.detectPageChallenge(page));

    constructor(
        private readonly connect: CdpConnector = connectControlledCdp,
        private readonly desktop = desktopManager,
        private readonly cleanupProfile = cleanupTempProfile,
    ) {}

    async open(params: {
        startUrl?: string;
        ownerId?: string;
        waitMs?: number;
        restoreState?: boolean;
        dedicatedProfile?: "google";
        profileRef?: string;
        signal?: AbortSignal;
        headless?: boolean;
    }): Promise<HumanBrowserSessionInfo> {
        const ownerId = normalizeOwnerId(params.ownerId);
        if (params.dedicatedProfile !== undefined) return this.openDedicated(params);
        const restoreTarget = params.restoreState ? loginTarget(params.startUrl) : undefined;
        params.signal?.throwIfAborted();
        const chrome = await launchSystemChrome({
            startUrl: "about:blank",
            profilePrefix: "mcp-chrome-human",
            headless: params.headless === true,
        });
        let desktopSessionId: string | undefined;
        let cdpBrowser: any;
        let session: HumanBrowserSession | undefined;
        try {
            await waitForCdpReady(chrome.cdpPort, params.waitMs ?? 2500);
            cdpBrowser = await connectCDP(chrome.cdpPort);
            params.signal?.throwIfAborted();
            let preparedUrl = "about:blank";
            let preparationWarning: string | undefined;
            if (restoreTarget) {
                try {
                    if (!chrome.storageWriteState) throw new Error("登录恢复基线不可用");
                    preparedUrl = await restoreManualLogin(cdpBrowser.contexts()[0], restoreTarget, chrome.storageWriteState);
                    if (!preparedUrl) preparationWarning = "登录窗口已开始操作，未继续导入或跳转。";
                } catch {
                    preparationWarning = "原登录信息未完整导入，窗口仍可操作。请在本次窗口内核对目标站点和账号。";
                }
                params.signal?.throwIfAborted();
            }
            desktopSessionId = this.desktop.borrowCdp(cdpBrowser, ownerId, false);
            session = await this.createSession({
                ownerId,
                desktopSessionId,
                source: "managed-chrome",
                chrome,
                cdpBrowser,
                cdpPort: chrome.cdpPort,
                endpoint: `http://127.0.0.1:${chrome.cdpPort}`,
                startUrl: params.startUrl ?? "about:blank",
            });
            session.preparationWarning = preparationWarning;
            if (params.startUrl && params.startUrl !== "about:blank" && loginPageAvailable(cdpBrowser.contexts()[0], preparedUrl)) {
                const context = cdpBrowser.contexts()[0];
                const page = context.pages()[0] ?? await context.newPage();
                if (loginPageAvailable(context, preparedUrl)) {
                    try {
                        await page.goto(params.startUrl, { waitUntil: "domcontentloaded", timeout: 10_000 });
                    } catch {
                        session.preparationWarning ??= "目标网站尚未确认打开，请在本次窗口检查或手动访问。";
                    }
                }
            }
            params.signal?.throwIfAborted();
            return await this.describe(session.id, ownerId);
        } catch (error) {
            let cleanupAttempt: Promise<void> | undefined;
            const retryCleanup = (): Promise<void> => {
                if (cleanupAttempt) return cleanupAttempt;
                cleanupAttempt = (async () => {
                    if (session) {
                        session.removeListeners();
                        await session.tracker?.stop().catch(() => undefined);
                    }
                    if (desktopSessionId) await this.desktop.close(desktopSessionId, ownerId).catch(() => false);
                    if (cdpBrowser) await cdpBrowser.close().catch(() => undefined);
                    terminateOwnedChrome(chrome);
                    if (!await this.waitForOwnedExit(chrome)) throw new Error('owned process exit unconfirmed');
                    releaseChromeRegistration(chrome);
                    if (session) this.sessions.delete(session.id);
                })().finally(() => { cleanupAttempt = undefined; });
                return cleanupAttempt;
            };
            let cleanupFailed = false;
            await retryCleanup().catch(() => { cleanupFailed = true; });
            throw Object.assign(new Error(`${error instanceof Error ? error.message : String(error)}; owned recovery profile retained: ${chrome.tempProfile}${cleanupFailed ? '; owned process exit unconfirmed' : ''}`), { cleanupFailed, retryCleanup });
        }
    }

    async attach(params: CdpSessionParams & { allowStorageSync?: boolean }): Promise<HumanBrowserSessionInfo> {
        const ownerId = normalizeOwnerId(params.ownerId);
        const connection = await acquireCdpSession(params, this.connect);
        let desktopSessionId: string | undefined;
        let session: HumanBrowserSession | undefined;
        try {
            const syncStorage = params.allowStorageSync !== false && !getRequestContext()
                && params.port !== undefined && !params.endpoint && !params.browser && !params.userDataDir
                && !isPrivateAttachment(connection);
            desktopSessionId = this.desktop.borrowCdp(connection.browser, ownerId, !syncStorage);
            session = await this.createSession({
                ownerId,
                desktopSessionId,
                source: "cdp-attach",
                connection,
                syncStorage,
                cdpBrowser: connection.browser,
                cdpPort: connection.port,
                endpoint: connection.endpoint,
            });
            const result = await this.describe(session.id, ownerId);
            verifyCdpSession(connection.browser, params.signal);
            this.getSession(session.id, ownerId);
            return result;
        } catch (error) {
            if (session) {
                session.removeListeners();
                this.sessions.delete(session.id);
                await session.tracker?.stop().catch(() => undefined);
            }
            try {
                if (desktopSessionId) await this.desktop.close(desktopSessionId, ownerId);
            } finally {
                await connection.dispose();
            }
            throw error;
        }
    }

    private async openDedicated(params: DedicatedOptions & { signal?: AbortSignal }): Promise<HumanBrowserSessionInfo> {
        const ownerId = normalizeOwnerId(params.ownerId);
        const dedicated = await openDedicatedBrowser(params);
        let session: HumanBrowserSession | undefined;
        try {
            params.signal?.throwIfAborted();
            session = await this.createSession({
                ownerId, source: "managed-chrome",
                cdpBrowser: dedicated.browser, dedicated,
            });
            const info = await this.describe(session.id, ownerId);
            params.signal?.throwIfAborted();
            if (!info.alive) throw new DedicatedProfileError("PROFILE_BROWSER_FAILED");
            return info;
        } catch (error) {
            if (session) {
                await this.close(session.id, ownerId);
            } else {
                await dedicated.close();
            }
            throw error;
        }
    }

    async describe(humanSessionId: string, ownerId?: string): Promise<HumanBrowserSessionInfo> {
        const session = this.getSession(humanSessionId, ownerId);
        await this.recoverExitedSession(session);
        const pages = await this.refreshPages(session);
        const storageSnapshot = await this.snapshotStorage(session, "human-status");
        this.getSession(humanSessionId, ownerId);
        session.lastAccess = Date.now();
        return {
            humanSessionId: session.id,
            ownerId: session.ownerId,
            desktopSessionId: session.desktopSessionId,
            source: session.source,
            cdpPort: session.cdpPort,
            endpoint: session.endpoint,
            connectionMode: session.connection?.connectionMode,
            diagnostics: session.connection && { ...publicCdpDiagnostics(session.connection), defaultSyncStorage: !!session.tracker },
            storageSync: session.tracker ? "enabled" : "disabled",
            ...(session.dedicated ? { dedicatedProfile: "google" as const, accountVerified: false as const } : {}),
            ...(session.preparationWarning ? { preparationWarning: session.preparationWarning } : {}),
            createdAt: session.createdAt,
            lastAccess: session.lastAccess,
            alive: pages.some(page => page.alive),
            cookieCount: session.tracker ? storageSnapshot.cookieCount : undefined,
            storageSnapshot: session.tracker ? { ...this.publicStorageSnapshot(storageSnapshot), recoveryPending: session.recoveryPending } : undefined,
            pages,
        };
    }

    getPage(humanSessionId: string, pageId: string, ownerId: string): any | null {
        const session = this.getSession(humanSessionId, ownerId);
        const page = session.pages.get(pageId);
        return page && !page.isClosed() ? page : null;
    }

    peekStorage(humanSessionId: string, ownerId: string): NonNullable<HumanBrowserSessionInfo['storageSnapshot']> {
        const session = this.getSession(humanSessionId, ownerId);
        return { ...this.publicStorageSnapshot(this.storageSummary(session)), recoveryPending: session.recoveryPending };
    }

    async registerPage(humanSessionId: string, pageId: string | undefined, ownerId?: string): Promise<{
        humanSessionId: string;
        sessionId: string;
        pageOwnerId?: string;
        page: HumanBrowserPageInfo;
    }> {
        const session = this.getSession(humanSessionId, ownerId);
        const info = await this.describe(humanSessionId, session.ownerId);
        this.getSession(humanSessionId, ownerId);
        if (!session.tracker && !pageId) {
            throw new Error("外部浏览器或专用资料需要明确选择页面，请从当前页面列表选择 pageId 后注册");
        }
        const target = pageId
            ? info.pages.find(page => page.pageId === pageId)
            : info.pages.find(page => page.url && page.url !== "about:blank") ?? info.pages[0];
        if (!target) throw new Error(`human browser session ${humanSessionId} has no CDP page`);
        const targetPage = session.pages.get(target.pageId);
        if (!targetPage || targetPage.isClosed() || !session.cdpBrowser.isConnected()) throw new Error(`human browser page ${target.pageId} 不存在或已关闭`);
        const pageOwner = session.pageOwnerId ?? session.ownerId;
        let sessionId = session.registeredSessionIds.get(target.pageId);
        if (!sessionId || sessionManager.get(sessionId, pageOwner) !== targetPage) {
            sessionId = sessionManager.registerPage(targetPage, pageOwner, {
                privatePage: !!session.dedicated,
                ownership: "borrowed",
                closePolicy: "noop",
                browserSource: "cdp-attach-live",
            });
            session.registeredSessionIds.set(target.pageId, sessionId);
        }
        if (!session.dedicated) logHumanVerificationAudit({
            phase: "live_session_reused",
            url: session.tracker ? target.url : undefined,
            ownerId: session.ownerId,
            humanSessionId,
            sessionId,
            pageId: target.pageId,
            metadata: {
                source: session.source,
                closePolicy: "noop",
            },
        });
        await this.snapshotStorage(session, "human-register-page");
        const refreshed = await this.describe(humanSessionId, session.ownerId);
        const refreshedPage = refreshed.pages.find(item => item.pageId === target.pageId) ?? target;
        return {
            humanSessionId,
            sessionId,
            ...(session.pageOwnerId ? { pageOwnerId: session.pageOwnerId } : {}),
            page: {
                ...refreshedPage,
                registeredSessionId: sessionId,
            },
        };
    }

    async close(humanSessionId: string, ownerId?: string): Promise<boolean> {
        const session = this.sessions.get(humanSessionId);
        if (!session || session.ownerId !== normalizeOwnerId(ownerId)) return false;
        return session.closing ??= this.finishSession(session, true).catch(error => { session.closing = undefined; throw error; });
    }

    async closeWithReport(humanSessionId: string, ownerId?: string) {
        const session = this.sessions.get(humanSessionId);
        if (!session || session.ownerId !== normalizeOwnerId(ownerId)) return { closed: false };
        const closed = await this.close(humanSessionId, ownerId);
        if (session.dedicated) return { closed, storageSync: "disabled" as const, dedicatedProfile: "google" as const, profileRetained: true, accountVerified: false };
        if (!session.tracker) return { closed, storageSync: "disabled" as const };
        const storageSnapshot = this.publicStorageSnapshot(this.storageSummary(session));
        return { closed, storageSnapshot, profileRetained: session.profileRetained };
    }

    async detach(humanSessionId: string, ownerId?: string): Promise<boolean> {
        const session = this.sessions.get(humanSessionId);
        if (!session || session.ownerId !== normalizeOwnerId(ownerId)) return false;
        if (session.dedicated && session.cdpBrowser.isConnected()) throw new DedicatedProfileError("PROFILE_DETACH_UNSUPPORTED");
        return session.closing ??= this.finishSession(session, false).catch(error => { session.closing = undefined; throw error; });
    }

    private async finishSession(session: HumanBrowserSession, terminate: boolean): Promise<boolean> {
        session.removeListeners();
        await this.recoverExitedSession(session);
        const capturedBeforeClose = session.cdpBrowser.isConnected();
        const disconnectedWhileRunning = !capturedBeforeClose && session.chrome?.process.exitCode === null
            && session.chrome.process.signalCode === null;
        const onlineStorageErrors = (await session.tracker?.stop(capturedBeforeClose ? "human-close" : undefined))?.errors.length;
        if (session.recovery) await session.recovery;
        let profileRetained = Boolean(session.chrome || session.dedicated);
        const cleanupErrors: string[] = [];
        if (terminate && session.chrome && session.cdpBrowser.isConnected()) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
                (async () => {
                    const control = await session.cdpBrowser.newBrowserCDPSession();
                    await control.send("Browser.close");
                })().catch(() => undefined),
                new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); timer.unref(); }),
            ]).finally(() => { if (timer) clearTimeout(timer); });
        }
        for (const sessionId of session.registeredSessionIds.values()) {
            await sessionManager.close(sessionId, session.pageOwnerId ?? session.ownerId).catch(() => { cleanupErrors.push('registered session close failed'); return false; });
        }
        if (session.desktopSessionId) await this.desktop.close(session.desktopSessionId, session.ownerId).catch(() => { cleanupErrors.push('desktop session close failed'); });
        if (session.dedicated) await session.dedicated.close();
        else if (session.connection) await session.connection.dispose();
        else await session.cdpBrowser.close().catch(() => undefined);
        if (session.cdpBrowser.isConnected()) cleanupErrors.push('CDP disconnect unconfirmed');
        if (terminate && session.chrome) {
            let exited = await this.waitForOwnedExit(session.chrome, 2000);
            if (!exited) {
                terminateOwnedChrome(session.chrome);
                exited = await this.waitForOwnedExit(session.chrome);
            }
            if (!exited) cleanupErrors.push('owned process exit unconfirmed');
            if (exited) await this.recoverExitedSession(session);
            if (session.recovery) await session.recovery;
            const finalSnapshot = this.storageSummary(session);
            if (exited && !disconnectedWhileRunning && onlineStorageErrors === 0 && cleanupErrors.length === 0
                && session.recoveredSnapshot?.recoveryComplete === true
                && finalSnapshot.errors.length === 0 && session.recoveredSnapshot?.recoveryBrowserClosed === true) {
                profileRetained = !this.cleanupProfile(session.chrome.tempProfile);
                if (profileRetained) cleanupErrors.push(`owned profile cleanup failed; retained ${session.chrome.tempProfile}`);
            }
        }
        const snapshot = this.storageSummary(session);
        session.profileRetained = profileRetained;
        if (!terminate && session.chrome) session.chrome.process.unref();
        if (!session.dedicated) logHumanVerificationAudit({
            phase: "detached",
            ownerId: session.ownerId,
            humanSessionId: session.id,
            metadata: { source: session.source, savedAt: snapshot.savedAt, onlineStorageErrors, storageErrors: snapshot.errors.length,
                profileRetained },
        });
        if (cleanupErrors.length) throw new Error(`人工浏览器清理未确认：${cleanupErrors.join('; ')}`);
        if (session.chrome) releaseChromeRegistration(session.chrome);
        this.sessions.delete(session.id);
        return true;
    }

    private async waitForOwnedExit(chrome: ChromeLaunchResult, timeoutMs = 5000): Promise<boolean> {
        if (chrome.process.exitCode !== null || chrome.process.signalCode !== null) return true;
        return new Promise(resolve => {
            const finish = () => {
                clearTimeout(timer);
                chrome.process.removeListener("exit", finish);
                resolve(chrome.process.exitCode !== null || chrome.process.signalCode !== null);
            };
            const timer = setTimeout(finish, timeoutMs);
            timer.unref();
            chrome.process.once("exit", finish);
        });
    }

    async closeAll(): Promise<void> {
        for (const session of Array.from(this.sessions.values())) {
            await this.close(session.id, session.ownerId).catch(() => undefined);
        }
    }

    private async createSession(params: Pick<HumanBrowserSession,
        "ownerId" | "desktopSessionId" | "source" | "chrome" | "cdpBrowser" | "cdpPort" | "endpoint" | "connection" | "dedicated"> & { startUrl?: string; syncStorage?: boolean }): Promise<HumanBrowserSession> {
        const id = `human_${randomUUID()}`;
        const contexts = () => {
            if (!params.cdpBrowser.isConnected()) throw new Error("human browser disconnected");
            const active = params.cdpBrowser.contexts();
            if (!active.length) throw new Error("human browser contexts unavailable");
            return params.chrome ? active.slice(0, 1) : active;
        };
        let session: HumanBrowserSession;
        const tracker = params.dedicated || (!params.chrome && !params.syncStorage) ? undefined : new StorageSnapshotTracker({
            cookies: async () => {
                const cookies: any[] = [];
                for (const context of contexts()) cookies.push(...await context.cookies());
                return cookies;
            },
            pages: () => {
                const pages = contexts().flatMap((context: any) => context.pages());
                for (const page of pages) {
                    const url = page.url();
                    if (session && /^https?:\/\//.test(url)) session.startUrl = url;
                }
                return pages;
            },
            on: (event: string, listener: (...args: any[]) => void) => {
                for (const context of contexts()) context.on(event, listener);
            },
            removeListener: (event: string, listener: (...args: any[]) => void) => {
                for (const context of params.cdpBrowser.contexts()) context.removeListener(event, listener);
            },
        }, {
            reasonPrefix: "human-browser", writeState: params.chrome?.storageWriteState,
            live: params.chrome ? () => params.chrome!.process.exitCode === null && params.chrome!.process.signalCode === null
                && params.cdpBrowser.isConnected() && contexts()[0].pages().some((page: any) => !page.isClosed()) : undefined,
        });
        session = {
            id,
            createdAt: Date.now(),
            lastAccess: Date.now(),
            ...params,
            pages: new Map(),
            registeredSessionIds: new Map(),
            pageOwnerId: params.dedicated ? "private_" + randomUUID() : undefined,
            tracker,
            startUrl: params.startUrl ?? "about:blank",
            recoveryPending: false,
            removeListeners: () => undefined,
        };
        const disconnected = () => {
            if (!tracker) {
                void this.detach(id, params.ownerId).catch(() => undefined);
                return;
            }
            void tracker.stop().catch(() => undefined);
            void this.recoverExitedSession(session).catch(() => undefined);
        };
        params.cdpBrowser.once("disconnected", disconnected);
        params.chrome?.process.once("exit", disconnected);
        session.removeListeners = () => {
            params.cdpBrowser.removeListener("disconnected", disconnected);
            params.chrome?.process.removeListener("exit", disconnected);
        };
        try {
            await tracker?.start();
            verifyCdpSession(params.cdpBrowser);
            this.sessions.set(id, session);
        } catch (error) {
            session.removeListeners();
            await tracker?.stop().catch(() => undefined);
            throw error;
        }
        return session;
    }

    private getSession(humanSessionId: string, ownerId?: string): HumanBrowserSession {
        const session = this.sessions.get(humanSessionId);
        if (!session || session.closing || session.ownerId !== normalizeOwnerId(ownerId)) {
            throw new Error(`human browser session ${humanSessionId} 不存在、已关闭或 ownerId 不匹配`);
        }
        return session;
    }

    private async refreshPages(session: HumanBrowserSession): Promise<HumanBrowserPageInfo[]> {
        const activePages = session.cdpBrowser.isConnected()
            ? session.cdpBrowser.contexts().flatMap((context: any) => context.pages()) : [];
        for (const [pageId, page] of Array.from(session.pages.entries())) {
            if (!activePages.includes(page) || page.isClosed()) {
                const registered = session.registeredSessionIds.get(pageId);
                if (registered) await sessionManager.close(registered, session.pageOwnerId ?? session.ownerId).catch(() => false);
                session.pages.delete(pageId);
                session.registeredSessionIds.delete(pageId);
            }
        }
        for (const page of activePages) {
            if ([...session.pages.values()].includes(page)) continue;
            if (session.dedicated) registerDedicatedPage(page, dedicatedLanding);
            session.pages.set(`human_page_${randomUUID()}`, page);
        }

        return Promise.all(Array.from(session.pages, async ([pageId, page]): Promise<HumanBrowserPageInfo> => {
            const alive = !page.isClosed();
            const url = alive ? pageListUrl(page, !session.tracker) : "";
            if (session.tracker && /^https?:\/\//.test(url)) session.startUrl = url;
            const [title, challenge] = alive && session.tracker
                ? await Promise.all([readPageTitle(page), this.readChallenge(page)])
                : [undefined, undefined];
            return {
                humanSessionId: session.id,
                pageId,
                title,
                ...(session.dedicated ? dedicatedLanding(url) : { url }),
                registeredSessionId: session.registeredSessionIds.get(pageId),
                alive,
                challenge,
            };
        }));
    }

    private async detectPageChallenge(page: any): Promise<HumanVerificationDetection> {
        const snapshot = await page.evaluate(() => ({
            title: document.title || "",
            visibleText: document.body?.innerText || "",
            html: (document.documentElement?.outerHTML || "").slice(0, 120_000),
            scriptUrls: Array.from(document.scripts).map(script => script.src || "").filter(Boolean),
            iframeUrls: Array.from(document.querySelectorAll("iframe")).map(iframe => iframe.getAttribute("src") || "").filter(Boolean),
        })).catch(() => ({
            title: "",
            visibleText: "",
            html: "",
            scriptUrls: [] as string[],
            iframeUrls: [] as string[],
        }));
        return detectHumanVerificationSignals({
            url: page.url(),
            title: snapshot.title,
            visibleText: snapshot.visibleText,
            html: snapshot.html,
            scriptUrls: snapshot.scriptUrls,
            iframeUrls: snapshot.iframeUrls,
        });
    }

    private async snapshotStorage(session: HumanBrowserSession, reason: string): Promise<BrowserStorageSnapshotResult> {
        if (session.cdpBrowser.isConnected() && !session.closing) await session.tracker?.capture(reason);
        return this.storageSummary(session);
    }

    private storageSummary(session: HumanBrowserSession): BrowserStorageSnapshotResult {
        if (!session.tracker) {
            return { reason: "storage-sync-disabled", cookies: [], cookieCount: 0, savedCookieCount: 0, localStorageDomains: [], errors: [] };
        }
        const tracked = session.tracker.summary();
        const recovered = session.recoveredSnapshot;
        if (!recovered) return tracked;
        return mergeStorageSnapshots(tracked, recovered);
    }

    private async recoverExitedSession(session: HumanBrowserSession): Promise<void> {
        const tracker = session.tracker;
        if (!tracker || !session.chrome || (session.chrome.process.exitCode === null && session.chrome.process.signalCode === null)) return;
        if (!session.recovery) {
            session.recoveryPending = true;
            session.recovery = (async () => {
                await tracker.stop();
                const tracked = tracker.summary();
                session.recoveredSnapshot = await recoverClosedChromeStorage(session.chrome!, session.startUrl, {
                    origins: tracked.observedOrigins, originTrackingComplete: tracked.originTrackingComplete ?? false,
                    writeState: tracker.writeState,
                });
            })().catch(() => {
                const summary = tracker.summary();
                session.recoveredSnapshot = { ...summary, errors: [...summary.errors, "owned profile recovery failed; profile retained"] };
            }).finally(() => {
                session.recoveryPending = false;
                session.removeListeners();
                tracker.releasePrivateState();
                if (session.recoveredSnapshot) session.recoveredSnapshot.cookies = [];
            });
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            session.recovery,
            new Promise<void>(resolve => { timer = setTimeout(resolve, 20_000); timer.unref(); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
    }

    private publicStorageSnapshot(snapshot: BrowserStorageSnapshotResult): NonNullable<HumanBrowserSessionInfo["storageSnapshot"]> {
        return {
            cookieCount: snapshot.cookieCount,
            mergedCookieCount: snapshot.mergedCookieCount,
            savedCookieCount: snapshot.savedCookieCount,
            savedAt: snapshot.savedAt,
            capturedAt: snapshot.capturedAt,
            localStorageDomains: snapshot.localStorageDomains,
            errors: snapshot.errors,
            cookieEvidence: snapshot.cookieEvidence,
            originEvidence: snapshot.originEvidence,
            issues: snapshot.issues,
            recoveryComplete: snapshot.recoveryComplete,
        };
    }
}

async function waitForCdpReady(port: number, waitMs: number): Promise<void> {
    const deadline = Date.now() + waitMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/version`);
            if (response.ok) return;
            lastError = new Error(`HTTP ${response.status}`);
        } catch (error) {
            lastError = error;
        }
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error(`CDP endpoint did not become ready on port ${port}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export const humanBrowserManager = new HumanBrowserManager();
registerCleanupHook("human-browser", CLEANUP_PRIORITIES.humanBrowser, () => humanBrowserManager.closeAll());
