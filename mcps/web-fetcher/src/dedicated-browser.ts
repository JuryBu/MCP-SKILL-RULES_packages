import childProcess from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { Browser, BrowserContext } from "playwright";
import { findChromePath } from "./chrome-helper.js";
import { acquireDedicatedProfile, DedicatedProfileError, processRunning, type DedicatedOptions } from "./dedicated-profile.js";

function chromeExecutable(): string {
    const file = findChromePath();
    if (!file) throw new DedicatedProfileError("PROFILE_BROWSER_FAILED");
    return file;
}

type LaunchParams = DedicatedOptions & { signal?: AbortSignal };

function safeFailure(error: unknown) {
    return error instanceof DedicatedProfileError ? error : new DedicatedProfileError("PROFILE_BROWSER_FAILED");
}

export async function runDedicatedLogin(params: LaunchParams, initialize: boolean): Promise<void> {
    params.signal?.throwIfAborted();
    const executable = chromeExecutable();
    const profile = await acquireDedicatedProfile(params, executable, initialize);
    try {
        params.signal?.throwIfAborted();
        profile.beginLaunch();
        const child = childProcess.spawn(executable, [
            "--user-data-dir=" + profile.browserDir, "--profile-directory=Default",
            "--no-first-run", "--no-default-browser-check", "--disable-background-mode",
            profile.target,
        ], { stdio: "ignore", detached: false });
        const exit = once(child, "exit");
        const stop = () => {
            if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
        };
        const pid = child.pid;
        if (!pid) {
            await exit;
            throw new DedicatedProfileError("PROFILE_BROWSER_FAILED");
        }
        try {
            profile.markBrowser(pid);
        } catch (error) {
            stop();
            await exit.catch(() => undefined);
            throw error;
        }
        params.signal?.addEventListener("abort", stop, { once: true });
        try {
            if (params.signal?.aborted) stop();
            const [code] = await exit;
            if (!params.signal?.aborted) {
                if (code !== 0) throw new DedicatedProfileError("PROFILE_BROWSER_FAILED");
                profile.verifyInitialized();
            }
        } finally {
            params.signal?.removeEventListener("abort", stop);
            if (child.exitCode !== null || child.signalCode !== null) profile.unmarkBrowser(pid);
        }
    } catch (error) {
        throw safeFailure(error);
    } finally {
        await profile.release();
    }
}

async function identifyBrowser(browser: Browser): Promise<number> {
    const inspector = await browser.newBrowserCDPSession();
    try {
        const { processInfo } = await inspector.send("SystemInfo.getProcessInfo");
        const pid = processInfo.find(entry => entry.type === "browser")?.id;
        if (!pid || !Number.isSafeInteger(pid) || pid < 1 || !processRunning(pid)) throw new DedicatedProfileError("PROFILE_BROWSER_FAILED");
        return pid;
    } finally {
        await inspector.detach().catch(() => undefined);
    }
}

export async function openDedicatedBrowser(params: LaunchParams) {
    params.signal?.throwIfAborted();
    const executablePath = chromeExecutable();
    const profile = await acquireDedicatedProfile(params, executablePath);
    let context: BrowserContext | undefined;
    try {
        const { chromium } = await import("playwright");
        params.signal?.throwIfAborted();
        profile.beginLaunch();
        context = await chromium.launchPersistentContext(profile.browserDir, {
            executablePath, headless: params.headless !== false, args: ["--profile-directory=Default"],
            timeout: 20_000, acceptDownloads: false, viewport: null,
        });
        const browser = context.browser();
        if (!browser || !browser.isConnected()) throw new DedicatedProfileError("PROFILE_BROWSER_FAILED");
        const pid = await identifyBrowser(browser);
        profile.markBrowser(pid);
        const active = context;
        let closing: Promise<void> | undefined;
        const closeOnce = async () => {
            if (browser.isConnected()) {
                try {
                    await active.close();
                } catch {
                    if (browser.isConnected()) await browser.close();
                }
            }
            if (browser.isConnected()) throw new DedicatedProfileError("PROFILE_BROWSER_FAILED");
            const deadline = Date.now() + 2500;
            while (processRunning(pid) && Date.now() < deadline) await delay(75);
            if (processRunning(pid)) {
                await profile.release();
                throw new DedicatedProfileError("PROFILE_EXIT_UNCONFIRMED");
            }
            profile.unmarkBrowser(pid);
            await profile.release();
        };
        const close = () => closing ??= closeOnce().catch(error => {
            closing = undefined;
            throw safeFailure(error);
        });
        const cancel = () => { void close().catch(() => undefined); };
        params.signal?.addEventListener("abort", cancel, { once: true });
        try {
            params.signal?.throwIfAborted();
            const page = active.pages()[0] ?? await active.newPage();
            const result = await page.goto(profile.target, { waitUntil: "domcontentloaded", timeout: 25_000 });
            if (!result || result.status() >= 400 || page.isClosed()) throw new DedicatedProfileError("PROFILE_BROWSER_FAILED");
            params.signal?.throwIfAborted();
            return { browser, close };
        } finally {
            params.signal?.removeEventListener("abort", cancel);
        }
    } catch (error) {
        const browser = context?.browser();
        if (context) await context.close().catch(() => undefined);
        if (browser?.isConnected()) await browser.close().catch(() => undefined);
        if (!browser?.isConnected()) await profile.release();
        throw safeFailure(error);
    }
}

export type DedicatedBrowser = Awaited<ReturnType<typeof openDedicatedBrowser>>;
