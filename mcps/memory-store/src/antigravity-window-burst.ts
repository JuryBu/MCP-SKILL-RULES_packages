import { randomUUID } from "node:crypto";
import { freemem, homedir, tmpdir, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import type { ChildProcess } from "node:child_process";
import type { BackgroundTaskContext } from "./background-tasks.js";
import type { ProgressiveTaskPayload } from "./conversation-progressive-task-types.js";
import { progressiveWorkerProgress } from "./conversation-progressive-presentation.js";
import { holdManagedWorkerActivity, holdManagedWorkerUnverifiedCleanup } from "./managed-worker-activity.js";
import { afterIsolatedSourceExitAndStderrDrained, hasIsolatedSourceExited } from "./isolated-source-cleanup.js";

const idleMs = 400;
const maxWorkers = 2;
export const antigravityBurstMaxRuns = 4;
export const antigravityBurstWorkerMarker = "--memory-store-isolated-source";
const maxPeakRssKiB = 128 * 1024;
const sourceEnvironmentKeys = [
    "MEMORY_STORE_DATA_ROOT", "MEMORY_STORE_ANTIGRAVITY_ROOT", "MEMORY_STORE_ANTIGRAVITY_CLI_ROOT",
    "MEMORY_STORE_ANTIGRAVITY_PB_ACTIVE_ROOT", "MEMORY_STORE_ANTIGRAVITY_PB_IMPLICIT_ROOT",
] as const;

function sourceEnvironmentKey(): string {
    return JSON.stringify([homedir(), tmpdir(), ...sourceEnvironmentKeys.map(key => process.env[key])]);
}

export interface BurstWorkKey {
    taskId: string;
    attemptId: string;
    dispatchId: string;
}

interface BurstWork {
    key: BurstWorkKey;
    context: BackgroundTaskContext;
    deadlineAt?: number;
    resolve: (result: string) => void;
    reject: (error: Error) => void;
    result?: string;
    failure?: Error;
}

interface BurstSlot {
    child: ChildProcess;
    environmentKey: string;
    exited: Promise<void>;
    runs: number;
    work?: BurstWork;
    retiring: boolean;
    idleUntil: number;
    idleTimer?: NodeJS.Timeout;
    stopTimer?: NodeJS.Timeout;
    poll?: NodeJS.Timeout;
    cleanupFailure?: Error;
    releaseUnverifiedCleanup?: () => void;
}

interface BurstEvent {
    type?: string;
    key?: BurstWorkKey;
    stage?: string;
    detail?: string;
    current?: number;
    total?: number;
    unit?: string;
    result?: string;
    error?: string;
    peakRssKiB?: number;
}

export function isAntigravityBurstRequest(payload: ProgressiveTaskPayload): boolean {
    const { request } = payload;
    return (payload.phase === undefined || payload.phase === "initial") && request.dataChain === "antigravity"
        && request.direction === "latest" && request.initialRounds <= 25 && !request.buildFull
        && !request.fullFetchCache && !request.forceRawCacheRebuild;
}

export function antigravityBurstHasHeadroom(): boolean {
    return freemem() >= Math.max(768 * 1024 ** 2, Math.min(1536 * 1024 ** 2, totalmem() * 0.05));
}

export function isAntigravityBurstAttempt(taskId: string, attemptId: string): boolean {
    return typeof attemptId === "string" && attemptId.startsWith(taskId + "-")
        && /^[1-9]\d*$/u.test(attemptId.slice(taskId.length + 1));
}

function interruption(work: Pick<BurstWork, "context" | "deadlineAt">): Error | undefined {
    if (work.context.isCancelled() || work.context.isSettled()) {
        return new Error("Progressive task cancelled; published ranges remain readable");
    }
    if (work.deadlineAt !== undefined && Date.now() >= work.deadlineAt) {
        return new Error("Initial progressive range deadline exceeded; published ranges remain readable");
    }
}

export class AntigravityWindowBurst {
    private readonly slots = new Set<BurstSlot>();

    constructor(private readonly spawn: () => ChildProcess, private readonly canPark = antigravityBurstHasHeadroom) {}

    retireIdle(): Promise<void>[] {
        const exits: Promise<void>[] = [];
        for (const slot of this.slots) {
            if (slot.work) continue;
            this.retire(slot);
            exits.push(slot.exited);
        }
        return exits;
    }

    tryRun(payload: ProgressiveTaskPayload, context: BackgroundTaskContext, deadlineAt = payload.initialDeadlineAt): Promise<string> | undefined {
        if (!isAntigravityBurstRequest(payload) || !isAntigravityBurstAttempt(payload.taskId, context.taskId)) return;
        const stopped = interruption({ context, deadlineAt });
        if (stopped) return Promise.reject(stopped);
        if (!this.canPark()) {
            this.retireIdle();
            return;
        }
        const now = performance.now();
        const environmentKey = sourceEnvironmentKey();
        for (const slot of this.slots) {
            if (!slot.work && (!slot.child.connected || now >= slot.idleUntil || slot.environmentKey !== environmentKey)) this.retire(slot);
        }
        let slot = [...this.slots].find(candidate => !candidate.retiring && !candidate.work);
        if (!slot) {
            if (this.slots.size >= maxWorkers) return;
            slot = this.open(environmentKey);
        }
        const selected = slot;
        const key: BurstWorkKey = { taskId: payload.taskId, attemptId: context.taskId, dispatchId: randomUUID() };
        return new Promise<string>((resolve, reject) => {
            const work: BurstWork = { key, context, deadlineAt, resolve, reject };
            clearTimeout(selected.idleTimer);
            selected.work = work;
            selected.runs++;
            selected.poll = setInterval(() => {
                const reason = interruption(work);
                if (reason) this.retire(selected, reason);
            }, 50);
            selected.poll.unref();
            const sendFailed = (error: unknown): void => {
                if (selected.work === work) this.retire(selected, new Error("Antigravity window worker IPC send failed", { cause: error }));
            };
            try { selected.child.send({ type: "run", key, payload }, error => { if (error) sendFailed(error); }); }
            catch (error) { sendFailed(error); }
        });
    }

    private open(environmentKey: string): BurstSlot {
        const child = this.spawn();
        const release = holdManagedWorkerActivity("activeIsolatedWorkers");
        let markExited!: () => void;
        const exited = new Promise<void>(resolve => { markExited = resolve; });
        const slot: BurstSlot = { child, environmentKey, exited, runs: 0, idleUntil: 0, retiring: false };
        this.slots.add(slot);
        child.on("message", message => this.receive(slot, message));
        child.on("error", error => this.retire(slot, error));
        child.on("disconnect", () => {
            if (!slot.retiring) this.retire(slot, new Error("Antigravity window worker disconnected"));
        });
        const finish = (code: number | null, signal: NodeJS.Signals | null) => {
            if (!this.slots.delete(slot)) return;
            stopExitProbe();
            child.removeListener("close", finish);
            clearInterval(slot.poll);
            clearTimeout(slot.idleTimer);
            clearTimeout(slot.stopTimer);
            slot.releaseUnverifiedCleanup?.();
            release();
            markExited();
            const work = slot.work;
            slot.work = undefined;
            if (!work) return;
            const failure = slot.cleanupFailure ?? work.failure
                ?? interruption({ context: work.context, deadlineAt: work.result === undefined ? work.deadlineAt : undefined });
            if (failure) work.reject(failure);
            else if (code === 0 && work.result !== undefined) work.resolve(work.result);
            else work.reject(new Error("Antigravity window worker exited without a result: " + code + "/" + signal));
        };
        const stopExitProbe = afterIsolatedSourceExitAndStderrDrained(child, finish);
        child.once("close", finish);
        return slot;
    }

    private receive(slot: BurstSlot, message: unknown): void {
        const work = slot.work;
        if (!work || slot.retiring || !message || typeof message !== "object") return;
        const event = message as BurstEvent;
        const key = event.key;
        if (!key || key.taskId !== work.key.taskId || key.attemptId !== work.key.attemptId || key.dispatchId !== work.key.dispatchId) return;
        const stopped = interruption(work);
        if (stopped) { this.retire(slot, stopped); return; }
        if (event.type === "progress") {
            try { work.context.updateProgress(progressiveWorkerProgress(event)); }
            catch (error) { this.retire(slot, new Error("Antigravity window progress delivery failed", { cause: error })); }
        } else if (event.type === "error") {
            this.retire(slot, new Error(event.error || "Antigravity window worker failed"));
        } else if (event.type === "result" && typeof event.result === "string") {
            try {
                if (JSON.parse(event.result)?.taskId !== work.key.taskId) throw new Error("Wrong taskId in response body");
            } catch (error) {
                this.retire(slot, new Error("Invalid Antigravity window worker result", { cause: error }));
                return;
            }
            const peak = event.peakRssKiB;
            work.result = event.result;
            clearInterval(slot.poll);
            if (slot.runs >= antigravityBurstMaxRuns || typeof peak !== "number" || !Number.isFinite(peak) || peak <= 0 || peak > maxPeakRssKiB
                || !this.canPark() || slot.environmentKey !== sourceEnvironmentKey()) {
                this.retire(slot);
                return;
            }
            slot.work = undefined;
            slot.idleUntil = performance.now() + idleMs;
            slot.idleTimer = setTimeout(() => this.retire(slot), idleMs);
            slot.idleTimer.unref();
            work.resolve(event.result);
        } else {
            this.retire(slot, new Error("Invalid Antigravity window worker response"));
        }
    }

    private noteUnverifiedExit(slot: BurstSlot, cause?: unknown): void {
        if (!this.slots.has(slot) || slot.cleanupFailure) return;
        const failure = new Error("Antigravity window worker cleanup unconfirmed", { cause });
        slot.cleanupFailure = failure;
        slot.releaseUnverifiedCleanup = holdManagedWorkerUnverifiedCleanup("antigravityWindowWorkerExitUnverified");
        console.error("[memory-store] " + failure.message);
        try { slot.work?.context.updateProgress({ stage: "cleanup_failed", detail: failure.message }); } catch {}
    }

    private retire(slot: BurstSlot, failure?: Error): void {
        if (slot.retiring) return;
        slot.retiring = true;
        if (failure && slot.work) slot.work.failure = failure;
        clearInterval(slot.poll);
        clearTimeout(slot.idleTimer);
        slot.stopTimer = setTimeout(() => {
            if (hasIsolatedSourceExited(slot.child)) return;
            try {
                if (!slot.child.kill("SIGKILL")) {
                    this.noteUnverifiedExit(slot);
                    return;
                }
            } catch (error) {
                this.noteUnverifiedExit(slot, error);
                return;
            }
            slot.stopTimer = setTimeout(() => {
                if (!hasIsolatedSourceExited(slot.child)) this.noteUnverifiedExit(slot);
            }, 500);
            slot.stopTimer.unref();
        }, 1_500);
        slot.stopTimer.unref();
        if (slot.child.connected) {
            try { slot.child.disconnect(); } catch {}
        }
    }
}
