import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import workerThreads from "node:worker_threads";
import { antigravityBurstMaxRuns, antigravityBurstWorkerMarker, isAntigravityBurstAttempt, isAntigravityBurstRequest, type BurstWorkKey } from "./antigravity-window-burst.js";
import { isProgressiveTaskPayload, type ProgressiveTaskPayload } from "./conversation-progressive-task-types.js";
import type { HostProgressiveControl } from "./conversation-progressive-worker-hosts.js";

interface RequestPacket {
    type?: string;
    key?: BurstWorkKey;
    payload?: unknown;
}

let active: AbortController | undefined;
let watchdog: NodeJS.Timeout | undefined;
let stopCode: number | undefined;
const dispatched = new Set<string>();

function stop(code: number): void {
    if (stopCode !== undefined) return;
    stopCode = code;
    clearTimeout(watchdog);
    process.exitCode = code;
    if (!active) process.exit(code);
    active.abort(new Error("Antigravity window worker cancelled while stopping"));
    watchdog = setTimeout(() => process.exit(code), 1_000);
}

function armIdleWatchdog(): void {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => stop(0), 1_000);
    watchdog.unref();
}

function send(message: object, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (!process.send || !process.connected) { reject(new Error("Antigravity window IPC disconnected")); return; }
        signal?.throwIfAborted();
        const aborted = () => reject(signal?.reason);
        const delivered = (error?: Error | null): void => {
            signal?.removeEventListener("abort", aborted);
            if (error) reject(error);
            else resolve();
        };
        signal?.addEventListener("abort", aborted, { once: true });
        try { process.send(message, delivered); }
        catch (error) {
            signal?.removeEventListener("abort", aborted);
            reject(error);
        }
    });
}

async function run(key: BurstWorkKey, payload: ProgressiveTaskPayload): Promise<void> {
    const task = new AbortController();
    active = task;
    clearTimeout(watchdog);
    let writer: Parameters<HostProgressiveControl["onActive"]>[0];
    let response: object;
    try {
        const { executeHostProgressivePreparation } = await import("./conversation-progressive-worker-hosts.js");
        const result = await executeHostProgressivePreparation(payload, {
            isCancelled: () => task.signal.aborted || !process.connected,
            onProgress: async message => {
                await send({ ...(message as object), key }, task.signal);
                task.signal.throwIfAborted();
            },
            onActive: value => { writer = value; },
        });
        response = { type: "result", key, result, peakRssKiB: Math.max(process.resourceUsage().maxRSS, Math.ceil(process.memoryUsage.rss() / 1024)) };
    } catch (error) {
        if (writer) await writer.cache.cancel(writer.writer).catch(() => undefined);
        response = { type: "error", key, error: error instanceof Error ? error.message : String(error) };
        process.exitCode = 1;
    }
    active = undefined;
    if (stopCode !== undefined) process.exit(stopCode);
    if (!process.connected) { stop(process.exitCode === 1 ? 1 : 0); return; }
    armIdleWatchdog();
    try { await send(response); }
    catch { stop(1); }
    if (process.exitCode === 1) stop(1);
}

function receive(message: unknown): void {
    if (!message || typeof message !== "object") { stop(1); return; }
    const { type, key, payload } = message as RequestPacket;
    if (active || stopCode !== undefined || process.exitCode === 1 || type !== "run" || !key || !isProgressiveTaskPayload(payload)
        || !isAntigravityBurstRequest(payload) || key.taskId !== payload.taskId
        || !isAntigravityBurstAttempt(key.taskId, key.attemptId)
        || typeof key.dispatchId !== "string" || !/^[a-f0-9-]{36}$/u.test(key.dispatchId)
        || dispatched.has(key.dispatchId) || dispatched.size >= antigravityBurstMaxRuns) { stop(1); return; }
    dispatched.add(key.dispatchId);
    void run(key, payload).catch(() => stop(1));
}

function prohibitNestedWorkers(): void {
    const unavailable = () => { throw new Error("Antigravity window worker cannot start another process or thread"); };
    Object.assign(childProcess, { fork: unavailable, spawn: unavailable, spawnSync: unavailable,
        exec: unavailable, execSync: unavailable, execFile: unavailable, execFileSync: unavailable });
    Object.assign(childProcess.ChildProcess.prototype, { spawn: unavailable });
    Object.assign(workerThreads, { Worker: class { constructor() { unavailable(); } } });
    syncBuiltinESMExports();
}

if (process.send && process.argv.includes(antigravityBurstWorkerMarker)) {
    prohibitNestedWorkers();
    process.once("disconnect", () => stop(process.exitCode === 1 ? 1 : 0));
    process.on("message", receive);
    armIdleWatchdog();
} else {
    process.exitCode = 1;
    if (process.connected) process.disconnect();
}
