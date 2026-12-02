/**
 * Chrome/CDP 公共方法
 * 
 * 提供系统 Chrome 启动、CDP 连接、Cookie 双向同步等复用基础设施。
 * 供 login-browser.ts（用户登录）和 browser.ts（UAV 用户辅助验证）共用。
 * 
 * @since v6.0
 */

import { spawn, ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import net from "net";
import { createHash, randomUUID } from "crypto";
import { COOKIES_BACKUP_FILE, LOCALSTORAGE_BACKUP_FILE } from "./constants.js";
import {
    addStorageIssue, captureBrowserStorage, mergeStorageSnapshots, storageFailureCode, storageOrigin,
    type BrowserStorageSnapshotResult, type BrowserStorageSnapshotOptions,
} from "./storage-snapshot.js";
export type { BrowserStorageSnapshotResult, BrowserStorageSnapshotOptions } from "./storage-snapshot.js";

const PROFILE_LOCK_FILE = ".mcp-web-fetcher-chrome.json";
const BACKUP_LOCK_STALE_MS = 30_000;
const ownedChromeLaunches = new Map<string, { profile: string; chromePath: string; executableIdentity: string; chromeProcess?: ChildProcess; cdpPort: number; writeState: StorageWriteState }>();

/** Chrome 启动配置 */
export interface ChromeLaunchOptions {
    headless?: boolean;
    storageWriteState?: StorageWriteState;
    /** 起始 URL */
    startUrl?: string;
    /** CDP 远程调试端口，默认 19222 */
    cdpPort?: number;
    /** 临时 profile 目录前缀 */
    profilePrefix?: string;
}

/** Chrome 启动结果 */
export interface ChromeLaunchResult {
    /** Chrome 子进程 */
    process: ChildProcess;
    /** 临时 profile 路径 */
    tempProfile: string;
    /** 实际使用的 CDP 端口 */
    cdpPort: number;
    /** 本次启动的所有权标识，用于安全终止自有 Chrome */
    ownerToken: string;
    /** 临时 profile 下的所有权锁文件 */
    lockFile: string;
    storageWriteState?: StorageWriteState;
}

/**
 * 查找系统 Chrome 路径
 */
export function findChromePath(): string | null {
    const possiblePaths = [
        process.env["PROGRAMFILES"] + "\\Google\\Chrome\\Application\\chrome.exe",
        process.env["PROGRAMFILES(X86)"] + "\\Google\\Chrome\\Application\\chrome.exe",
        process.env["LOCALAPPDATA"] + "\\Google\\Chrome\\Application\\chrome.exe",
    ];
    for (const p of possiblePaths) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

function getFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
                server.close(() => reject(new Error("无法分配动态 CDP 端口")));
                return;
            }
            const port = address.port;
            server.close(() => resolve(port));
        });
    });
}

/**
 * 启动系统 Chrome（带 CDP 远程调试端口）
 * v6.1: 增加端口冲突检测、启动验证、窗口可见性保障
 * @throws 如果未找到系统 Chrome
 */
export async function launchSystemChrome(options?: ChromeLaunchOptions): Promise<ChromeLaunchResult> {
    const chromePath = findChromePath();
    if (!chromePath) {
        throw new Error("未找到系统 Chrome 浏览器。请确保已安装 Google Chrome。");
    }

    const cdpPort = options?.cdpPort ?? await getFreePort();
    const prefix = options?.profilePrefix ?? 'mcp-chrome';
    const startUrl = options?.startUrl ?? 'about:blank';
    const ownerToken = randomUUID();
    const writeState = options?.storageWriteState ?? new StorageWriteState();
    const tempProfile = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${ownerToken.slice(0, 8)}`);
    const lockFile = path.join(tempProfile, PROFILE_LOCK_FILE);

    fs.mkdirSync(tempProfile, { recursive: true });
    fs.writeFileSync(lockFile, JSON.stringify({
        pid: process.pid,
        ownerPid: process.pid,
        ownerToken,
        cdpPort,
        createdAt: new Date().toISOString(),
        chromePath,
    }, null, 2), "utf-8");

    console.error(`[web-fetcher] Chrome 启动: ${chromePath}`);
    console.error(`[web-fetcher] 临时 Profile: ${tempProfile}`);
    console.error(`[web-fetcher] CDP 端口: ${cdpPort}`);

    const chromeProcess = spawn(chromePath, [
        `--user-data-dir=${tempProfile}`,
        `--remote-debugging-port=${cdpPort}`,
        "--remote-debugging-address=127.0.0.1",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-default-apps",
        ...(options?.headless === true ? ["--headless=new"] : []),
        startUrl,
    ], {
        detached: false,
        stdio: "ignore",
        windowsHide: options?.headless === true,
    });

    // v6.1: 启动验证
    if (!chromeProcess.pid) {
        console.error(`[web-fetcher] ⚠️ Chrome 启动异常：未获得 PID`);
    } else {
        console.error(`[web-fetcher] Chrome 已启动 (PID: ${chromeProcess.pid})`);
    }

    // 监听启动失败事件
    chromeProcess.on('error', (err) => {
        console.error(`[web-fetcher] Chrome 进程错误: ${err.message}`);
    });

    const executableStat = fs.statSync(chromePath);
    ownedChromeLaunches.set(ownerToken, {
        profile: fs.realpathSync(tempProfile), chromePath, chromeProcess,
        executableIdentity: `${executableStat.size}:${executableStat.mtimeMs}`, cdpPort, writeState,
    });
    return { process: chromeProcess, tempProfile, cdpPort, ownerToken, lockFile, storageWriteState: writeState };
}

/**
 * 通过 CDP 连接到运行中的 Chrome
 * @param port CDP 远程调试端口
 * @returns Playwright Browser 实例（CDP 连接）
 */
export async function connectCDP(port: number, timeoutMs = 10_000): Promise<any> {
    const { chromium } = await import("playwright");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: timeoutMs });
    const owned = [...ownedChromeLaunches.values()].find(entry => entry.cdpPort === port && entry.chromeProcess?.exitCode === null && entry.chromeProcess.signalCode === null);
    if (owned) for (const context of browser.contexts()) storageWriteStates.set(context, owned.writeState);
    return browser;
}

/**
 * Cookie 合并策略：按 domain+name+path 为 key，新的覆盖旧的
 * @param existing 现有 Cookie 列表
 * @param incoming 新 Cookie 列表
 * @returns 合并后的 Cookie 列表
 */
export function cookieStorageKey(cookie: any): string {
    return `${cookie.domain}|${cookie.name}|${cookie.path || "/"}`;
}

function cookieState(cookie: any): string {
    if (cookie === undefined) return "absent";
    return JSON.stringify(Object.keys(cookie).sort().map(key => [key, cookie[key]]));
}

export function mergeCookies(existing: any[], incoming: any[]): any[] {
    const cookieMap = new Map<string, any>();

    for (const c of existing) {
        cookieMap.set(cookieStorageKey(c), c);
    }
    for (const c of incoming) {
        cookieMap.set(cookieStorageKey(c), c);
    }

    return Array.from(cookieMap.values());
}

function ensureBackupDir(filePath: string): void {
    const backupDir = path.dirname(filePath);
    if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
    }
}

function withFileLock<T>(filePath: string, fn: () => T, waitBudgetMs = BACKUP_LOCK_STALE_MS): T {
    ensureBackupDir(filePath);
    const lockPath = `${filePath}.lock`;
    const started = Date.now();
    let fd: number | null = null;
    while (fd === null) {
        try {
            fd = fs.openSync(lockPath, "wx");
            fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
        } catch (error: any) {
            if (error?.code !== "EEXIST") throw error;
            try {
                const stat = fs.statSync(lockPath);
                if (Date.now() - stat.mtimeMs > BACKUP_LOCK_STALE_MS) {
                    fs.rmSync(lockPath, { force: true });
                    continue;
                }
            } catch {
                continue;
            }
            if (Date.now() - started >= waitBudgetMs) {
                throw new Error(`等待备份文件锁超时: ${lockPath}`);
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
    }

    try {
        return fn();
    } finally {
        if (fd !== null) fs.closeSync(fd);
        fs.rmSync(lockPath, { force: true });
    }
}

function readJsonFile<T>(filePath: string, fallback: T): T {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

function writeJsonAtomic(filePath: string, data: unknown): void {
    ensureBackupDir(filePath);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
    try {
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
        fs.renameSync(tmpPath, filePath);
        if (path.resolve(filePath) === path.resolve(LOCALSTORAGE_BACKUP_FILE)) {
            invalidateLocalStorageIndex();
        }
    } finally {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    }
}

/**
 * 将 Cookie 列表持久化到备份文件（合并模式）
 * @param newCookies 要保存的新 Cookie
 * @returns 合并后的总 Cookie 数
 */
export function saveCookiesToBackup(newCookies: any[], expectedBase?: any[], waitBudgetMs?: number): number {
    return saveCookieChangesToBackup(newCookies, expectedBase, waitBudgetMs).total;
}

export function saveCookieChangesToBackup(newCookies: any[], expectedBase?: any[], waitBudgetMs?: number): { total: number; acceptedCookies: any[] } {
    return withFileLock(COOKIES_BACKUP_FILE, () => {
        const existingCookies = readJsonFile<any[]>(COOKIES_BACKUP_FILE, []);
        if (!Array.isArray(existingCookies)) throw new Error("invalid cookie backup");
        const existing = existingCookies;
        const currentByKey = new Map(existing.map(cookie => [cookieStorageKey(cookie), cookie]));
        const baseByKey = new Map(expectedBase?.map(cookie => [cookieStorageKey(cookie), cookie]));
        const accepted = expectedBase === undefined ? newCookies : newCookies.filter(cookie =>
            cookieState(currentByKey.get(cookieStorageKey(cookie))) === cookieState(baseByKey.get(cookieStorageKey(cookie)))
        );
        const merged = mergeCookies(existing, accepted);
        writeJsonAtomic(COOKIES_BACKUP_FILE, merged);
        return { total: merged.length, acceptedCookies: accepted.map(cookie => ({ ...cookie })) };
    }, waitBudgetMs);
}

/**
 * 清理临时 profile 目录
 */
export function cleanupTempProfile(tempProfile: string): boolean {
    try {
        fs.rmSync(tempProfile, { recursive: true, force: true });
        if (fs.existsSync(tempProfile)) return false;
        for (const [token, owned] of ownedChromeLaunches) {
            if (path.resolve(tempProfile) === owned.profile) ownedChromeLaunches.delete(token);
        }
        console.error("[web-fetcher] 临时 profile 已清理");
        return true;
    } catch { return false; }
}

/**
 * 仅终止当前工具自己创建、且 lockfile 匹配的 Chrome 进程。
 */
export function terminateOwnedChrome(chrome: ChromeLaunchResult): void {
    try {
        if (!fs.existsSync(chrome.lockFile)) return;
        const lock = JSON.parse(fs.readFileSync(chrome.lockFile, "utf-8"));
        if (lock.ownerToken !== chrome.ownerToken || lock.cdpPort !== chrome.cdpPort) {
            console.error("[web-fetcher] Chrome lockfile 不匹配，跳过终止");
            return;
        }
        if (!chrome.process.killed) {
            chrome.process.kill();
        }
    } catch (error) {
        console.error("[web-fetcher] 自有 Chrome 终止失败:", error);
    }
}

/**
 * 等待 Chrome 进程退出
 */
export function waitForChromeClose(chromeProcess: ChildProcess): Promise<void> {
    return new Promise<void>((resolve) => {
        if (chromeProcess.exitCode !== null || chromeProcess.signalCode !== null) {
            resolve();
            return;
        }
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            chromeProcess.removeListener("close", finish);
            chromeProcess.removeListener("exit", finish);
            chromeProcess.removeListener("error", finish);
            resolve();
        };
        chromeProcess.once("close", finish);
        chromeProcess.once("exit", finish);
        chromeProcess.once("error", finish);
    });
}

// ========== v6.4 / v7.5: localStorage 持久化（流式字节索引 + 懒 baseline + 分层熔断） ==========

export interface SaveLocalStorageOptions {
    maxOriginBytes?: number;
}

const RESTORE_REVISION_MARKER = "__mcp_web_fetcher_restore_revision__";
const LOCALSTORAGE_INDEX_CHUNK_BYTES = 256 * 1024;
const MAX_TOP_LEVEL_KEY_BYTES = 1024 * 1024;
const MAX_JSON_NESTING_DEPTH = 1024;
const DEFAULT_MAX_LOCALSTORAGE_ORIGIN_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_AUTO_LOCALSTORAGE_ORIGIN_BYTES = 512 * 1024;
const DEFAULT_MAX_AUTO_LOOPBACK_LOCALSTORAGE_ORIGIN_BYTES = 64 * 1024;

interface LocalStorageIndexEntry {
    keyStart: number;
    keyEnd: number;
    start: number;
    end: number;
    digest: string;
}

interface LocalStorageIndexCache {
    filePath: string;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    ino: bigint;
    entries: Map<string, LocalStorageIndexEntry>;
}

let localStorageIndexCache: LocalStorageIndexCache | null = null;

class StaleLocalStorageIndexError extends Error {
    constructor() {
        super("stale localStorage index");
    }
}

export function invalidateLocalStorageIndex(): void {
    localStorageIndexCache = null;
}

function parsePositiveByteLimit(envName: string, fallback: number): number {
    const raw = process.env[envName];
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.floor(parsed);
}

export function getMaxLocalStorageOriginBytes(): number {
    return parsePositiveByteLimit("WEB_FETCHER_MAX_LOCALSTORAGE_ORIGIN_BYTES", DEFAULT_MAX_LOCALSTORAGE_ORIGIN_BYTES);
}

export function getMaxAutoLocalStorageOriginBytes(): number {
    return parsePositiveByteLimit("WEB_FETCHER_MAX_AUTO_LOCALSTORAGE_ORIGIN_BYTES", DEFAULT_MAX_AUTO_LOCALSTORAGE_ORIGIN_BYTES);
}

export function getMaxAutoLoopbackLocalStorageOriginBytes(): number {
    return parsePositiveByteLimit("WEB_FETCHER_MAX_AUTO_LOOPBACK_LOCALSTORAGE_ORIGIN_BYTES", DEFAULT_MAX_AUTO_LOOPBACK_LOCALSTORAGE_ORIGIN_BYTES);
}

function isLoopbackHost(rawHost: string): boolean {
    let host = rawHost.trim().toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) {
        host = host.slice(1, -1);
    }
    if (host.endsWith(".")) {
        host = host.slice(0, -1);
    }
    if (!host) return false;
    if (host === "localhost" || host.endsWith(".localhost")) return true;
    if (host === "127.0.0.1" || host === "0.0.0.0" || host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "::") return true;
    if (/^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(host)) return true;
    if (host === "::ffff:127.0.0.1" || host === "::ffff:7f00:1") return true;
    return false;
}

/**
 * 判断 origin 是否为本地回环地址（localhost / 127.0.0.1 / ::1 / [::1] / 0.0.0.0 / *.localhost）
 */
export function isLoopbackOrigin(origin: string): boolean {
    if (!origin || typeof origin !== "string") return false;
    const trimmed = origin.trim();
    if (!trimmed) return false;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            return isLoopbackHost(parsed.hostname);
        }
        if (trimmed.includes("://")) return false;
    } catch {
        if (trimmed.includes("://")) return false;
    }
    if (isLoopbackHost(trimmed)) return true;
    try {
        const parsed = new URL(`http://${trimmed}`);
        return isLoopbackHost(parsed.hostname);
    } catch {
        return false;
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

const PHASE_TOP_BEFORE_OPEN = 0;
const PHASE_TOP_EXPECT_KEY_OR_END = 1;
const PHASE_TOP_EXPECT_KEY = 2;
const PHASE_TOP_KEY_STRING = 3;
const PHASE_TOP_EXPECT_COLON = 4;
const PHASE_TOP_EXPECT_VALUE = 5;
const PHASE_TOP_AFTER_VALUE = 6;
const PHASE_TOP_DONE = 7;
const PHASE_VAL_EXPECT_VALUE = 8;
const PHASE_VAL_STRING = 9;
const PHASE_VAL_OBJ_EXPECT_KEY_OR_END = 10;
const PHASE_VAL_OBJ_EXPECT_KEY = 11;
const PHASE_VAL_OBJ_KEY_STRING = 12;
const PHASE_VAL_OBJ_EXPECT_COLON = 13;
const PHASE_VAL_ARR_EXPECT_VAL_OR_END = 14;
const PHASE_VAL_AFTER_ITEM = 15;
const PHASE_VAL_LITERAL = 16;
const PHASE_VAL_NUMBER = 17;

const CONTAINER_OBJECT = 0;
const CONTAINER_ARRAY = 1;

const NUM_START_MINUS = 0;
const NUM_ZERO = 1;
const NUM_INT = 2;
const NUM_DOT = 3;
const NUM_FRAC = 4;
const NUM_EXP_SIGN = 5;
const NUM_EXP_FIRST = 6;
const NUM_EXP = 7;

function isJsonWhitespace(byte: number): boolean {
    return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function isHexDigit(byte: number): boolean {
    return (byte >= 0x30 && byte <= 0x39)
        || (byte >= 0x41 && byte <= 0x46)
        || (byte >= 0x61 && byte <= 0x66);
}

function isValidJsonEscape(byte: number): boolean {
    return byte === 0x22 || byte === 0x5c || byte === 0x2f
        || byte === 0x62 || byte === 0x66 || byte === 0x6e
        || byte === 0x72 || byte === 0x74 || byte === 0x75;
}

function computeJsonValueDigest(rawBytes: Buffer): string {
    const hash = createHash("sha256");
    let inString = false;
    let escaped = false;
    let runStart = -1;
    const len = rawBytes.length;

    for (let i = 0; i < len; i++) {
        const b = rawBytes[i];
        if (inString) {
            if (runStart === -1) runStart = i;
            if (escaped) {
                escaped = false;
            } else if (b === 0x5c) {
                escaped = true;
            } else if (b === 0x22) {
                inString = false;
            }
        } else if (isJsonWhitespace(b)) {
            if (runStart !== -1) {
                hash.update(rawBytes.subarray(runStart, i));
                runStart = -1;
            }
        } else {
            if (runStart === -1) runStart = i;
            if (b === 0x22) {
                inString = true;
                escaped = false;
            }
        }
    }
    if (runStart !== -1) {
        hash.update(rawBytes.subarray(runStart, len));
    }
    return hash.digest("hex");
}

/**
 * 256 KiB 分块流式扫描顶层 JSON 对象，仅建立 origin -> UTF-8 字节区间索引（零整文件驻堆）
 */
function scanLocalStorageIndex(filePath: string): LocalStorageIndexCache {
    const invalidError = () => new Error("invalid localStorage backup");
    const fd = fs.openSync(filePath, "r");
    try {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile()) throw invalidError();

        const entries = new Map<string, LocalStorageIndexEntry>();
        const buf = Buffer.allocUnsafe(LOCALSTORAGE_INDEX_CHUNK_BYTES);
        const stack: number[] = [];

        let phase = PHASE_TOP_BEFORE_OPEN;
        let escaped = false;
        let unicodeHexRemaining = 0;

        let currentKeyStart = 0;
        let currentKeyEnd = 0;
        let currentKey = "";
        let keyChunks: Buffer[] = [];
        let keyByteLength = 0;

        let inTopValue = false;
        let currentValueStart = 0;
        let currentHash: ReturnType<typeof createHash> | null = null;

        let literalTarget = "";
        let literalPos = 0;
        let numState = NUM_INT;

        let chunkOffset = 0;
        let bytesRead: number;

        while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
            let i = 0;
            let keyChunkStart = phase === PHASE_TOP_KEY_STRING ? 0 : -1;
            let hashRunStart = -1;

            const flushHashTo = (endInChunk: number) => {
                if (hashRunStart !== -1) {
                    if (endInChunk > hashRunStart) {
                        currentHash!.update(buf.subarray(hashRunStart, endInChunk));
                    }
                    hashRunStart = -1;
                }
            };

            const finishTopValue = (endPos: number, endInChunk: number) => {
                flushHashTo(endInChunk);
                const digest = currentHash!.digest("hex");
                entries.set(currentKey, {
                    keyStart: currentKeyStart,
                    keyEnd: currentKeyEnd,
                    start: currentValueStart,
                    end: endPos,
                    digest,
                });
                inTopValue = false;
                currentHash = null;
                phase = PHASE_TOP_AFTER_VALUE;
            };

            const startValue = (b: number, idx: number) => {
                if (phase === PHASE_TOP_EXPECT_VALUE) {
                    currentValueStart = chunkOffset + idx;
                    currentHash = createHash("sha256");
                    inTopValue = true;
                }
                if (hashRunStart === -1) hashRunStart = idx;

                if (b === 0x22) {
                    escaped = false;
                    unicodeHexRemaining = 0;
                    phase = PHASE_VAL_STRING;
                    return;
                }
                if (b === 0x7b) {
                    if (stack.length >= MAX_JSON_NESTING_DEPTH) throw invalidError();
                    stack.push(CONTAINER_OBJECT);
                    phase = PHASE_VAL_OBJ_EXPECT_KEY_OR_END;
                    return;
                }
                if (b === 0x5b) {
                    if (stack.length >= MAX_JSON_NESTING_DEPTH) throw invalidError();
                    stack.push(CONTAINER_ARRAY);
                    phase = PHASE_VAL_ARR_EXPECT_VAL_OR_END;
                    return;
                }
                if (b === 0x74) {
                    literalTarget = "true";
                    literalPos = 1;
                    phase = PHASE_VAL_LITERAL;
                    return;
                }
                if (b === 0x66) {
                    literalTarget = "false";
                    literalPos = 1;
                    phase = PHASE_VAL_LITERAL;
                    return;
                }
                if (b === 0x6e) {
                    literalTarget = "null";
                    literalPos = 1;
                    phase = PHASE_VAL_LITERAL;
                    return;
                }
                if (b === 0x2d) {
                    numState = NUM_START_MINUS;
                    phase = PHASE_VAL_NUMBER;
                    return;
                }
                if (b === 0x30) {
                    numState = NUM_ZERO;
                    phase = PHASE_VAL_NUMBER;
                    return;
                }
                if (b >= 0x31 && b <= 0x39) {
                    numState = NUM_INT;
                    phase = PHASE_VAL_NUMBER;
                    return;
                }
                throw invalidError();
            };

            while (i < bytesRead) {
                if (phase === PHASE_VAL_STRING || phase === PHASE_VAL_OBJ_KEY_STRING) {
                    if (hashRunStart === -1) hashRunStart = i;
                    while (i < bytesRead) {
                        if (escaped) {
                            const eb = buf[i];
                            if (!isValidJsonEscape(eb)) throw invalidError();
                            if (eb === 0x75) unicodeHexRemaining = 4;
                            escaped = false;
                            i++;
                            continue;
                        }
                        if (unicodeHexRemaining > 0) {
                            if (!isHexDigit(buf[i])) throw invalidError();
                            unicodeHexRemaining--;
                            i++;
                            continue;
                        }
                        while (i < bytesRead) {
                            const sb = buf[i];
                            if (sb >= 0x20 && sb !== 0x22 && sb !== 0x5c) {
                                i++;
                            } else {
                                break;
                            }
                        }
                        if (i >= bytesRead) break;
                        const sb = buf[i];
                        if (sb === 0x5c) {
                            escaped = true;
                            i++;
                        } else if (sb === 0x22) {
                            const closingPos = chunkOffset + i + 1;
                            const endInChunk = i + 1;
                            i++;
                            if (phase === PHASE_VAL_OBJ_KEY_STRING) {
                                phase = PHASE_VAL_OBJ_EXPECT_COLON;
                            } else if (stack.length === 0) {
                                finishTopValue(closingPos, endInChunk);
                            } else {
                                phase = PHASE_VAL_AFTER_ITEM;
                            }
                            break;
                        } else {
                            throw invalidError();
                        }
                    }
                    continue;
                }

                if (phase === PHASE_TOP_KEY_STRING) {
                    while (i < bytesRead) {
                        if (escaped) {
                            const eb = buf[i];
                            if (!isValidJsonEscape(eb)) throw invalidError();
                            if (eb === 0x75) unicodeHexRemaining = 4;
                            escaped = false;
                            i++;
                            continue;
                        }
                        if (unicodeHexRemaining > 0) {
                            if (!isHexDigit(buf[i])) throw invalidError();
                            unicodeHexRemaining--;
                            i++;
                            continue;
                        }
                        while (i < bytesRead) {
                            const sb = buf[i];
                            if (sb >= 0x20 && sb !== 0x22 && sb !== 0x5c) {
                                i++;
                            } else {
                                break;
                            }
                        }
                        if (i >= bytesRead) break;
                        const sb = buf[i];
                        if (sb === 0x5c) {
                            escaped = true;
                            i++;
                        } else if (sb === 0x22) {
                            const endInChunk = i + 1;
                            const partLen = endInChunk - keyChunkStart;
                            keyByteLength += partLen;
                            if (keyByteLength > MAX_TOP_LEVEL_KEY_BYTES) throw invalidError();
                            let rawKeyJson: string;
                            if (keyChunks.length === 0) {
                                rawKeyJson = buf.subarray(keyChunkStart, endInChunk).toString("utf8");
                            } else {
                                keyChunks.push(buf.subarray(keyChunkStart, endInChunk));
                                rawKeyJson = Buffer.concat(keyChunks).toString("utf8");
                            }
                            try {
                                const decodedKey = JSON.parse(rawKeyJson);
                                if (typeof decodedKey !== "string") throw invalidError();
                                currentKey = decodedKey;
                            } catch {
                                throw invalidError();
                            }
                            currentKeyEnd = chunkOffset + endInChunk;
                            keyChunks = [];
                            keyChunkStart = -1;
                            phase = PHASE_TOP_EXPECT_COLON;
                            i++;
                            break;
                        } else {
                            throw invalidError();
                        }
                    }
                    continue;
                }

                if (phase === PHASE_VAL_NUMBER) {
                    const b = buf[i];
                    let consumed = true;
                    if (numState === NUM_START_MINUS) {
                        if (b === 0x30) numState = NUM_ZERO;
                        else if (b >= 0x31 && b <= 0x39) numState = NUM_INT;
                        else throw invalidError();
                    } else if (numState === NUM_ZERO) {
                        if (b === 0x2e) numState = NUM_DOT;
                        else if (b === 0x65 || b === 0x45) numState = NUM_EXP_SIGN;
                        else consumed = false;
                    } else if (numState === NUM_INT) {
                        if (b >= 0x30 && b <= 0x39) {
                            // continue integer digits
                        } else if (b === 0x2e) numState = NUM_DOT;
                        else if (b === 0x65 || b === 0x45) numState = NUM_EXP_SIGN;
                        else consumed = false;
                    } else if (numState === NUM_DOT) {
                        if (b >= 0x30 && b <= 0x39) numState = NUM_FRAC;
                        else throw invalidError();
                    } else if (numState === NUM_FRAC) {
                        if (b >= 0x30 && b <= 0x39) {
                            // continue fractional digits
                        } else if (b === 0x65 || b === 0x45) numState = NUM_EXP_SIGN;
                        else consumed = false;
                    } else if (numState === NUM_EXP_SIGN) {
                        if (b === 0x2b || b === 0x2d) numState = NUM_EXP_FIRST;
                        else if (b >= 0x30 && b <= 0x39) numState = NUM_EXP;
                        else throw invalidError();
                    } else if (numState === NUM_EXP_FIRST) {
                        if (b >= 0x30 && b <= 0x39) numState = NUM_EXP;
                        else throw invalidError();
                    } else {
                        if (b >= 0x30 && b <= 0x39) {
                            // continue exponent digits
                        } else consumed = false;
                    }

                    if (consumed) {
                        if (hashRunStart === -1) hashRunStart = i;
                        i++;
                    } else if (stack.length === 0) {
                        finishTopValue(chunkOffset + i, i);
                    } else {
                        phase = PHASE_VAL_AFTER_ITEM;
                    }
                    continue;
                }

                if (phase === PHASE_VAL_LITERAL) {
                    if (buf[i] !== literalTarget.charCodeAt(literalPos)) throw invalidError();
                    if (hashRunStart === -1) hashRunStart = i;
                    literalPos++;
                    i++;
                    if (literalPos === literalTarget.length) {
                        if (stack.length === 0) {
                            finishTopValue(chunkOffset + i, i);
                        } else {
                            phase = PHASE_VAL_AFTER_ITEM;
                        }
                    }
                    continue;
                }

                const b = buf[i];

                if (phase === PHASE_TOP_BEFORE_OPEN) {
                    if (isJsonWhitespace(b)) { i++; continue; }
                    if (b !== 0x7b) throw invalidError();
                    phase = PHASE_TOP_EXPECT_KEY_OR_END;
                    i++;
                    continue;
                }

                if (phase === PHASE_TOP_EXPECT_KEY_OR_END || phase === PHASE_TOP_EXPECT_KEY) {
                    if (isJsonWhitespace(b)) { i++; continue; }
                    if (b === 0x7d && phase === PHASE_TOP_EXPECT_KEY_OR_END) {
                        phase = PHASE_TOP_DONE;
                        i++;
                        continue;
                    }
                    if (b !== 0x22) throw invalidError();
                    currentKeyStart = chunkOffset + i;
                    keyChunks = [];
                    keyByteLength = 0;
                    keyChunkStart = i;
                    escaped = false;
                    unicodeHexRemaining = 0;
                    phase = PHASE_TOP_KEY_STRING;
                    i++;
                    continue;
                }

                if (phase === PHASE_TOP_EXPECT_COLON) {
                    if (isJsonWhitespace(b)) { i++; continue; }
                    if (b !== 0x3a) throw invalidError();
                    phase = PHASE_TOP_EXPECT_VALUE;
                    i++;
                    continue;
                }

                if (phase === PHASE_TOP_EXPECT_VALUE || phase === PHASE_VAL_EXPECT_VALUE) {
                    if (isJsonWhitespace(b)) {
                        if (inTopValue) flushHashTo(i);
                        i++;
                        continue;
                    }
                    startValue(b, i);
                    i++;
                    continue;
                }

                if (phase === PHASE_TOP_AFTER_VALUE) {
                    if (isJsonWhitespace(b)) { i++; continue; }
                    if (b === 0x2c) {
                        phase = PHASE_TOP_EXPECT_KEY;
                        i++;
                        continue;
                    }
                    if (b === 0x7d) {
                        phase = PHASE_TOP_DONE;
                        i++;
                        continue;
                    }
                    throw invalidError();
                }

                if (phase === PHASE_TOP_DONE) {
                    if (isJsonWhitespace(b)) { i++; continue; }
                    throw invalidError();
                }

                if (phase === PHASE_VAL_OBJ_EXPECT_KEY_OR_END || phase === PHASE_VAL_OBJ_EXPECT_KEY) {
                    if (isJsonWhitespace(b)) {
                        flushHashTo(i);
                        i++;
                        continue;
                    }
                    if (b === 0x7d && phase === PHASE_VAL_OBJ_EXPECT_KEY_OR_END) {
                        if (hashRunStart === -1) hashRunStart = i;
                        stack.pop();
                        i++;
                        if (stack.length === 0) {
                            finishTopValue(chunkOffset + i, i);
                        } else {
                            phase = PHASE_VAL_AFTER_ITEM;
                        }
                        continue;
                    }
                    if (b !== 0x22) throw invalidError();
                    if (hashRunStart === -1) hashRunStart = i;
                    escaped = false;
                    unicodeHexRemaining = 0;
                    phase = PHASE_VAL_OBJ_KEY_STRING;
                    i++;
                    continue;
                }

                if (phase === PHASE_VAL_OBJ_EXPECT_COLON) {
                    if (isJsonWhitespace(b)) {
                        flushHashTo(i);
                        i++;
                        continue;
                    }
                    if (b !== 0x3a) throw invalidError();
                    if (hashRunStart === -1) hashRunStart = i;
                    phase = PHASE_VAL_EXPECT_VALUE;
                    i++;
                    continue;
                }

                if (phase === PHASE_VAL_ARR_EXPECT_VAL_OR_END) {
                    if (isJsonWhitespace(b)) {
                        flushHashTo(i);
                        i++;
                        continue;
                    }
                    if (b === 0x5d) {
                        if (hashRunStart === -1) hashRunStart = i;
                        stack.pop();
                        i++;
                        if (stack.length === 0) {
                            finishTopValue(chunkOffset + i, i);
                        } else {
                            phase = PHASE_VAL_AFTER_ITEM;
                        }
                        continue;
                    }
                    phase = PHASE_VAL_EXPECT_VALUE;
                    continue;
                }

                if (phase === PHASE_VAL_AFTER_ITEM) {
                    if (isJsonWhitespace(b)) {
                        flushHashTo(i);
                        i++;
                        continue;
                    }
                    const container = stack[stack.length - 1];
                    if (container === CONTAINER_OBJECT) {
                        if (b === 0x2c) {
                            if (hashRunStart === -1) hashRunStart = i;
                            phase = PHASE_VAL_OBJ_EXPECT_KEY;
                            i++;
                            continue;
                        }
                        if (b === 0x7d) {
                            if (hashRunStart === -1) hashRunStart = i;
                            stack.pop();
                            i++;
                            if (stack.length === 0) {
                                finishTopValue(chunkOffset + i, i);
                            }
                            continue;
                        }
                        throw invalidError();
                    }
                    if (container === CONTAINER_ARRAY) {
                        if (b === 0x2c) {
                            if (hashRunStart === -1) hashRunStart = i;
                            phase = PHASE_VAL_EXPECT_VALUE;
                            i++;
                            continue;
                        }
                        if (b === 0x5d) {
                            if (hashRunStart === -1) hashRunStart = i;
                            stack.pop();
                            i++;
                            if (stack.length === 0) {
                                finishTopValue(chunkOffset + i, i);
                            }
                            continue;
                        }
                        throw invalidError();
                    }
                    throw invalidError();
                }

                throw invalidError();
            }

            if (phase === PHASE_TOP_KEY_STRING && keyChunkStart !== -1 && bytesRead > keyChunkStart) {
                const partLen = bytesRead - keyChunkStart;
                keyByteLength += partLen;
                if (keyByteLength > MAX_TOP_LEVEL_KEY_BYTES) throw invalidError();
                keyChunks.push(Buffer.from(buf.subarray(keyChunkStart, bytesRead)));
            }
            if (inTopValue) {
                flushHashTo(bytesRead);
            }
            chunkOffset += bytesRead;
        }

        if (phase !== PHASE_TOP_DONE) {
            throw invalidError();
        }

        return {
            filePath,
            size: stat.size,
            mtimeNs: stat.mtimeNs,
            ctimeNs: stat.ctimeNs,
            ino: stat.ino,
            entries,
        };
    } finally {
        fs.closeSync(fd);
    }
}

function getLocalStorageIndex(filePath: string = LOCALSTORAGE_BACKUP_FILE): LocalStorageIndexCache | null {
    let stat: fs.BigIntStats;
    try {
        stat = fs.statSync(filePath, { bigint: true });
    } catch (error: any) {
        if (error?.code === "ENOENT") {
            if (localStorageIndexCache?.filePath === filePath) {
                localStorageIndexCache = null;
            }
            return null;
        }
        throw error;
    }

    if (
        localStorageIndexCache
        && localStorageIndexCache.filePath === filePath
        && localStorageIndexCache.size === stat.size
        && localStorageIndexCache.mtimeNs === stat.mtimeNs
        && localStorageIndexCache.ctimeNs === stat.ctimeNs
        && localStorageIndexCache.ino === stat.ino
    ) {
        return localStorageIndexCache;
    }

    try {
        const scanned = scanLocalStorageIndex(filePath);
        localStorageIndexCache = scanned;
        return scanned;
    } catch (error) {
        if (localStorageIndexCache?.filePath === filePath) {
            localStorageIndexCache = null;
        }
        throw error;
    }
}

function readIndexedOriginSlice(
    filePath: string,
    entry: LocalStorageIndexEntry,
    expectedKey: string,
): { value: Record<string, string> | null; rawValueBytes: Buffer } {
    const totalLen = entry.end - entry.keyStart;
    const keyLen = entry.keyEnd - entry.keyStart;
    const valueOffset = entry.start - entry.keyStart;
    if (totalLen <= 0 || keyLen <= 0 || valueOffset < keyLen || valueOffset >= totalLen) {
        throw new StaleLocalStorageIndexError();
    }

    const fd = fs.openSync(filePath, "r");
    try {
        const slice = Buffer.allocUnsafe(totalLen);
        let offset = 0;
        while (offset < totalLen) {
            const read = fs.readSync(fd, slice, offset, totalLen - offset, entry.keyStart + offset);
            if (read === 0) throw new StaleLocalStorageIndexError();
            offset += read;
        }
        let actualKey: unknown;
        try {
            actualKey = JSON.parse(slice.subarray(0, keyLen).toString("utf8"));
        } catch {
            throw new StaleLocalStorageIndexError();
        }
        if (actualKey !== expectedKey) {
            throw new StaleLocalStorageIndexError();
        }
        const rawValueBytes = slice.subarray(valueOffset);
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawValueBytes.toString("utf8"));
        } catch {
            throw new StaleLocalStorageIndexError();
        }
        return {
            value: isPlainObject(parsed) ? (parsed as Record<string, string>) : null,
            rawValueBytes,
        };
    } finally {
        fs.closeSync(fd);
    }
}

function readIndexedOrigin(
    filePath: string,
    domain: string,
    includeDigest = false,
): { found: boolean; value: Record<string, string> | null; digest?: string } {
    for (let attempt = 0; attempt < 2; attempt++) {
        const index = getLocalStorageIndex(filePath);
        if (!index) return { found: false, value: null };
        const entry = index.entries.get(domain);
        if (!entry) return { found: false, value: null };
        try {
            const { value, rawValueBytes } = readIndexedOriginSlice(filePath, entry, domain);
            return {
                found: true,
                value,
                digest: includeDigest ? computeJsonValueDigest(rawValueBytes) : undefined,
            };
        } catch (error) {
            if (error instanceof StaleLocalStorageIndexError && attempt === 0) {
                invalidateLocalStorageIndex();
                continue;
            }
            if (error instanceof StaleLocalStorageIndexError) {
                throw new Error("invalid localStorage backup");
            }
            throw error;
        }
    }
    return { found: false, value: null };
}

function readCurrentOriginForWrite(parsed: URL, origin: string): Record<string, string> {
    const exact = readIndexedOrigin(LOCALSTORAGE_BACKUP_FILE, origin);
    if (exact.found) {
        return exact.value ?? {};
    }
    if (parsed.protocol === "https:" && !parsed.port) {
        const legacy = readIndexedOrigin(LOCALSTORAGE_BACKUP_FILE, parsed.hostname);
        if (legacy.found) {
            return legacy.value ?? {};
        }
    }
    return {};
}

/**
 * 保存某域名的 localStorage 到备份文件（merge 模式）
 */
function filterLocalStorageValues(data: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(data).filter(([key]) =>
        key !== RESTORE_REVISION_MARKER &&
        !key.startsWith('__BEACON_') && !key.startsWith('dt_task_lock_') &&
        key !== 'monaco-parts-splash'
    ));
}

export function saveLocalStorageToBackup(
    domain: string,
    data: Record<string, string>,
    waitBudgetMs?: number,
    options?: SaveLocalStorageOptions,
): number {
    const maxOriginBytes = options?.maxOriginBytes ?? getMaxLocalStorageOriginBytes();
    return withFileLock(LOCALSTORAGE_BACKUP_FILE, () => {
        // 先经轻量索引校验已有备份（文件损坏时抛错，绝不静默覆盖）
        getLocalStorageIndex(LOCALSTORAGE_BACKUP_FILE);
        const filtered = filterLocalStorageValues(data);
        if (Object.keys(filtered).length === 0) {
            return 0;
        }
        const filteredBytes = Buffer.byteLength(JSON.stringify(filtered), "utf8");
        if (filteredBytes > maxOriginBytes) {
            console.error(`[web-fetcher] ⚠️ localStorage 单 origin 体积超限，拒绝写入: ${domain} (${filteredBytes} bytes > ${maxOriginBytes} bytes)`);
            throw storageWriteError("origin-size-limit");
        }

        const currentDomain = readIndexedOrigin(LOCALSTORAGE_BACKUP_FILE, domain).value ?? {};
        const mergedDomain = { ...currentDomain, ...filtered };
        delete mergedDomain[RESTORE_REVISION_MARKER];
        const mergedBytes = Buffer.byteLength(JSON.stringify(mergedDomain), "utf8");
        if (mergedBytes > maxOriginBytes) {
            console.error(`[web-fetcher] ⚠️ localStorage 单 origin 合并后体积超限，拒绝写入: ${domain} (${mergedBytes} bytes > ${maxOriginBytes} bytes)`);
            throw storageWriteError("origin-size-limit");
        }

        const existing = readJsonFile<unknown>(LOCALSTORAGE_BACKUP_FILE, {});
        if (!isPlainObject(existing)) throw new Error("invalid localStorage backup");
        existing[domain] = mergedDomain;
        writeJsonAtomic(LOCALSTORAGE_BACKUP_FILE, existing);
        console.error(`[web-fetcher] localStorage 已备份: ${domain} (${Object.keys(filtered).length} 个 key)`);
        return Object.keys(filtered).length;
    }, waitBudgetMs);
}

/**
 * 加载某域名的 localStorage 备份（按需 O(1) 字节切片读取，未命中不读文件内容）
 */
export function loadLocalStorageBackup(domain: string): Record<string, string> | null {
    try {
        const result = readIndexedOrigin(LOCALSTORAGE_BACKUP_FILE, domain);
        return result.value;
    } catch {
        return null;
    }
}

function saveLocalStorageChangesLocked(
    parsed: URL,
    origin: string,
    newValues: Record<string, string>,
    expectedBase: Record<string, string>,
    maxOriginBytes: number,
): {
    acceptedValues: Record<string, string>;
    rejectedKeys: string[];
    skippedTooLarge: boolean;
} {
    const current = readCurrentOriginForWrite(parsed, origin);
    const acceptedValues: Record<string, string> = {};
    const rejectedKeys: string[] = [];
    for (const [key, value] of Object.entries(filterLocalStorageValues(newValues))) {
        if (Object.hasOwn(expectedBase, key) && value === expectedBase[key]) {
            if (!Object.hasOwn(current, key) || current[key] !== value) rejectedKeys.push(key);
            continue;
        }
        const matchesBase = Object.hasOwn(current, key) === Object.hasOwn(expectedBase, key)
            && (!Object.hasOwn(current, key) || current[key] === expectedBase[key]);
        if (matchesBase) Object.defineProperty(acceptedValues, key, { value, enumerable: true, configurable: true, writable: true });
        else rejectedKeys.push(key);
    }
    const hasMarker = Object.hasOwn(current, RESTORE_REVISION_MARKER);
    const acceptedCount = Object.keys(acceptedValues).length;
    if (acceptedCount === 0 && !hasMarker) {
        return { acceptedValues, rejectedKeys, skippedTooLarge: false };
    }

    const nextOriginData = filterLocalStorageValues({ ...current, ...acceptedValues });
    const originBytes = Buffer.byteLength(JSON.stringify(nextOriginData), "utf8");
    if (originBytes > maxOriginBytes) {
        if (acceptedCount === 0) {
            return { acceptedValues: {}, rejectedKeys, skippedTooLarge: false };
        }
        console.error(`[web-fetcher] ⚠️ localStorage 单 origin 体积超限，跳过写入: ${origin} (${originBytes} bytes > ${maxOriginBytes} bytes)`);
        return { acceptedValues: {}, rejectedKeys, skippedTooLarge: true };
    }

    const existing = readJsonFile<unknown>(LOCALSTORAGE_BACKUP_FILE, {});
    if (!isPlainObject(existing)) throw new Error("invalid localStorage backup");
    existing[origin] = nextOriginData;
    const legacyEntry = parsed.protocol === "https:" && !parsed.port ? existing[parsed.hostname] : undefined;
    if (isPlainObject(legacyEntry)) {
        delete legacyEntry[RESTORE_REVISION_MARKER];
    }
    writeJsonAtomic(LOCALSTORAGE_BACKUP_FILE, existing);
    return { acceptedValues, rejectedKeys, skippedTooLarge: false };
}

function saveLocalStorageChangesInternal(
    origin: string,
    newValues: Record<string, string>,
    expectedBase: Record<string, string>,
    waitBudgetMs?: number,
    options?: SaveLocalStorageOptions,
): {
    acceptedValues: Record<string, string>;
    rejectedKeys: string[];
    skippedTooLarge: boolean;
} {
    const parsed = new URL(origin);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) {
        throw new Error("localStorage changes require an exact HTTP(S) origin");
    }
    const maxOriginBytes = options?.maxOriginBytes ?? getMaxLocalStorageOriginBytes();
    return withFileLock(LOCALSTORAGE_BACKUP_FILE, () =>
        saveLocalStorageChangesLocked(parsed, origin, newValues, expectedBase, maxOriginBytes),
        waitBudgetMs,
    );
}

export function saveLocalStorageChangesToBackup(
    origin: string,
    newValues: Record<string, string>,
    expectedBase: Record<string, string>,
    waitBudgetMs?: number,
    options?: SaveLocalStorageOptions,
): {
    acceptedValues: Record<string, string>; rejectedKeys: string[]; skippedTooLarge?: boolean;
} {
    const result = saveLocalStorageChangesInternal(origin, newValues, expectedBase, waitBudgetMs, options);
    return result.skippedTooLarge
        ? { acceptedValues: result.acceptedValues, rejectedKeys: result.rejectedKeys, skippedTooLarge: true }
        : { acceptedValues: result.acceptedValues, rejectedKeys: result.rejectedKeys };
}

function storageWriteError(code: string): Error {
    return Object.assign(new Error("storage write not confirmed"), { code });
}

export class StorageWriteState {
    private cookieBase: any[] = [];
    private readonly storageBase = new Map<string, Record<string, string>>();
    private readonly initialOriginDigests = new Map<string, string>();
    private cookieError?: unknown;
    private storageError?: unknown;
    private previousCookies?: any[];
    private readonly previousStorage = new Map<string, Record<string, string>>();
    private cookieDeletionPending = false;
    private readonly storageDeletionPending = new Set<string>();

    constructor() {
        try {
            this.cookieBase = readJsonFile<any[]>(COOKIES_BACKUP_FILE, []);
            if (!Array.isArray(this.cookieBase)) throw new Error("invalid cookie backup");
        } catch (error) { this.cookieError = error; }
        try {
            const index = getLocalStorageIndex(LOCALSTORAGE_BACKUP_FILE);
            if (index) {
                for (const [key, entry] of index.entries) {
                    this.initialOriginDigests.set(key, entry.digest);
                }
            }
        } catch (error) { this.storageError = error; }
    }

    private loadInitialBaseline(origin: string, parsed: URL): Record<string, string> {
        const legacyKey = parsed.protocol === "https:" && !parsed.port ? parsed.hostname : undefined;
        const initialExactDigest = this.initialOriginDigests.get(origin);
        const initialLegacyDigest = legacyKey ? this.initialOriginDigests.get(legacyKey) : undefined;

        if (initialExactDigest === undefined && initialLegacyDigest === undefined) {
            return {};
        }

        const index = getLocalStorageIndex(LOCALSTORAGE_BACKUP_FILE);
        if (!index) {
            throw storageWriteError("backup-conflict");
        }

        if (initialExactDigest !== undefined) {
            const current = readIndexedOrigin(LOCALSTORAGE_BACKUP_FILE, origin, true);
            if (!current.found || current.digest !== initialExactDigest) {
                throw storageWriteError("backup-conflict");
            }
            return current.value ? { ...current.value } : {};
        }

        if (index.entries.has(origin)) {
            throw storageWriteError("backup-conflict");
        }
        const currentLegacy = readIndexedOrigin(LOCALSTORAGE_BACKUP_FILE, legacyKey!, true);
        if (!currentLegacy.found || currentLegacy.digest !== initialLegacyDigest) {
            throw storageWriteError("backup-conflict");
        }
        return currentLegacy.value ? { ...currentLegacy.value } : {};
    }

    saveCookies(cookies: any[], budget: number): number {
        if (this.cookieError) throw this.cookieError;
        const incomingKeys = new Set(cookies.map(cookieStorageKey));
        const removed = this.previousCookies?.some(cookie => !incomingKeys.has(cookieStorageKey(cookie)));
        this.previousCookies = cookies.map(cookie => ({ ...cookie }));
        this.cookieDeletionPending ||= Boolean(removed);
        if (this.cookieDeletionPending) throw storageWriteError("deletion-unresolved");
        if (!cookies.length) return this.cookieBase.length;
        const saved = saveCookieChangesToBackup(cookies, this.cookieBase, budget);
        this.cookieBase = mergeCookies(this.cookieBase, saved.acceptedCookies);
        if (saved.acceptedCookies.length !== cookies.length) throw storageWriteError("backup-conflict");
        return saved.total;
    }

    saveLocalStorage(origin: string, values: Record<string, string>, budget: number): number {
        if (this.storageError) throw this.storageError;
        const parsed = new URL(origin);
        if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) {
            throw new Error("localStorage changes require an exact HTTP(S) origin");
        }
        const filtered = filterLocalStorageValues(values);
        const previous = this.previousStorage.get(origin);
        if (previous && Object.keys(previous).some(key => !Object.hasOwn(filtered, key))) this.storageDeletionPending.add(origin);
        if (this.storageDeletionPending.has(origin)) throw storageWriteError("deletion-unresolved");
        const maxOriginBytes = getMaxLocalStorageOriginBytes();
        return withFileLock(LOCALSTORAGE_BACKUP_FILE, () => {
            if (Object.keys(filtered).length === 0) {
                const current = readCurrentOriginForWrite(parsed, origin);
                if (!Object.hasOwn(current, RESTORE_REVISION_MARKER)) {
                    this.previousStorage.set(origin, filtered);
                    return 0;
                }
            }
            let baseline = this.storageBase.get(origin);
            if (baseline === undefined) {
                baseline = this.loadInitialBaseline(origin, parsed);
            }
            const saved = saveLocalStorageChangesLocked(parsed, origin, filtered, baseline, maxOriginBytes);
            if (saved.skippedTooLarge) {
                throw storageWriteError("origin-size-limit");
            }
            this.storageBase.set(origin, filterLocalStorageValues({ ...baseline, ...saved.acceptedValues }));
            if (saved.rejectedKeys.length) throw storageWriteError("backup-conflict");
            this.previousStorage.set(origin, filtered);
            return Object.keys(filtered).length;
        }, budget);
    }
}

const storageWriteStates = new WeakMap<object, StorageWriteState>();

export function getStorageWriteState(context: object): StorageWriteState {
    let state = storageWriteStates.get(context);
    if (!state) {
        state = new StorageWriteState();
        storageWriteStates.set(context, state);
    }
    return state;
}

export function getLocalStorageForOrigin(origin: string): Record<string, string> | null {
    try {
        const parsed = new URL(origin);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
        const exact = loadLocalStorageBackup(parsed.origin);
        if (exact) return exact;
        if (parsed.protocol === "https:" && !parsed.port) {
            return loadLocalStorageBackup(parsed.hostname);
        }
        return null;
    } catch {
        return null;
    }
}

export interface BrowserStorageRecoveryOptions {
    origins?: string[];
    originTrackingComplete?: boolean;
    writeState?: StorageWriteState;
}

function createRecoveryCopy(profile: string, deadline: number): string {
    const excluded = new Set(["Service Worker", "Sessions", "Sessions_Encrypted", "Cache", "Code Cache", "GPUCache", "ShaderCache", "GrShaderCache", "DawnCache"]);
    const files: Array<{ source: string; relative: string }> = [];
    let totalBytes = 0;
    const collect = (directory: string) => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (Date.now() >= deadline) throw new Error("recovery copy timeout");
            if (excluded.has(entry.name) || /^(?:(?:Current|Last) (?:Session|Tabs)|(?:Session|Tabs|Apps)_\d+)$/.test(entry.name)) continue;
            const source = path.join(directory, entry.name);
            if (entry.isSymbolicLink()) throw storageWriteError("profile-link-rejected");
            if (entry.isDirectory()) collect(source);
            else if (entry.isFile()) {
                totalBytes += fs.statSync(source).size;
                if (totalBytes > 512 * 1024 * 1024) throw storageWriteError("profile-size-limit");
                files.push({ source, relative: path.relative(profile, source) });
            } else throw storageWriteError("profile-entry-rejected");
        }
    };
    collect(profile);
    const tempRoot = os.tmpdir();
    const volume = fs.statfsSync(tempRoot);
    if (volume.bavail * volume.bsize < totalBytes + 64 * 1024 * 1024) throw storageWriteError("recovery-disk-space");
    const copy = fs.mkdtempSync(path.join(tempRoot, "mcp-chrome-recovery-"));
    try {
        for (const file of files) {
            if (Date.now() >= deadline) throw new Error("recovery copy timeout");
            const target = path.join(copy, file.relative);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const input = fs.openSync(file.source, "r");
            let output: number | undefined;
            try {
                output = fs.openSync(target, "wx");
                const chunk = Buffer.allocUnsafe(1024 * 1024);
                let bytes: number;
                while ((bytes = fs.readSync(input, chunk, 0, chunk.length, null)) > 0) {
                    if (Date.now() >= deadline) throw new Error("recovery copy timeout");
                    let written = 0;
                    while (written < bytes) {
                        if (Date.now() >= deadline) throw new Error("recovery copy timeout");
                        written += fs.writeSync(output, chunk, written, bytes - written);
                    }
                }
            } finally {
                fs.closeSync(input);
                if (output !== undefined) fs.closeSync(output);
            }
        }
        return copy;
    } catch (error) {
        fs.rmSync(copy, { recursive: true, force: true });
        throw error;
    }
}

export async function recoverClosedChromeStorage(chrome: ChromeLaunchResult, startUrl: string, options?: BrowserStorageRecoveryOptions): Promise<BrowserStorageSnapshotResult> {
    let result: BrowserStorageSnapshotResult = {
        reason: "closed-profile-recovery", cookieCount: 0, savedCookieCount: 0,
        cookies: [], localStorageDomains: [], errors: [], issues: [], originEvidence: [],
        capturedAt: new Date().toISOString(), recoveryComplete: false,
    };
    const deadline = Date.now() + 30_000;
    let recoveryProcess: ChildProcess | undefined;
    let browser: any;
    let verifiedEndpoint = false;
    let recoveryCopy: string | undefined;
    let rejectingProxy: net.Server | undefined;
    const remaining = (reserve = 0) => Math.max(1, deadline - Date.now() - reserve);
    const origins = [...new Set([...(options?.origins ?? []), startUrl].map(storageOrigin).filter((origin): origin is string => Boolean(origin)))];
    const requestedOrigins = origins.slice(0, 64);
    const writeState = options?.writeState ?? ownedChromeLaunches.get(chrome.ownerToken)?.writeState;
    try {
        if (!writeState) throw storageWriteError("baseline-missing");
        const owned = ownedChromeLaunches.get(chrome.ownerToken);
        if (!owned || owned.chromeProcess !== chrome.process ||
            (chrome.process.exitCode === null && chrome.process.signalCode === null)) {
            throw new Error("recovery requires an exited owned process");
        }
        const realProfile = fs.realpathSync(chrome.tempProfile);
        const tempRoot = fs.realpathSync(os.tmpdir());
        const lock = JSON.parse(fs.readFileSync(chrome.lockFile, "utf8"));
        if (owned.profile !== realProfile || path.dirname(realProfile) !== tempRoot ||
            !/^mcp-chrome-(?:login|uav|human)-/.test(path.basename(realProfile)) ||
            fs.realpathSync(chrome.lockFile) !== path.join(realProfile, PROFILE_LOCK_FILE) ||
            lock.ownerToken !== chrome.ownerToken || (lock.ownerPid ?? lock.pid) !== process.pid ||
            lock.cdpPort !== chrome.cdpPort || lock.chromePath !== owned.chromePath) {
            throw new Error("recovery ownership validation failed");
        }
        const executableStat = fs.statSync(owned.chromePath);
        if (`${executableStat.size}:${executableStat.mtimeMs}` !== owned.executableIdentity) {
            throw new Error("recovery Chrome version changed");
        }
        recoveryCopy = createRecoveryCopy(realProfile, deadline - 20_000);
        rejectingProxy = net.createServer(socket => socket.destroy());
        rejectingProxy.unref();
        await withTimeout(new Promise<void>((resolve, reject) => {
            rejectingProxy!.once("error", reject);
            rejectingProxy!.listen(0, "127.0.0.1", resolve);
        }), Math.min(1000, remaining(18_000)), "recovery proxy");
        const proxyAddress = rejectingProxy.address();
        if (!proxyAddress || typeof proxyAddress === "string") throw new Error("recovery proxy unavailable");
        const port = await getFreePort();
        recoveryProcess = spawn(owned.chromePath, [
            `--user-data-dir=${recoveryCopy}`, `--remote-debugging-port=${port}`,
            "--remote-debugging-address=127.0.0.1", "--headless=new", "--enable-automation",
            "--no-first-run", "--no-default-browser-check", "--restore-last-session",
            "--disable-background-networking", "--disable-extensions", "--disable-sync",
            `--proxy-server=http://127.0.0.1:${proxyAddress.port}`, "--proxy-bypass-list=<-loopback>",
            "--host-resolver-rules=MAP * ~NOTFOUND", "about:blank",
        ], { stdio: "ignore", windowsHide: true });
        let spawnFailed = false;
        recoveryProcess.on("error", () => { spawnFailed = true; });
        while (Date.now() < deadline - 20_000) {
            if (spawnFailed || recoveryProcess.exitCode !== null || recoveryProcess.signalCode !== null) break;
            try {
                browser = await connectCDP(port, Math.min(1000, remaining(20_000)));
                break;
            } catch {
                await new Promise(resolve => setTimeout(resolve, 150));
            }
        }
        if (!browser) throw new Error("recovery CDP unavailable");
        const session = await withTimeout<any>(browser.newBrowserCDPSession(), Math.min(1500, remaining(18_000)), "recovery identity session");
        const command = await withTimeout<any>(session.send("Browser.getBrowserCommandLine"), Math.min(1500, remaining(18_000)), "recovery identity");
        await withTimeout(session.detach(), Math.min(500, remaining(18_000)), "recovery identity detach");
        if (!command.arguments?.includes(`--user-data-dir=${recoveryCopy}`)) throw new Error("recovery endpoint ownership mismatch");
        verifiedEndpoint = true;
        const context = browser.contexts()[0];
        if (!context) throw new Error("recovery context unavailable");
        result = await snapshotBrowserStorage(context, {
            reason: "closed-profile-recovery", saveLocalStorage: false,
            totalTimeoutMs: Math.min(5000, remaining(4000)),
        }, writeState);
        result.observedOrigins = requestedOrigins;
        if (!requestedOrigins.length || origins.length > requestedOrigins.length || options?.originTrackingComplete === false) {
            addStorageIssue(result, { area: "recovery", phase: "coverage", code: origins.length > 64 ? "origin-limit-exceeded" : "origin-tracking-incomplete" });
        }
        if (requestedOrigins.length) {
            let allowedOrigin: string | undefined;
            let page: any;
            await withTimeout(context.route("**/*", async (route: any) => {
                const request = route.request();
                try {
                    if (allowedOrigin && page && request.url() === `${allowedOrigin}/`
                        && request.method() === "GET" && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
                        await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><head></head><body></body></html>",
                            headers: { "cache-control": "no-store", "content-security-policy": "default-src 'none'" } });
                        return;
                    }
                } catch { }
                await route.abort().catch(() => undefined);
            }), Math.min(1000, remaining(4000)), "recovery interception");
            page = await withTimeout<any>(context.newPage(), Math.min(1500, remaining(4000)), "recovery page");
            const network = await withTimeout<any>(context.newCDPSession(page), Math.min(1000, remaining(4000)), "recovery network session");
            await withTimeout(network.send("Network.setBypassServiceWorker", { bypass: true }), Math.min(1000, remaining(4000)), "recovery service worker bypass");
            let pendingOrigins = requestedOrigins.length;
            for (const origin of requestedOrigins) {
                const budget = Math.max(1, Math.floor(remaining(4000) / pendingOrigins--));
                const originDeadline = Date.now() + budget;
                try {
                    if (Date.now() >= deadline - 4000) throw new Error("recovery origin timeout");
                    allowedOrigin = origin;
                    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: Math.min(3000, budget) });
                    const captured = await snapshotBrowserStorage({ pages: () => [page] }, {
                        reason: "closed-profile-recovery", saveCookies: false,
                        totalTimeoutMs: Math.max(1, originDeadline - Date.now()),
                    }, writeState);
                    result = mergeStorageSnapshots(result, captured);
                    if (!captured.originEvidence?.some(entry => entry.origin === origin && (entry.status === "saved" || entry.status === "empty"))) {
                        addStorageIssue(result, { area: "recovery", phase: "capture", code: "origin-unconfirmed", origin });
                    }
                } catch (error) {
                    result.originEvidence ??= [];
                    result.originEvidence.push({ origin, status: "pending", keyCount: 0 });
                    addStorageIssue(result, { area: "recovery", phase: "navigate", code: storageFailureCode(error), origin });
                } finally {
                    allowedOrigin = undefined;
                }
            }
            await withTimeout(network.detach(), Math.min(500, remaining(4000)), "recovery network detach").catch(() => undefined);
        }
        if (chrome.process.signalCode !== null || chrome.process.exitCode !== 0) {
            addStorageIssue(result, { area: "recovery", phase: "capture", code: "original-browser-abnormal-exit" });
        }
        result.recoveryComplete = result.errors.length === 0 && Boolean(result.cookieEvidence)
            && (result.cookieEvidence!.status === "saved" || result.cookieEvidence!.status === "empty")
            && requestedOrigins.every(origin => result.originEvidence?.some(entry => entry.origin === origin && (entry.status === "saved" || entry.status === "empty")));
    } catch (error) {
        addStorageIssue(result, { area: "recovery", phase: verifiedEndpoint ? "capture" : "ownership", code: storageFailureCode(error) });
    } finally {
        if (browser && verifiedEndpoint) {
            try {
                const session = await withTimeout<any>(browser.newBrowserCDPSession(), Math.min(500, remaining()), "recovery close session");
                await withTimeout(session.send("Browser.close"), Math.min(1500, remaining()), "recovery close");
            } catch { }
        }
        if (browser) await withTimeout(Promise.resolve(browser.close()), Math.min(500, remaining()), "recovery disconnect").catch(() => undefined);
        if (recoveryProcess) {
            if (recoveryProcess.exitCode === null && recoveryProcess.signalCode === null) recoveryProcess.kill();
            await withTimeout(waitForChromeClose(recoveryProcess), Math.min(1500, remaining()), "recovery process exit").catch(() => undefined);
            result.recoveryBrowserClosed = recoveryProcess.exitCode !== null || recoveryProcess.signalCode !== null;
            if (!result.recoveryBrowserClosed) {
                result.recoveryComplete = false;
                addStorageIssue(result, { area: "recovery", phase: "cleanup", code: "process-exit-unconfirmed" });
            }
        }
        if (recoveryCopy && (!recoveryProcess || result.recoveryBrowserClosed === true)) {
            try { fs.rmSync(recoveryCopy, { recursive: true, force: true }); }
            catch {
                result.recoveryWorkingCopy = recoveryCopy;
                result.recoveryComplete = false;
                addStorageIssue(result, { area: "recovery", phase: "cleanup", code: "working-copy-retained" });
            }
        } else if (recoveryCopy) result.recoveryWorkingCopy = recoveryCopy;
        if (rejectingProxy) await new Promise<void>(resolve => rejectingProxy!.close(() => resolve()));
    }
    return result;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timeout`)), timeoutMs);
        promise
            .then(value => {
                clearTimeout(timer);
                resolve(value);
            })
            .catch(error => {
                clearTimeout(timer);
                reject(error);
            });
    });
}

/**
 * 从 CDP/Playwright BrowserContext 周期性快照 Cookie 与 localStorage，并立即写入共享备份。
 *
 * 这用于有头登录、UAV、人机验证和 Human Browser live session，避免用户主动关闭或超时关闭
 * 之后再导出时 CDP 页面已经不可用，造成同一登录态下 Cookie/localStorage 导出结果不一致。
 */
export async function snapshotBrowserStorage(context: any, options?: BrowserStorageSnapshotOptions, writeState?: StorageWriteState): Promise<BrowserStorageSnapshotResult> {
    const state = writeState ?? getStorageWriteState(context);
    const result = await captureBrowserStorage(context, {
        saveCookies: (cookies, budget) => state.saveCookies(cookies, budget),
        saveLocalStorage: (origin, values, budget) => state.saveLocalStorage(origin, values, budget),
    }, options);
    console.error(
        `[web-fetcher] 存储快照(${result.reason}): Cookie ${result.cookieCount}`
        + (result.mergedCookieCount !== undefined ? ` -> 总 ${result.mergedCookieCount}` : "")
        + `, localStorage ${result.localStorageDomains.length} 个域名`
        + (result.errors.length ? `, errors=${result.errors.length}` : "")
    );
    return result;
}
