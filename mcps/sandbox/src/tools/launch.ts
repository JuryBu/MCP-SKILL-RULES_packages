import { execFile, execFileSync, spawn } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import { createHash } from "crypto";
import { promisify } from "util";
import { TextDecoder, stripVTControlCharacters } from "node:util";
import { decodeFileText } from "../agent-server/workspace/diff.js";
import { isPreviousBootZeroRecord } from "./launch-record-compat.js";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { touchActivity, ensureModelVisibleToolResult, buildBusinessToolError, formatElapsed } from "../lifecycle.js";
import { killProcessTree } from "../executor.js";
import { hasOwnerAccess, newUuid, normalizeOwnerId, ownerMismatchText } from "../owner.js";
import { acquireResourceLease, adoptResourceLease, resourceAdmission, serializeResourceAdmissionError, type ManagedResourceLease } from "../resource-admission-runtime.js";
import { getWindowsJobRunnerPath, hasWindowsJobRunner } from "../windows-job-runner.js";
import { inferMemoryRequestMB, PROCESS_TREE_MAX_MEMORY_MB, validateProcessTreeMemory } from "../memory-limits.js";

/**
 * MCP Sandbox Launch — 长任务脱离执行
 *
 * 适用于训练模型、大规模数据处理等需要数小时~数天的任务。
 * 进程完全脱离 MCP 生命周期，日志写磁盘，注册表持久化。
 *
 * 核心特性：
 * - bootstrap 先退出，再由 detached worker 托管命令，避免 backend 进程树回收误杀长任务
 * - stdout/stderr 重定向到磁盘日志文件
 * - 注册表存 JSON 文件，跨 MCP 重启持久化
 * - status 支持 waitSeconds（sleep + 早退）
 */

// ── 常量 ──

const DATA_ROOT = process.env.SANDBOX_DATA_ROOT
    || path.join(process.env.CODEX_TOOLKIT_DATA_ROOT || path.join(os.homedir(), ".codex-toolkit"), "sandbox-data");
const LAUNCH_DIR = process.env.SANDBOX_LAUNCH_DIR || path.join(DATA_ROOT, "launches");
const REGISTRY_FILE = path.join(LAUNCH_DIR, "registry.json");
const TASK_REGISTRY_DIR = path.join(LAUNCH_DIR, "tasks");
const WRAPPER_FILE = path.join(LAUNCH_DIR, "launch-wrapper.cjs");
const BOOTSTRAP_FILE = path.join(LAUNCH_DIR, "launch-bootstrap.cjs");

// ── 类型 ──

interface LaunchTask {
    id: string;
    pid: number;
    command: string;
    commandHash?: string;
    processIdentity?: LaunchProcessIdentity;
    ownerId?: string;
    cwd: string;
    stdoutLog: string;
    stderrLog: string;
    specPath?: string;
    exitMarkerPath?: string;
    launchToken?: string;
    createdAtMs?: number;
    finishedAtMs?: number;
    missingPidSinceMs?: number;
    startTime: number;
    status: "running" | "done" | "failed";
    exitCode: number | null;
    reservationMB?: number;
    maxMemoryMB?: number;
    memoryMetadataPath?: string;
    peakMemoryMB?: number;
    memoryLimitHit?: boolean;
    statusReason?: string;
    registryWriteError?: string;
}

const launchLeases = new Map<string, ManagedResourceLease>();
const pendingTaskWrites = new Map<string, LaunchTask>();

function releaseLaunchLease(taskId: string): void {
    launchLeases.get(taskId)?.release();
    launchLeases.delete(taskId);
}

interface LaunchTombstone {
    id: string;
    deleted: true;
    deletedAtMs: number;
}

interface ExitMarker {
    launchToken?: string;
    pid?: number;
    done?: boolean;
    exitCode?: number | null;
    signal?: NodeJS.Signals | string | null;
    error?: string;
    startedAtMs?: number;
    finishedAtMs?: number;
    peakMemoryBytes?: number;
    memoryLimitHit?: boolean;
}

interface ProcessInfo {
    commandLine?: string;
    createdAtMs?: number;
    startId?: string;
}

export interface LaunchProcessIdentity {
    pid: number;
    startId: string;
}

export interface LaunchProcessIdentityDependencies {
    observeIdentity?: (pid: number) => LaunchProcessIdentity | undefined;
    observeProcessInfo?: (pid: number) => ProcessInfo | null;
}

export type LaunchProcessIdentityValidationResult = "matching" | "not_running" | "identity_missing" | "identity_mismatch";

const LAUNCH_REAPER_INTERVAL_MS = 15_000;
const LAUNCH_EXIT_MARKER_GRACE_MS = 2_000;
let launchReaperStarted = false;
let launchReaperRunning = false;
const activeReaperTasks = new Map<string, LaunchTask>();
const scannedTaskFiles = new Set<string>();
let legacyRegistryScanned = false;
let launchReaperReady = false;
const bootStartedAtMs = Date.now() - os.uptime() * 1000;
const ignoredHistoricalTaskFiles = new Set<string>();
const execFileAsync = promisify(execFile);
const WINDOWS_PROCESS_INFO_CONCURRENCY = 2;
let activeWindowsProcessInfoQueries = 0;
const queuedWindowsProcessInfoQueries: Array<() => void> = [];
const processInfoInFlight = new Map<number, Promise<ProcessInfo | null>>();

// ── 注册表管理 ──

function ensureLaunchDir(): void {
    if (!fs.existsSync(LAUNCH_DIR)) {
        fs.mkdirSync(LAUNCH_DIR, { recursive: true });
    }
}

function ensureTaskRegistryDir(): void {
    ensureLaunchDir();
    if (!fs.existsSync(TASK_REGISTRY_DIR)) {
        fs.mkdirSync(TASK_REGISTRY_DIR, { recursive: true });
    }
}

function safeTaskFileName(taskId: string): string {
    return taskId.replace(/[^a-zA-Z0-9._-]/gu, "_") || "unknown";
}

function taskRegistryPath(taskId: string): string {
    return path.join(TASK_REGISTRY_DIR, `${safeTaskFileName(taskId)}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLaunchTask(value: unknown): LaunchTask | null {
    if (!isRecord(value) || value.deleted === true) return null;
    if (typeof value.id !== "string" || !value.id) return null;
    if (typeof value.pid !== "number") return null;
    if (typeof value.command !== "string") return null;
    if (typeof value.cwd !== "string") return null;
    if (typeof value.stdoutLog !== "string" || typeof value.stderrLog !== "string") return null;
    if (typeof value.startTime !== "number") return null;
    if (value.status !== "running" && value.status !== "done" && value.status !== "failed") return null;
    if (typeof value.exitCode !== "number" && value.exitCode !== null) return null;
    return value as unknown as LaunchTask;
}

function readLegacyRegistry(): LaunchTask[] {
    try {
        if (fs.existsSync(REGISTRY_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf-8"));
            if (!Array.isArray(parsed)) return [];
            return parsed.map(normalizeLaunchTask).filter((task): task is LaunchTask => Boolean(task));
        }
    } catch { /* 损坏则重建 */ }
    return [];
}

function readTaskRegistryFiles(): { tasks: LaunchTask[]; tombstones: Set<string>; authoritativeFiles: Set<string> } {
    const tasks: LaunchTask[] = [];
    const tombstones = new Set<string>();
    const authoritativeFiles = new Set<string>();
    try {
        if (!fs.existsSync(TASK_REGISTRY_DIR)) return { tasks, tombstones, authoritativeFiles };
        for (const entry of fs.readdirSync(TASK_REGISTRY_DIR, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
            authoritativeFiles.add(entry.name);
            try {
                const parsed = JSON.parse(fs.readFileSync(path.join(TASK_REGISTRY_DIR, entry.name), "utf-8"));
                if (isRecord(parsed) && parsed.deleted === true && typeof parsed.id === "string") {
                    tombstones.add(parsed.id);
                    continue;
                }
                const task = normalizeLaunchTask(parsed);
                if (task) tasks.push(task);
            } catch {
                // 单个 task 文件损坏时跳过，避免影响其它任务。
            }
        }
    } catch {
        // 注册目录不可读时回退到 legacy registry。
    }
    return { tasks, tombstones, authoritativeFiles };
}

function readAllTasks(): LaunchTask[] {
    const current = readTaskRegistryFiles();
    const byId = new Map<string, LaunchTask>();
    for (const task of current.tasks) byId.set(task.id, task);
    for (const task of readLegacyRegistry()) {
        if (current.tombstones.has(task.id) || byId.has(task.id) || current.authoritativeFiles.has(path.basename(taskRegistryPath(task.id)))) continue;
        byId.set(task.id, task);
    }
    for (const task of pendingTaskWrites.values()) byId.set(task.id, { ...task });
    return [...byId.values()];
}

async function readAllTasksAsync(): Promise<LaunchTask[]> {
    const byId = new Map<string, LaunchTask>();
    const tombstones = new Set<string>();
    const authoritativeFiles = new Set<string>();
    try {
        const entries = fs.readdirSync(TASK_REGISTRY_DIR, { withFileTypes: true });
        const files = entries.filter(entry => entry.isFile() && entry.name.endsWith(".json"));
        for (let offset = 0; offset < files.length; offset += 64) {
            const parsedFiles = files.slice(offset, offset + 64).map(entry => {
                authoritativeFiles.add(entry.name);
                try {
                    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(TASK_REGISTRY_DIR, entry.name), "utf-8"));
                    return parsed;
                } catch {
                    return null;
                }
            });
            for (const parsed of parsedFiles) {
                if (isRecord(parsed) && parsed.deleted === true && typeof parsed.id === "string") tombstones.add(parsed.id);
                else {
                    const task = normalizeLaunchTask(parsed);
                    if (task) byId.set(task.id, task);
                }
            }
            await yieldToEventLoop();
        }
    } catch {
    }
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf-8"));
        if (Array.isArray(parsed)) {
            for (const value of parsed) {
                const task = normalizeLaunchTask(value);
                if (task && !tombstones.has(task.id) && !byId.has(task.id)
                    && !authoritativeFiles.has(path.basename(taskRegistryPath(task.id)))) byId.set(task.id, task);
            }
        }
    } catch {
    }
    for (const task of pendingTaskWrites.values()) byId.set(task.id, { ...task });
    return [...byId.values()];
}

async function readLegacyRegistryStrict(): Promise<LaunchTask[]> {
    let raw: string;
    try {
        raw = await fs.promises.readFile(REGISTRY_FILE, "utf-8");
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("invalid legacy launch registry");
    const tasks = parsed.map(normalizeLaunchTask);
    if (tasks.some(task => !task)) throw new Error("invalid task in legacy launch registry");
    return tasks as LaunchTask[];
}

function readTask(taskId: string): LaunchTask | null {
    const pending = pendingTaskWrites.get(taskId);
    if (pending) return { ...pending };
    try {
        const parsed = JSON.parse(fs.readFileSync(taskRegistryPath(taskId), "utf-8"));
        if (isRecord(parsed) && parsed.deleted === true) return null;
        const task = normalizeLaunchTask(parsed);
        return task?.id === taskId ? task : null;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    return readLegacyRegistry().find(task => task.id === taskId) || null;
}

export function getLaunchRecoveryState(): { ready: boolean; ignoredHistoricalRecords: number } {
    return { ready: launchReaperReady, ignoredHistoricalRecords: ignoredHistoricalTaskFiles.size };
}

async function readTaskFile(fileName: string, allowHistoricalZeroRecords = false): Promise<LaunchTask | LaunchTombstone | null> {
    const filePath = path.join(TASK_REGISTRY_DIR, fileName);
    const handle = fs.openSync(filePath, "r");
    try {
        const content = fs.readFileSync(handle);
        if (allowHistoricalZeroRecords && content[0] === 0
            && isPreviousBootZeroRecord(content, fs.fstatSync(handle), bootStartedAtMs)) {
            ignoredHistoricalTaskFiles.add(fileName);
            return null;
        }
        const parsed = JSON.parse(content.toString("utf-8"));
        if (isRecord(parsed) && parsed.deleted === true && typeof parsed.id === "string") {
            return { id: parsed.id, deleted: true, deletedAtMs: typeof parsed.deletedAtMs === "number" ? parsed.deletedAtMs : 0 };
        }
        const task = normalizeLaunchTask(parsed);
        if (!task) throw new Error(`invalid launch task registry file: ${fileName}`);
        return task;
    } finally {
        fs.closeSync(handle);
    }
}

function writeTaskIfUnchanged(task: LaunchTask, before: string): boolean {
    const fileName = `${safeTaskFileName(task.id)}.json`;
    const current = readTask(task.id);
    if (!current || JSON.stringify(current) !== before) return false;
    writeTask(task);
    scannedTaskFiles.add(fileName);
    return true;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
    ensureTaskRegistryDir();
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf-8");
    fs.renameSync(tmp, filePath);
}

function writeTask(task: LaunchTask): void {
    const persisted = { ...task };
    delete persisted.registryWriteError;
    try {
        writeJsonAtomic(taskRegistryPath(task.id), persisted);
        pendingTaskWrites.delete(task.id);
        delete task.registryWriteError;
    } catch (err) {
        task.registryWriteError = err instanceof Error ? err.message : String(err);
        pendingTaskWrites.set(task.id, { ...task });
    }
}

function registryWriteWarning(task: LaunchTask): string {
    return task.registryWriteError
        ? `\n⚠️ 任务登记尚未落盘，仅当前后端保留原 taskId 与真实状态；请保留当前后端并沿原 taskId 查询，勿重跑: ${task.registryWriteError}`
        : "";
}

function formatLaunchTaskElapsed(task: LaunchTask, now: number = Date.now()): string {
    if (task.status === "running") return formatElapsed(Math.max(0, now - task.startTime));
    const finishedAtMs = task.finishedAtMs;
    if (typeof finishedAtMs !== "number" || !Number.isFinite(finishedAtMs) || !Number.isFinite(task.startTime)) {
        return "结束时间未知";
    }
    const elapsedMs = finishedAtMs - task.startTime;
    return Number.isFinite(elapsedMs) && elapsedMs >= 0 ? formatElapsed(elapsedMs) : "结束时间未知";
}

function deleteTask(taskId: string): void {
    const tombstone: LaunchTombstone = {
        id: taskId,
        deleted: true,
        deletedAtMs: Date.now(),
    };
    writeJsonAtomic(taskRegistryPath(taskId), tombstone);
    pendingTaskWrites.delete(taskId);
}

function generateId(): string {
    return newUuid();
}

function commandHash(command: string, cwd: string): string {
    return createHash("sha256").update(command).update("\0").update(cwd).digest("hex");
}

function validateLaunchCwd(cwd: string): string | null {
    try {
        const stat = fs.statSync(cwd, { throwIfNoEntry: false });
        if (!stat) return `工作目录不存在: ${cwd}`;
        if (!stat.isDirectory()) return `工作目录不是目录: ${cwd}`;
        return null;
    } catch (err) {
        return `工作目录不可访问: ${cwd} (${err instanceof Error ? err.message : String(err)})`;
    }
}

function ensureWrapperFile(): void {
    ensureLaunchDir();
    const worker = `const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const specPath = process.argv[2];
const handshakePath = process.argv[3];
if (!specPath || !handshakePath) {
  process.exit(125);
}

function writeMarker(markerPath, data) {
  const tmp = markerPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, markerPath);
}

function writeHandshake(value) {
  const tmp = handshakePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value), "utf8");
  fs.renameSync(tmp, handshakePath);
}

const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
const startedAtMs = Date.now();
let stdoutFd;
let stderrFd;
try {
  stdoutFd = fs.openSync(spec.stdoutLog, "a");
  stderrFd = fs.openSync(spec.stderrLog, "a");
  if (process.platform === "win32" && !spec.windowsJobRunner) {
    throw new Error("windows_job_runner_missing: Windows Job Object helper is required");
  }
  const useJobRunner = process.platform === "win32" && spec.windowsJobRunner;
  const child = useJobRunner ? spawn(spec.windowsJobRunner, [
    "--memory-mb", String(spec.maxMemoryMB),
    "--metadata", spec.memoryMetadataPath,
    "--cwd", spec.cwd,
    "--shell-base64", Buffer.from(spec.command, "utf8").toString("base64"),
  ], {
    cwd: path.dirname(spec.windowsJobRunner),
    stdio: ["ignore", stdoutFd, stderrFd],
    windowsHide: true,
    env: { ...process.env, ...(spec.env || {}) },
  }) : spawn(spec.command, [], {
    cwd: spec.cwd,
    shell: true,
    stdio: ["ignore", stdoutFd, stderrFd],
    windowsHide: true,
    env: { ...process.env, ...(spec.env || {}) },
  });

  child.on("error", (err) => {
    try { writeHandshake({ error: err.message }); } catch {}
    writeMarker(spec.exitMarkerPath, {
      launchToken: spec.launchToken,
      pid: child.pid,
      done: true,
      exitCode: null,
      signal: null,
      error: err.message,
      startedAtMs,
      finishedAtMs: Date.now(),
    });
    process.exit(124);
  });

  child.on("spawn", () => {
    if (!child.pid) {
      try { writeHandshake({ error: "command PID missing" }); } catch {}
      return;
    }
    writeHandshake({ pid: child.pid });
  });

  child.on("close", (code, signal) => {
    let memory = null;
    try { memory = spec.memoryMetadataPath ? JSON.parse(fs.readFileSync(spec.memoryMetadataPath, "utf8")) : null; } catch {}
    writeMarker(spec.exitMarkerPath, {
      launchToken: spec.launchToken,
      pid: child.pid,
      done: true,
      exitCode: code,
      signal,
      startedAtMs,
      finishedAtMs: Date.now(),
      peakMemoryBytes: memory && memory.peakMemoryBytes,
      memoryLimitHit: Boolean(memory && memory.memoryLimitHit),
    });
    process.exit(typeof code === "number" ? code : 1);
  });
} catch (err) {
  try {
    writeMarker(spec.exitMarkerPath, {
      launchToken: spec.launchToken,
      done: true,
      exitCode: null,
      signal: null,
      error: err && err.message ? err.message : String(err),
      startedAtMs,
      finishedAtMs: Date.now(),
    });
  } catch {}
  process.exit(123);
} finally {
  if (stdoutFd !== undefined) {
    try { fs.closeSync(stdoutFd); } catch {}
  }
  if (stderrFd !== undefined) {
    try { fs.closeSync(stderrFd); } catch {}
  }
}
`;
    const bootstrap = `const fs = require("fs");
const { spawn } = require("child_process");

const workerPath = process.argv[2];
const specPath = process.argv[3];
const handshakePath = process.argv[4];

function writeHandshake(value) {
  const tmp = handshakePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value), "utf8");
  fs.renameSync(tmp, handshakePath);
}

try {
  const child = spawn(process.execPath, [workerPath, specPath, handshakePath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env },
  });
  child.once("error", (err) => {
    try { writeHandshake({ error: err.message }); } catch {}
    process.exit(124);
  });
  child.once("spawn", () => {
    child.unref();
    process.exit(0);
  });
} catch (err) {
  try { writeHandshake({ error: err && err.message ? err.message : String(err) }); } catch {}
  process.exit(122);
}
`;
    if (!fs.existsSync(WRAPPER_FILE) || fs.readFileSync(WRAPPER_FILE, "utf-8") !== worker) {
        fs.writeFileSync(WRAPPER_FILE, worker, "utf-8");
    }
    if (!fs.existsSync(BOOTSTRAP_FILE) || fs.readFileSync(BOOTSTRAP_FILE, "utf-8") !== bootstrap) {
        fs.writeFileSync(BOOTSTRAP_FILE, bootstrap, "utf-8");
    }
}

/**
 * 检查 PID 是否存活
 */
function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function readExitMarker(task: LaunchTask): ExitMarker | null {
    if (!task.exitMarkerPath) return null;
    try {
        if (!fs.existsSync(task.exitMarkerPath)) return null;
        const marker = JSON.parse(fs.readFileSync(task.exitMarkerPath, "utf-8")) as ExitMarker;
        if (task.launchToken && (marker?.done !== true
            || marker.launchToken !== task.launchToken || marker.pid !== task.pid
            || !Number.isFinite(marker.startedAtMs) || !Number.isFinite(marker.finishedAtMs)
            || Number(marker.startedAtMs) < (task.createdAtMs ?? task.startTime)
            || Number(marker.finishedAtMs) < Number(marker.startedAtMs)
            || Number(marker.finishedAtMs) > Date.now()
            || (marker.exitCode !== null && !Number.isInteger(marker.exitCode))
            || (marker.exitCode === 0 && (marker.error || marker.signal || marker.memoryLimitHit)))) return null;
        return marker;
    } catch {
        return null;
    }
}

function scheduleWindowsProcessInfoQuery<T>(query: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        const run = () => {
            activeWindowsProcessInfoQueries += 1;
            void query().then(resolve, reject).finally(() => {
                activeWindowsProcessInfoQueries -= 1;
                queuedWindowsProcessInfoQueries.shift()?.();
            });
        };
        if (activeWindowsProcessInfoQueries < WINDOWS_PROCESS_INFO_CONCURRENCY) run();
        else queuedWindowsProcessInfoQueries.push(run);
    });
}

function getProcessInfo(pid: number): ProcessInfo | null {
    try {
        if (process.platform === "win32") {
            const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($null -ne $p) { @{CreationDate=$p.CreationDate.ToUniversalTime().ToString('o'); StartId=$p.CreationDate.ToUniversalTime().Ticks.ToString(); CommandLine=$p.CommandLine} | ConvertTo-Json -Compress }`;
            const raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
                encoding: "utf-8",
                windowsHide: true,
                timeout: 5000,
            }).trim();
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            const createdAtMs = parsed.CreationDate ? new Date(parsed.CreationDate).getTime() : undefined;
            return {
                commandLine: typeof parsed.CommandLine === "string" ? parsed.CommandLine : undefined,
                createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined,
                startId: typeof parsed.StartId === "string" && parsed.StartId ? parsed.StartId : undefined,
            };
        }

        const cmdlinePath = `/proc/${pid}/cmdline`;
        const statPath = `/proc/${pid}/stat`;
        if (fs.existsSync(cmdlinePath) && fs.existsSync(statPath)) {
            const commandLine = fs.readFileSync(cmdlinePath, "utf-8").replace(/\0/g, " ").trim();
            const stat = fs.readFileSync(statPath, "utf-8");
            const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/u);
            return { commandLine, startId: fields[19] || undefined };
        }

        const startId = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
            encoding: "utf-8",
            timeout: 3000,
        }).trim();
        if (!startId) return null;
        const commandLine = execFileSync("ps", ["-o", "args=", "-p", String(pid)], {
            encoding: "utf-8",
            timeout: 3000,
        }).trim();
        const createdAtMs = new Date(startId).getTime();
        return {
            commandLine: commandLine || undefined,
            createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined,
            startId,
        };
    } catch {
        return null;
    }
    return null;
}

async function getProcessInfoAsync(pid: number): Promise<ProcessInfo | null> {
    if (process.platform === "win32") {
        const existing = processInfoInFlight.get(pid);
        if (existing) return existing;
        const pending = scheduleWindowsProcessInfoQuery(async () => {
            try {
            const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($null -ne $p) { @{CreationDate=$p.CreationDate.ToUniversalTime().ToString('o'); StartId=$p.CreationDate.ToUniversalTime().Ticks.ToString(); CommandLine=$p.CommandLine} | ConvertTo-Json -Compress }`;
            const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script], {
                encoding: "utf-8",
                windowsHide: true,
                timeout: 5000,
            });
            const raw = stdout.trim();
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            const createdAtMs = parsed.CreationDate ? new Date(parsed.CreationDate).getTime() : undefined;
            return {
                commandLine: typeof parsed.CommandLine === "string" ? parsed.CommandLine : undefined,
                createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined,
                startId: typeof parsed.StartId === "string" && parsed.StartId ? parsed.StartId : undefined,
            };
            } catch {
                return null;
            }
        }).finally(() => {
            processInfoInFlight.delete(pid);
        });
        processInfoInFlight.set(pid, pending);
        return pending;
    }

    const cmdlinePath = `/proc/${pid}/cmdline`;
    const statPath = `/proc/${pid}/stat`;
    try {
        const [commandLineRaw, stat] = await Promise.all([
            fs.promises.readFile(cmdlinePath, "utf-8"),
            fs.promises.readFile(statPath, "utf-8"),
        ]);
        const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/u);
        return { commandLine: commandLineRaw.replace(/\0/g, " ").trim(), startId: fields[19] || undefined };
    } catch {
        try {
            const { stdout: startIdRaw } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf-8", timeout: 3000 });
            const startId = startIdRaw.trim();
            if (!startId) return null;
            const { stdout: commandLineRaw } = await execFileAsync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf-8", timeout: 3000 });
            const createdAtMs = new Date(startId).getTime();
            return { commandLine: commandLineRaw.trim() || undefined, createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined, startId };
        } catch {
            return null;
        }
    }
}

export function readLaunchProcessIdentity(pid: number): LaunchProcessIdentity | undefined {
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return undefined;
    const info = getProcessInfo(pid);
    return info?.startId ? { pid, startId: info.startId } : undefined;
}

async function readLaunchProcessIdentityAsync(pid: number): Promise<LaunchProcessIdentity | undefined> {
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return undefined;
    const info = await getProcessInfoAsync(pid);
    return info?.startId ? { pid, startId: info.startId } : undefined;
}

async function waitForLaunchProcessIdentity(task: LaunchTask, timeoutMs = 3_000): Promise<LaunchProcessIdentity | undefined> {
    const deadline = Date.now() + timeoutMs;
    do {
        if (readExitMarker(task)?.done) return undefined;
        const identity = await readLaunchProcessIdentityAsync(task.pid);
        if (identity) return identity;
        if (readExitMarker(task)?.done) return undefined;
        await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    return undefined;
}

async function waitForLaunchWorkerHandshake(
    handshakePath: string,
    timeoutMs = 3_000,
): Promise<{ pid?: number; error?: string } | undefined> {
    const deadline = Date.now() + timeoutMs;
    do {
        try {
            if (fs.existsSync(handshakePath)) {
                return JSON.parse(fs.readFileSync(handshakePath, "utf-8")) as { pid?: number; error?: string };
            }
        } catch {
        }
        await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    return undefined;
}

export function validateLaunchProcessIdentity(
    expected: LaunchProcessIdentity | undefined,
    dependencies: LaunchProcessIdentityDependencies = {},
): LaunchProcessIdentityValidationResult {
    if (!expected) return "identity_missing";
    const observed = (dependencies.observeIdentity || readLaunchProcessIdentity)(expected.pid);
    if (!observed) return isPidAlive(expected.pid) ? "identity_missing" : "not_running";
    if (observed.pid !== expected.pid || observed.startId !== expected.startId) return "identity_mismatch";
    return "matching";
}

function migrateLegacyLaunchIdentity(
    task: LaunchTask,
    dependencies: LaunchProcessIdentityDependencies,
): LaunchProcessIdentityValidationResult {
    const info = (dependencies.observeProcessInfo || getProcessInfo)(task.pid);
    if (!info) return isPidAlive(task.pid) ? "identity_missing" : "not_running";
    if (!info.startId) return "identity_missing";

    const commandLine = info.commandLine || "";
    const hash = task.commandHash || commandHash(task.command, task.cwd);
    const markerName = task.exitMarkerPath ? path.basename(task.exitMarkerPath) : "";
    if (!commandLine || (!commandLine.includes(hash) && (!markerName || !commandLine.includes(markerName)))) {
        return "identity_missing";
    }

    const createdAtMs = task.createdAtMs ?? task.startTime;
    if (!info.createdAtMs || Math.abs(info.createdAtMs - createdAtMs) > 60_000) {
        return "identity_mismatch";
    }

    task.processIdentity = { pid: task.pid, startId: info.startId };
    return "matching";
}

type TaskPidValidation = { ok: true } | { ok: false; terminal: boolean; reason: string };

function validatePidForTask(
    task: LaunchTask,
    dependencies: LaunchProcessIdentityDependencies = {},
): TaskPidValidation {
    const validation = task.processIdentity
        ? validateLaunchProcessIdentity(task.processIdentity, dependencies)
        : migrateLegacyLaunchIdentity(task, dependencies);
    if (validation === "matching") return { ok: true };
    if (validation === "not_running") return { ok: false, terminal: true, reason: "PID 已不存在" };
    if (validation === "identity_mismatch") return { ok: false, terminal: true, reason: "PID 启动标识不匹配当前任务" };
    return { ok: false, terminal: false, reason: "无法读取或安全迁移 PID 启动标识，保留任务以便重试" };
}

async function validatePidForTaskAsync(task: LaunchTask): Promise<TaskPidValidation> {
    if (task.processIdentity) {
        const observed = await readLaunchProcessIdentityAsync(task.processIdentity.pid);
        if (observed?.pid === task.processIdentity.pid && observed.startId === task.processIdentity.startId) return { ok: true };
        if (!observed && !isPidAlive(task.processIdentity.pid)) return { ok: false, terminal: true, reason: "PID 已不存在" };
        return observed
            ? { ok: false, terminal: true, reason: "PID 启动标识不匹配当前任务" }
            : { ok: false, terminal: false, reason: "无法读取 PID 启动标识，保留任务以便重试" };
    }

    const info = await getProcessInfoAsync(task.pid);
    if (!info) return isPidAlive(task.pid)
        ? { ok: false, terminal: false, reason: "无法读取 PID 启动标识，保留任务以便重试" }
        : { ok: false, terminal: true, reason: "PID 已不存在" };
    if (!info.startId) return { ok: false, terminal: false, reason: "无法读取 PID 启动标识，保留任务以便重试" };
    const hash = task.commandHash || commandHash(task.command, task.cwd);
    const markerName = task.exitMarkerPath ? path.basename(task.exitMarkerPath) : "";
    if (!info.commandLine || (!info.commandLine.includes(hash) && (!markerName || !info.commandLine.includes(markerName)))) {
        return { ok: false, terminal: false, reason: "无法安全迁移 PID 启动标识，保留任务以便重试" };
    }
    const createdAtMs = task.createdAtMs ?? task.startTime;
    if (!info.createdAtMs || Math.abs(info.createdAtMs - createdAtMs) > 60_000) return { ok: false, terminal: true, reason: "PID 启动标识不匹配当前任务" };
    task.processIdentity = { pid: task.pid, startId: info.startId };
    return { ok: true };
}

/**
 * 刷新任务状态（检查 PID 是否还在）
 */
function refreshTaskStatus(task: LaunchTask, dependencies: LaunchProcessIdentityDependencies = {}): boolean {
    if (task.status !== "running") return false;
    const before = JSON.stringify(task);

    const marker = readExitMarker(task);
    if (marker?.done) {
        task.exitCode = typeof marker.exitCode === "number" ? marker.exitCode : null;
        task.finishedAtMs = marker.finishedAtMs;
        task.status = task.exitCode === 0 ? "done" : "failed";
        task.peakMemoryMB = Number.isFinite(marker.peakMemoryBytes)
            ? Math.round(Number(marker.peakMemoryBytes) / 1024 / 1024)
            : undefined;
        task.memoryLimitHit = marker.memoryLimitHit === true;
        task.statusReason = task.memoryLimitHit ? "memory_limit" : undefined;
        task.missingPidSinceMs = undefined;
        releaseLaunchLease(task.id);
        return JSON.stringify(task) !== before;
    }

    const validation = validatePidForTask(task, dependencies);
    if (!validation.ok) {
        if (!validation.terminal) {
            task.statusReason = validation.reason;
            return JSON.stringify(task) !== before;
        }
        const pidMissing = validation.reason === "PID 已不存在";
        if (pidMissing && task.exitMarkerPath) {
            const now = Date.now();
            task.missingPidSinceMs ??= now;
            task.statusReason = "PID 已退出，等待完成标记落盘";
            if (now - task.missingPidSinceMs < LAUNCH_EXIT_MARKER_GRACE_MS) return JSON.stringify(task) !== before;
        }
        task.status = pidMissing && !task.exitMarkerPath ? "done" : "failed";
        task.exitCode = task.status === "done" ? 0 : null;
        task.finishedAtMs = Date.now();
        task.statusReason = pidMissing
            ? undefined
            : `无法确认任务 PID 身份: ${validation.reason || "未知原因"}`;
        releaseLaunchLease(task.id);
    }
    return JSON.stringify(task) !== before;
}

async function refreshTaskStatusAsync(task: LaunchTask): Promise<boolean> {
    if (task.status !== "running") return false;
    const before = JSON.stringify(task);
    const marker = readExitMarker(task);
    if (marker?.done) {
        task.exitCode = typeof marker.exitCode === "number" ? marker.exitCode : null;
        task.finishedAtMs = marker.finishedAtMs;
        task.status = task.exitCode === 0 ? "done" : "failed";
        task.peakMemoryMB = Number.isFinite(marker.peakMemoryBytes)
            ? Math.round(Number(marker.peakMemoryBytes) / 1024 / 1024)
            : undefined;
        task.memoryLimitHit = marker.memoryLimitHit === true;
        task.statusReason = task.memoryLimitHit ? "memory_limit" : undefined;
        task.missingPidSinceMs = undefined;
        releaseLaunchLease(task.id);
        return JSON.stringify(task) !== before;
    }

    const validation = await validatePidForTaskAsync(task);
    if (!validation.ok) {
        if (!validation.terminal) {
            task.statusReason = validation.reason;
            return JSON.stringify(task) !== before;
        }
        const pidMissing = validation.reason === "PID 已不存在";
        if (pidMissing && task.exitMarkerPath) {
            const now = Date.now();
            task.missingPidSinceMs ??= now;
            task.statusReason = "PID 已退出，等待完成标记落盘";
            if (now - task.missingPidSinceMs < LAUNCH_EXIT_MARKER_GRACE_MS) return JSON.stringify(task) !== before;
        }
        task.status = pidMissing && !task.exitMarkerPath ? "done" : "failed";
        task.exitCode = task.status === "done" ? 0 : null;
        task.finishedAtMs = Date.now();
        task.statusReason = pidMissing ? undefined : `无法确认任务 PID 身份: ${validation.reason || "未知原因"}`;
        releaseLaunchLease(task.id);
    }
    return JSON.stringify(task) !== before;
}

export function reapLaunchTasksOnce(
    dependencies: LaunchProcessIdentityDependencies = {},
    adoptMissingLeases = true,
): { running: number; terminal: number; adopted: number } {
    const tasks = readAllTasks();
    let adopted = 0;
    for (const task of tasks) {
        const changed = refreshTaskStatus(task, dependencies);
        if (task.status === "running" && adoptMissingLeases && !launchLeases.has(task.id)) {
            launchLeases.set(task.id, adoptResourceLease(task.reservationMB || 256));
            adopted += 1;
        }
        if (changed) writeTask(task);
    }
    return {
        running: tasks.filter(task => task.status === "running").length,
        terminal: tasks.filter(task => task.status !== "running").length,
        adopted,
    };
}

function yieldToEventLoop(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

async function reapLaunchTasksInBackground(): Promise<void> {
    for (const pending of [...pendingTaskWrites.values()]) {
        const task = { ...pending };
        writeTask(task);
        if (task.status === "running") activeReaperTasks.set(task.id, task);
    }
    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(TASK_REGISTRY_DIR, { withFileTypes: true });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") entries = [];
        else throw err;
    }
    const newFiles = entries
        .filter(entry => entry.isFile() && entry.name.endsWith(".json") && !scannedTaskFiles.has(entry.name))
        .map(entry => entry.name);

    for (let index = 0; index < newFiles.length; index += 64) {
        const batch = newFiles.slice(index, index + 64);
        const parsed = await Promise.allSettled(batch.map(async fileName => ({ fileName, value: await readTaskFile(fileName, true) })));
        for (const result of parsed) {
            if (result.status !== "fulfilled") throw result.reason;
            const { fileName, value } = result.value;
            scannedTaskFiles.add(fileName);
            if (!value) continue;
            if (!("deleted" in value) && value.status === "running") activeReaperTasks.set(value.id, value);
        }
        await yieldToEventLoop();
    }

    if (!legacyRegistryScanned) {
        for (const task of await readLegacyRegistryStrict()) {
            if (!scannedTaskFiles.has(`${safeTaskFileName(task.id)}.json`) && task.status === "running") activeReaperTasks.set(task.id, task);
        }
        legacyRegistryScanned = true;
    }

    for (const trackedTask of [...activeReaperTasks.values()]) {
        const fileName = `${safeTaskFileName(trackedTask.id)}.json`;
        let task: LaunchTask | LaunchTombstone | null = pendingTaskWrites.has(trackedTask.id)
            ? readTask(trackedTask.id) : await readTaskFile(fileName);
        if (!task && !scannedTaskFiles.has(fileName)) {
            task = readLegacyRegistry().find(candidate => candidate.id === trackedTask.id) || null;
        }
        if (!task || "deleted" in task || task.status !== "running") {
            activeReaperTasks.delete(trackedTask.id);
            releaseLaunchLease(trackedTask.id);
            continue;
        }

        const beforeRefresh = JSON.stringify(task);
        const changed = await refreshTaskStatusAsync(task);
        if (task.status === "running" && !launchLeases.has(task.id)) {
            launchLeases.set(task.id, adoptResourceLease(task.reservationMB || 256));
        }
        if (changed) {
            writeTaskIfUnchanged(task, beforeRefresh);
        }
        if (task.status !== "running") activeReaperTasks.delete(task.id);
        await yieldToEventLoop();
    }
}

function ensureLaunchReaper(): void {
    if (launchReaperStarted) return;
    launchReaperStarted = true;
    resourceAdmission.setRecoveryPending(true);
    const run = () => {
        if (launchReaperRunning) return;
        launchReaperRunning = true;
        void reapLaunchTasksInBackground().then(() => {
            if (!launchReaperReady) {
                launchReaperReady = true;
                resourceAdmission.setRecoveryPending(false);
            }
        }).catch(err => {
            console.warn(`[launch] resource reaper failed: ${err instanceof Error ? err.message : String(err)}`);
        }).finally(() => {
            launchReaperRunning = false;
        });
    };
    run();
    const timer = setInterval(() => {
        try {
            run();
        } catch (err) {
            console.warn(`[launch] resource reaper failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }, LAUNCH_REAPER_INTERVAL_MS);
    timer.unref?.();
}

async function waitForLaunchTask(task: LaunchTask, waitSeconds: number): Promise<boolean> {
    const waitMs = Math.max(0, Math.min(waitSeconds, 300)) * 1000;
    let changed = await refreshTaskStatusAsync(task);
    if (waitMs <= 0 || task.status !== "running") return changed;

    return new Promise<boolean>((resolve) => {
        let done = false;
        let refreshRunning = false;
        let timer: NodeJS.Timeout;
        let interval: NodeJS.Timeout;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearInterval(interval);
            resolve(changed);
        };

        timer = setTimeout(finish, waitMs);
        interval = setInterval(() => {
            if (refreshRunning) return;
            refreshRunning = true;
            void refreshTaskStatusAsync(task).then(didChange => {
            changed ||= didChange;
            if (task.status !== "running") finish();
            }).finally(() => {
                refreshRunning = false;
            });
        }, 2000);
        timer.unref?.();
        interval.unref?.();
    });
}

/**
 * 读取文件尾部 N 行
 */
function decodeLaunchLog(bytes: Buffer): { text: string | null; notice: string } {
    const decoded = decodeFileText(bytes);
    const plainText = decoded.text === null ? null : stripVTControlCharacters(decoded.text);
    if (plainText !== null && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(plainText)) {
        return { text: plainText, notice: "" };
    }
    const hasEncodingBom = bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191]))
        || bytes.subarray(0, 2).equals(Buffer.from([255, 254]))
        || bytes.subarray(0, 2).equals(Buffer.from([254, 255]));
    if (decoded.text === null && !bytes.includes(0)) {
        try {
            const decoder = new TextDecoder("utf-8", { fatal: true });
            const prefix = stripVTControlCharacters(decoder.decode(bytes, { stream: true }));
            let incomplete = false;
            try { decoder.decode(); } catch { incomplete = true; }
            if (incomplete && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(prefix)) {
                return { text: prefix, notice: "(尾部可能是尚未写齐的 UTF-8 字符，暂仅显示完整前缀，原始字节保留)\n" };
            }
        } catch {
        }
    }
    if (decoded.text === null && !hasEncodingBom && !bytes.includes(0)) {
        try {
            const text = stripVTControlCharacters(new TextDecoder("gb18030", { fatal: true, ignoreBOM: true }).decode(bytes));
            if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
                return { text, notice: "(日志按 GB18030 解码，编码为推测，原始字节保留)\n" };
            }
        } catch {
        }
    }
    return { text: null, notice: `(日志含未知编码或非文本字节，未作为完整文本呈现；前 32 bytes hex=${bytes.subarray(0, 32).toString("hex")})` };
}

function tailFile(filePath: string, lines: number): string {
    try {
        if (!fs.existsSync(filePath)) return "(日志文件尚未创建)";
        const descriptor = fs.openSync(filePath, "r");
        try {
            const size = fs.fstatSync(descriptor).size;
            if (size === 0) return "(日志为空)";
            const chunkSize = 8 * 1024;
            const maxBytes = 512 * 1024;
            let remaining = size;
            let readBytes = 0;
            const chunks: Buffer[] = [];
            let newlineCount = 0;
            while (remaining > 0 && readBytes < maxBytes && newlineCount <= lines) {
                const length = Math.min(chunkSize, remaining, maxBytes - readBytes);
                remaining -= length;
                const buffer = Buffer.allocUnsafe(length);
                fs.readSync(descriptor, buffer, 0, length, remaining);
                chunks.unshift(buffer);
                for (const byte of buffer) if (byte === 10) newlineCount += 1;
                readBytes += length;
            }
            let bytes = Buffer.concat(chunks);
            if (remaining > 0) {
                const boundary = bytes.indexOf(10);
                if (boundary < 0) return `(日志尾部已限于 ${maxBytes} bytes，窗口内没有完整行，原日志保留)`;
                bytes = bytes.subarray(boundary + 1);
            }
            const decoded = decodeLaunchLog(bytes);
            if (decoded.text === null) return decoded.notice;
            const allLines = decoded.text.trimEnd().split("\n");
            const tail = allLines.slice(-lines).join("\n");
            return decoded.notice + (remaining > 0 ? `(日志尾部已限于 ${maxBytes} bytes)\n${tail}` : tail || "(日志为空)");
        } finally {
            fs.closeSync(descriptor);
        }
    } catch (err) {
        return `(读取失败: ${err})`;
    }
}

/**
 * 获取文件大小
 */
function getFileSize(filePath: string): number {
    try {
        return fs.statSync(filePath).size;
    } catch {
        return 0;
    }
}

// ── 导出（供 status 工具调用） ──

export function getLaunchTaskCount(): { running: number; total: number } {
    const tasks = readAllTasks();
    return {
        running: tasks.filter(t => t.status === "running").length,
        total: tasks.length,
    };
}

// ── 注册 MCP 工具 ──

const LaunchParamsShape = {
    command: z.string().nullish()
        .describe("要执行的命令（启动时必须）"),
    cwd: z.string().nullish()
        .describe("工作目录，默认为当前目录"),
    logDir: z.string().nullish()
        .describe("日志存放目录（可选，默认 sandbox-data/launches/）"),
    action: z.enum(["start", "launch", "status", "kill", "list", "clean"]).nullish()
        .describe("操作：省略或 start/launch=启动新任务，status=查看进度，kill=终止，list=列表，clean=清理已完成任务"),
    taskId: z.string().nullish()
        .describe("任务 ID（status/kill/clean 时使用）"),
    tailLines: z.number().min(1).max(200).nullish()
        .describe("status 时显示日志尾部行数，默认 10"),
    waitSeconds: z.number().min(0).max(300).nullish()
        .describe("status 前等待秒数（0-300；0=立即返回），任务完成时提前返回"),
    ownerId: z.string().nullish()
        .describe("任务归属 ID；未传时优先使用当前 MCP session 身份"),
    maxMemoryMB: z.number().int().min(16).max(PROCESS_TREE_MAX_MEMORY_MB).nullish()
        .describe(`长期任务进程树提交内存硬上限，默认256MB、服务端最高${PROCESS_TREE_MAX_MEMORY_MB}MB`),
    memoryRequestMB: z.number().int().min(16).max(PROCESS_TREE_MAX_MEMORY_MB).nullish()
        .describe("启动预计内存(MB)，16～maxMemoryMB；显式24MB按24MB。省略时取min(硬上限,max(64,ceil(硬上限/4)))；不代表长期实际占用，不要盲目低报"),
};

export function registerLaunch(server: McpServer): void {
    ensureLaunchReaper();
    server.tool(
        "sandbox_launch",
        `长任务脱离执行。进程完全独立于 MCP，可跑数小时~数天。
适合：模型训练、大规模数据处理、长时间编译等。

启动：sandbox_launch(command="python train.py", cwd="项目目录")
查看：sandbox_launch(action="status", taskId="launch-001", tailLines=5, waitSeconds=45)
终止：sandbox_launch(action="kill", taskId="launch-001")
列表：sandbox_launch(action="list")
清理：sandbox_launch(action="clean")

特性：
- 进程脱离 MCP，关闭 IDE / 换对话不影响
- 日志写磁盘，按需读取尾部几行
- 注册表持久化，新对话可用 list 找回任务
- waitSeconds主动等待后返回，Codex侧建议30～45秒短轮询
- 启动按实时水位接纳；admission_timeout表示尚未启动，先看admissionDecision.blockedBy，不一概归因缺内存
- 显式ownerId管理自己的任务，通信结果不确定时先按已有taskId查状态，勿重复启动或清理他人任务`,
        LaunchParamsShape,
        async (params: Record<string, unknown>, extra?: { signal?: AbortSignal; sessionId?: string }) => {
            const startTime = Date.now();
            touchActivity();

            const action = params.action as string | undefined;
            const ownerId = normalizeOwnerId(params.ownerId ?? extra?.sessionId);

            const appendTiming = <T extends { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown> }>(result: T) => {
                const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                result.content[0].text += ` ⏱ 耗时 ${elapsed}s`;
                return ensureModelVisibleToolResult(result);
            };

            // ── list ──
            if (action === "list") {
                const visibleTasks = (await readAllTasksAsync()).filter(task => hasOwnerAccess(task.ownerId, ownerId));
                const registryReadMs = Date.now() - startTime;
                const initiallyRunning = visibleTasks.filter(task => task.status === "running").length;
                for (const task of visibleTasks) {
                    const beforeRefresh = JSON.stringify(task);
                    if (await refreshTaskStatusAsync(task) || task.registryWriteError) writeTaskIfUnchanged(task, beforeRefresh);
                }

                if (visibleTasks.length === 0) {
                    return appendTiming({
                        content: [{ type: "text" as const, text: "📋 无活跃任务\n" }],
                    });
                }

                const lines = visibleTasks.map(t => {
                    const elapsed = formatLaunchTaskElapsed(t);
                    const statusIcon = t.status === "running" ? "🔄" : t.status === "done" ? "✅" : "❌";
                    return `  ${statusIcon} ${t.id} | owner=${t.ownerId || "global"} | ${t.command.slice(0, 60)} | ${t.status} | ${elapsed} | PID ${t.pid}${registryWriteWarning(t)}`;
                });

                return appendTiming({
                    content: [{ type: "text" as const, text: `📋 任务列表 (${visibleTasks.length}):\n${lines.join("\n")}\n`
                        + (Date.now() - startTime > 5000 ? `查询分段：登记读取 ${registryReadMs}ms；状态刷新 ${Date.now() - startTime - registryReadMs}ms；开始时运行中 ${initiallyRunning}\n` : "") }],
                });
            }

            // ── clean ──
            if (action === "clean") {
                const tasks = readAllTasks();
                for (const task of tasks) {
                    if (await refreshTaskStatusAsync(task)) writeTask(task);
                }
                const taskId = params.taskId as string | undefined;

                const toClean = taskId
                    ? tasks.filter(t => t.id === taskId && t.status !== "running" && hasOwnerAccess(t.ownerId, ownerId))
                    : tasks.filter(t => t.status !== "running" && hasOwnerAccess(t.ownerId, ownerId));

                let cleaned = 0;
                for (const t of toClean) {
                    if (t.registryWriteError) {
                        writeTask(t);
                        if (t.registryWriteError) continue;
                    }
                    try { fs.unlinkSync(t.stdoutLog); } catch { /* */ }
                    try { fs.unlinkSync(t.stderrLog); } catch { /* */ }
                    try { if (t.exitMarkerPath) fs.unlinkSync(t.exitMarkerPath); } catch { /* */ }
                    try { if (t.specPath) fs.unlinkSync(t.specPath); } catch { /* */ }
                    try { if (t.memoryMetadataPath) fs.unlinkSync(t.memoryMetadataPath); } catch { /* */ }
                    deleteTask(t.id);
                    cleaned++;
                }

                return appendTiming({
                    content: [{ type: "text" as const, text: `🧹 清理了 ${cleaned} 个已完成任务（剩余 ${tasks.length - cleaned} 个）\n` }],
                });
            }

            // ── 需要 taskId 的操作 ──
            if (action === "status" || action === "kill") {
                const taskId = params.taskId as string | undefined;
                if (!taskId) {
                    return appendTiming({
                        content: [{ type: "text" as const, text: "❌ 需要 taskId 参数\n" }],
                    });
                }

                const task = readTask(taskId);
                if (!task) {
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `❌ 未找到任务 ${taskId}，可使用 list 查看当前可见任务`,
                        }],
                    });
                }
                if (!hasOwnerAccess(task.ownerId, ownerId)) {
                    return appendTiming({
                        content: [{ type: "text" as const, text: ownerMismatchText("launch 任务", taskId) }],
                    });
                }

                // ── kill ──
                if (action === "kill") {
                    const beforeRefresh = JSON.stringify(task);
                    if (await refreshTaskStatusAsync(task) || task.registryWriteError) writeTaskIfUnchanged(task, beforeRefresh);
                    if (task.status !== "running") {
                        return appendTiming({
                            content: [{ type: "text" as const, text: `⚠️ 任务 ${taskId} 已结束 (${task.status})\n` }],
                        });
                    }

                    const beforeValidation = JSON.stringify(task);
                    const validation = await validatePidForTaskAsync(task);
                    if (!validation.ok) {
                        if (!validation.terminal) {
                            task.statusReason = validation.reason;
                            writeTaskIfUnchanged(task, beforeValidation);
                            return appendTiming({
                                content: [{ type: "text" as const, text: `⚠️ 终止前暂无法确认 PID 身份，任务仍保留运行并将重试: ${validation.reason}\n` }],
                            });
                        }
                        task.status = "failed";
                        task.exitCode = null;
                        task.finishedAtMs = Date.now();
                        task.statusReason = `无法确认任务 PID 身份: ${validation.reason}`;
                        releaseLaunchLease(task.id);
                        writeTaskIfUnchanged(task, beforeValidation);
                        return appendTiming({
                            content: [{ type: "text" as const, text: `❌ 终止前校验失败: ${validation.reason}\n` }],
                        });
                    }

                    try {
                        await killProcessTree(task.pid);
                        task.status = "failed";
                        task.exitCode = -1;
                        task.finishedAtMs = Date.now();
                        releaseLaunchLease(task.id);
                        writeTaskIfUnchanged(task, beforeValidation);
                        return appendTiming({
                            content: [{ type: "text" as const, text: `🛑 已终止任务 ${taskId} (PID ${task.pid})\n` }],
                        });
                    } catch (err) {
                        return appendTiming({
                            content: [{ type: "text" as const, text: `❌ 终止失败: ${err}\n` }],
                        });
                    }
                }

                // ── status ──
                const waitSeconds = (params.waitSeconds as number | undefined) || 0;
                const tailLines = (params.tailLines as number | undefined) || 10;
                const beforeWaiting = JSON.stringify(task);

                // 主动等待
                const changedWhileWaiting = await waitForLaunchTask(task, waitSeconds);

                // 刷新状态
                if (changedWhileWaiting || await refreshTaskStatusAsync(task) || task.registryWriteError) {
                    writeTaskIfUnchanged(task, beforeWaiting);
                }

                const elapsed = formatLaunchTaskElapsed(task);
                const logTail = tailFile(task.stdoutLog, tailLines);
                const stdoutSize = getFileSize(task.stdoutLog);
                const stderrSize = getFileSize(task.stderrLog);

                if (task.status === "running") {
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `🔄 ${taskId} 运行中 | owner=${task.ownerId || "global"} | ${elapsed} | PID ${task.pid}\n📄 stdout ${stdoutSize} bytes | stderr ${stderrSize} bytes\n📋 最近 ${tailLines} 行:\n${logTail}\n${registryWriteWarning(task)}`,
                        }],
                    });
                } else {
                    const icon = task.status === "done" ? "✅" : "❌";
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `${icon} ${taskId} ${task.status === "done" ? "已完成" : "已失败"} | ${elapsed} | exitCode=${task.exitCode}${task.statusReason ? `\n⚠️ 状态说明: ${task.statusReason}` : ""}\n📄 stdout ${stdoutSize} bytes | stderr ${stderrSize} bytes\n📋 最近 ${tailLines} 行:\n${logTail}\n${registryWriteWarning(task)}`,
                        }],
                    });
                }
            }

            // ── 启动新任务 ──
            const command = params.command as string | undefined;
            if (!command) {
                return appendTiming({
                    content: [{ type: "text" as const, text: "❌ 启动需要 command 参数\n" }],
                });
            }

            const cwd = (params.cwd as string | undefined) || process.cwd();
            const cwdError = validateLaunchCwd(cwd);
            if (cwdError) {
                return appendTiming({
                    content: [{ type: "text" as const, text: `❌ ${cwdError}\n` }],
                });
            }
            if (process.platform === "win32" && !hasWindowsJobRunner()) {
                return appendTiming({
                    content: [{ type: "text" as const, text: "❌ windows_job_runner_missing: Windows Job Object helper 不存在，任务未启动\n" }],
                });
            }

            ensureLaunchDir();
            ensureWrapperFile();
            const taskId = generateId();
            const logDirParam = params.logDir as string | undefined;
            const logDir = logDirParam || LAUNCH_DIR;

            // 确保日志目录存在
            if (!fs.existsSync(logDir)) {
                fs.mkdirSync(logDir, { recursive: true });
            }

            const stdoutLog = path.join(logDir, `${taskId}.stdout.log`);
            const stderrLog = path.join(logDir, `${taskId}.stderr.log`);
            const exitMarkerPath = path.join(logDir, `${taskId}.done.json`);
            const specPath = path.join(logDir, `${taskId}.spec.json`);
            const handshakePath = path.join(logDir, `${taskId}.worker.json`);
            const memoryMetadataPath = path.join(logDir, `${taskId}.memory.json`);
            const hash = commandHash(command, cwd);
            const launchToken = generateId();
            const maxMemoryMB = (params.maxMemoryMB as number | undefined) ?? 256;
            const reservationMB = (params.memoryRequestMB as number | undefined)
                ?? inferMemoryRequestMB(maxMemoryMB);
            const memoryValidationError = validateProcessTreeMemory(maxMemoryMB, reservationMB);
            if (memoryValidationError) {
                return appendTiming({
                    content: [{ type: "text" as const, text: `❌ ${memoryValidationError}\n` }],
                });
            }
            fs.writeFileSync(specPath, JSON.stringify({
                command,
                cwd,
                stdoutLog,
                stderrLog,
                exitMarkerPath,
                launchToken,
                memoryMetadataPath,
                windowsJobRunner: process.platform === "win32" ? getWindowsJobRunnerPath() : null,
                maxMemoryMB,
                env: { PYTHONUNBUFFERED: "1" },
            }, null, 2), "utf-8");

            let resourceLease: ManagedResourceLease | null = null;
            let workerPid: number | null = null;
            let task: LaunchTask | undefined;
            try {
                const acquiredLease = await acquireResourceLease({
                    ownerId,
                    reservationMB,
                    signal: extra?.signal,
                });
                resourceLease = acquiredLease;
                if (extra?.signal?.aborted) {
                    acquiredLease.release();
                    try { fs.unlinkSync(specPath); } catch { }
                    try { fs.unlinkSync(memoryMetadataPath); } catch { }
                    return appendTiming({
                        content: [{ type: "text" as const, text: "⏹️ launch 调用已取消，任务未启动\n" }],
                    });
                }
                const createdAtMs = Date.now();
                const bootstrap = spawn(process.execPath, [BOOTSTRAP_FILE, WRAPPER_FILE, specPath, handshakePath], {
                    cwd,
                    stdio: "ignore",
                    windowsHide: true,
                    env: { ...process.env, PYTHONUNBUFFERED: "1" },
                });
                bootstrap.unref();

                const handshake = await waitForLaunchWorkerHandshake(handshakePath);
                workerPid = Number(handshake?.pid);
                if (!Number.isInteger(workerPid) || workerPid <= 0) {
                    throw new Error(`launch bootstrap 未返回 worker PID${handshake?.error ? `: ${handshake.error}` : ""}`);
                }
                task = {
                    id: taskId,
                    pid: workerPid,
                    command,
                    commandHash: hash,
                    ownerId,
                    cwd,
                    stdoutLog,
                    stderrLog,
                    specPath,
                    exitMarkerPath,
                    launchToken,
                    createdAtMs,
                    startTime: createdAtMs,
                    status: "running",
                    exitCode: null,
                    reservationMB,
                    maxMemoryMB,
                    memoryMetadataPath,
                };
                launchLeases.set(taskId, acquiredLease);
                acquiredLease.markStarted();
                writeTask(task);
                const bootstrapExited = bootstrap.exitCode !== null || await Promise.race([
                    new Promise<boolean>(resolve => bootstrap.once("close", () => resolve(true))),
                    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1_000)),
                ]);
                if (!bootstrapExited) {
                    bootstrap.kill();
                    throw new Error("launch bootstrap 未在 1 秒内退出，worker 已登记并保留，等待状态确认");
                }
                task.processIdentity = await waitForLaunchProcessIdentity(task);
                if (readExitMarker(task)?.done) refreshTaskStatus(task);
                else if (!task.processIdentity) task.statusReason = "无法读取 PID 启动标识，保留任务与资源等待确认，未终止进程";
                try { fs.unlinkSync(handshakePath); } catch { }
                writeTask(task);
                const outcome = task.status === "running"
                    ? task.statusReason ? `⚠️ 长任务启动状态待确认: ${task.statusReason}` : "🚀 长任务已启动"
                    : `${task.status === "done" ? "✅ 长任务已完成" : "❌ 长任务已失败"} | exitCode=${task.exitCode}`;
                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: `${outcome}${registryWriteWarning(task)}\n📋 taskId: ${taskId}\n👤 ownerId: ${ownerId}\n📂 PID: ${task.pid}\n📁 cwd: ${cwd}\n调度请求: ${reservationMB}MB\n内存硬上限: ${maxMemoryMB}MB\n📄 stdout: ${stdoutLog}\n📄 stderr: ${stderrLog}\n📄 exitMarker: ${exitMarkerPath}\n\n💡 用法:\n  sandbox_launch(action="status", taskId="${taskId}", tailLines=5, waitSeconds=60)\n  sandbox_launch(action="kill", taskId="${taskId}")\n`,
                    }],
                });
            } catch (err) {
                if (task) {
                    if (readExitMarker(task)?.done) refreshTaskStatus(task);
                    else task.statusReason = `启动状态待确认，保留任务与资源: ${err instanceof Error ? err.message : String(err)}`;
                    writeTask(task);
                    return appendTiming({
                        content: [{ type: "text" as const, text: `⚠️ taskId: ${taskId} | status=${task.status} | exitCode=${task.exitCode}\n${task.statusReason || "任务已结束"}${registryWriteWarning(task)}\n📄 stdout: ${stdoutLog}\n📄 stderr: ${stderrLog}\n` }],
                    });
                }
                resourceLease?.release();
                try { fs.unlinkSync(specPath); } catch { /* */ }
                try { fs.unlinkSync(handshakePath); } catch { /* */ }
                try { fs.unlinkSync(memoryMetadataPath); } catch { /* */ }
                const admissionError = serializeResourceAdmissionError(err);
                if (admissionError) {
                    return ensureModelVisibleToolResult({
                        structuredContent: { ok: false, error: admissionError },
                        content: [{ type: "text" as const, text: `❌ ${admissionError.type}: launch 尚未启动；等待 ${admissionError.queueWaitMs}ms 后仍无资源，建议 ${admissionError.retryAfterMs}ms 后重试` }],
                    });
                }
                return appendTiming(buildBusinessToolError({
                    code: "launch_start_failed",
                    message: err instanceof Error ? err.message : String(err),
                    retryable: false,
                    text: `❌ 启动失败: ${err}\n`,
                }));
            }
        }
    );
}
