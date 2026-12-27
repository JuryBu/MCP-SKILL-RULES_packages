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
const EVENT_RECEIPT_DIR = path.join(LAUNCH_DIR, "events");
const WRAPPER_FILE = path.join(LAUNCH_DIR, "launch-wrapper.cjs");
const BOOTSTRAP_FILE = path.join(LAUNCH_DIR, "launch-bootstrap.cjs");

export type LaunchTerminalEventState = "done" | "failed" | "stopped" | "memory_limit";

export interface LaunchTerminalEventConfig {
    enabled: boolean;
    topic?: string;
    events?: LaunchTerminalEventState[];
    sink?: string;
    traceId?: string;
    callerHost?: string;
    callerConversationId?: string;
    metadata?: Record<string, string | number | boolean>;
}

export interface LaunchTerminalEventDelivery {
    eventId: string;
    state: "pending" | "accepted" | "no_match" | "unmatched_or_deduped" | "backpressure" | "failed" | "skipped";
    attempts: number;
    topic?: string;
    lastAttemptAtMs?: number;
    emittedAtMs?: number;
    evaluatedSubscriptions?: number;
    matchedSubscriptions?: number;
    queuedDeliveries?: number;
    skippedBackpressure?: number;
    lastErrorCode?: string;
    emitterSource?: string;
}

const NODE_TOPIC_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const NODE_SINK_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const NODE_HOST_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const NODE_TRACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const NODE_CONV_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/;
const NODE_SCALAR_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const NODE_SENSITIVE_KEY_RE = /(?:path|dir|file|secret|token|key|password|auth|prompt|content|body|text|summary|note|desc|label|memo|url|uri|cookie|credential|message|input|output)/i;
const NODE_SENSITIVE_VAL_RE = /(?:[a-zA-Z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|etc|tmp)\/|\.env\b|AIza[0-9A-Za-z_-]{15,}|gh[pousr]_[0-9A-Za-z_]{10,}|github_pat_[0-9A-Za-z_]{10,}|sk-[a-zA-Z0-9]{10,}|Bearer\s+[a-zA-Z0-9._-]+|[?&](?:key|token|secret|auth)=)/i;

function isNodeHomeOrAncestorCwd(realCwd: string): boolean {
    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    if (!home) return false;
    try {
        const realHome = fs.realpathSync(home);
        const rel = path.relative(realCwd, realHome);
        return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !rel.startsWith("../") && !path.isAbsolute(rel));
    } catch {
        return false;
    }
}

function hasNodeSymlinkAncestor(filePath: string): boolean {
    let cur = path.dirname(filePath);
    while (cur && cur !== path.dirname(cur)) {
        try {
            if (fs.lstatSync(cur).isSymbolicLink()) return true;
        } catch {
            return true;
        }
        cur = path.dirname(cur);
    }
    return false;
}

function isNodeTrustedRegularFile(filePath: string, taskCwd?: string, allowSystemRootOverlap = true): boolean {
    if (!filePath || !path.isAbsolute(filePath)) return false;
    try {
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile()) return false;
        if (hasNodeSymlinkAncestor(filePath)) return false;
        if (taskCwd) {
            let realCwd: string;
            try {
                realCwd = fs.realpathSync(taskCwd);
            } catch {
                return false; // fail-closed
            }
            const realFile = fs.realpathSync(filePath);
            const rel = path.relative(realCwd, realFile);
            const isOutside = rel === ".." || rel.startsWith(".." + path.sep) || rel.startsWith("../") || path.isAbsolute(rel);
            if (!isOutside && !(allowSystemRootOverlap && isNodeHomeOrAncestorCwd(realCwd))) {
                return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}

function isNodeCommCoreName(filePath: string): boolean {
    const base = path.basename(filePath);
    return process.platform === "win32" ? base.toLowerCase() === "comm-core.exe" : base === "comm-core";
}

function resolveNodeTrustedCommCore(taskCwd?: string): { executable: string; facadeRegistry?: string } | null {
    const envBin = process.env.SANDBOX_LAUNCH_COMM_CORE_BIN?.trim();
    if (envBin) {
        if (isNodeCommCoreName(envBin) && isNodeTrustedRegularFile(envBin, taskCwd)) {
            const reg = process.env.COMMUNICATION_CORE_FACADE_REGISTRY?.trim();
            return {
                executable: envBin,
                facadeRegistry: reg && isNodeTrustedRegularFile(reg, taskCwd) ? reg : undefined,
            };
        }
        return null;
    }
    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    if (!home) return null;
    for (const cfgPath of [
        path.join(home, ".gemini", "config", "mcp_config.json"),
        path.join(home, ".gemini", "antigravity", "mcp_config.json"),
    ]) {
        if (!isNodeTrustedRegularFile(cfgPath, taskCwd)) continue;
        try {
            if (fs.statSync(cfgPath).size > 128 * 1024) continue;
            const doc = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
            const cc = doc?.mcpServers?.["communication-core"];
            const cmd = typeof cc?.command === "string" ? cc.command.trim() : "";
            if (!cmd || !isNodeCommCoreName(cmd) || !isNodeTrustedRegularFile(cmd, taskCwd)) continue;
            const reg = typeof cc?.env?.COMMUNICATION_CORE_FACADE_REGISTRY === "string"
                ? cc.env.COMMUNICATION_CORE_FACADE_REGISTRY.trim()
                : "";
            return {
                executable: cmd,
                facadeRegistry: reg && isNodeTrustedRegularFile(reg, taskCwd) ? reg : undefined,
            };
        } catch {
            continue;
        }
    }
    return null;
}

export function validateNodeTerminalEventConfig(raw: unknown): { config: LaunchTerminalEventConfig | null; error?: string } {
    if (raw === undefined || raw === null) return { config: null };
    if (!isRecord(raw)) return { config: null, error: "onTerminalEvent 必须是对象" };
    const allowedKeys = new Set(["enabled", "topic", "events", "sink", "traceId", "callerHost", "callerConversationId", "metadata"]);
    for (const key of Object.keys(raw)) {
        if (!allowedKeys.has(key)) return { config: null, error: `onTerminalEvent 包含未知字段: ${key}` };
    }
    if (typeof raw.enabled !== "boolean") {
        return { config: null, error: "onTerminalEvent 必须显式指定布尔字段 enabled（true 启用 / false 关闭）" };
    }
    if (!raw.enabled) return { config: null };
    const out: LaunchTerminalEventConfig = { enabled: true };
    if (raw.topic !== undefined && raw.topic !== null) {
        if (typeof raw.topic !== "string" || !NODE_TOPIC_RE.test(raw.topic.trim())) {
            return { config: null, error: "onTerminalEvent.topic 须匹配 ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$" };
        }
        out.topic = raw.topic.trim();
    }
    if (raw.events !== undefined && raw.events !== null) {
        if (!Array.isArray(raw.events) || raw.events.length === 0 || raw.events.length > 4) {
            return { config: null, error: "onTerminalEvent.events 须为 1–4 项的非空数组" };
        }
        const validStates = new Set(["done", "failed", "stopped", "memory_limit"]);
        const deduped: LaunchTerminalEventState[] = [];
        for (const item of raw.events) {
            if (typeof item !== "string" || !validStates.has(item)) {
                return { config: null, error: `onTerminalEvent.events 不支持的状态: ${String(item)}` };
            }
            if (!deduped.includes(item as LaunchTerminalEventState)) deduped.push(item as LaunchTerminalEventState);
        }
        out.events = deduped;
    }
    if (raw.sink !== undefined && raw.sink !== null) {
        if (typeof raw.sink !== "string" || !NODE_SINK_RE.test(raw.sink.trim())) {
            return { config: null, error: "onTerminalEvent.sink 须为 1–64 位合法标识" };
        }
        out.sink = raw.sink.trim();
    }
    if (raw.traceId !== undefined && raw.traceId !== null) {
        if (typeof raw.traceId !== "string" || !NODE_TRACE_RE.test(raw.traceId.trim()) || NODE_SENSITIVE_VAL_RE.test(raw.traceId.trim())) {
            return { config: null, error: "onTerminalEvent.traceId 须匹配安全标识格式且不含敏感特征" };
        }
        out.traceId = raw.traceId.trim();
    }
    if (raw.callerHost !== undefined && raw.callerHost !== null) {
        if (typeof raw.callerHost !== "string" || !NODE_HOST_RE.test(raw.callerHost.trim())) {
            return { config: null, error: "onTerminalEvent.callerHost 须为合法宿主标识" };
        }
        out.callerHost = raw.callerHost.trim();
    }
    if (raw.callerConversationId !== undefined && raw.callerConversationId !== null) {
        if (typeof raw.callerConversationId !== "string" || !NODE_CONV_RE.test(raw.callerConversationId.trim()) || NODE_SENSITIVE_VAL_RE.test(raw.callerConversationId.trim())) {
            return { config: null, error: "onTerminalEvent.callerConversationId 须匹配安全对话标识格式" };
        }
        out.callerConversationId = raw.callerConversationId.trim();
    }
    if (raw.metadata !== undefined && raw.metadata !== null) {
        if (!isRecord(raw.metadata)) return { config: null, error: "onTerminalEvent.metadata 必须是对象" };
        const entries = Object.entries(raw.metadata);
        if (entries.length > 16) return { config: null, error: "onTerminalEvent.metadata 最多允许 16 个字段" };
        const cleanMeta: Record<string, string | number | boolean> = {};
        for (const [k, v] of entries) {
            const key = k.trim();
            if (!NODE_SCALAR_RE.test(key) || NODE_SENSITIVE_KEY_RE.test(key)) {
                return { config: null, error: `onTerminalEvent.metadata 禁止或非法键名: ${k}` };
            }
            if (typeof v === "string") {
                const sv = v.trim();
                if (!NODE_SCALAR_RE.test(sv) || NODE_SENSITIVE_VAL_RE.test(sv)) {
                    return { config: null, error: `onTerminalEvent.metadata[${key}] 仅允许安全短标量` };
                }
                cleanMeta[key] = sv;
            } else if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") {
                cleanMeta[key] = v;
            } else {
                return { config: null, error: `onTerminalEvent.metadata[${key}] 仅支持短字符串、有限数值或布尔值` };
            }
        }
        if (Buffer.byteLength(JSON.stringify(cleanMeta), "utf8") > 1024) {
            return { config: null, error: "onTerminalEvent.metadata 序列化大小超过 1024 字节上限" };
        }
        out.metadata = cleanMeta;
    }
    return { config: out };
}

function eventReceiptPath(taskId: string): string {
    return path.join(EVENT_RECEIPT_DIR, `${safeTaskFileName(taskId)}.event.json`);
}

function needsNodeEventDelivery(task: LaunchTask): boolean {
    if (!task.terminalEvent?.enabled) return false;
    const d = task.terminalEventDelivery;
    // 纯 Node 路径无后台退避补发器：优先检查真正执行 emit 的 workerPid 是否仍存活，避免 child.pid 已退致提前清理
    if (!d || (d.state === "pending" && d.attempts === 0)) {
        return isPidAlive(task.workerPid ?? task.pid);
    }
    return false;
}

function syncNodeEventReceipt(task: LaunchTask): boolean {
    if (task.status === "running" || !task.terminalEvent?.enabled) return false;
    const p = eventReceiptPath(task.id);
    try {
        if (!fs.existsSync(p)) return false;
        const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as { launchToken?: string; delivery?: LaunchTerminalEventDelivery };
        if (task.launchToken && parsed.launchToken !== task.launchToken) return false;
        if (!parsed.delivery || parsed.delivery.eventId !== `sandbox-launch:${task.id}`) return false;
        const cur = task.terminalEventDelivery;
        if (!cur || parsed.delivery.attempts > cur.attempts || (cur.state === "pending" && parsed.delivery.state !== "pending")) {
            task.terminalEventDelivery = parsed.delivery;
            return true;
        }
    } catch { /* ignore unreadable receipt */ }
    return false;
}

// ── 类型 ──

interface LaunchTask {
    id: string;
    pid: number;
    workerPid?: number;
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
    terminalEvent?: LaunchTerminalEventConfig;
    terminalEventDelivery?: LaunchTerminalEventDelivery;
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
const os = require("os");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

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

function isTrustedFile(p, taskCwd) {
  if (!p || !path.isAbsolute(p)) return false;
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    let cur = path.dirname(p);
    while (cur && cur !== path.dirname(cur)) {
      if (fs.lstatSync(cur).isSymbolicLink()) return false;
      cur = path.dirname(cur);
    }
    if (taskCwd) {
      let rc;
      try { rc = fs.realpathSync(taskCwd); } catch { return false; }
      const rf = fs.realpathSync(p);
      const rel = path.relative(rc, rf);
      const isOutside = rel === ".." || rel.startsWith(".." + path.sep) || rel.startsWith("../") || path.isAbsolute(rel);
      const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
      let isHomeOrAnc = false;
      if (home) {
        try {
          const rh = fs.realpathSync(home);
          const hrel = path.relative(rc, rh);
          isHomeOrAnc = hrel === "" || (hrel !== ".." && !hrel.startsWith(".." + path.sep) && !hrel.startsWith("../") && !path.isAbsolute(hrel));
        } catch {}
      }
      if (!isOutside && !isHomeOrAnc) return false;
    }
    return true;
  } catch { return false; }
}

function resolveCommCore(taskCwd) {
  const checkName = (p) => process.platform === "win32" ? path.basename(p).toLowerCase() === "comm-core.exe" : path.basename(p) === "comm-core";
  const envBin = (process.env.SANDBOX_LAUNCH_COMM_CORE_BIN || "").trim();
  if (envBin) {
    if (checkName(envBin) && isTrustedFile(envBin, taskCwd)) {
      const reg = (process.env.COMMUNICATION_CORE_FACADE_REGISTRY || "").trim();
      return { executable: envBin, facadeRegistry: reg && isTrustedFile(reg, taskCwd) ? reg : undefined };
    }
    return null;
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  if (!home) return null;
  for (const cfgPath of [
    path.join(home, ".gemini", "config", "mcp_config.json"),
    path.join(home, ".gemini", "antigravity", "mcp_config.json"),
  ]) {
    if (!isTrustedFile(cfgPath, taskCwd)) continue;
    try {
      if (fs.statSync(cfgPath).size > 128 * 1024) continue;
      const doc = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\\uFEFF/, ""));
      const cc = doc && doc.mcpServers && doc.mcpServers["communication-core"];
      const cmd = cc && typeof cc.command === "string" ? cc.command.trim() : "";
      if (!cmd || !checkName(cmd) || !isTrustedFile(cmd, taskCwd)) continue;
      const reg = cc && cc.env && typeof cc.env.COMMUNICATION_CORE_FACADE_REGISTRY === "string" ? cc.env.COMMUNICATION_CORE_FACADE_REGISTRY.trim() : "";
      return { executable: cmd, facadeRegistry: reg && isTrustedFile(reg, taskCwd) ? reg : undefined };
    } catch {}
  }
  return null;
}

function sanitizeOwner(owner) {
  const s = String(owner || "global").trim();
  if (/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(s) && !/(?:[a-zA-Z]:[\\\\/]|\\\\\\\\|~[\\\\/]|\\/(?:Users|home|etc|tmp)\\/|\\.env\\b|AIza[0-9A-Za-z_-]{15,}|gh[pousr]_[0-9A-Za-z_]{10,}|github_pat_[0-9A-Za-z_]{10,}|sk-[a-zA-Z0-9]{10,}|Bearer\\s+[a-zA-Z0-9._-]+|[?&](?:key|token|secret|auth)=)/i.test(s)) return s;
  return "redacted:" + crypto.createHash("sha256").update(s).digest("hex").slice(0, 8);
}

function readCommittedRecordBounded(regPath, launchToken, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const sleepArr = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try {
      const rec = JSON.parse(fs.readFileSync(regPath, "utf8"));
      if (rec && rec.launchToken === launchToken) return rec;
    } catch {}
    Atomics.wait(sleepArr, 0, 0, 25);
  }
  return null;
}

function emitNodeTerminalEventIfEnabled(specObj, exitCode, signal, memory, startedMs, finishedMs, explicitStartErrorType) {
  try {
    if (!specObj.registryTaskPath || !specObj.eventReceiptDir) return;
    const rec = readCommittedRecordBounded(specObj.registryTaskPath, specObj.launchToken, 10000);
    if (!rec || !rec.terminalEvent || !rec.terminalEvent.enabled) return;
    const cfg = rec.terminalEvent;
    const memHit = Boolean(memory && memory.memoryLimitHit);
    const confirmed = explicitStartErrorType ? true : (process.platform === "win32" ? Boolean(memory && memory.terminalConfirmed) : true);
    const stopped = Boolean(signal === "stopped" || (memory && memory.cancelRequested) || rec.statusReason === "stopped");
    const startErrType = explicitStartErrorType || (memory && typeof memory.startErrorType === "string" ? memory.startErrorType : null);
    const terminalState = memHit ? "memory_limit" : (stopped ? "stopped" : (confirmed && !startErrType && exitCode === 0 ? "done" : "failed"));
    const status = terminalState === "done" ? "done" : "failed";
    const eventId = "sandbox-launch:" + rec.id;
    const topic = cfg.topic || ("sandbox.launch." + terminalState);
    const safeId = String(rec.id).replace(/[^a-zA-Z0-9._-]/g, "_") || "unknown";
    const traceId = cfg.traceId || safeId;
    const now = Date.now();
    const receiptPath = path.join(specObj.eventReceiptDir, safeId + ".event.json");
    if (Array.isArray(cfg.events) && !cfg.events.includes(terminalState)) {
      fs.mkdirSync(specObj.eventReceiptDir, { recursive: true });
      writeMarker(receiptPath, { launchToken: rec.launchToken, delivery: { eventId, state: "skipped", attempts: 0, topic, lastAttemptAtMs: now } });
      return;
    }
    const resolved = resolveCommCore(rec.cwd);
    if (!resolved) {
      fs.mkdirSync(specObj.eventReceiptDir, { recursive: true });
      writeMarker(receiptPath, { launchToken: rec.launchToken, delivery: { eventId, state: "failed", attempts: 1, topic, lastAttemptAtMs: now, lastErrorCode: "emitter_not_configured" } });
      return;
    }
    const allowEnv = new Set(["path","pathext","systemroot","systemdrive","windir","comspec","userprofile","home","homedrive","homepath","tmp","temp","localappdata","appdata"]);
    const env = {};
    const seen = new Set();
    for (const [k, v] of Object.entries(process.env)) {
      const kl = k.toLowerCase();
      if (allowEnv.has(kl) && v !== undefined && !seen.has(kl)) { seen.add(kl); env[k] = v; }
    }
    if (resolved.facadeRegistry) env.COMMUNICATION_CORE_FACADE_REGISTRY = resolved.facadeRegistry;
    const errorCode = terminalState === "done" ? null
      : (terminalState === "memory_limit" ? "memory_limit"
      : (terminalState === "stopped" ? "stopped"
      : (!confirmed ? "terminal_unconfirmed"
      : (startErrType === "working_directory_missing" || startErrType === "payload_start_failed" ? startErrType
      : (typeof exitCode === "number" ? "nonzero_exit" : "task_failed")))));
    const payload = {
      taskId: safeId, ownerId: sanitizeOwner(rec.ownerId), traceId, status, terminalState,
      exitCode: confirmed && !startErrType && typeof exitCode === "number" ? (stopped ? -1 : exitCode) : null,
      signal: stopped ? "stopped" : (signal || null),
      durationMs: Math.max(0, finishedMs - startedMs),
      peakMemoryMB: memory && typeof memory.peakMemoryBytes === "number" ? Math.round(memory.peakMemoryBytes / (1024 * 1024)) : null,
      memoryLimitHit: memHit, terminalConfirmed: confirmed, errorCode,
      ...(cfg.callerHost ? { callerHost: cfg.callerHost } : {}),
      ...(cfg.callerConversationId ? { callerConversationId: cfg.callerConversationId } : {}),
      ...(cfg.metadata && Object.keys(cfg.metadata).length ? { metadata: cfg.metadata } : {}),
    };
    const summaryParts = ["taskId=" + safeId, "state=" + terminalState, "dur=" + payload.durationMs + "ms"];
    if (payload.exitCode !== null) summaryParts.push("exit=" + payload.exitCode);
    if (errorCode) summaryParts.push("err=" + errorCode);
    if (!confirmed) summaryParts.push("unconfirmed=true; check original taskId");
    const res = spawnSync(resolved.executable, [
      "emit", "--topic=" + topic, "--title=Sandbox Launch " + terminalState,
      "--summary=" + summaryParts.join(" "),
      "--event-id=" + eventId, "--trace-id=" + traceId,
      "--caller-host=antigravity", "--caller-id=sandbox-launch",
      "--payload=" + JSON.stringify(payload), "--timeout-ms=5000",
    ], { cwd: path.dirname(resolved.executable), env, timeout: 5000, windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 });
    let state = "failed";
    let errCode = res.error
      ? (res.error.code === "ETIMEDOUT" ? "emitter_timeout" : "emitter_spawn_failed")
      : (res.status === 0 ? "invalid_emitter_receipt" : "emitter_nonzero_exit");
    let evalN, matchedN, queuedN, bpN;
    if (!res.error) {
      try {
        const parsed = JSON.parse(String(res.stdout || "").trim());
        const okFalse = parsed && parsed.ok === false;
        const errObj = parsed && parsed.error && typeof parsed.error === "object" ? parsed.error : null;
        const detailsObj = errObj && errObj.details && typeof errObj.details === "object" ? errObj.details : null;
        const sc = (parsed && parsed.result && typeof parsed.result === "object" ? parsed.result : null) || detailsObj || (parsed && typeof parsed === "object" ? parsed : null);
        if (sc) {
          evalN = typeof sc.evaluated_subscriptions === "number" ? sc.evaluated_subscriptions : undefined;
          matchedN = typeof sc.matched_subscriptions === "number" ? sc.matched_subscriptions : undefined;
          queuedN = typeof sc.queued_deliveries === "number" ? sc.queued_deliveries : undefined;
          bpN = typeof sc.skipped_backpressure === "number" ? sc.skipped_backpressure : 0;
          const failedSubs = typeof sc.failed_subscriptions === "number" ? sc.failed_subscriptions : 0;
          if (typeof sc.event_id === "string" && sc.event_id !== eventId) {
            state = "failed"; errCode = "receipt_event_id_mismatch";
          } else if ((bpN > 0 || sc.backpressure === true) && typeof sc.event_id === "string") {
            state = "backpressure"; bpN = Math.max(1, bpN); errCode = "event_backpressure";
          } else if ((errObj && errObj.code === "event_emit_partial_failure") || failedSubs > 0) {
            if (sc.event_id === eventId && typeof queuedN === "number" && queuedN > 0) {
              state = "accepted"; errCode = "partial_subscription_delivery_failed";
            } else {
              state = "failed"; errCode = "subscription_delivery_failed";
            }
          } else if (res.status !== 0 || okFalse || errObj) {
            state = "failed"; errCode = res.status !== 0 ? "emitter_nonzero_exit" : "emitter_reported_error";
          } else if (sc.event_id === eventId && typeof evalN === "number" && typeof matchedN === "number" && typeof queuedN === "number") {
            if (queuedN > 0 || matchedN > 0) { state = "accepted"; errCode = undefined; }
            else { state = evalN === 0 ? "no_match" : "unmatched_or_deduped"; errCode = undefined; }
          }
        }
      } catch {}
    }
    fs.mkdirSync(specObj.eventReceiptDir, { recursive: true });
    writeMarker(receiptPath, {
      launchToken: rec.launchToken,
      delivery: {
        eventId, state, attempts: 1, topic, lastAttemptAtMs: now,
        ...(state === "accepted" || state === "no_match" || state === "unmatched_or_deduped" ? { emittedAtMs: Date.now() } : {}),
        evaluatedSubscriptions: evalN, matchedSubscriptions: matchedN, queuedDeliveries: queuedN, skippedBackpressure: bpN,
        ...(errCode ? { lastErrorCode: errCode } : {}), emitterSource: "native_comm_core",
      },
    });
  } catch {}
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
    const finishedAtMs = Date.now();
    try { writeHandshake({ error: err.message }); } catch {}
    writeMarker(spec.exitMarkerPath, {
      launchToken: spec.launchToken,
      pid: child.pid,
      done: true,
      exitCode: null,
      signal: null,
      error: err.message,
      startedAtMs,
      finishedAtMs,
    });
    emitNodeTerminalEventIfEnabled(spec, null, null, null, startedAtMs, finishedAtMs, "payload_start_failed");
    process.exit(124);
  });

  child.on("spawn", () => {
    if (!child.pid) {
      try { writeHandshake({ error: "command PID missing" }); } catch {}
      return;
    }
    writeHandshake({ pid: child.pid, workerPid: process.pid });
  });

  child.on("close", (code, signal) => {
    let memory = null;
    try { memory = spec.memoryMetadataPath ? JSON.parse(fs.readFileSync(spec.memoryMetadataPath, "utf8")) : null; } catch {}
    const finishedAtMs = Date.now();
    const confirmed = process.platform === "win32" ? Boolean(memory && memory.terminalConfirmed) : true;
    writeMarker(spec.exitMarkerPath, {
      launchToken: spec.launchToken,
      pid: child.pid,
      done: true,
      exitCode: confirmed ? code : null,
      signal,
      ...(confirmed ? {} : { error: "job cleanup unconfirmed" }),
      startedAtMs,
      finishedAtMs,
      peakMemoryBytes: memory && memory.peakMemoryBytes,
      memoryLimitHit: Boolean(memory && memory.memoryLimitHit),
    });
    emitNodeTerminalEventIfEnabled(spec, code, signal, memory, startedAtMs, finishedAtMs, null);
    process.exit(typeof code === "number" ? code : 1);
  });
} catch (err) {
  const finishedAtMs = Date.now();
  try {
    writeMarker(spec.exitMarkerPath, {
      launchToken: spec.launchToken,
      done: true,
      exitCode: null,
      signal: null,
      error: err && err.message ? err.message : String(err),
      startedAtMs,
      finishedAtMs,
    });
  } catch {}
  emitNodeTerminalEventIfEnabled(spec, null, null, null, startedAtMs, finishedAtMs, "payload_start_failed");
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
        const synced = syncNodeEventReceipt(task);
        if (task.status === "running" && adoptMissingLeases && !launchLeases.has(task.id)) {
            launchLeases.set(task.id, adoptResourceLease(task.reservationMB || 256));
            adopted += 1;
        }
        if (changed || synced) writeTask(task);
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
    onTerminalEvent: z.object({
        enabled: z.boolean()
            .describe("必须显式传 true 才会开启终态唤醒；传 false 关闭"),
        topic: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).nullish()
            .describe("可选事件主题（强烈建议每单换独有 topic，如 sandbox.launch.rust.<本次短号>；省略默认 sandbox.launch.<state>）"),
        events: z.array(z.enum(["done", "failed", "stopped", "memory_limit"])).min(1).max(4).nullish()
            .describe("可选终态白名单（默认全部 4 态：done/failed/stopped/memory_limit）"),
        sink: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/).nullish()
            .describe("可选受信任发射器名（省略走默认；native 强制本机受信任 comm-core.exe；显式未知 sink 拒收不降级）"),
        traceId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/).nullish()
            .describe("可选关联追踪号（省略默认完整 taskId，同时写入 payload.traceId 与信封 trace_id）"),
        callerHost: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/).nullish()
            .describe("推荐填写原调用方宿主（如 antigravity/codex），供订阅 match.conditions 过滤；不改变固定发射者身份 antigravity:sandbox-launch"),
        callerConversationId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/).nullish()
            .describe("推荐填写原调用方完整对话 ID，供订阅 match.conditions 精准过滤防跨对话串收"),
        metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).nullish()
            .describe("可选脱敏短标量元数据（最多 16 键 / <=1024 B，禁路径/密钥/长文本）"),
    }).strict().nullish()
        .describe("可选终态事件唤醒（严格 opt-in）：先用 communication_events 订阅独有 topic + callerHost/callerConversationId 过滤，再在启动时开启本项，完整两步示例见工具说明与 sandbox://guide。仅发脱敏状态，不泄 cwd/命令/日志/凭据。"),
};

export function registerLaunch(server: McpServer): void {
    ensureLaunchReaper();
    server.tool(
        "sandbox_launch",
        `长任务脱离执行。进程完全独立于 MCP，可跑数小时~数天。
适合：Rust/Go/Android/C++ 编译、长单测、模型训练、大规模数据处理等。

启动：sandbox_launch(command="python train.py", cwd="项目目录")
编译/长命令结束自动唤醒（v2.2.1+，告别 timer 轮询；每单换独有 topic 并加 callerHost/callerConversationId 过滤防串收）：
  1) 先订阅：communication_events(action="subscribe", alias="build-<短号>", provider="local_event", source={topic_pattern:"sandbox.launch.rust.<短号>", allowed_emitters:["antigravity:sandbox-launch"]}, match={conditions:[{field:"callerHost",op:"eq",value:"<宿主>"},{field:"callerConversationId",op:"eq",value:"<本对话ID>"}]}, max_triggers=1, coalesce_ms=0, notify_mode="instant", delivery_policy="next_model_boundary", caller={host:"<宿主>", conversation_id:"<本对话ID>"})
     （注：allowed_emitters 固定为 antigravity:sandbox-launch，与宿主是 Codex 还是反重力无关；忙时及时收用 next_model_boundary，等完全空闲再回来改 when_idle）
  2) 再启动：sandbox_launch(action="start", ownerId="<本对话ID>", cwd="项目目录", command="cargo build --release -j 1", maxMemoryMB=4096, onTerminalEvent={enabled:true, sink:"native", topic:"sandbox.launch.rust.<短号>", callerHost:"<宿主>", callerConversationId:"<本对话ID>"})
  3) 收到唤醒后用原 ownerId + taskId 查 sandbox_launch(action="status", ownerId="<本对话ID>", taskId="<taskId>", tailLines=30)，用完按原 caller + subscription_id 退订。云端提交类命令若本地先退出，只能报提交结束，需阻塞等远端作业终态。
查看：sandbox_launch(action="status", ownerId="<本对话ID>", taskId="launch-001", tailLines=5, waitSeconds=45)
终止：sandbox_launch(action="kill", ownerId="<本对话ID>", taskId="launch-001")
列表：sandbox_launch(action="list", ownerId="<本对话ID>")
清理：sandbox_launch(action="clean", ownerId="<本对话ID>")

特性：
- 进程脱离 MCP，关闭 IDE / 换对话不影响
- 日志写磁盘，按需读取尾部几行
- 注册表持久化，新对话可用 list 找回任务
- 支持 onTerminalEvent 原生终态事件自动唤醒（仅发脱敏状态，不外泄 cwd/命令/日志/凭据；clean 自动保护待发事件凭据）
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
                    const refreshed = await refreshTaskStatusAsync(task);
                    const synced = syncNodeEventReceipt(task);
                    if (refreshed || synced || task.registryWriteError) writeTaskIfUnchanged(task, beforeRefresh);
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
                let deferredPendingEvents = 0;
                for (const t of toClean) {
                    if (syncNodeEventReceipt(t)) writeTask(t);
                    if (needsNodeEventDelivery(t)) {
                        deferredPendingEvents++;
                        continue;
                    }
                    if (t.registryWriteError) {
                        writeTask(t);
                        if (t.registryWriteError) continue;
                    }
                    try { fs.unlinkSync(t.stdoutLog); } catch { /* */ }
                    try { fs.unlinkSync(t.stderrLog); } catch { /* */ }
                    try { if (t.exitMarkerPath) fs.unlinkSync(t.exitMarkerPath); } catch { /* */ }
                    try { if (t.specPath) fs.unlinkSync(t.specPath); } catch { /* */ }
                    try { if (t.memoryMetadataPath) fs.unlinkSync(t.memoryMetadataPath); } catch { /* */ }
                    try { fs.unlinkSync(eventReceiptPath(t.id)); } catch { /* */ }
                    deleteTask(t.id);
                    cleaned++;
                }

                const deferredNote = deferredPendingEvents > 0
                    ? `\n⚠️ ${deferredPendingEvents} 个任务终态事件尚未完成投递，已保留凭据等待发送完毕后再清理`
                    : "";
                return appendTiming({
                    content: [{ type: "text" as const, text: `🧹 清理了 ${cleaned} 个已完成任务（剩余 ${tasks.length - cleaned} 个）${deferredNote}\n` }],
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
                        task.statusReason = "stopped";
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

                // 刷新状态（无短路求值，确保任务刚完成时也同步吸收服务端事件回执）
                const refreshed = await refreshTaskStatusAsync(task);
                const receiptSynced = syncNodeEventReceipt(task);
                if (changedWhileWaiting || refreshed || receiptSynced || task.registryWriteError) {
                    writeTaskIfUnchanged(task, beforeWaiting);
                }

                const elapsed = formatLaunchTaskElapsed(task);
                const logTail = tailFile(task.stdoutLog, tailLines);
                const stdoutSize = getFileSize(task.stdoutLog);
                const stderrSize = getFileSize(task.stderrLog);

                const d = task.terminalEventDelivery;
                const eventLine = d
                    ? `\n🔔 终态事件: state=${d.state} | attempts=${d.attempts} | eventId=${d.eventId}${typeof d.matchedSubscriptions === "number" && typeof d.queuedDeliveries === "number" ? ` | matched=${d.matchedSubscriptions} queued=${d.queuedDeliveries}` : ""}${d.lastErrorCode ? ` | err=${d.lastErrorCode}` : ""}`
                    : "";
                if (task.status === "running") {
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `🔄 ${taskId} 运行中 | owner=${task.ownerId || "global"} | ${elapsed} | PID ${task.pid}${eventLine}\n📄 stdout ${stdoutSize} bytes | stderr ${stderrSize} bytes\n📋 最近 ${tailLines} 行:\n${logTail}\n${registryWriteWarning(task)}`,
                        }],
                    });
                } else {
                    const icon = task.status === "done" ? "✅" : "❌";
                    return appendTiming({
                        content: [{
                            type: "text" as const,
                            text: `${icon} ${taskId} ${task.status === "done" ? "已完成" : "已失败"} | ${elapsed} | exitCode=${task.exitCode}${task.statusReason ? `\n⚠️ 状态说明: ${task.statusReason}` : ""}${eventLine}\n📄 stdout ${stdoutSize} bytes | stderr ${stderrSize} bytes\n📋 最近 ${tailLines} 行:\n${logTail}\n${registryWriteWarning(task)}`,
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
            const validatedEvent = validateNodeTerminalEventConfig(params.onTerminalEvent);
            if (validatedEvent.error) {
                return appendTiming(buildBusinessToolError({
                    code: "invalid_launch_arguments",
                    message: validatedEvent.error,
                    retryable: false,
                    text: `❌ ${validatedEvent.error}\n`,
                }));
            }
            const terminalEvent = validatedEvent.config ?? undefined;
            let resolvedNativeCommCore: { executable: string; facadeRegistry?: string } | null = null;
            if (terminalEvent?.enabled) {
                resolvedNativeCommCore = resolveNodeTrustedCommCore(cwd);
                if (terminalEvent.sink && terminalEvent.sink !== "default" && terminalEvent.sink !== "native") {
                    return appendTiming(buildBusinessToolError({
                        code: "invalid_launch_event_sink",
                        message: `onTerminalEvent.sink="${terminalEvent.sink}" 未在受信任 launch hook 配置中注册，已拒绝改走其他目的地`,
                        retryable: false,
                        text: `❌ onTerminalEvent.sink="${terminalEvent.sink}" 未在受信任 launch hook 配置中注册，已拒绝改走其他目的地\n`,
                    }));
                }
                if (terminalEvent.sink === "native" && !resolvedNativeCommCore) {
                    return appendTiming(buildBusinessToolError({
                        code: "invalid_launch_event_sink",
                        message: 'onTerminalEvent.sink="native" 未找到受信任的 comm-core.exe，已拒绝降级到其他目的地',
                        retryable: false,
                        text: '❌ onTerminalEvent.sink="native" 未找到受信任的 comm-core.exe，已拒绝降级到其他目的地\n',
                    }));
                }
            }
            const initialDelivery: LaunchTerminalEventDelivery | undefined = terminalEvent?.enabled ? {
                eventId: `sandbox-launch:${taskId}`,
                state: "pending",
                attempts: 0,
                topic: terminalEvent.topic,
                emitterSource: resolvedNativeCommCore ? "native_comm_core" : undefined,
            } : undefined;
            fs.writeFileSync(specPath, JSON.stringify({
                command,
                cwd,
                stdoutLog,
                stderrLog,
                exitMarkerPath,
                launchToken,
                memoryMetadataPath,
                registryTaskPath: taskRegistryPath(taskId),
                eventReceiptDir: EVENT_RECEIPT_DIR,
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
                const wrapperPid = Number((handshake as Record<string, unknown> | null)?.workerPid);
                if (!Number.isInteger(workerPid) || workerPid <= 0) {
                    throw new Error(`launch bootstrap 未返回 worker PID${handshake?.error ? `: ${handshake.error}` : ""}`);
                }
                task = {
                    id: taskId,
                    pid: workerPid,
                    ...(Number.isInteger(wrapperPid) && wrapperPid > 0 ? { workerPid: wrapperPid } : {}),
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
                    ...(terminalEvent ? { terminalEvent, terminalEventDelivery: initialDelivery } : {}),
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
                if (readExitMarker(task)?.done) {
                    refreshTaskStatus(task);
                    syncNodeEventReceipt(task);
                }
                else if (!task.processIdentity) task.statusReason = "无法读取 PID 启动标识，保留任务与资源等待确认，未终止进程";
                try { fs.unlinkSync(handshakePath); } catch { }
                writeTask(task);
                const outcome = task.status === "running"
                    ? task.statusReason ? `⚠️ 长任务启动状态待确认: ${task.statusReason}` : "🚀 长任务已启动"
                    : `${task.status === "done" ? "✅ 长任务已完成" : "❌ 长任务已失败"} | exitCode=${task.exitCode}`;
                const eventNotice = terminalEvent?.enabled
                    ? (resolvedNativeCommCore
                        ? `🔔 终态唤醒: 已启用 | topic=${terminalEvent.topic || "sandbox.launch.<state>"} | eventId=sandbox-launch:${taskId} | emitter=antigravity:sandbox-launch\n`
                        : `⚠️ 终态唤醒: 已启用但本机未检测到可用发射器（comm-core.exe），请保留原 taskId 查询 | topic=${terminalEvent.topic || "sandbox.launch.<state>"} | eventId=sandbox-launch:${taskId}\n`)
                    : "";
                return appendTiming({
                    content: [{
                        type: "text" as const,
                        text: `${outcome}${registryWriteWarning(task)}\n📋 taskId: ${taskId}\n👤 ownerId: ${ownerId}\n📂 PID: ${task.pid}\n📁 cwd: ${cwd}\n调度请求: ${reservationMB}MB\n内存硬上限: ${maxMemoryMB}MB\n${eventNotice}📄 stdout: ${stdoutLog}\n📄 stderr: ${stderrLog}\n📄 exitMarker: ${exitMarkerPath}\n\n💡 用法:\n  sandbox_launch(action="status", taskId="${taskId}", tailLines=5, waitSeconds=60)\n  sandbox_launch(action="kill", taskId="${taskId}")\n`,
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
