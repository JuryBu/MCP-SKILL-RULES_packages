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
import { cookieDomainMatches, cookieFileVersion, cookieState, cookieStorageKey, cookiesForOrigin, planCookieChanges, StorageWitness, type StorageSource } from "./storage-delta.js";
import type { PersistSnapshot, StorageCaptureEvidence } from "./storage-snapshot.js";
import { computeJsonValueDigest, writeIndexedOrigins } from "./storage-index-write.js";
export { cookieStorageKey, mergeCookies } from "./storage-delta.js";
import {
    addStorageIssue, captureBrowserStorage, storageFailureCode, storageOrigin,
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
    const base = expectedBase && new Map(expectedBase.map(cookie => [cookieStorageKey(cookie), cookie]));
    const saved = writeCookieDelta(newCookies, base, [], waitBudgetMs);
    return { total: saved.next.length, acceptedCookies: saved.acceptedCookies };
}

function writeCookieDelta(newCookies: any[], base: Map<string, any> | undefined, removals: string[], waitBudgetMs?: number, pair?: LoginPair) {
    const commit = () => {
        const existingCookies = readJsonFile<any[]>(COOKIES_BACKUP_FILE, []);
        if (!Array.isArray(existingCookies)) throw new Error("invalid cookie backup");
        const delta = planCookieChanges(existingCookies, newCookies, base, removals, pair?.blockedKeys);
        if (delta.changedCount || delta.next.length !== existingCookies.length) {
            writeJsonAtomic(COOKIES_BACKUP_FILE, delta.next);
            if (pair) {
                pair.before = new Map(existingCookies.map(cookie => [cookieStorageKey(cookie), cookie]));
                pair.committed = new Map(delta.next.map(cookie => [cookieStorageKey(cookie), cookie]));
            }
        }
        return { ...delta, version: cookieFileVersion(COOKIES_BACKUP_FILE) };
    };
    return pair ? commit() : withFileLock(COOKIES_BACKUP_FILE, commit, waitBudgetMs);
}

/**
 * 清理临时 profile 目录
 */
export function cleanupTempProfile(tempProfile: string): boolean {
    try {
        const profile = fs.realpathSync(tempProfile);
        if (path.dirname(profile) !== fs.realpathSync(os.tmpdir()) || fs.lstatSync(tempProfile).isSymbolicLink()) return false;
        const lockFile = path.join(profile, PROFILE_LOCK_FILE);
        if (!fs.lstatSync(lockFile).isFile()) return false;
        const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
        const owned = ownedChromeLaunches.get(lock.ownerToken);
        if (!owned || owned.profile !== profile || !owned.chromeProcess ||
            (owned.chromeProcess.exitCode === null && owned.chromeProcess.signalCode === null) ||
            lock.ownerPid !== process.pid || lock.cdpPort !== owned.cdpPort || lock.chromePath !== owned.chromePath) return false;
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        if (fs.existsSync(profile)) return false;
        ownedChromeLaunches.delete(lock.ownerToken);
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

export function releaseChromeRegistration(chrome: ChromeLaunchResult): void {
    if (ownedChromeLaunches.get(chrome.ownerToken)?.chromeProcess === chrome.process) {
        ownedChromeLaunches.delete(chrome.ownerToken);
    }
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

function commitOrigin(origin: string, values: Record<string, string>, legacyHost?: string): void {
    commitOrigins(new Map([[origin, values]]), legacyHost ? [legacyHost] : []);
}

function commitOrigins(changes: Map<string, Record<string, string>>, legacyHosts: string[]): void {
    if (!changes.size) return;
    const index = getLocalStorageIndex(LOCALSTORAGE_BACKUP_FILE);
    if (!index) {
        writeJsonAtomic(LOCALSTORAGE_BACKUP_FILE, Object.fromEntries(changes));
        return;
    }
    const updates = new Map(changes);
    for (const legacyHost of legacyHosts) {
        if (updates.has(legacyHost) || !index.entries.has(legacyHost)) continue;
        const legacy = readIndexedOrigin(LOCALSTORAGE_BACKUP_FILE, legacyHost).value;
        if (legacy && Object.hasOwn(legacy, RESTORE_REVISION_MARKER)) {
            delete legacy[RESTORE_REVISION_MARKER];
            updates.set(legacyHost, legacy);
        }
    }
    writeIndexedOrigins(index, updates);
    invalidateLocalStorageIndex();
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

        commitOrigin(domain, mergedDomain);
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
    removals: string[] = [],
    staged?: Map<string, Record<string, string>>,
): {
    acceptedValues: Record<string, string>;
    rejectedKeys: string[];
    deletedKeys: string[];
    skippedTooLarge: boolean;
} {
    const current = readCurrentOriginForWrite(parsed, origin);
    const acceptedValues: Record<string, string> = {};
    const rejectedKeys: string[] = [];
    const deletedKeys: string[] = [];
    let dirty = false;
    for (const [key, value] of Object.entries(filterLocalStorageValues(newValues))) {
        if (Object.hasOwn(expectedBase, key) && value === expectedBase[key]) {
            if (!Object.hasOwn(current, key) || current[key] !== value) rejectedKeys.push(key);
            continue;
        }
        const matchesBase = Object.hasOwn(current, key) === Object.hasOwn(expectedBase, key)
            && (!Object.hasOwn(current, key) || current[key] === expectedBase[key]);
        const matchesValue = Object.hasOwn(current, key) && current[key] === value;
        if (matchesBase || matchesValue) {
            Object.defineProperty(acceptedValues, key, { value, enumerable: true, configurable: true, writable: true });
            if (!matchesValue) dirty = true;
        } else rejectedKeys.push(key);
    }
    for (const key of removals) {
        if (Object.hasOwn(current, key)) {
            if (!Object.hasOwn(expectedBase, key) || current[key] !== expectedBase[key]) {
                rejectedKeys.push(key);
                continue;
            }
            dirty = true;
        }
        deletedKeys.push(key);
    }
    const hasMarker = Object.hasOwn(current, RESTORE_REVISION_MARKER);
    const acceptedCount = Object.keys(acceptedValues).length;
    if (!dirty && !hasMarker) {
        return { acceptedValues, rejectedKeys, deletedKeys, skippedTooLarge: false };
    }

    const nextOriginData = filterLocalStorageValues({ ...current, ...acceptedValues });
    for (const key of deletedKeys) delete nextOriginData[key];
    const originBytes = Buffer.byteLength(JSON.stringify(nextOriginData), "utf8");
    if (originBytes > maxOriginBytes) {
        if (!dirty && acceptedCount === 0) {
            return { acceptedValues: {}, rejectedKeys, deletedKeys, skippedTooLarge: false };
        }
        console.error(`[web-fetcher] ⚠️ localStorage 单 origin 体积超限，跳过写入: ${origin} (${originBytes} bytes > ${maxOriginBytes} bytes)`);
        return { acceptedValues: {}, rejectedKeys, deletedKeys: [], skippedTooLarge: true };
    }

    if (staged) staged.set(origin, nextOriginData);
    else commitOrigin(origin, nextOriginData, parsed.protocol === "https:" && !parsed.port ? parsed.hostname : undefined);
    return { acceptedValues, rejectedKeys, deletedKeys, skippedTooLarge: false };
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

interface LoginPair {
    blockedKeys: Set<string>;
    blockedOrigins: Set<string>;
    blockedDeletions: Set<string>;
    acceptedKeys: string[];
    deletedKeys: string[];
    revertedKeys: Set<string>;
    revertedDomains: Set<string>;
    failedHosts: Set<string>;
    staged: Map<string, Record<string, string>>;
    confirmations: Map<string, () => void>;
    before?: Map<string, any>;
    committed?: Map<string, any>;
}

export class StorageWriteState {
    private pair?: LoginPair;
    private conflictedDomains = new Set<string>();
    private cookieBase = new Map<string, any>();
    private lastCookieVersion?: string;
    private lastCookieTotal = 0;
    private readonly storageBase = new Map<string, Record<string, string>>();
    private readonly initialOriginDigests = new Map<string, string>();
    private cookieError?: unknown;
    private storageError?: unknown;
    private cookieHistory = new StorageWitness();
    private readonly originHistory = new Map<string, StorageWitness>();

    constructor() {
        try {
            const cookies = readJsonFile<any[]>(COOKIES_BACKUP_FILE, []);
            if (!Array.isArray(cookies)) throw new Error("invalid cookie backup");
            this.cookieBase = new Map(cookies.map(cookie => [cookieStorageKey(cookie), cookie]));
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

    retire(): void {
        this.conflictedDomains.clear();
        this.cookieBase.clear();
        this.storageBase.clear();
        this.initialOriginDigests.clear();
        this.originHistory.clear();
        this.cookieHistory = new StorageWitness();
        this.storageError = this.cookieError = storageWriteError("baseline-missing");
    }

    cookiesForRestore(target: URL): any[] {
        if (this.cookieError) throw this.cookieError;
        return cookiesForOrigin([...this.cookieBase.values()], target);
    }

    storageForRestore(target: URL): Record<string, string> {
        if (this.storageError) throw this.storageError;
        const baseline = this.loadInitialBaseline(target.origin, target);
        const values = filterLocalStorageValues(baseline);
        if (Buffer.byteLength(JSON.stringify(values), "utf8") > getMaxLocalStorageOriginBytes()) {
            throw storageWriteError("origin-size-limit");
        }
        this.storageBase.set(target.origin, baseline);
        return values;
    }

    commitSnapshot(cookies: any[], origins: ReadonlyMap<string, Record<string, string>>, persist: PersistSnapshot, budget: number, source: StorageSource, failedOrigins: string[] = []): void {
        if (!origins.size && !failedOrigins.length) return persist();
        if (this.cookieError || this.storageError) throw this.cookieError ?? this.storageError;
        const removing = source === "managed" ? this.cookieHistory.missing(new Set(cookies.map(cookieStorageKey))) : [];
        if (!cookies.length && !removing.length) return persist();
        const deadline = Date.now() + budget;
        withFileLock(COOKIES_BACKUP_FILE, () => withFileLock(LOCALSTORAGE_BACKUP_FILE, () => {
            const blockedKeys = new Set<string>();
            const blockedOrigins = new Set<string>();
            const blockedDeletions = new Set<string>();
            const currentVersion = cookieFileVersion(COOKIES_BACKUP_FILE);
            const currentCookies = this.lastCookieVersion && currentVersion === this.lastCookieVersion
                ? this.cookieBase : new Map(readJsonFile<any[]>(COOKIES_BACKUP_FILE, []).map(cookie => [cookieStorageKey(cookie), cookie]));
            for (const origin of failedOrigins) {
                const host = new URL(origin).hostname;
                for (const cookie of cookies) {
                    const key = cookieStorageKey(cookie);
                    if (cookieDomainMatches(cookie.domain, host) && cookieState(currentCookies.get(key)) !== cookieState(cookie)) blockedKeys.add(key);
                }
                for (const key of removing) {
                    const previous = this.cookieBase.get(key);
                    if (previous && cookieDomainMatches(previous.domain, host)) blockedKeys.add(key);
                }
            }
            for (const [origin, values] of origins) {
                const parsed = new URL(origin);
                const related = cookies.filter(cookie => cookieDomainMatches(cookie.domain, parsed.hostname));
                const removed = removing.filter(key => {
                    const prior = this.cookieBase.get(key);
                    return prior && cookieDomainMatches(prior.domain, parsed.hostname);
                });
                if (!related.length && !removed.length) continue;
                const conflict = related.some(cookie => {
                    const key = cookieStorageKey(cookie);
                    const current = cookieState(currentCookies.get(key));
                    return current !== cookieState(cookie) && current !== cookieState(this.cookieBase.get(key));
                });
                const changes = this.originChanges(origin, parsed, values, source);
                const deletionConflict = removed.some(key => currentCookies.has(key)
                    && cookieState(currentCookies.get(key)) !== cookieState(this.cookieBase.get(key)));
                const replaceExisting = changes.replacesValue || related.some(cookie => {
                    const key = cookieStorageKey(cookie);
                    return this.cookieBase.has(key) && cookieState(this.cookieBase.get(key)) !== cookieState(cookie);
                });
                if (conflict || changes.writeConflict || (replaceExisting && (changes.deletionConflict || deletionConflict))) {
                    blockedOrigins.add(origin);
                    for (const cookie of related) {
                        const key = cookieStorageKey(cookie);
                        if (cookieState(currentCookies.get(key)) !== cookieState(cookie)) blockedKeys.add(key);
                    }
                }
                if (conflict || changes.writeConflict || deletionConflict || changes.deletionConflict) {
                    blockedDeletions.add(origin);
                    for (const key of removed) blockedKeys.add(key);
                }
            }
            const pair: LoginPair = {
                blockedKeys, blockedOrigins, blockedDeletions, acceptedKeys: [], deletedKeys: [], revertedKeys: new Set(),
                failedHosts: new Set(), revertedDomains: new Set(), staged: new Map(), confirmations: new Map(),
            };
            this.pair = pair;
            try {
                persist(origin => pair.failedHosts.add(new URL(origin).hostname));
                const discardedOrigins = this.finishOrigins(pair);
                this.cookieHistory.confirm(pair.acceptedKeys.filter(key => !pair.revertedKeys.has(key)),
                    pair.deletedKeys.filter(key => !pair.revertedKeys.has(key)));
                if (pair.revertedKeys.size) throw Object.assign(storageWriteError("paired-write-incomplete"), { discardedOrigins });
            } finally {
                this.pair = undefined;
            }
        }, Math.max(1, deadline - Date.now())), budget);
    }

    private originChanges(origin: string, parsed: URL, values: Record<string, string>, source: StorageSource) {
        try {
            const baseline = this.storageBase.get(origin) ?? this.loadInitialBaseline(origin, parsed);
            const current = readCurrentOriginForWrite(parsed, origin);
            const proposed = filterLocalStorageValues(values);
            const writeConflict = Object.entries(proposed).some(([key, value]) =>
                current[key] !== value && (Object.hasOwn(current, key) !== Object.hasOwn(baseline, key) || current[key] !== baseline[key]));
            const missing = source === "managed" ? this.originHistory.get(origin)?.missing(new Set(Object.keys(proposed))) : [];
            const deletionConflict = missing?.some(key => Object.hasOwn(current, key) && current[key] !== baseline[key]) ?? false;
            const replacesValue = Object.entries(proposed).some(([key, value]) => Object.hasOwn(baseline, key) && baseline[key] !== value);
            return { writeConflict, deletionConflict, replacesValue };
        } catch (error) {
            if (storageFailureCode(error) === "backup-conflict") return { writeConflict: true, deletionConflict: true, replacesValue: false };
            throw error;
        }
    }

    private finishOrigins(pair: LoginPair): string[] {
        const hosts = new Map([...pair.confirmations.keys()].map(origin => [origin, new URL(origin).hostname]));
        const discard = (fileFailed = false) => {
            this.revertCookieUpdates(pair, hosts);
            const rejected = [...hosts.keys()].filter(origin => {
                if (fileFailed && pair.staged.has(origin)) return true;
                const host = hosts.get(origin)!;
                return [...pair.revertedDomains].some(domain => cookieDomainMatches(domain, host));
            });
            for (const origin of rejected) {
                pair.staged.delete(origin);
                pair.confirmations.delete(origin);
            }
            return rejected;
        };
        const discardedOrigins = discard();
        try {
            const legacyHosts = [...pair.staged.keys()].map(origin => new URL(origin))
                .filter(parsed => parsed.protocol === "https:" && !parsed.port).map(parsed => parsed.hostname);
            commitOrigins(pair.staged, legacyHosts);
        } catch (error) {
            for (const origin of pair.staged.keys()) pair.failedHosts.add(hosts.get(origin)!);
            const affected = discard(true);
            const code = pair.revertedKeys.size ? "paired-write-incomplete" : storageFailureCode(error);
            throw Object.assign(storageWriteError(code), { discardedOrigins: affected, originFailureCode: storageFailureCode(error) });
        }
        for (const confirm of pair.confirmations.values()) confirm();
        return discardedOrigins;
    }

    private revertCookieUpdates(pair: LoginPair, hosts: Map<string, string>): void {
        if (!pair.before || !pair.committed || !pair.failedHosts.size) return;
        const previous = pair.before;
        const changed = [...new Set([...pair.acceptedKeys, ...pair.deletedKeys])].filter(key =>
            cookieState(pair.committed!.get(key)) !== cookieState(previous.get(key)));
        const keys: string[] = [];
        let size: number;
        do {
            size = pair.failedHosts.size;
            for (const key of changed) {
                if (pair.revertedKeys.has(key)) continue;
                const identity = pair.committed.get(key) ?? previous.get(key);
                if (!identity || ![...pair.failedHosts].some(host => cookieDomainMatches(identity.domain, host))) continue;
                for (const host of hosts.values()) if (cookieDomainMatches(identity.domain, host)) pair.failedHosts.add(host);
                pair.revertedKeys.add(key);
                pair.revertedDomains.add(identity.domain);
                keys.push(key);
            }
        } while (size !== pair.failedHosts.size);
        if (!keys.length) return;
        this.lastCookieVersion = undefined;
        for (const key of keys) {
            if (previous.has(key)) {
                pair.committed.set(key, previous.get(key));
                this.cookieBase.set(key, previous.get(key));
            } else {
                pair.committed.delete(key);
                this.cookieBase.delete(key);
            }
        }
        writeJsonAtomic(COOKIES_BACKUP_FILE, [...pair.committed.values()]);
    }

    saveCookies(cookies: any[], budget: number, source: StorageSource = "observed", evidence?: StorageCaptureEvidence): number {
        if (this.cookieError) throw this.cookieError;
        const allowed = cookies.filter(cookie => this.cookieHistory.mayApply(cookieStorageKey(cookie), source));
        const incoming = new Set(allowed.map(cookieStorageKey));
        if (incoming.size !== allowed.length) throw storageWriteError("backup-conflict");
        const missing = this.cookieHistory.missing(incoming);
        if (!cookies.length && !missing.length) return this.cookieBase.size;
        if (source === "managed" && !this.pair?.blockedKeys.size && !this.conflictedDomains.size && this.lastCookieVersion && this.cookieHistory.covers(incoming)
            && this.lastCookieVersion === cookieFileVersion(COOKIES_BACKUP_FILE)
            && allowed.every(cookie => cookieState(this.cookieBase.get(cookieStorageKey(cookie))) === cookieState(cookie))) {
            if (evidence) evidence.acceptedCount = 0;
            return this.lastCookieTotal;
        }
        let saved: ReturnType<typeof writeCookieDelta>;
        try {
            saved = writeCookieDelta(allowed, this.cookieBase, source === "managed" ? missing : [], budget, this.pair);
        } catch (error) {
            this.conflictedDomains = new Set(allowed.map(cookie => cookie.domain));
            if (source === "managed") {
                for (const key of missing) {
                    const domain = this.cookieBase.get(key)?.domain;
                    if (domain) this.conflictedDomains.add(domain);
                }
            }
            throw error;
        }
        const accepted = new Set(saved.acceptedCookies.map(cookieStorageKey));
        this.conflictedDomains = new Set(allowed.filter(cookie => !accepted.has(cookieStorageKey(cookie))).map(cookie => cookie.domain));
        this.lastCookieVersion = undefined;
        for (const cookie of saved.acceptedCookies) this.cookieBase.set(cookieStorageKey(cookie), cookie);
        for (const key of saved.deletedKeys) this.cookieBase.delete(key);
        if (this.pair) {
            this.pair.acceptedKeys = [...accepted];
            this.pair.deletedKeys = saved.deletedKeys;
        } else if (source === "managed" || !saved.rejectedCount) {
            this.cookieHistory.confirm(saved.acceptedCookies.map(cookieStorageKey), saved.deletedKeys);
        }
        if (evidence) {
            evidence.acceptedCount = saved.changedCount;
            if (saved.deletedKeys.length) evidence.deletedCount = saved.deletedKeys.length;
        }
        let unconfirmed = cookies.length - allowed.length;
        if (source !== "managed" && missing.length) {
            const current = new Map(saved.next.map(cookie => [cookieStorageKey(cookie), cookie]));
            let retained = 0;
            for (const key of missing) {
                const previous = this.cookieBase.get(key);
                if (source === "recovery" && previous?.expires === -1 && cookieState(current.get(key)) === cookieState(previous)) retained++;
                else unconfirmed++;
            }
            if (retained && evidence) evidence.retainedSessionCount = retained;
        }
        if (evidence && (unconfirmed || saved.rejectedCount)) evidence.unconfirmedCount = unconfirmed + saved.rejectedCount;
        if (saved.rejectedCount) throw storageWriteError("backup-conflict");
        if (unconfirmed) throw storageWriteError(source === "recovery" ? "recovery-gap" : "deletion-unresolved");
        this.lastCookieVersion = saved.version;
        this.lastCookieTotal = saved.next.length;
        return saved.next.length;
    }

    saveLocalStorage(origin: string, values: Record<string, string>, budget: number, source: StorageSource = "observed", evidence?: StorageCaptureEvidence): number {
        if (this.storageError) throw this.storageError;
        const parsed = new URL(origin);
        if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) {
            throw new Error("localStorage changes require an exact HTTP(S) origin");
        }
        if (this.pair?.blockedOrigins.has(origin) || [...this.conflictedDomains].some(domain => cookieDomainMatches(domain, parsed.hostname))) {
            this.pair?.failedHosts.add(parsed.hostname);
            throw storageWriteError("backup-conflict");
        }
        const history = this.originHistory.get(origin) ?? new StorageWitness();
        const filtered = filterLocalStorageValues(values);
        let unconfirmed = 0;
        for (const key of Object.keys(filtered)) {
            if (!history.mayApply(key, source)) {
                delete filtered[key];
                unconfirmed++;
            }
        }
        const incoming = Object.keys(filtered);
        const missing = history.missing(new Set(incoming));
        if (source !== "managed") unconfirmed += missing.length;
        const maxOriginBytes = getMaxLocalStorageOriginBytes();
        const commit = () => {
            if (!incoming.length && !missing.length && !unconfirmed) {
                const current = readCurrentOriginForWrite(parsed, origin);
                if (!Object.hasOwn(current, RESTORE_REVISION_MARKER)) return 0;
            }
            let baseline = this.storageBase.get(origin);
            if (baseline === undefined) {
                baseline = this.loadInitialBaseline(origin, parsed);
            }
            const rejectedRemoval = source === "managed" && this.pair?.blockedDeletions.has(origin) && missing.length > 0;
            const saved = saveLocalStorageChangesLocked(parsed, origin, filtered, baseline, maxOriginBytes, source === "managed" && !rejectedRemoval ? missing : [], this.pair?.staged);
            if (saved.skippedTooLarge) {
                throw storageWriteError("origin-size-limit");
            }
            const next = filterLocalStorageValues({ ...baseline, ...saved.acceptedValues });
            for (const key of saved.deletedKeys) delete next[key];
            const rejected = new Set(saved.rejectedKeys);
            if (rejectedRemoval) for (const key of missing) rejected.add(key);
            const confirm = () => {
                this.storageBase.set(origin, next);
                if (source === "managed" || !rejected.size) {
                    history.confirm(incoming.filter(key => !rejected.has(key)), saved.deletedKeys);
                }
                this.originHistory.set(origin, history);
            };
            if (this.pair) this.pair.confirmations.set(origin, confirm);
            else confirm();
            if (evidence) {
                evidence.acceptedCount = Object.keys(saved.acceptedValues).length;
                if (saved.deletedKeys.length) evidence.deletedCount = saved.deletedKeys.length;
                if (unconfirmed || rejected.size) evidence.unconfirmedCount = unconfirmed + rejected.size;
            }
            if (rejected.size) throw storageWriteError("backup-conflict");
            if (unconfirmed) throw storageWriteError(source === "recovery" ? "recovery-gap" : "deletion-unresolved");
            return incoming.length;
        };
        if (!this.pair) return withFileLock(LOCALSTORAGE_BACKUP_FILE, commit, budget);
        try {
            return commit();
        } catch (error) {
            if (storageFailureCode(error) !== "backup-conflict") this.pair.failedHosts.add(parsed.hostname);
            throw error;
        }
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
        let recoveryPages: BrowserStorageSnapshotOptions["recoveryPages"];
        let network: any;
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
            network = await withTimeout<any>(context.newCDPSession(page), Math.min(1000, remaining(4000)), "recovery network session");
            await withTimeout(network.send("Network.setBypassServiceWorker", { bypass: true }), Math.min(1000, remaining(4000)), "recovery service worker bypass");
            recoveryPages = {
                origins: requestedOrigins,
                visit: async (origin, budget) => {
                    if (Date.now() >= deadline - 4000) throw new Error("recovery origin timeout");
                    allowedOrigin = origin;
                    try {
                        await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: Math.min(3000, budget) });
                        return page;
                    } finally {
                        allowedOrigin = undefined;
                    }
                },
            };
        }
        result = await snapshotBrowserStorage(context, {
            reason: "closed-profile-recovery", saveLocalStorage: !!recoveryPages, recoveryPages,
            totalTimeoutMs: remaining(4000),
        }, writeState, "recovery");
        if (network) await withTimeout(network.detach(), Math.min(500, remaining(4000)), "recovery network detach").catch(() => undefined);
        if (!requestedOrigins.length || origins.length > requestedOrigins.length || options?.originTrackingComplete === false) {
            addStorageIssue(result, { area: "recovery", phase: "coverage", code: origins.length > 64 ? "origin-limit-exceeded" : "origin-tracking-incomplete" });
        }
        if (chrome.process.signalCode !== null || chrome.process.exitCode !== 0) {
            addStorageIssue(result, { area: "recovery", phase: "capture", code: "original-browser-abnormal-exit" });
        }
        result.recoveryComplete = result.errors.length === 0 && Boolean(result.cookieEvidence)
            && !result.cookieEvidence?.retainedSessionCount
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
export async function snapshotBrowserStorage(context: any, options?: BrowserStorageSnapshotOptions, writeState?: StorageWriteState, source: StorageSource = "observed", stillLive?: () => boolean): Promise<BrowserStorageSnapshotResult> {
    const state = writeState ?? getStorageWriteState(context);
    const currentSource = () => source === "managed" && stillLive && !stillLive() ? "observed" : source;
    const result = await captureBrowserStorage(context, {
        commit: (cookies, origins, persist, budget, failed) => state.commitSnapshot(cookies, origins, persist, budget, currentSource(), failed),
        saveCookies: (cookies, budget, evidence) => state.saveCookies(cookies, budget, currentSource(), evidence),
        saveLocalStorage: (origin, values, budget, evidence) => state.saveLocalStorage(origin, values, budget, currentSource(), evidence),
    }, options);
    result.source = source;
    console.error(
        `[web-fetcher] 存储快照(${result.reason}): Cookie ${result.cookieCount}`
        + (result.mergedCookieCount !== undefined ? ` -> 总 ${result.mergedCookieCount}` : "")
        + `, localStorage ${result.localStorageDomains.length} 个域名`
        + (result.errors.length ? `, errors=${result.errors.length}` : "")
    );
    return result;
}
