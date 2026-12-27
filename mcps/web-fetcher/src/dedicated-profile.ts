import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { BROWSER_PROFILES_BASE_DIR } from "./constants.js";

const profileFailures = {
    PROFILE_OWNER_REQUIRED: "请提供稳定、非 global 的 ownerId，后续使用同一标识。",
    PROFILE_OPTIONS_INVALID: "专用资料仅支持 google，不与 restoreState 合用；无头重开须指定专用资料。",
    PROFILE_TARGET_INVALID: "请使用 https://mail.google.com/、指定账号序号的邮箱首页或 https://accounts.google.com/，不带凭据、查询或片段。",
    PROFILE_REFERENCE_REQUIRED: "请使用首次专用登录返回的 profileRef。没有现成资料时请先由本人使用 web_login_browser 创建。",
    PROFILE_NOT_READY: "还没有可重开的专用浏览器资料。请先由本人使用相同 ownerId 的专用登录窗口，正常关闭后再试。",
    PROFILE_BUSY: "这份专用资料正在使用，请沿用已打开的会话，或先关闭原窗口。",
    PROFILE_UNSAFE: "专用目录或浏览器标识不匹配，原资料未被替换。请检查本机专用目录与系统浏览器。",
    PROFILE_BROWSER_FAILED: "未能确认专用浏览器正常启动或退出，请先检查原窗口；不会改用普通登录。",
    PROFILE_EXIT_UNCONFIRMED: "专用浏览器的连接已中断，进程退出尚未确认，已保留使用标记。请检查原窗口，不要重复启动。",
    PROFILE_DETACH_UNSUPPORTED: "专用窗口不能在运行时脱离管理，请使用 web_human_browser_close 关窗并保留资料。",
} as const;

export class DedicatedProfileError extends Error {
    constructor(readonly code: keyof typeof profileFailures) {
        super(profileFailures[code]);
    }

    static fromCode(value: unknown): DedicatedProfileError {
        return new DedicatedProfileError(typeof value === "string" && Object.hasOwn(profileFailures, value)
            ? value as keyof typeof profileFailures : "PROFILE_BROWSER_FAILED");
    }
}

export interface DedicatedOptions {
    ownerId?: string;
    startUrl?: string;
    dedicatedProfile?: "google";
    profileRef?: string;
    restoreState?: boolean;
    headless?: boolean;
}

export function dedicatedTarget(params: DedicatedOptions): string {
    if (!params.ownerId?.trim() || params.ownerId.trim().toLowerCase() === "global") {
        throw new DedicatedProfileError("PROFILE_OWNER_REQUIRED");
    }
    if (params.dedicatedProfile !== "google" || params.restoreState) {
        throw new DedicatedProfileError("PROFILE_OPTIONS_INVALID");
    }
    if (params.profileRef !== undefined && !/^wf_google_[0-9a-f]{32}$/.test(params.profileRef)) {
        throw new DedicatedProfileError("PROFILE_REFERENCE_REQUIRED");
    }
    const url = params.startUrl ?? "https://mail.google.com/";
    if (!/^https:\/\/(?:accounts\.google\.com\/?|mail\.google\.com(?:\/mail(?:\/u\/\d{1,3})?)?\/?)$/i.test(url)) {
        throw new DedicatedProfileError("PROFILE_TARGET_INVALID");
    }
    return new URL(url).href;
}

export function dedicatedLanding(url: string): { url: string; landing: "account-selection" | "challenge" | "sign-in" | "mail-origin" | "unknown" } {
    let location: URL;
    try {
        location = new URL(url);
    } catch {
        return { url: "", landing: "unknown" };
    }
    const origin = location.origin;
    if (origin === "https://mail.google.com") return { url: origin, landing: "mail-origin" };
    if (origin !== "https://accounts.google.com") return { url: "", landing: "unknown" };
    const pathname = location.pathname.toLowerCase();
    const landing = pathname.includes("/accountchooser") ? "account-selection"
        : pathname.includes("/challenge") ? "challenge"
        : pathname.includes("/signin") || pathname.includes("/servicelogin") ? "sign-in" : "unknown";
    return { url: origin, landing };
}

function digest(input: string): string {
    return createHash("sha256").update(input).digest("hex");
}

function unsafe(): never {
    throw new DedicatedProfileError("PROFILE_UNSAFE");
}

function verifyPath(file: string, kind: "directory" | "file"): void {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || (kind === "directory" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) unsafe();
    if (path.relative(path.resolve(file), realpathSync.native(file)) !== "") unsafe();
}

function directoryIdentity(directory: string, create: boolean) {
    const existing = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!existing) {
        if (!create) throw new DedicatedProfileError("PROFILE_NOT_READY");
        try {
            mkdirSync(directory, { mode: 0o700 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
    }
    const entry = existing ?? lstatSync(directory, { bigint: true });
    if (entry.isSymbolicLink() || !entry.isDirectory()) unsafe();
    return entry;
}

function resolveProfilePaths(executable: string, create: boolean) {
    try {
        const application = realpathSync.native(executable);
        if (!lstatSync(application).isFile()) unsafe();
        const absolute = path.resolve(BROWSER_PROFILES_BASE_DIR);
        const root = path.parse(absolute).root;
        let parent = realpathSync.native(root);
        for (const name of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
            const requested = path.join(parent, name);
            const entry = directoryIdentity(requested, create);
            const canonical = realpathSync.native(requested);
            if (path.relative(parent, path.dirname(canonical)) !== "") unsafe();
            if (path.relative(requested, canonical) !== "") {
                if (process.platform !== "win32" || entry.ino === 0n) unsafe();
                const resolved = directoryIdentity(canonical, false);
                if (resolved.dev !== entry.dev || resolved.ino !== entry.ino) unsafe();
            }
            parent = canonical;
        }
        return { base: parent, application };
    } catch (error) {
        if (error instanceof DedicatedProfileError) throw error;
        return unsafe();
    }
}

function ensureDirectory(directory: string, create: boolean): void {
    directoryIdentity(directory, create);
    verifyPath(directory, "directory");
}

async function reserveSlot(key: string): Promise<() => Promise<void>> {
    const endpoint = process.platform === "win32" ? "\\\\.\\pipe\\wf-google-" + key : "\u0000wf-google-" + key;
    const server = createServer(socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
        server.once("error", (error: NodeJS.ErrnoException) => {
            reject(new DedicatedProfileError(error.code === "EADDRINUSE" ? "PROFILE_BUSY" : "PROFILE_UNSAFE"));
        });
        server.listen({ path: endpoint, exclusive: true }, () => {
            server.unref();
            resolve();
        });
    });
    let closing: Promise<void> | undefined;
    return () => closing ??= new Promise(resolve => server.close(() => resolve()));
}

export function processRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
}

async function checkUnconfirmedLaunch(marker: string, slot: string): Promise<void> {
    if (!existsSync(marker)) return;
    verifyPath(marker, "file");
    const tag = path.basename(slot);
    if (process.platform !== "win32" || !/^[0-9a-f]{64}$/.test(tag)) unsafe();
    const query = [
        "$ErrorActionPreference='Stop'",
        "$filter = \"Name = 'chrome.exe' AND CommandLine LIKE '%" + tag + "%'\"",
        "if (Get-CimInstance Win32_Process -Filter $filter -Property ProcessId) { 'busy' } else { 'free' }",
    ].join("; ");
    const status = await new Promise<string>((resolve, reject) => {
        execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
            timeout: 6000, windowsHide: true, maxBuffer: 4096,
        }, (error, stdout) => {
            if (error) reject(new DedicatedProfileError("PROFILE_EXIT_UNCONFIRMED"));
            else resolve(stdout.trim());
        });
    });
    if (status === "busy") throw new DedicatedProfileError("PROFILE_BUSY");
    if (status !== "free") throw new DedicatedProfileError("PROFILE_EXIT_UNCONFIRMED");
    unlinkSync(marker);
}

function checkBrowserOwner(pidFile: string): void {
    if (!existsSync(pidFile)) return;
    verifyPath(pidFile, "file");
    const pid = Number(readFileSync(pidFile, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) unsafe();
    if (processRunning(pid)) throw new DedicatedProfileError("PROFILE_BUSY");
    unlinkSync(pidFile);
}

export async function acquireDedicatedProfile(params: DedicatedOptions, executable: string, initialize = false) {
    const target = dedicatedTarget(params);
    if (!params.profileRef) throw new DedicatedProfileError("PROFILE_REFERENCE_REQUIRED");
    const owner = digest("google:" + params.ownerId!.trim());
    const create = initialize && params.headless !== true;
    const { base, application } = resolveProfilePaths(executable, create);
    const root = path.join(base, "dedicated-profiles");
    const slot = path.join(root, digest(params.profileRef));
    const browserDir = path.join(slot, "browser");
    const marker = path.join(slot, "scope.json");
    const pidFile = path.join(slot, "browser.pid");
    const opening = path.join(slot, "opening");
    const release = await reserveSlot(digest(process.platform === "win32" ? slot.toLowerCase() : slot));
    try {
        const identity = JSON.stringify({ version: 1, owner, application: digest(application) });
        verifyPath(base, "directory");
        ensureDirectory(root, create);
        if (create) {
            if (existsSync(slot)) unsafe();
            mkdirSync(slot, { mode: 0o700 });
            writeFileSync(marker, identity, { flag: "wx", mode: 0o600 });
            mkdirSync(browserDir, { mode: 0o700 });
        }
        ensureDirectory(slot, false);
        verifyPath(marker, "file");
        if (readFileSync(marker, "utf8") !== identity) unsafe();
        verifyPath(browserDir, "directory");
        checkBrowserOwner(pidFile);
        await checkUnconfirmedLaunch(opening, slot);
        const verifyInitialized = () => {
            verifyPath(browserDir, "directory");
            const profile = path.join(browserDir, "Default");
            ensureDirectory(profile, false);
            for (const file of [path.join(browserDir, "Local State"), path.join(profile, "Preferences")]) {
                if (!existsSync(file)) throw new DedicatedProfileError("PROFILE_NOT_READY");
                verifyPath(file, "file");
            }
            for (const name of ["Network", "Local Storage", "IndexedDB", "Session Storage"]) {
                const directory = path.join(profile, name);
                if (existsSync(directory)) verifyPath(directory, "directory");
            }
        };
        if (!create) verifyInitialized();
        return {
            target, browserDir, release, verifyInitialized,
            beginLaunch() {
                writeFileSync(opening, "starting", { flag: "wx", mode: 0o600 });
            },
            markBrowser(pid: number) {
                writeFileSync(pidFile, String(pid), { flag: "wx", mode: 0o600 });
                if (existsSync(opening)) {
                    verifyPath(opening, "file");
                    unlinkSync(opening);
                }
            },
            unmarkBrowser(pid: number) {
                verifyPath(pidFile, "file");
                if (readFileSync(pidFile, "utf8") !== String(pid)) unsafe();
                unlinkSync(pidFile);
            },
        };
    } catch (error) {
        await release();
        if (error instanceof DedicatedProfileError) throw error;
        return unsafe();
    }
}
