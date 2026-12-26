import fs from "node:fs";
import path from "node:path";
import { execFile, fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import { holdManagedWorkerActivity, noteManagedWorkerUnverifiedCleanup, registerIdleReaderRetirement } from "./managed-worker-activity.js";
import type { BackgroundTaskContext } from "./background-tasks.js";
import type { ProgressiveTaskPayload } from "./conversation-progressive-task-types.js";
import { progressiveWorkerProgress } from "./conversation-progressive-presentation.js";
import { AntigravityWindowBurst, antigravityBurstHasHeadroom, antigravityBurstWorkerMarker, isAntigravityBurstRequest } from "./antigravity-window-burst.js";

async function terminateProgressiveWorkerTree(child: ChildProcess): Promise<void> {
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

export interface ProgressiveWorkerRunOptions {
    target?: { file: string; execArgv?: string[] };
    cancelGraceMs?: number;
    deadlineAt?: number;
}

function startWorker(target: string, execArgv: string[], isolatedLeaf = false): ChildProcess {
    const env = isolatedLeaf ? { ...process.env, NODE_OPTIONS: "", NODE_DISABLE_COMPILE_CACHE: "1" } : process.env;
    const forkOptions: ForkOptions & { windowsHide: boolean } = {
        cwd: path.dirname(target), env, execArgv,
        detached: !isolatedLeaf && process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "ignore", isolatedLeaf ? "ignore" : "pipe", "ipc"],
    };
    return fork(target, isolatedLeaf ? [antigravityBurstWorkerMarker] : [], forkOptions);
}

let coldWorkers = 0;
let windowBurst: AntigravityWindowBurst | undefined;

export async function retireIdleProgressiveWorkers(): Promise<void> {
    await Promise.all(windowBurst?.retireIdle() ?? []);
}

registerIdleReaderRetirement(retireIdleProgressiveWorkers);

export async function runProgressiveWorker(payload: ProgressiveTaskPayload, context: BackgroundTaskContext, options: ProgressiveWorkerRunOptions = {}): Promise<string> {
    if (context.isCancelled() || context.isSettled()) throw new Error("Progressive task cancelled before start");
    if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) {
        throw new Error("Initial progressive range deadline exceeded; published ranges remain readable");
    }
    if (!options.target && (process.env.MEMORY_STORE_ANTIGRAVITY_WINDOW_BURST ?? "1") === "1"
        && !Object.keys(process.env).some(key => key.toUpperCase() === "NODE_OPTIONS" && process.env[key]?.trim())
        && isAntigravityBurstRequest(payload)) {
        const script = fileURLToPath(new URL("./antigravity-window-worker.js", import.meta.url));
        if (fs.existsSync(script)) {
            windowBurst ??= new AntigravityWindowBurst(() => startWorker(script, [], true),
                () => coldWorkers === 0 && antigravityBurstHasHeadroom());
            const result = windowBurst.tryRun(payload, context, options.deadlineAt);
            if (result) return result;
        }
    }
    windowBurst?.retireIdle();
    const javascript = fileURLToPath(new URL("./conversation-progressive-worker.js", import.meta.url));
    const target = options.target?.file || (fs.existsSync(javascript) ? javascript : fileURLToPath(new URL("./conversation-progressive-worker.ts", import.meta.url)));
    return new Promise((resolve, reject) => {
        const child = startWorker(target, options.target?.execArgv ?? (target.endsWith(".ts") ? ["--import", "tsx"] : []));
        coldWorkers++;
        const releaseWorker = holdManagedWorkerActivity("activeIsolatedWorkers");
        let cancelled = false;
        let deadlineExceeded = false;
        let result: string | undefined;
        let failure: Error | undefined;
        let stderr = "";
        let forceTimer: NodeJS.Timeout | undefined;
        let settled = false;
        let termination: Promise<void> | undefined;
        let cleanupFailure: Error | undefined;
        const finish = (error?: Error): void => {
            if (settled) return;
            settled = true;
            clearInterval(poll);
            if (forceTimer) clearTimeout(forceTimer);
            if (error) reject(error);
            else resolve(result!);
        };
        const forceStop = (): void => {
            termination ??= terminateProgressiveWorkerTree(child).catch(error => {
                cleanupFailure = new Error(`Progressive worker process-tree cleanup unconfirmed: ${String(error)}`);
                try { context.updateProgress({ stage: "cleanup_failed", detail: cleanupFailure.message }); } catch {}
            });
        };
        const fail = (error: Error): void => {
            if (settled) return;
            failure ??= error;
            forceStop();
        };
        const poll = setInterval(() => {
            if (cancelled) return;
            deadlineExceeded = result === undefined && failure === undefined
                && options.deadlineAt !== undefined && Date.now() >= options.deadlineAt;
            if (!deadlineExceeded && !context.isCancelled() && !context.isSettled()) return;
            if (deadlineExceeded) failure = new Error("Initial progressive range deadline exceeded; published ranges remain readable");
            cancelled = true;
            try { if (child.connected) child.send({ type: "cancel" }, error => { if (error) fail(error); }); }
            catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
            const configured = options.cancelGraceMs ?? 10_000;
            const graceMs = Number.isFinite(configured) && configured >= 0 ? configured : 10_000;
            forceTimer = setTimeout(forceStop, graceMs);
            forceTimer.unref();
        }, 100);
        poll.unref();
        child.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString("utf8")).slice(-8000); });
        child.on("message", message => {
            if (!message || typeof message !== "object") return;
            const event = message as { type?: string; stage?: string; detail?: string; current?: number; total?: number; unit?: string; result?: string; error?: string };
            if (event.type === "progress") context.updateProgress(progressiveWorkerProgress(event));
            if (event.type === "result") result = event.result;
            if (event.type === "error" && !deadlineExceeded) failure = new Error(event.error || "Progressive worker failed");
        });
        child.on("error", fail);
        child.on("close", async (code, signal) => {
            const stopped = cancelled || context.isCancelled() || context.isSettled();
            await termination;
            coldWorkers--;
            if (cleanupFailure) noteManagedWorkerUnverifiedCleanup("progressiveWorkerTreeUnverified");
            releaseWorker();
            if (cleanupFailure) finish(cleanupFailure);
            else if (deadlineExceeded) finish(failure);
            else if (stopped) {
                finish(new Error("Progressive task cancelled; published ranges remain readable"));
            } else if (failure) finish(failure);
            else if (code !== 0 || result === undefined) finish(new Error("Progressive worker exit " + code + "/" + signal + ": " + stderr));
            else finish();
        });
        try { child.send({ type: "run", payload }, error => { if (error) fail(error); }); }
        catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
    });
}

