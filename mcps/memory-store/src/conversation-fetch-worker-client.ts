import { execFile, fork, type ChildProcess, type ForkOptions } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { holdManagedWorkerActivity, noteManagedWorkerUnverifiedCleanup } from "./managed-worker-activity.js";
import { assertCodexSourceVersion, captureCodexSourceVersion, inspectCodexSourceVersionAsync, getCodexThread } from "./codex-client.js";
import { stableJsonHash, type BackgroundTaskContext } from "./background-tasks.js";
import type { Chain } from "./chain.js";
import { resolveCodexHistoryFilePathAsync, type CodexHistorySource } from "./codex-history-source.js";
import type { CodexFetchWorkerMessage, CodexFetchWorkerPayload, CodexFetchWorkerResult } from "./conversation-fetch-worker-types.js";

const DEFAULT_GIANT_FETCH_BYTES = 256 * 1024 * 1024;
const DEFAULT_CANCEL_GRACE_MS = 5_000;
export const CODEX_FETCH_ARTIFACT_BUCKET_MS = 60 * 60 * 1000;

function readThreshold(): number {
    const parsed = Number(process.env.MEMORY_STORE_CODEX_FETCH_BACKGROUND_THRESHOLD_BYTES || DEFAULT_GIANT_FETCH_BYTES);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_GIANT_FETCH_BYTES;
}

export interface CodexFetchWorkEstimate {
    sourcePath: string;
    sourceSize: number;
    sourceMtimeMs: number;
    anchorStartByte: number;
    anchorSha256: string;
    historySource?: CodexHistorySource;
    thresholdBytes: number;
    shouldBackground: boolean;
    verificationDeferred?: boolean;
    physicalArchiveEstimate?: boolean;
}

export function estimateCodexFetchWork(conversationId: string): CodexFetchWorkEstimate | null {
    const thread = getCodexThread(conversationId);
    if (!thread?.rolloutPath) return null;
    try {
        const sourceVersion = captureCodexSourceVersion(thread.rolloutPath);
        const thresholdBytes = readThreshold();
        return {
            ...sourceVersion,
            thresholdBytes,
            shouldBackground: (sourceVersion.historySource?.totalBytes ?? sourceVersion.sourceSize) >= thresholdBytes,
        };
    } catch {
        return null;
    }
}

export async function estimateCodexFetchWorkAsync(conversationId: string): Promise<CodexFetchWorkEstimate | null> {
    const thread = getCodexThread(conversationId);
    if (!thread?.rolloutPath) return null;
    const thresholdBytes = readThreshold();
    {
        const sourcePath = await resolveCodexHistoryFilePathAsync(thread.rolloutPath);
        let hasArchive = /\.jsonl\.zst$/iu.test(sourcePath);
        if (!hasArchive) {
            try { hasArchive = (await fs.promises.stat(`${sourcePath}.zst`)).isFile(); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
        let needsWorker = hasArchive;
        const handle = await fs.promises.open(sourcePath, "r");
        try {
            const stat = await handle.stat();
            if (!needsWorker) {
                const header = Buffer.alloc(Math.min(stat.size, 64 * 1024));
                const { bytesRead } = await handle.read(header, 0, header.length, 0);
                const end = header.subarray(0, bytesRead).indexOf(0x0a);
                if (end < 0) needsWorker = true;
                else {
                    try {
                        const record = JSON.parse(header.subarray(0, end).toString("utf8").replace(/^\uFEFF/u, ""));
                        needsWorker = Boolean(record?.payload?.history_base);
                    } catch { needsWorker = true; }
                }
            }
            if (needsWorker) {
                const anchorStartByte = Math.max(0, stat.size - 8192);
                const buffer = Buffer.alloc(stat.size - anchorStartByte);
                const { bytesRead } = await handle.read(buffer, 0, buffer.length, anchorStartByte);
                if (bytesRead !== buffer.length) throw new Error("Codex archive changed during background estimate");
                return {
                    sourcePath, sourceSize: stat.size, sourceMtimeMs: Math.trunc(stat.mtimeMs), anchorStartByte,
                    anchorSha256: crypto.createHash("sha256").update(buffer).digest("hex"), thresholdBytes,
                    shouldBackground: true, verificationDeferred: true, physicalArchiveEstimate: hasArchive,
                };
            }
        } finally { await handle.close(); }
        const sourceVersion = await inspectCodexSourceVersionAsync(sourcePath);
        return { ...sourceVersion, thresholdBytes, shouldBackground: (sourceVersion.historySource?.totalBytes ?? sourceVersion.sourceSize) >= thresholdBytes, verificationDeferred: true };
    }
}

export function createCodexFetchWorkerPayload(input: {
    conversationId: string;
    link: CodexFetchWorkerPayload["link"];
    source: CodexFetchWorkerPayload["source"];
    estimate: CodexFetchWorkEstimate;
    modelChain: Chain;
    forceRawCacheRebuild?: boolean;
    now?: number;
}): CodexFetchWorkerPayload {
    return {
        version: input.estimate.verificationDeferred ? 2 : 1,
        ...(input.estimate.verificationDeferred ? { verificationDeferred: true } : {}),
        ...(input.estimate.verificationDeferred && input.link === "expand_children" ? { expansionLimitBytes: input.estimate.thresholdBytes } : {}),
        ...(input.forceRawCacheRebuild === true ? { forceRawCacheRebuild: true } : {}),
        conversationId: input.conversationId,
        link: input.link,
        source: input.source,
        sourcePath: input.estimate.sourcePath,
        sourceSize: input.estimate.sourceSize,
        sourceMtimeMs: input.estimate.sourceMtimeMs,
        anchorStartByte: input.estimate.anchorStartByte,
        anchorSha256: input.estimate.anchorSha256,
        historySource: input.estimate.historySource,
        artifactBucket: Math.floor((input.now ?? Date.now()) / CODEX_FETCH_ARTIFACT_BUCKET_MS),
        modelChain: input.modelChain,
    };
}

export function buildCodexFetchTaskId(payload: CodexFetchWorkerPayload): string {
    return `conversation-fetch-${stableJsonHash(payload).slice(0, 32)}`;
}

function workerTarget(): { file: string; execArgv: string[] } {
    const javascript = fileURLToPath(new URL("./conversation-fetch-worker.js", import.meta.url));
    if (fs.existsSync(javascript)) return { file: javascript, execArgv: [] };
    const typescript = fileURLToPath(new URL("./conversation-fetch-worker.ts", import.meta.url));
    return { file: typescript, execArgv: ["--import", "tsx"] };
}

export interface CodexFetchWorkerRunOptions {
    target?: { file: string; execArgv?: string[] };
    cancelGraceMs?: number;
}

async function terminateFetchWorkerTree(child: ChildProcess): Promise<void> {
    if (child.pid === undefined) return;
    if (process.platform === "win32") {
        if (child.exitCode != null || child.signalCode != null) throw new Error("owned worker exited before tree termination; descendants are unverified");
        await new Promise<void>((resolve, reject) => {
            execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5_000, killSignal: "SIGKILL" }, error => {
                if (error) reject(error);
                else resolve();
            });
        });
    } else {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
}

export async function runCodexFetchWorker(
    payload: CodexFetchWorkerPayload,
    taskContext: Pick<BackgroundTaskContext, "updateProgress" | "isCancelled" | "isSettled">,
    options: CodexFetchWorkerRunOptions = {},
): Promise<CodexFetchWorkerResult> {
    if (taskContext.isCancelled() || taskContext.isSettled()) {
        return Promise.reject(new Error(taskContext.isCancelled()
            ? "conversation fetch worker cancelled before start"
            : "conversation fetch worker stopped before start after task settlement"));
    }
    if (payload.version === 1) {
        try {
            await assertCodexSourceVersion(payload.sourcePath, payload, "before worker start", () => taskContext.isCancelled() || taskContext.isSettled());
        } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
    }
    return new Promise((resolve, reject) => {
        const target = options.target || workerTarget();
        const forkOptions: ForkOptions & { windowsHide: boolean } = {
            cwd: path.dirname(target.file),
            env: process.env,
            execArgv: target.execArgv || [],
            detached: process.platform !== "win32",
            windowsHide: true,
            stdio: ["ignore", "ignore", "pipe", "ipc"],
        };
        const child = fork(target.file, [], forkOptions);
        let settled = false;
        let cancellationRequested = false;
        let artifactPath: string | undefined;
        const releaseWorker = holdManagedWorkerActivity("activeIsolatedWorkers");
        let result: CodexFetchWorkerResult | undefined;
        let failure: Error | undefined;
        let termination: Promise<void> | undefined;
        let cleanupFailure: Error | undefined;
        let hardKillTimer: NodeJS.Timeout | undefined;
        let stderrTail = "";
        const clearTimers = (): void => {
            clearInterval(cancellationTimer);
            if (hardKillTimer) clearTimeout(hardKillTimer);
        };
        const finishResolve = (result: CodexFetchWorkerResult): void => {
            if (settled) return;
            settled = true;
            clearTimers();
            resolve(result);
        };
        const finishReject = (error: Error, cleanupArtifact = false): void => {
            if (settled) return;
            settled = true;
            clearTimers();
            void (async () => {
                if (cleanupArtifact && artifactPath) {
                    await fs.promises.rm(artifactPath, { force: true }).catch(() => undefined);
                }
                reject(error);
            })();
        };
        const cancellationError = (): Error => new Error(taskContext.isCancelled()
            ? "conversation fetch worker cancelled"
            : "conversation fetch worker stopped after task settlement");
        const forceStop = (): void => {
            termination ??= terminateFetchWorkerTree(child).catch(error => {
                cleanupFailure = new Error(`conversation fetch worker process-tree cleanup unconfirmed: ${String(error)}`);
                try { taskContext.updateProgress({ stage: "cleanup_failed", detail: cleanupFailure.message }); } catch {}
            });
        };
        const requestCancellation = (): void => {
            if (cancellationRequested || settled) return;
            cancellationRequested = true;
            try {
                if (child.connected) child.send({ type: "cancel" }, error => { if (error) forceStop(); });
            } catch { forceStop(); }
            const configured = options.cancelGraceMs
                ?? Number(process.env.MEMORY_STORE_CODEX_FETCH_CANCEL_GRACE_MS || DEFAULT_CANCEL_GRACE_MS);
            const graceMs = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_CANCEL_GRACE_MS;
            hardKillTimer = setTimeout(() => {
                if (!settled) forceStop();
            }, graceMs);
            hardKillTimer.unref?.();
        };
        const cancellationTimer = setInterval(() => {
            if (!taskContext.isCancelled() && !taskContext.isSettled()) return;
            requestCancellation();
        }, 100);
        cancellationTimer.unref?.();
        child.stderr?.on("data", chunk => {
            stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-8_000);
        });
        child.on("message", rawMessage => {
            const message = rawMessage as CodexFetchWorkerMessage;
            if (message.type === "progress") {
                taskContext.updateProgress({ stage: message.stage, detail: message.detail });
                return;
            }
            if (message.type === "artifact_path") {
                artifactPath = message.path;
                return;
            }
            if (message.type === "result") {
                artifactPath = message.result.artifact.tempPath;
                result = message.result;
                if (cancellationRequested || taskContext.isCancelled() || taskContext.isSettled()) {
                    requestCancellation();
                }
                return;
            }
            if (message.type === "error") {
                const stderr = stderrTail.trim() ? `\nstderr tail:\n${stderrTail.trim()}` : "";
                failure = new Error(`${message.name}: ${message.message}${stderr}`);
                failure.name = message.name || "Error";
                if (message.stack) failure.stack = `${message.stack}${stderr}`;
            }
        });
        child.on("error", error => { failure ??= error; forceStop(); });
        child.on("close", async (code, signal) => {
            if (settled) { releaseWorker(); return; }
            const stopped = cancellationRequested || taskContext.isCancelled() || taskContext.isSettled();
            await termination;
            if (cleanupFailure) noteManagedWorkerUnverifiedCleanup("fetchWorkerTreeUnverified");
            releaseWorker();
            if (cleanupFailure) {
                finishReject(cleanupFailure);
                return;
            }
            if (stopped) {
                finishReject(cancellationError(), true);
                return;
            }
            if (failure) { finishReject(failure); return; }
            if (code === 0 && result) { finishResolve(result); return; }
            const detail = stderrTail.trim() ? `; stderr=${stderrTail.trim()}` : "";
            finishReject(new Error(`conversation fetch worker exited ${result ? "after" : "before"} result (code=${code}, signal=${signal})${detail}`));
        });
        if (taskContext.isCancelled() || taskContext.isSettled()) {
            requestCancellation();
            return;
        }
        try { child.send({ type: "run", payload }, error => {
            if (error) { failure ??= error; forceStop(); }
        }); } catch (error) { failure ??= error instanceof Error ? error : new Error(String(error)); forceStop(); }
    });
}
