import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { noteManagedWorkerUnverifiedCleanup, registerManagedWorkerProbe, retireIdleReaders } from "./managed-worker-activity.js";
import { afterIsolatedSourceExitAndStderrDrained, hasIsolatedSourceExited, observeWindowsIsolatedSourceCleanup, waitForIsolatedSourceExit, type VerifyWindowsIsolatedSourceJob } from "./isolated-source-cleanup.js";
import { isIsolatedSourceJobWorker } from "./isolated-source-job-protocol.js";
import { runWindowsIsolatedSourceJob } from "./isolated-source-job.js";
import { AsyncSemaphore, currentToolRequestControl } from "./tool-concurrency.js";
import type { DevinConversationSummary } from "./devin-types.js";
import { DevinReadError } from "./devin-sqlite-store.js";

export { waitForIsolatedSourceExit } from "./isolated-source-cleanup.js";

export type IsolatedSourceOperation = "candidates" | "devin-discover" | "devin-list" | "devin-identities" | "devin-resolve" | "devin-raw" | "devin-read" | "devin-fingerprint" | "host-list" | "host-read" | "host-cached" | "guard-record" | "conversation-export" | "corpus-action";
export interface IsolatedSourceControl {
    deadlineAt?: number;
    signal?: AbortSignal;
    isCancelled?: () => boolean;
    onProgress?: (progress: { phase: string; bytes?: number; totalBytes?: number }) => void;
    onCheckpoint?: (checkpoint: unknown) => void;
}
export interface IsolatedSourceOptions {
    target?: { file: string; execArgv?: string[] };
    timeoutMs?: number;
    terminateProcessTree?: (child: ChildProcess) => Promise<void>;
    verifyWindowsIsolatedSourceJob?: VerifyWindowsIsolatedSourceJob;
}
export interface SourcePatch {
    type: "set" | "append" | "text";
    path: (string | number)[];
    value: any;
}

const marker = "--memory-store-isolated-source";
let permits: AsyncSemaphore | undefined;
const identityHints = new Map<string, DevinConversationSummary>();
const activeWorkers = new Map<ChildProcess, () => Promise<void>>();
const activeJobs = new Set<() => Promise<void>>();
registerManagedWorkerProbe("isolated-sources", () => ({ counts: { activeIsolatedWorkers: activeWorkers.size },
    blockingReasons: activeJobs.size ? ["activeIsolatedWorkers"] : [] }));
let closing = false;

export function rememberIsolatedSourceIdentity(summary: DevinConversationSummary): void {
    if (!summary.identityEvidence || !summary.uuid || summary.aliases.length < 2) return;
    const key = JSON.stringify([summary.sourcePath, summary.canonicalId]);
    identityHints.delete(key); identityHints.set(key, summary);
    while (identityHints.size > 64) identityHints.delete(identityHints.keys().next().value!);
}

export async function closeIsolatedSourceWorkers(): Promise<void> {
    closing = true;
    await Promise.all([retireIdleReaders(), ...[...activeWorkers.values(), ...activeJobs].map(close => close())]);
}

export function isIsolatedSourceWorker(): boolean {
    return isIsolatedSourceJobWorker() || typeof process.send === "function" && (process.argv.includes(marker)
        || /conversation-(?:progressive|fetch)-worker\.(?:js|ts)$/u.test(process.argv[1] || ""));
}

export function canIsolateSourceOptions(value: unknown): boolean {
    if (typeof value === "function") return false;
    if (!value || typeof value !== "object") return true;
    if (Object.getPrototypeOf(value) !== Object.prototype && !Array.isArray(value)) return false;
    return Object.values(value).every(canIsolateSourceOptions);
}

function sourceError(code: string, message: string): Error & { code: string } {
    return Object.assign(new Error(message), { code });
}

function pool(): AsyncSemaphore {
    const configured = Number(process.env.MEMORY_STORE_SOURCE_WORKERS || 2);
    permits ??= new AsyncSemaphore(Number.isSafeInteger(configured) && configured > 0 ? configured : 2);
    return permits;
}

function target(): { file: string; execArgv: string[] } {
    const javascript = fileURLToPath(new URL("./conversation-isolated-source-worker.js", import.meta.url));
    return fs.existsSync(javascript) ? { file: javascript, execArgv: [] }
        : { file: fileURLToPath(new URL("./conversation-isolated-source-worker.ts", import.meta.url)), execArgv: ["--import", "tsx"] };
}

export function applySourcePatch(root: any, patch: SourcePatch): any {
    if (!patch.path.length) {
        if (patch.type === "set") return patch.value;
        if (patch.type === "text") return root + patch.value;
        for (const value of patch.value) root.push(value);
        return root;
    }
    let parent = root;
    for (const key of patch.path.slice(0, -1)) parent = parent[key];
    const key = patch.path.at(-1)!;
    if (patch.type === "set") Object.defineProperty(parent, key, { value: patch.value, configurable: true, enumerable: true, writable: true });
    else if (patch.type === "text") parent[key] += patch.value;
    else for (const value of patch.value) parent[key].push(value);
    return root;
}

interface SourceReply {
    result?: unknown;
    checkpoint?: unknown;
    complete?: boolean;
    terminal?: boolean;
    failure?: Error;
}

function receiveSourceMessage(reply: SourceReply, control: IsolatedSourceControl, message: any, strict = false): void {
    if (!message || typeof message !== "object") {
        if (strict) throw new Error("Invalid isolated source result frame");
        return;
    }
    if (reply.failure || reply.terminal) return;
    if (message.type === "patch") reply.result = applySourcePatch(reply.result, message.patch);
    else if (message.type === "checkpoint-patch") reply.checkpoint = applySourcePatch(reply.checkpoint, message.patch);
    else if (message.type === "checkpoint-complete") {
        control.onCheckpoint?.(reply.checkpoint);
        reply.checkpoint = undefined;
    } else if (message.type === "identity-hints") {
        for (const summary of message.summaries as DevinConversationSummary[]) rememberIsolatedSourceIdentity(summary);
    } else if (message.type === "progress") control.onProgress?.(message.progress);
    else if (message.type === "complete") { reply.complete = true; reply.terminal = true; }
    else if (message.type === "error") {
        reply.terminal = true;
        reply.failure = message.name === "DevinReadError" && typeof message.code === "string"
            ? new DevinReadError(message.code, message.message)
            : Object.assign(new Error(message.message), { name: message.name || "Error", code: message.code });
    } else if (strict) throw new Error("Unknown isolated source result frame");
}

export async function runIsolatedSource<Result>(operation: IsolatedSourceOperation, payload: unknown,
    control: IsolatedSourceControl = {}, options: IsolatedSourceOptions = {}): Promise<Result> {
    if (isIsolatedSourceJobWorker()) throw sourceError("SOURCE_WORKER_NESTED", "A Windows Job source worker cannot start another isolated source worker");
    const request = currentToolRequestControl();
    control = { ...request, ...control, signal: control.signal ?? request.signal };
    const devin = operation.startsWith("devin-");
    const deadlineAt = Math.min(control.deadlineAt ?? Infinity, request.deadlineAt ?? Infinity, Date.now() + (options.timeoutMs ?? (devin ? 30_000 : 120_000)));
    if (!Number.isFinite(deadlineAt)) throw sourceError("SOURCE_WORKER_BUDGET", "Source worker requires a finite deadline");
    const aborted = (): Error => devin ? new DevinReadError("DEVIN_ABORTED", "Devin SQLite reading was cancelled.")
        : Object.assign(sourceError("SOURCE_WORKER_CANCELLED", "History source reading was cancelled"), { name: "AbortError" });
    const stopped = (): Error | undefined => closing ? sourceError("SOURCE_WORKER_SHUTDOWN", "History source execution is shutting down") : control.signal?.aborted || control.isCancelled?.()
        ? aborted() : Date.now() >= deadlineAt ? devin ? new DevinReadError("DEVIN_DEADLINE", "Devin SQLite reading exceeded its deadline; no complete result was returned.")
        : sourceError("SOURCE_WORKER_DEADLINE", "History source reading deadline exceeded; no complete result was returned") : undefined;
    let release: (() => void) | null = null;
    while (!release) {
        const error = stopped();
        if (error) throw error;
        release = await pool().acquire(Math.min(100, Math.max(1, deadlineAt - Date.now())));
    }
    try {
        const beforeStart = stopped();
        if (beforeStart) throw beforeStart;
        const entry = options.target || target();
        const windows = process.platform === "win32";
        const heap = Number(process.env.MEMORY_STORE_SOURCE_WORKER_HEAP_MB || 512);
        const execArgv = [...(entry.execArgv || []), `--max-old-space-size=${Number.isSafeInteger(heap) && heap >= 64 ? heap : 512}`];
        const message = () => ({ type: "run", operation, payload, deadlineAt: operation === "candidates"
            ? deadlineAt - Math.min(250, Math.max(0, Math.floor((deadlineAt - Date.now()) / 5))) : deadlineAt, identityHints: [...identityHints.values()] });
        const reply: SourceReply = {};
        if (windows && !options.target && !options.terminateProcessTree && !options.verifyWindowsIsolatedSourceJob) {
            const outcome = await runWindowsIsolatedSourceJob(entry.file, execArgv, message, {
                signal: control.signal, stopped, aborted,
                shutdown: () => sourceError("SOURCE_WORKER_SHUTDOWN", "History source execution was stopped for shutdown"),
                hold: close => { activeJobs.add(close); return () => { activeJobs.delete(close); }; },
                onMessage: frame => receiveSourceMessage(reply, control, frame, true),
            });
            if (reply.failure) throw reply.failure;
            if (!reply.complete || outcome.exitCode !== 0) throw sourceError("SOURCE_WORKER_EXIT", `History source worker exited ${outcome.exitCode}: ${outcome.stderr}`);
            return reply.result as Result;
        }
        return await new Promise<Result>((resolve, reject) => {
            const builtinWaitsForRun = windows && !options.target && !entry.execArgv?.length
                && !Object.keys(process.env).some(key => key.toUpperCase() === "NODE_OPTIONS" && process.env[key]);
            const forkOptions: ForkOptions & { windowsHide: boolean } = {
                cwd: path.dirname(entry.file), env: process.env,
                detached: !windows,
                windowsHide: true,
                execArgv,
                serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"],
            };
            const child = fork(entry.file, [marker], forkOptions);
            const releaseWorker = release!;
            release = null;
            let failure: Error | undefined;
            let runMayHaveBeenSent = false;
            let settled = false;
            let stderr = "";
            let termination: Promise<void> | undefined;
            let stopDraining: (() => void) | undefined;
            let releaseClosed!: () => void;
            const closed = new Promise<void>(resolve => { releaseClosed = resolve; });
            const observeCleanup = windows ? observeWindowsIsolatedSourceCleanup(child, options.verifyWindowsIsolatedSourceJob) : undefined;
            const markTreeUnverified = (): void => {
                if (!windows) noteManagedWorkerUnverifiedCleanup("isolatedSourceTreeUnverified");
                else if (runMayHaveBeenSent || !builtinWaitsForRun) observeCleanup?.();
            };
            const cleanupFailed = (cause: unknown): void => {
                const originalFailure = failure;
                const originalCode = (originalFailure as NodeJS.ErrnoException | undefined)?.code || originalFailure?.name || "unknown";
                failure = Object.assign(sourceError("SOURCE_WORKER_CLEANUP", `History source process-tree cleanup failed: ${String(cause)}; original failure: ${originalCode}: ${originalFailure?.message || "unknown"}`), { cause: originalFailure, cleanupCause: cause });
                reject(failure);
            };
            const stop = (error: Error): void => {
                if (settled) return;
                failure ??= error;
                if (termination || child.pid === undefined) return;
                const pid = child.pid;
                clearInterval(timer);
                termination = Promise.resolve().then(async () => {
                    const alreadyExited = hasIsolatedSourceExited(child);
                    let cleanupError: unknown;
                    try {
                        if (options.terminateProcessTree && (!alreadyExited || (windows && options.verifyWindowsIsolatedSourceJob))) {
                            await options.terminateProcessTree(child);
                        } else if (!alreadyExited) {
                            if (windows) {
                                if (child.connected) child.disconnect();
                            } else process.kill(-pid, "SIGKILL");
                        }
                    } catch (error) { cleanupError = error || new Error("Process tree stop failed"); }
                    if (!windows && !cleanupError) return;
                    const graceMs = windows && !options.terminateProcessTree ? 3000 : 250;
                    const rootExited = await waitForIsolatedSourceExit(child, graceMs);
                    markTreeUnverified();
                    if (windows && !settled) stopDraining = afterIsolatedSourceExitAndStderrDrained(child, finishChild);
                    if (rootExited) return;
                    if (!windows || (options.terminateProcessTree && !options.verifyWindowsIsolatedSourceJob)) child.kill("SIGKILL");
                    cleanupFailed(cleanupError ?? new Error("History source worker did not exit after disconnect"));
                }).catch(error => {
                    markTreeUnverified();
                    cleanupFailed(error);
                });
            };
            const timer = setInterval(() => {
                const error = stopped();
                if (error) stop(error);
            }, 25);
            timer.unref();
            const abort = (): void => stop(aborted());
            control.signal?.addEventListener("abort", abort, { once: true });
            child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
            child.on("message", (message: any) => {
                if (failure || settled) return;
                try {
                    receiveSourceMessage(reply, control, message);
                    failure ??= reply.failure;
                } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
            });
            child.on("error", stop);
            if (windows) child.on("disconnect", () => {
                if (!reply.terminal && !failure) stop(sourceError("SOURCE_WORKER_EXIT", "History source worker disconnected before completion"));
            });
            const finishChild = async (code: number | null, signal: NodeJS.Signals | null): Promise<void> => {
                if (settled) return;
                let interrupted: Error | undefined;
                if (!failure) {
                    try { interrupted = stopped(); }
                    catch (error) { interrupted = error instanceof Error ? error : new Error(String(error)); }
                }
                if (interrupted && windows) stop(interrupted);
                settled = true;
                stopDraining?.();
                clearInterval(timer);
                control.signal?.removeEventListener("abort", abort);
                await termination;
                if (windows && child.pid !== undefined && (!reply.terminal || signal || (reply.complete && code !== 0)
                    || options.verifyWindowsIsolatedSourceJob)) markTreeUnverified();
                activeWorkers.delete(child);
                releaseWorker();
                releaseClosed();
                failure ??= interrupted;
                if (failure) reject(failure);
                else if (!reply.complete || code !== 0) reject(sourceError("SOURCE_WORKER_EXIT", `History source worker exited ${code}/${signal}: ${stderr}`));
                else resolve(reply.result as Result);
            };
            child.on("close", finishChild);
            if (child.pid !== undefined) activeWorkers.set(child, async () => {
                stop(sourceError("SOURCE_WORKER_SHUTDOWN", "History source execution was stopped for shutdown"));
                await closed;
            });
            const beforeDispatch = stopped();
            if (beforeDispatch) { stop(beforeDispatch); return; }
            runMayHaveBeenSent = true;
            try { child.send(message(), error => { if (error) stop(error); }); }
            catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
        });
    } finally { release?.(); }
}
