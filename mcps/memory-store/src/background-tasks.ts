import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileStamp } from "./file-stamp.js";
import { registerManagedWorkerProbe, trackManagedWorkerWork } from "./managed-worker-activity.js";
import {
    BACKGROUND_TASK_RESUME_VERSION,
    hasBackgroundTaskRecoveryHandler,
    loadBackgroundTaskRecoveryHandler,
    normalizeResumePayload,
    stableJsonHash,
    stableJsonStringify,
    type BackgroundTaskProgress,
    type RecordSchedulerTaskEnvelope,
    type RecoveryHandlerAction,
    type ResumePayloadValue,
} from "./background-recovery.js";
import {
    isBackgroundTaskSuspension,
    type BackgroundTaskSuspensionDetails,
} from "./background-task-suspension.js";
import { DATA_ROOT, writeJsonAtomic } from "./store.js";
import {
    listRecordSchedulerLedgerTaskIds,
    markRecordSchedulerAdmissionRepairRequired,
    refreshRecordSchedulerAdmissionReceiptSync,
    recordSchedulerLedgerPath,
    readRecordSchedulerLedgerStoreSync,
    verifyOrRecoverTaskAdmission,
    verifyRecordSchedulerAdmissionReceipt,
} from "./record-scheduler-store.js";
import {
    isTerminalTaskState,
    type RecordSchedulerAdmissionReceipt,
    type SchedulerAdmissionBackgroundProjection,
    type SchedulerAdmissionCapsule,
    type TaskState,
} from "./record-scheduler-contracts.js";
import { PROVIDER_CONTROL_PHYSICAL_MAX } from "./provider-control-contracts.js";

export {
    BACKGROUND_TASK_RESUME_VERSION,
    type BackgroundTaskProgress,
    clearBackgroundTaskRecoveryHandlersForTest,
    getBackgroundTaskRecoveryHandler,
    listBackgroundTaskRecoveryHandlers,
    normalizeResumePayload,
    registerBackgroundTaskRecoveryHandler,
    stableJsonHash,
    stableJsonStringify,
    type RecordSchedulerTaskEnvelope,
    unregisterBackgroundTaskRecoveryHandler,
} from "./background-recovery.js";
export {
    BackgroundTaskSuspension,
    createBackgroundTaskSuspension,
    isBackgroundTaskSuspension,
    suspendBackgroundTask,
    type BackgroundTaskSuspensionDetails,
} from "./background-task-suspension.js";

export type BackgroundTaskStatus = "running" | "suspended" | "done" | "error" | "cancelled";

export interface BackgroundTask {
    id: string;
    kind: string;
    status: BackgroundTaskStatus;
    startedAt: string;
    updatedAt: string;
    finishedAt?: string;
    deadlineAt?: string;
    wakeAt?: string;
    waitingReason?: string;
    suspensionRevision?: number;
    suspensionLedgerRevision?: number;
    maxRunMs?: number;
    timedOut?: boolean;
    progress?: BackgroundTaskProgress;
    result?: string;
    error?: string;
    resumePayload?: ResumePayloadValue;
    resumeVersion?: number;
    resumeHash?: string;
    schedulerAdmission?: RecordSchedulerTaskEnvelope;
    recovered?: boolean;
    recoveredFrom?: string;
    recoveredBy?: string;
    recoveredAt?: string;
    ownerPid?: number;
}

export interface BackgroundTaskContext {
    taskId: string;
    updateProgress: (progress: BackgroundTaskProgress) => void;
    isCancelled: () => boolean;
    /** 任务是否已结算（done/error/超时/cancelled 任一）。长任务在「写回前」自查，避免超时后仍幽灵写回。 */
    isSettled: () => boolean;
}

export interface BackgroundTaskOptions {
    taskId?: string;
    maxRunMs?: number;
    timeoutMessage?: string;
    resumePayload?: unknown;
    resumeVersion?: number;
    resumeHash?: string;
}

export interface BackgroundTaskDiagnosticIdentity {
    guardId: string;
    conversationId: string;
    stageId: string;
    childScopeId: string;
}

export interface BackgroundTaskCliDiagnosticReference {
    callId: string;
    manifestPath?: string;
    manifestSha256?: string;
    eventCoverage: "complete" | "partial";
    rejectedCommandCount: number;
    captureError?: string;
}

export interface BackgroundTaskDiagnostics extends BackgroundTaskDiagnosticIdentity {
    version: 1;
    taskId: string;
    linkedAt: string;
    updatedAt: string;
    references: BackgroundTaskCliDiagnosticReference[];
    omittedReferences: number;
}

export interface RecordSchedulerBackgroundTaskOptions extends Omit<BackgroundTaskOptions, "maxRunMs"> {
    admissionReceipt: RecordSchedulerAdmissionReceipt;
    projection?: unknown;
}

export class RecordSchedulerTerminalProjectionError extends Error {
    readonly code = "RECORD_SCHEDULER_TERMINAL_PROJECTION";

    constructor(
        readonly taskId: string,
        readonly state: TaskState,
        readonly ledgerRevision: number,
        readonly ledgerHash: string,
    ) {
        super(`Record scheduler taskId=${taskId} 已是终态 state=${state}，禁止创建或重启 mutable background projection`);
        this.name = "RecordSchedulerTerminalProjectionError";
    }
}

function readAuthoritativeTerminalRecordSchedulerLedger(taskId: string) {
    const stored = readRecordSchedulerLedgerStoreSync(taskId, { expectPublished: true });
    if (stored.kind !== "current" || !isTerminalTaskState(stored.ledger.task.state)) return null;
    return stored.ledger;
}

function assertRecordSchedulerProjectionCanStart(taskId: string): void {
    const stored = readRecordSchedulerLedgerStoreSync(taskId, { expectPublished: true });
    if (stored.kind !== "current") {
        throw new Error(`Record scheduler taskId=${taskId} 的权威 ledger 不可读取，禁止创建或重启 mutable background projection`);
    }
    const terminalLedger = stored.ledger;
    if (!isTerminalTaskState(terminalLedger.task.state)) return;
    throw new RecordSchedulerTerminalProjectionError(
        taskId,
        terminalLedger.task.state,
        terminalLedger.revision,
        terminalLedger.persistedHash,
    );
}

const tasks = new Map<string, BackgroundTask>();
const terminalTasks = new Set<string>();
const observedTaskFiles = new Map<string, string>();
const MAX_CACHED_TERMINAL_TASKS = 128;
let taskDirectoryListing: { stamp: string; ids: string[]; checkedAt: number } | undefined;
const DEFAULT_TTL_MS = Number(process.env.MEMORY_STORE_BACKGROUND_TASK_TTL || 30 * 60 * 1000);
const DEFAULT_MAX_RUN_MS = Number(process.env.MEMORY_STORE_BACKGROUND_TASK_MAX_RUN_MS || 15 * 60 * 1000);
const DEFAULT_BACKGROUND_CONCURRENCY = Number(
    process.env.MEMORY_STORE_BACKGROUND_TASK_CONCURRENCY
    || process.env.MEMORY_STORE_BACKGROUND_MAX_CONCURRENCY
    || 2,
);
const DEFAULT_RECORD_UPDATE_LANE_CONCURRENCY = Number(
    process.env.MEMORY_STORE_RECORD_UPDATE_BACKGROUND_CONCURRENCY
    || PROVIDER_CONTROL_PHYSICAL_MAX,
);
const DEFAULT_RECORD_BATCH_UPDATE_LANE_CONCURRENCY = Number(
    process.env.MEMORY_STORE_RECORD_BATCH_UPDATE_BACKGROUND_CONCURRENCY
    || PROVIDER_CONTROL_PHYSICAL_MAX,
);
const MAX_SUSPENSION_TIMER_DELAY_MS = 2_147_483_647;

type QueuedBackgroundRun = () => Promise<void>;
type BackgroundTaskLaneName = "default" | "recordUpdate" | "recordBatchUpdate";

interface BackgroundTaskQueueStats {
    active: number;
    pending: number;
}

interface BackgroundTaskQueueLaneStats {
    default: BackgroundTaskQueueStats;
    recordUpdate: BackgroundTaskQueueStats;
    recordBatchUpdate: BackgroundTaskQueueStats;
}

interface QueuedBackgroundTask {
    lane: BackgroundTaskLaneName;
    run: QueuedBackgroundRun;
    task?: BackgroundTask;
    deadlineTimer?: ReturnType<typeof setTimeout>;
}

interface BackgroundTaskExecution {
    task: BackgroundTask;
    enqueue: () => void;
}

interface BackgroundTaskSuspensionTimer {
    timer: ReturnType<typeof setTimeout>;
    suspensionRevision: number;
    ledgerRevision: number;
}

interface RecordSchedulerRecoveryWatch {
    ownerPid: number;
    timer?: ReturnType<typeof setTimeout>;
}

function normalizeConcurrencyLimit(value: number, fallback: number): number {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function normalizeRecordSchedulerLaneConcurrency(value: number): number {
    return Math.max(PROVIDER_CONTROL_PHYSICAL_MAX, normalizeConcurrencyLimit(value, PROVIDER_CONTROL_PHYSICAL_MAX));
}

class BackgroundTaskQueue {
    private active = 0;
    private activeFullPreparations = 0;
    private readonly pending: QueuedBackgroundTask[] = [];
    private readonly activeByLane = new Map<BackgroundTaskLaneName, number>();
    private readonly pendingByLane = new Map<BackgroundTaskLaneName, number>();

    constructor(private readonly limits: Record<BackgroundTaskLaneName, number>) {
        for (const lane of Object.keys(limits) as BackgroundTaskLaneName[]) {
            this.activeByLane.set(lane, 0);
            this.pendingByLane.set(lane, 0);
        }
    }

    get activeCount(): number {
        return this.active;
    }

    get pendingCount(): number {
        return this.pending.length;
    }

    get laneStats(): BackgroundTaskQueueLaneStats {
        return {
            default: {
                active: this.activeByLane.get("default") || 0,
                pending: this.pendingByLane.get("default") || 0,
            },
            recordUpdate: {
                active: this.activeByLane.get("recordUpdate") || 0,
                pending: this.pendingByLane.get("recordUpdate") || 0,
            },
            recordBatchUpdate: {
                active: this.activeByLane.get("recordBatchUpdate") || 0,
                pending: this.pendingByLane.get("recordBatchUpdate") || 0,
            },
        };
    }

    enqueue(lane: BackgroundTaskLaneName, run: QueuedBackgroundRun, task?: BackgroundTask): void {
        const entry: QueuedBackgroundTask = { lane, run, task };
        this.pending.push(entry);
        this.pendingByLane.set(lane, (this.pendingByLane.get(lane) || 0) + 1);
        const payload = task?.resumePayload as { phase?: string; initialDeadlineAt?: number } | undefined;
        const deadlineAt = task?.kind === "conversation-progressive" && payload?.phase !== "full"
            ? payload?.initialDeadlineAt : undefined;
        if (deadlineAt !== undefined && Number.isFinite(deadlineAt)) {
            const expire = (): void => {
                const remaining = deadlineAt - Date.now();
                if (remaining > 0) {
                    entry.deadlineTimer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
                    entry.deadlineTimer.unref();
                    return;
                }
                const index = this.pending.indexOf(entry);
                if (index < 0 || !task) return;
                try {
                    const current = getBackgroundTask(task.id);
                    if (current?.status === "running" && current.ownerPid === process.pid) {
                        const failed = settleTaskAsError(current, "Initial progressive range deadline exceeded while queued; published ranges remain readable", { timedOut: true });
                        Object.assign(task, failed);
                    }
                    this.pending.splice(index, 1);
                    this.pendingByLane.set(lane, Math.max(0, (this.pendingByLane.get(lane) || 0) - 1));
                    discardBackgroundTaskExecution(task.id, task);
                    this.drain();
                } catch (error) {
                    console.error("Progressive queue deadline could not be persisted:", error instanceof Error ? error.message : String(error));
                }
            };
            entry.deadlineTimer = setTimeout(expire, Math.min(Math.max(0, deadlineAt - Date.now()), 2_147_483_647));
            entry.deadlineTimer.unref();
        }
        this.drain();
    }

    resetForTest(): void {
        this.active = 0;
        this.activeFullPreparations = 0;
        for (const item of this.pending) if (item.deadlineTimer) clearTimeout(item.deadlineTimer);
        this.pending.length = 0;
        for (const lane of this.activeByLane.keys()) {
            this.activeByLane.set(lane, 0);
            this.pendingByLane.set(lane, 0);
        }
    }

    private drain(): void {
        while (this.pending.length > 0) {
            let nextIndex = this.pending.findIndex(item => this.isInitialPreparation(item) && this.canRun(item));
            if (nextIndex < 0) nextIndex = this.pending.findIndex(item => this.canRun(item));
            if (nextIndex < 0) return;
            const [next] = this.pending.splice(nextIndex, 1);
            if (next?.deadlineTimer) clearTimeout(next.deadlineTimer);
            const { lane, run } = next!;
            const fullPreparation = this.isFullPreparation(next!);
            this.active++;
            if (fullPreparation) this.activeFullPreparations++;
            this.pendingByLane.set(lane, Math.max(0, (this.pendingByLane.get(lane) || 0) - 1));
            this.activeByLane.set(lane, (this.activeByLane.get(lane) || 0) + 1);
            void run().catch(error => {
                console.error("后台任务队列执行失败：", error instanceof Error ? error.message : String(error));
            }).finally(() => {
                this.active = Math.max(0, this.active - 1);
                if (fullPreparation) this.activeFullPreparations = Math.max(0, this.activeFullPreparations - 1);
                this.activeByLane.set(lane, Math.max(0, (this.activeByLane.get(lane) || 0) - 1));
                this.drain();
            });
        }
    }

    private isFullPreparation(item: QueuedBackgroundTask): boolean {
        return item.task?.kind === "conversation-progressive"
            && (item.task.resumePayload as { phase?: string } | undefined)?.phase === "full";
    }

    private isInitialPreparation(item: QueuedBackgroundTask): boolean {
        return item.task?.kind === "conversation-progressive" && !this.isFullPreparation(item);
    }

    private canRun(item: QueuedBackgroundTask): boolean {
        const limit = normalizeConcurrencyLimit(this.limits[item.lane], 1);
        return (this.activeByLane.get(item.lane) || 0) < limit
            && (!this.isFullPreparation(item) || this.activeFullPreparations < 1);
    }
}

function getBackgroundTaskLane(kind: string): BackgroundTaskLaneName {
    if (kind === "record-update") return "recordUpdate";
    if (kind === "record-batch-update") return "recordBatchUpdate";
    return "default";
}

const backgroundQueue = new BackgroundTaskQueue(
    {
        default: normalizeConcurrencyLimit(DEFAULT_BACKGROUND_CONCURRENCY, 2),
        recordUpdate: normalizeRecordSchedulerLaneConcurrency(DEFAULT_RECORD_UPDATE_LANE_CONCURRENCY),
        recordBatchUpdate: normalizeRecordSchedulerLaneConcurrency(DEFAULT_RECORD_BATCH_UPDATE_LANE_CONCURRENCY),
    },
);
const backgroundTaskExecutions = new Map<string, BackgroundTaskExecution>();
const suspensionTimers = new Map<string, BackgroundTaskSuspensionTimer>();
const recordSchedulerRecoveryWatches = new Map<string, RecordSchedulerRecoveryWatch>();
let recordSchedulerRecoveryRescanTail: Promise<void> = Promise.resolve();

registerManagedWorkerProbe("background-queue", () => {
    const pendingTaskIds = new Set([...recordSchedulerRecoveryWatches.keys(), ...backgroundTaskExecutions.keys()]);
    let running = 0;
    let suspended = 0;
    let nextWakeAtMs: number | null = null;
    for (const task of tasks.values()) {
        if (task.status === "running") running++;
        else if (task.status === "suspended") {
            suspended++;
            const wakeAt = Date.parse(task.wakeAt ?? "");
            if (Number.isFinite(wakeAt)) nextWakeAtMs = Math.min(nextWakeAtMs ?? Infinity, wakeAt);
        } else continue;
        pendingTaskIds.add(task.id);
    }
    return {
        counts: {
            activeBackgroundTasks: Math.max(running, backgroundQueue.activeCount),
            suspendedTasks: Math.max(suspended, suspensionTimers.size),
            queuedBackgroundTasks: backgroundQueue.pendingCount,
            activeRecoveryWatches: recordSchedulerRecoveryWatches.size,
        },
        pendingTaskIds: [...pendingTaskIds],
        nextWakeAtMs,
    };
});

export function getBackgroundTaskQueueStatsForTest(): { active: number; pending: number } {
    return { active: backgroundQueue.activeCount, pending: backgroundQueue.pendingCount };
}

export function getBackgroundTaskQueueLaneStatsForTest(): BackgroundTaskQueueLaneStats {
    return backgroundQueue.laneStats;
}

export function resetBackgroundTaskQueueForTest(): void {
    backgroundQueue.resetForTest();
}

function clearSuspensionTimer(taskId: string): void {
    const timer = suspensionTimers.get(taskId);
    if (!timer) return;
    clearTimeout(timer.timer);
    suspensionTimers.delete(taskId);
}

function discardBackgroundTaskExecution(taskId: string, task?: BackgroundTask): void {
    const execution = backgroundTaskExecutions.get(taskId);
    if (task && execution?.task !== task) return;
    backgroundTaskExecutions.delete(taskId);
    clearSuspensionTimer(taskId);
}

function scheduleSuspensionTimer(task: BackgroundTask): void {
    const suspensionRevision = task.suspensionRevision;
    const ledgerRevision = task.suspensionLedgerRevision;
    if (
        task.status !== "suspended"
        || typeof suspensionRevision !== "number"
        || !Number.isSafeInteger(suspensionRevision)
        || suspensionRevision <= 0
        || typeof ledgerRevision !== "number"
        || !Number.isSafeInteger(ledgerRevision)
        || ledgerRevision < 0
    ) return;
    const wakeAtMs = Date.parse(task.wakeAt || "");
    if (!Number.isFinite(wakeAtMs)) return;

    clearSuspensionTimer(task.id);
    const timer = setTimeout(() => {
        suspensionTimers.delete(task.id);
        const current = tasks.get(task.id) || readPersistedTask(task.id);
        if (
            !current
            || current.status !== "suspended"
            || current.suspensionRevision !== suspensionRevision
            || current.suspensionLedgerRevision !== ledgerRevision
        ) return;
        const currentWakeAtMs = Date.parse(current.wakeAt || "");
        if (Number.isFinite(currentWakeAtMs) && currentWakeAtMs > Date.now()) {
            scheduleSuspensionTimer(current);
            return;
        }
        void wakeBackgroundTask(task.id, { suspensionRevision, ledgerRevision });
    }, Math.min(Math.max(0, wakeAtMs - Date.now()), MAX_SUSPENSION_TIMER_DELAY_MS));
    if (typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
    }
    suspensionTimers.set(task.id, { timer, suspensionRevision, ledgerRevision });
}

function suspendBackgroundTaskExecution(task: BackgroundTask, signal: BackgroundTaskSuspensionDetails): void {
    if (signal.taskId !== task.id) {
        throw new Error(`后台任务挂起信号 taskId=${signal.taskId} 与当前任务 ${task.id} 不一致`);
    }
    const previousTask = { ...task };
    const updatedAt = nowIso();
    const priorRevision = Number.isSafeInteger(task.suspensionRevision) && task.suspensionRevision! >= 0
        ? task.suspensionRevision!
        : 0;
    task.status = "suspended";
    task.wakeAt = signal.wakeAt;
    task.waitingReason = signal.waitingReason;
    task.suspensionRevision = priorRevision + 1;
    task.suspensionLedgerRevision = signal.ledgerRevision;
    task.deadlineAt = undefined;
    task.timedOut = undefined;
    task.result = undefined;
    task.error = undefined;
    task.finishedAt = undefined;
    task.updatedAt = updatedAt;
    task.progress = {
        ...(task.progress || {}),
        stage: "suspended",
        detail: signal.waitingReason,
        updatedAt,
        stageStartedAt: updatedAt,
    };
    try {
        persistTask(task, "suspend");
    } catch (error) {
        Object.assign(task, previousTask);
        throw error;
    }
    scheduleSuspensionTimer(task);
}

// ============= 文件持久化（跨进程可见） =============
// 内存 Map 仍是「本进程活任务」的真相源；这里叠一层文件态，让同机同 DATA_ROOT
// 的另一个进程也能查到任务状态（A 源拿 taskId、B 源查得到；进程重启后历史可见）。
// 边界：仅解决「同机、同 DATA_ROOT、不同进程」可见；活任务会在进度、取消检查和 settle 前
// 同步文件终态，因此同 DATA_ROOT 的另一进程可查询并取消任务。

const TASKS_DIR = path.join(DATA_ROOT, "tasks");
const DEFAULT_CLEAN_OLD_TASK_DAYS = Number(process.env.MEMORY_STORE_BACKGROUND_TASK_CLEANUP_DAYS || 15);
const MAX_TASK_FILE_BYTES = Number(process.env.MEMORY_STORE_BACKGROUND_TASK_FILE_MAX_BYTES || 2 * 1024 * 1024);
const RECOVERY_ORPHAN_GRACE_MS = Number(process.env.MEMORY_STORE_BACKGROUND_RECOVERY_ORPHAN_GRACE_MS || 30_000);
const RECOVERY_CLAIM_TTL_MS = Number(process.env.MEMORY_STORE_BACKGROUND_RECOVERY_CLAIM_TTL_MS || 10 * 60 * 1000);
const configuredRecordSchedulerRecoveryWatchPollMs = Number(process.env.MEMORY_STORE_RECORD_SCHEDULER_RECOVERY_WATCH_POLL_MS || 250);
const RECORD_SCHEDULER_RECOVERY_WATCH_POLL_MS = Number.isFinite(configuredRecordSchedulerRecoveryWatchPollMs)
    ? Math.max(25, configuredRecordSchedulerRecoveryWatchPollMs)
    : 250;
// 进度落盘节流间隔：高频 updateProgress 不必每次写盘，~1s 落一次即可。
const PERSIST_THROTTLE_MS = Number(process.env.MEMORY_STORE_BACKGROUND_TASK_PERSIST_THROTTLE_MS || 1000);
// 孤儿陈旧判定的额外宽限倍数：文件态 running 但 updatedAt 距今超过 maxRunMs × 此倍数，
// 视为「进程已退出/超时、状态陈旧」，转 error。倍数 >1 留足余量，避免误杀慢任务。
const STALE_FACTOR = Number(process.env.MEMORY_STORE_BACKGROUND_TASK_STALE_FACTOR || 1.5);
// 即便 maxRunMs=0（不限时）或异常，也至少给一个保守的兜底陈旧阈值。
const STALE_FLOOR_MS = Number(process.env.MEMORY_STORE_BACKGROUND_TASK_STALE_FLOOR_MS || 60 * 60 * 1000);
const TERMINAL_TASK_STATUSES = new Set<BackgroundTaskStatus>(["done", "error", "cancelled"]);
const BACKGROUND_TASK_STATUSES = new Set<BackgroundTaskStatus>(["running", "suspended", "done", "error", "cancelled"]);
const BACKGROUND_TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u;
const RECORD_SCHEDULER_TASK_KINDS = new Set(["record-update", "record-batch-update"]);
const MAX_RECORD_SCHEDULER_ENVELOPE_BYTES = Number(
    process.env.MEMORY_STORE_RECORD_SCHEDULER_ENVELOPE_MAX_BYTES || 16 * 1024,
);

export interface BackgroundTaskRecoveryResult {
    outcome: "loaded" | "resumed" | "restarted" | "error" | "claimed" | "ignored";
    taskId: string;
    kind: string;
    task: BackgroundTask | null;
    recoveredTaskId?: string;
    reason?: string;
}

export interface BackgroundTaskRecoveryEligibility {
    recoverable: boolean;
    reason?: string;
}

export interface WakeBackgroundTaskOptions {
    suspensionRevision: number;
    ledgerRevision: number;
}

export interface WakeBackgroundTaskResult {
    outcome: "woken" | "ignored" | "claimed" | "missing";
    task: BackgroundTask | null;
    reason?: string;
}

export interface ScanOrphanedTasksSummary {
    scanned: number;
    loaded: number;
    resumed: number;
    restarted: number;
    errored: number;
    claimed: number;
    ignored: number;
    results: BackgroundTaskRecoveryResult[];
}

export interface RecordSchedulerStartupRecoveryResult {
    outcome: "loaded" | "rebuilt" | "terminal" | "claimed" | "unadmitted" | "repair_required" | "unknown_outcome";
    taskId: string;
    kind: "record-update" | "record-batch-update" | "unknown";
    task: BackgroundTask | null;
    reason?: string;
    quarantinedPath?: string;
}

export interface ScanRecordSchedulerTasksSummary {
    scanned: number;
    loaded: number;
    rebuilt: number;
    terminal: number;
    claimed: number;
    unadmitted: number;
    repairRequired: number;
    unknownOutcome: number;
    results: RecordSchedulerStartupRecoveryResult[];
}

export interface BackgroundTaskStartupRecoverySummary {
    generic: ScanOrphanedTasksSummary;
    recordScheduler: ScanRecordSchedulerTasksSummary;
    cleanup?: CleanOldTasksSummary;
}

export interface CleanOldTasksSummary {
    deletedTaskIds: string[];
    preservedTaskIds: string[];
    keptRunningTaskIds: string[];
    invalidTaskFiles: string[];
    deletedDanglingPreserveFiles: string[];
    deletedDanglingClaimFiles: string[];
    deletedDanglingRecoveryFiles: string[];
}

// 记录每个任务上次落盘时间戳，用于进度节流（settle 时无视此节流强制落盘）。
const lastPersistMs = new Map<string, number>();

function taskFilePath(taskId: string): string {
    return path.join(TASKS_DIR, `${taskId}.json`);
}

export function isValidBackgroundTaskId(taskId: string): boolean {
    return BACKGROUND_TASK_ID_PATTERN.test(taskId);
}

function backgroundTaskDiagnosticsPath(taskId: string): string {
    return path.join(DATA_ROOT, "task-diagnostics", `${taskId}.json`);
}

function diagnosticIdentityMatches(task: BackgroundTask, identity: BackgroundTaskDiagnosticIdentity): boolean {
    const payload = task.resumePayload;
    if (task.kind !== "stage-guard-check" || !payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    return payload.conversationId === identity.conversationId && payload.stageId === identity.stageId
        && (payload.version === 2 ? payload.guardId === identity.guardId && payload.childScopeId === identity.childScopeId
            : payload.version === 1 && identity.childScopeId === "main");
}

function validDiagnosticIdentity(identity: BackgroundTaskDiagnosticIdentity): boolean {
    return [identity.guardId, identity.conversationId, identity.stageId, identity.childScopeId].every(value => typeof value === "string" && value.length <= 512 && !value.includes("\0"))
        && Boolean(identity.guardId && identity.conversationId && identity.childScopeId);
}

function normalizeTaskDiagnosticReference(reference: BackgroundTaskCliDiagnosticReference): BackgroundTaskCliDiagnosticReference | null {
    if (!reference || typeof reference.callId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(reference.callId)) return null;
    if (!["complete", "partial"].includes(reference.eventCoverage) || !Number.isSafeInteger(reference.rejectedCommandCount) || reference.rejectedCommandCount < 0) return null;
    if (reference.manifestSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(reference.manifestSha256)) return null;
    if (reference.manifestPath !== undefined) {
        if (typeof reference.manifestPath !== "string" || reference.manifestPath.length > 4096) return null;
        const expected = path.join(DATA_ROOT, "model-bridge-diagnostics", "codex", reference.callId, "manifest.json");
        if (path.resolve(reference.manifestPath) !== path.resolve(expected)) return null;
    }
    return {
        callId: reference.callId,
        ...(reference.manifestPath ? { manifestPath: reference.manifestPath } : {}),
        ...(reference.manifestSha256 ? { manifestSha256: reference.manifestSha256 } : {}),
        eventCoverage: reference.eventCoverage,
        rejectedCommandCount: reference.rejectedCommandCount,
        ...(typeof reference.captureError === "string" ? { captureError: reference.captureError.slice(0, 512) } : {}),
    };
}

export function readBackgroundTaskDiagnostics(taskId: string): BackgroundTaskDiagnostics | null {
    if (!isValidBackgroundTaskId(taskId)) return null;
    try {
        const file = backgroundTaskDiagnosticsPath(taskId);
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > 64 * 1024) return null;
        const record = JSON.parse(fs.readFileSync(file, "utf8")) as BackgroundTaskDiagnostics;
        const task = getBackgroundTask(taskId);
        if (!task || record.version !== 1 || record.taskId !== taskId || !validDiagnosticIdentity(record) || !diagnosticIdentityMatches(task, record)) return null;
        if (![record.linkedAt, record.updatedAt].every(value => typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value)))) return null;
        if (!Array.isArray(record.references) || record.references.length > 8 || !Number.isSafeInteger(record.omittedReferences) || record.omittedReferences < 0) return null;
        const references = record.references.map(reference => normalizeTaskDiagnosticReference(reference));
        if (references.some(reference => !reference)) return null;
        return { version: 1, taskId, guardId: record.guardId, conversationId: record.conversationId, stageId: record.stageId,
            childScopeId: record.childScopeId, linkedAt: record.linkedAt, updatedAt: record.updatedAt,
            references: references as BackgroundTaskCliDiagnosticReference[], omittedReferences: record.omittedReferences };
    } catch {
        return null;
    }
}

function writeBackgroundTaskDiagnostics(record: BackgroundTaskDiagnostics): boolean {
    try {
        if (Buffer.byteLength(JSON.stringify(record), "utf8") > 64 * 1024) return false;
        fs.mkdirSync(path.dirname(backgroundTaskDiagnosticsPath(record.taskId)), { recursive: true });
        writeJsonAtomic(backgroundTaskDiagnosticsPath(record.taskId), record);
        return true;
    } catch {
        return false;
    }
}

export function bindBackgroundTaskDiagnostics(taskId: string, identity: BackgroundTaskDiagnosticIdentity): boolean {
    if (!isValidBackgroundTaskId(taskId) || !validDiagnosticIdentity(identity)) return false;
    const task = getBackgroundTask(taskId);
    if (!task || task.status !== "running" || !diagnosticIdentityMatches(task, identity)) return false;
    const existing = readBackgroundTaskDiagnostics(taskId);
    if (existing) return existing.guardId === identity.guardId;
    if (fs.existsSync(backgroundTaskDiagnosticsPath(taskId))) return false;
    const now = nowIso();
    return writeBackgroundTaskDiagnostics({ version: 1, taskId, guardId: identity.guardId, conversationId: identity.conversationId,
        stageId: identity.stageId, childScopeId: identity.childScopeId, linkedAt: now, updatedAt: now, references: [], omittedReferences: 0 });
}

export function appendBackgroundTaskDiagnostic(taskId: string, guardId: string, diagnostic: BackgroundTaskCliDiagnosticReference): boolean {
    const record = readBackgroundTaskDiagnostics(taskId);
    if (!record || record.guardId !== guardId) return false;
    const reference = normalizeTaskDiagnosticReference(diagnostic);
    if (!reference) return false;
    if (reference.manifestPath) {
        try {
            const stat = fs.statSync(reference.manifestPath);
            if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return false;
            const manifestText = fs.readFileSync(reference.manifestPath, "utf8");
            if (reference.manifestSha256 && createHash("sha256").update(manifestText, "utf8").digest("hex") !== reference.manifestSha256) return false;
            const manifest = JSON.parse(manifestText);
            if (manifest.callId !== reference.callId || manifest.metadata?.context?.backgroundTaskId !== taskId || manifest.metadata?.context?.guardId !== guardId) return false;
        } catch {
            return false;
        }
    }
    if (record.references.some(existing => existing.callId === reference.callId)) return true;
    if (record.references.length >= 8) record.omittedReferences += 1;
    else record.references.push(reference);
    record.updatedAt = nowIso();
    return writeBackgroundTaskDiagnostics(record);
}

function taskPreservePath(taskId: string): string {
    return path.join(TASKS_DIR, `${taskId}.preserve`);
}

function taskClaimPath(taskId: string): string {
    return path.join(TASKS_DIR, `${taskId}.claim`);
}

function forgetTaskFromMemory(taskId: string): void {
    tasks.delete(taskId);
    lastPersistMs.delete(taskId);
    terminalTasks.delete(taskId);
    observedTaskFiles.delete(taskId);
}

function rememberPersistedTerminalTask(task: BackgroundTask): void {
    if (tasks.get(task.id) !== task) return;
    terminalTasks.delete(task.id);
    if (!TERMINAL_TASK_STATUSES.has(task.status)) return;
    terminalTasks.add(task.id);
    while (terminalTasks.size > MAX_CACHED_TERMINAL_TASKS) {
        const oldestId = terminalTasks.values().next().value;
        if (oldestId === undefined) break;
        forgetTaskFromMemory(oldestId);
    }
}

function taskFileStamp(taskId: string): string | undefined {
    try {
        return fileStamp(fs.statSync(taskFilePath(taskId), { bigint: true }));
    } catch {
        return undefined;
    }
}

function loadTaskIntoMemory(task: BackgroundTask, persisted = true): BackgroundTask {
    observedTaskFiles.delete(task.id);
    tasks.set(task.id, task);
    const updatedMs = new Date(task.updatedAt).getTime();
    if (Number.isFinite(updatedMs)) lastPersistMs.set(task.id, updatedMs);
    if (persisted) rememberPersistedTerminalTask(task);
    return task;
}

function prepareResumeMetadata(options: BackgroundTaskOptions): Pick<BackgroundTask, "resumePayload" | "resumeVersion" | "resumeHash"> {
    const hasPayload = options.resumePayload !== undefined;
    const hasVersion = options.resumeVersion !== undefined;
    const hasHash = options.resumeHash !== undefined;
    if (!hasPayload && !hasVersion && !hasHash) return {};
    if (!hasPayload) {
        throw new Error("resumeVersion/resumeHash 需要与 resumePayload 一起提供");
    }
    const resumePayload = normalizeResumePayload(options.resumePayload);
    const resumeVersion = options.resumeVersion ?? BACKGROUND_TASK_RESUME_VERSION;
    if (!Number.isInteger(resumeVersion) || resumeVersion <= 0) {
        throw new Error("resumeVersion 必须是正整数");
    }
    const computedHash = stableJsonHash(resumePayload);
    if (options.resumeHash && options.resumeHash !== computedHash) {
        throw new Error("resumeHash 与 resumePayload 的稳定 JSON hash 不一致");
    }
    return {
        resumePayload,
        resumeVersion,
        resumeHash: computedHash,
    };
}

type BackgroundTaskPersistencePhase = "admission" | "admission-before-write" | "admission-after-write" | "dispatch" | "progress" | "suspend" | "wake" | "settle" | "cancel" | "recovery" | "test";
type BackgroundTaskPersistFaultInjector = (task: BackgroundTask, phase: BackgroundTaskPersistencePhase) => void;

export class BackgroundTaskPersistenceError extends Error {
    constructor(readonly taskId: string, readonly phase: BackgroundTaskPersistencePhase, cause: unknown) {
        super(`后台任务 ${taskId} 在 ${phase} 持久化失败：${cause instanceof Error ? cause.message : String(cause)}`);
        this.name = "BackgroundTaskPersistenceError";
    }
}

let persistFaultInjector: BackgroundTaskPersistFaultInjector | undefined;

export function isRecordSchedulerTask(task: Pick<BackgroundTask, "kind" | "schedulerAdmission">): boolean {
    return RECORD_SCHEDULER_TASK_KINDS.has(task.kind)
        && task.schedulerAdmission !== undefined;
}

function getRecordTaskGenericRecoveryBlockReason(task: Pick<BackgroundTask, "id" | "kind" | "schedulerAdmission">): string | undefined {
    if (!RECORD_SCHEDULER_TASK_KINDS.has(task.kind)) return undefined;
    if (task.schedulerAdmission !== undefined) {
        return "Record scheduler 任务由 ledger owner lease 恢复";
    }
    return `历史 Record 任务 taskId=${task.id} 缺少 schedulerAdmission，拒绝通过 generic handler 自动恢复；原 resumePayload 已保留，需迁移到 scheduler admission 或人工 RepairRequired 处理`;
}

function normalizeRecordSchedulerEnvelope(envelope: RecordSchedulerTaskEnvelope): RecordSchedulerTaskEnvelope {
    if (!envelope || typeof envelope !== "object") {
        throw new Error("Record scheduler envelope 必须是对象");
    }
    if (!envelope.admission || typeof envelope.admission !== "object") {
        throw new Error("Record scheduler envelope 缺少 admission receipt");
    }
    const projection = envelope.projection === undefined
        ? undefined
        : normalizeResumePayload(envelope.projection);
    const normalized: RecordSchedulerTaskEnvelope = {
        admission: structuredClone(envelope.admission),
        ...(projection === undefined ? {} : { projection }),
    };
    const bytes = Buffer.byteLength(stableJsonStringify(normalized), "utf8");
    if (!Number.isFinite(MAX_RECORD_SCHEDULER_ENVELOPE_BYTES) || MAX_RECORD_SCHEDULER_ENVELOPE_BYTES <= 0) {
        throw new Error("MEMORY_STORE_RECORD_SCHEDULER_ENVELOPE_MAX_BYTES 必须是正数");
    }
    if (bytes > MAX_RECORD_SCHEDULER_ENVELOPE_BYTES) {
        throw new Error(`Record scheduler envelope 大小 ${bytes} bytes 超过 ${MAX_RECORD_SCHEDULER_ENVELOPE_BYTES}`);
    }
    return normalized;
}

/** 将任务最新态写入 envelope。通用任务维持 best-effort，scheduler 边界必须同步确认。 */
function persistTask(
    task: BackgroundTask,
    phase: BackgroundTaskPersistencePhase = "progress",
    strict = isRecordSchedulerTask(task),
): boolean {
    try {
        persistFaultInjector?.(task, phase);
        if (phase === "admission") persistFaultInjector?.(task, "admission-before-write");
        fs.mkdirSync(TASKS_DIR, { recursive: true });
        writeJsonAtomic(taskFilePath(task.id), task);
        if (taskDirectoryListing && !taskDirectoryListing.ids.includes(task.id)) taskDirectoryListing = undefined;
        observedTaskFiles.delete(task.id);
        if (phase === "admission") persistFaultInjector?.(task, "admission-after-write");
        lastPersistMs.set(task.id, Date.now());
        rememberPersistedTerminalTask(task);
        return true;
    } catch (error) {
        if (strict) throw new BackgroundTaskPersistenceError(task.id, phase, error);
        return false;
    }
}

/** 进度落盘：按 PERSIST_THROTTLE_MS 节流，避免高频 updateProgress 打爆磁盘。 */
function persistTaskThrottled(task: BackgroundTask): void {
    const last = lastPersistMs.get(task.id) || 0;
    if (Date.now() - last < PERSIST_THROTTLE_MS) return;
    persistTask(task, "progress");
}

function readPersistedTaskUnchecked(taskId: string): BackgroundTask | null {
    try {
        const stats = fs.statSync(taskFilePath(taskId));
        if (!stats.isFile() || stats.size > MAX_TASK_FILE_BYTES) return null;
        const raw = fs.readFileSync(taskFilePath(taskId), "utf-8");
        const parsed = JSON.parse(raw) as BackgroundTask;
        if (
            parsed
            && parsed.id === taskId
            && typeof parsed.kind === "string"
            && BACKGROUND_TASK_STATUSES.has(parsed.status)
            && typeof parsed.startedAt === "string"
            && typeof parsed.updatedAt === "string"
        ) {
            return parsed;
        }
        return null;
    } catch {
        return null;
    }
}

export function getRecordSchedulerProjectionHint(taskId: string): Pick<BackgroundTask, "id" | "kind"> | null {
    if (!isValidBackgroundTaskId(taskId)) return null;
    const candidate = tasks.get(taskId) || readPersistedTaskUnchecked(taskId);
    if (!candidate || !isRecordSchedulerTask(candidate)) return null;
    return { id: candidate.id, kind: candidate.kind };
}

/** 从文件读取任务态（跨进程兜底）。scheduler envelope 还必须重读真实 ledger/capsule。 */
function readPersistedTask(taskId: string): BackgroundTask | null {
    const parsed = readPersistedTaskUnchecked(taskId);
    if (!parsed) return null;
    if (parsed.schedulerAdmission === undefined) {
        if (RECORD_SCHEDULER_TASK_KINDS.has(parsed.kind) && fs.existsSync(recordSchedulerLedgerPath(taskId))) return null;
        return parsed;
    }
    if (!RECORD_SCHEDULER_TASK_KINDS.has(parsed.kind)) return null;
    try {
        const kind = parsed.kind as "record-update" | "record-batch-update";
        const envelope = normalizeRecordSchedulerEnvelope(parsed.schedulerAdmission);
        const admission = refreshRecordSchedulerAdmissionReceiptSync(envelope.admission, kind);
        return {
            ...parsed,
            schedulerAdmission: {
                admission,
                ...(envelope.projection === undefined ? {} : { projection: envelope.projection }),
            },
        };
    } catch {
        return null;
    }
}

/**
 * 若另一进程已把同 taskId 写成 settled/cancelled，这里把本进程内存态同步到最新终态。
 * 只接收终态或已持久挂起，避免用文件态 running 覆盖本进程更鲜活的内存进度。
 */
function syncTaskFromPersistedState(task: BackgroundTask): boolean {
    const stamp = RECORD_SCHEDULER_TASK_KINDS.has(task.kind) ? undefined : taskFileStamp(task.id);
    if (stamp && observedTaskFiles.get(task.id) === stamp) return false;
    const persisted = readPersistedTask(task.id);
    if (persisted && stamp && taskFileStamp(task.id) === stamp && tasks.get(task.id) === task) {
        observedTaskFiles.set(task.id, stamp);
    } else {
        observedTaskFiles.delete(task.id);
    }
    if (!persisted || (!TERMINAL_TASK_STATUSES.has(persisted.status) && persisted.status !== "suspended")) return false;
    if (
        task.status === persisted.status
        && task.updatedAt === persisted.updatedAt
        && task.finishedAt === persisted.finishedAt
        && task.result === persisted.result
        && task.error === persisted.error
        && task.suspensionRevision === persisted.suspensionRevision
        && task.suspensionLedgerRevision === persisted.suspensionLedgerRevision
    ) {
        return false;
    }
    task.status = persisted.status;
    task.updatedAt = persisted.updatedAt || task.updatedAt;
    task.finishedAt = persisted.finishedAt ?? task.finishedAt;
    task.deadlineAt = persisted.deadlineAt ?? task.deadlineAt;
    task.maxRunMs = persisted.maxRunMs ?? task.maxRunMs;
    task.timedOut = persisted.timedOut;
    task.progress = persisted.progress ?? task.progress;
    task.result = persisted.result;
    task.error = persisted.error;
    task.wakeAt = persisted.wakeAt;
    task.waitingReason = persisted.waitingReason;
    task.suspensionRevision = persisted.suspensionRevision;
    task.suspensionLedgerRevision = persisted.suspensionLedgerRevision;
    if (task.status === "suspended") scheduleSuspensionTimer(task);
    rememberPersistedTerminalTask(task);
    return true;
}

/**
 * 孤儿陈旧判定：文件态 status=running 的任务在本进程没有对应定时器/协程，
 * 若它由一个已退出/崩溃的进程留下，会永远卡在 running 永不 settle。
 * 这里在「读到文件态 running」时，若 updatedAt 距今超过 STALE_MS（该 kind 的 maxRunMs × 余量），
 * 就把它当 error 返回，避免「查不到」恶化成「永远卡 running」。
 * 注意：内存优先已保证「本进程仍在跑的活任务」走内存态，不会被这里误杀。
 */
function reconcileStaleTask(task: BackgroundTask): BackgroundTask {
    if (task.status !== "running") return task;
    if (isRecordSchedulerTask(task)) return task;
    const baseMaxRun = task.maxRunMs && task.maxRunMs > 0 ? task.maxRunMs : getBackgroundTaskMaxRunMs(task.kind);
    const staleMs = Math.max(baseMaxRun * STALE_FACTOR, STALE_FLOOR_MS);
    const updatedMs = new Date(task.updatedAt).getTime();
    if (!Number.isFinite(updatedMs)) return task;
    if (Date.now() - updatedMs <= staleMs) return task;
    return {
        ...task,
        status: "error",
        timedOut: true,
        error: task.error || "任务进程已退出或超时，状态陈旧（孤儿任务）",
        finishedAt: task.finishedAt || nowIso(),
    };
}

function validateRecoverableTask(task: BackgroundTask): { ok: true } | { ok: false; reason: string } {
    if (task.resumePayload === undefined || task.resumeVersion === undefined || task.resumeHash === undefined) {
        return { ok: false, reason: "缺少 resumePayload/resumeVersion/resumeHash，不能安全恢复" };
    }
    if (task.resumeVersion !== BACKGROUND_TASK_RESUME_VERSION) {
        return { ok: false, reason: `resumeVersion=${task.resumeVersion} 不受当前实现支持` };
    }
    try {
        const normalized = normalizeResumePayload(task.resumePayload);
        const computedHash = stableJsonHash(normalized);
        if (computedHash !== task.resumeHash) {
            return { ok: false, reason: "resumeHash 校验失败" };
        }
    } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    return { ok: true };
}

function tryClaimRecovery(taskId: string): (() => void) | null {
    const claimPath = taskClaimPath(taskId);
    const tryCreate = (): (() => void) | null => {
        let fd: number | undefined;
        try {
            fs.mkdirSync(TASKS_DIR, { recursive: true });
            fd = fs.openSync(claimPath, "wx");
            fs.writeFileSync(fd, JSON.stringify({ taskId, pid: process.pid, claimedAt: nowIso() }, null, 2), "utf8");
            fs.closeSync(fd);
            fd = undefined;
            return () => {
                try {
                    fs.rmSync(claimPath, { force: true });
                } catch {
                    // ignore
                }
            };
        } catch {
            if (fd !== undefined) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // ignore
                }
            }
            return null;
        }
    };
    const created = tryCreate();
    if (created) return created;
    try {
        const claim = JSON.parse(fs.readFileSync(claimPath, "utf8")) as { pid?: number; claimedAt?: string };
        const claimedAtMs = Date.parse(claim.claimedAt || "");
        const expired = !Number.isFinite(claimedAtMs) || Date.now() - claimedAtMs > RECOVERY_CLAIM_TTL_MS;
        const ownerDead = typeof claim.pid === "number" && claim.pid > 0 ? !isProcessAlive(claim.pid) : true;
        if (!expired && !ownerDead) return null;
        fs.rmSync(claimPath, { force: true });
        return tryCreate();
    } catch {
        return null;
    }
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === "EPERM";
    }
}

function hasLiveRecordSchedulerOwnerLease(
    ledger: { schedulerOwner?: { expiresAt?: string } },
    nowMs = Date.now(),
): boolean {
    const expiresAtMs = Date.parse(ledger.schedulerOwner?.expiresAt || "");
    return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

function clearRecordSchedulerRecoveryWatch(taskId: string): void {
    const watch = recordSchedulerRecoveryWatches.get(taskId);
    if (!watch) return;
    if (watch.timer) clearTimeout(watch.timer);
    recordSchedulerRecoveryWatches.delete(taskId);
}

function evictForeignRecordSchedulerProjection(taskId: string, ownerPid: number): void {
    const inMemory = tasks.get(taskId);
    if (!inMemory || inMemory.ownerPid !== ownerPid || backgroundTaskExecutions.has(taskId)) return;
    forgetTaskFromMemory(taskId);
}

function enqueueRecordSchedulerRecoveryRescan(taskId: string, ownerPid: number): void {
    const operation = trackManagedWorkerWork("activeRecoveryWatches", () => recordSchedulerRecoveryRescanTail.then(async () => {
        evictForeignRecordSchedulerProjection(taskId, ownerPid);
        await scanRecordSchedulerTasks();
    }));
    recordSchedulerRecoveryRescanTail = operation.then(() => undefined, () => undefined);
    void operation.catch(() => {
        const ledger = readRecordSchedulerLedgerStoreSync(taskId, { expectPublished: true });
        if (ledger.kind === "current" && !isTerminalTaskState(ledger.ledger.task.state)) {
            registerRecordSchedulerRecoveryWatch(taskId, ownerPid, RECORD_SCHEDULER_RECOVERY_WATCH_POLL_MS * 4);
        }
    });
}

function armRecordSchedulerRecoveryWatch(
    taskId: string,
    watch: RecordSchedulerRecoveryWatch,
    delayMs: number,
): void {
    if (recordSchedulerRecoveryWatches.get(taskId) !== watch) return;
    if (watch.timer) clearTimeout(watch.timer);
    watch.timer = setTimeout(() => {
        if (recordSchedulerRecoveryWatches.get(taskId) !== watch) return;
        const persisted = readPersistedTask(taskId);
        const ledger = readRecordSchedulerLedgerStoreSync(taskId, { expectPublished: true });
        const nonterminalLedger = ledger.kind === "current" && !isTerminalTaskState(ledger.ledger.task.state);
        const ownerLeaseLive = nonterminalLedger && hasLiveRecordSchedulerOwnerLease(ledger.ledger);
        if (ownerLeaseLive) {
            const expiresAtMs = Date.parse(ledger.ledger.schedulerOwner?.expiresAt || "");
            armRecordSchedulerRecoveryWatch(
                taskId,
                watch,
                Math.min(RECORD_SCHEDULER_RECOVERY_WATCH_POLL_MS, Math.max(1, expiresAtMs - Date.now())),
            );
            return;
        }
        clearRecordSchedulerRecoveryWatch(taskId);
        enqueueRecordSchedulerRecoveryRescan(taskId, watch.ownerPid);
    }, Math.max(1, delayMs));
    watch.timer.unref?.();
}

function registerRecordSchedulerRecoveryWatch(taskId: string, ownerPid: number, delayMs = RECORD_SCHEDULER_RECOVERY_WATCH_POLL_MS): void {
    const existing = recordSchedulerRecoveryWatches.get(taskId);
    if (existing?.ownerPid === ownerPid) return;
    clearRecordSchedulerRecoveryWatch(taskId);
    const watch: RecordSchedulerRecoveryWatch = { ownerPid };
    recordSchedulerRecoveryWatches.set(taskId, watch);
    armRecordSchedulerRecoveryWatch(taskId, watch, delayMs);
}

function isTaskStaleForRecovery(task: BackgroundTask): boolean {
    if (isRecordSchedulerTask(task)) return false;
    const updatedMs = Date.parse(task.updatedAt);
    if (!Number.isFinite(updatedMs)) return true;
    const baseMaxRun = task.maxRunMs && task.maxRunMs > 0 ? task.maxRunMs : getBackgroundTaskMaxRunMs(task.kind);
    const staleMs = Math.max(RECOVERY_ORPHAN_GRACE_MS, baseMaxRun * STALE_FACTOR, STALE_FLOOR_MS);
    return Date.now() - updatedMs > staleMs;
}

function shouldRecoverRunningTask(task: BackgroundTask): { ok: true } | { ok: false; reason: string } {
    if (typeof task.ownerPid === "number" && isProcessAlive(task.ownerPid) && !isTaskStaleForRecovery(task)) {
        return { ok: false, reason: `原任务进程 PID=${task.ownerPid} 仍存活，跳过重复恢复` };
    }
    if (task.ownerPid === undefined) {
        if (!isTaskStaleForRecovery(task)) {
            return { ok: false, reason: "legacy running 任务缺少 ownerPid，达到保守陈旧阈值前不自动恢复" };
        }
    }
    return { ok: true };
}

export function inspectBackgroundTaskRecovery(task: BackgroundTask): BackgroundTaskRecoveryEligibility {
    if (task.status === "suspended") {
        const suspension = validateSuspendedTask(task);
        if (!suspension.ok) return { recoverable: false, reason: suspension.reason };
        const validation = validateRecoverableTask(task);
        if (!validation.ok) return { recoverable: false, reason: validation.reason };
        if (!hasBackgroundTaskRecoveryHandler(task.kind)) {
            return { recoverable: false, reason: `未注册 kind=${task.kind} 的恢复 handler` };
        }
        return { recoverable: true };
    }
    if (task.status !== "running") return { recoverable: false, reason: `任务状态为 ${task.status}` };
    const recordTaskBlockReason = getRecordTaskGenericRecoveryBlockReason(task);
    if (recordTaskBlockReason) {
        return { recoverable: false, reason: recordTaskBlockReason };
    }
    const liveness = shouldRecoverRunningTask(task);
    if (!liveness.ok) return { recoverable: false, reason: liveness.reason };
    const validation = validateRecoverableTask(task);
    if (!validation.ok) return { recoverable: false, reason: validation.reason };
    if (!hasBackgroundTaskRecoveryHandler(task.kind)) {
        return { recoverable: false, reason: `未注册 kind=${task.kind} 的恢复 handler` };
    }
    return { recoverable: true };
}

function validateSuspendedTask(task: BackgroundTask): { ok: true } | { ok: false; reason: string } {
    if (!Number.isFinite(Date.parse(task.wakeAt || ""))) {
        return { ok: false, reason: "suspended 任务缺少有效 wakeAt" };
    }
    if (!task.waitingReason?.trim()) return { ok: false, reason: "suspended 任务缺少 waitingReason" };
    const suspensionRevision = task.suspensionRevision;
    if (typeof suspensionRevision !== "number" || !Number.isSafeInteger(suspensionRevision) || suspensionRevision <= 0) {
        return { ok: false, reason: "suspended 任务缺少有效 suspensionRevision" };
    }
    const suspensionLedgerRevision = task.suspensionLedgerRevision;
    if (
        typeof suspensionLedgerRevision !== "number"
        || !Number.isSafeInteger(suspensionLedgerRevision)
        || suspensionLedgerRevision < 0
    ) {
        return { ok: false, reason: "suspended 任务缺少有效 suspensionLedgerRevision" };
    }
    return { ok: true };
}

async function recoverSuspendedBackgroundTask(persistedTask: BackgroundTask): Promise<BackgroundTaskRecoveryResult> {
    const suspension = validateSuspendedTask(persistedTask);
    if (!suspension.ok) {
        return {
            outcome: "loaded",
            taskId: persistedTask.id,
            kind: persistedTask.kind,
            task: loadTaskIntoMemory(persistedTask),
            reason: `${suspension.reason}；保留 suspended，等待显式人工修复`,
        };
    }
    const validation = validateRecoverableTask(persistedTask);
    if (!validation.ok) {
        return {
            outcome: "loaded",
            taskId: persistedTask.id,
            kind: persistedTask.kind,
            task: loadTaskIntoMemory(persistedTask),
            reason: `${validation.reason}；保留 suspended，等待显式人工修复`,
        };
    }
    const releaseClaim = tryClaimRecovery(persistedTask.id);
    if (!releaseClaim) {
        return {
            outcome: "claimed",
            taskId: persistedTask.id,
            kind: persistedTask.kind,
            task: getBackgroundTask(persistedTask.id),
            reason: "已被其他进程占用 suspended task 恢复",
        };
    }
    try {
        const latestTask = readPersistedTask(persistedTask.id) || persistedTask;
        if (latestTask.status !== "suspended") {
            return {
                outcome: "loaded",
                taskId: latestTask.id,
                kind: latestTask.kind,
                task: loadTaskIntoMemory(latestTask),
            };
        }
        const handler = await loadBackgroundTaskRecoveryHandler(latestTask.kind);
        if (!handler) {
            return {
                outcome: "loaded",
                taskId: latestTask.id,
                kind: latestTask.kind,
                task: loadTaskIntoMemory(latestTask),
                reason: `未注册 kind=${latestTask.kind} 的恢复 handler；保留 suspended`,
            };
        }
        const action = await handler(latestTask);
        if (!action || action.mode !== "resume") {
            return {
                outcome: "loaded",
                taskId: latestTask.id,
                kind: latestTask.kind,
                task: loadTaskIntoMemory(latestTask),
                reason: "suspended task 只能以同 taskId resume，恢复 handler 未提供 resume action",
            };
        }
        const recoveredAt = nowIso();
        const suspendedTask: BackgroundTask = {
            ...latestTask,
            recovered: true,
            recoveredAt,
            ownerPid: process.pid,
        };
        const attachedTask = scheduleBackgroundTask(suspendedTask, action.run, {
            maxRunMs: action.maxRunMs ?? suspendedTask.maxRunMs,
            timeoutMessage: action.timeoutMessage,
            resumePayload: suspendedTask.resumePayload,
            resumeVersion: suspendedTask.resumeVersion,
            resumeHash: suspendedTask.resumeHash,
        }, undefined, false);
        return {
            outcome: "loaded",
            taskId: attachedTask.id,
            kind: attachedTask.kind,
            task: attachedTask,
            reason: "已重建 suspended task 的唤醒计时器",
        };
    } catch (error) {
        return {
            outcome: "loaded",
            taskId: persistedTask.id,
            kind: persistedTask.kind,
            task: loadTaskIntoMemory(persistedTask),
            reason: `suspended task 恢复器重建失败，保留挂起：${error instanceof Error ? error.message : String(error)}`,
        };
    } finally {
        releaseClaim();
    }
}

function settleTaskAsError(
    task: BackgroundTask,
    error: string,
    extra: Partial<Pick<BackgroundTask, "recovered" | "recoveredBy" | "recoveredAt" | "timedOut">> = {},
): BackgroundTask {
    const updatedAt = nowIso();
    const nextTask: BackgroundTask = {
        ...task,
        ...extra,
        status: "error",
        error,
        result: undefined,
        finishedAt: updatedAt,
        updatedAt,
        deadlineAt: undefined,
    };
    try {
        // 先让磁盘接受终态，再更新内存，避免「内存 error、磁盘仍 running」的分叉。
        return loadTaskIntoMemory(nextTask, persistTask(nextTask, "recovery"));
    } catch (persistError) {
        console.error("后台任务恢复结算未持久化，保留原状态等待后续恢复：", persistError instanceof Error ? persistError.message : String(persistError));
        return task;
    }
}

function nowIso(): string {
    return new Date().toISOString();
}

function makeTaskId(kind: string): string {
    return `${kind}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

export function getBackgroundTaskMaxRunMs(kind: string): number {
    const key = `MEMORY_STORE_${kind.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_BACKGROUND_MAX_RUN_MS`;
    const value = Number(process.env[key]);
    if (Number.isFinite(value) && value > 0) return value;
    if (kind === "record-update") {
        const recordValue = Number(process.env.MEMORY_STORE_RECORD_UPDATE_BACKGROUND_MAX_RUN_MS);
        return Number.isFinite(recordValue) && recordValue > 0 ? recordValue : 60 * 60 * 1000;
    }
    if (kind === "record-batch-update") {
        const batchValue = Number(process.env.MEMORY_STORE_RECORD_BATCH_UPDATE_BACKGROUND_MAX_RUN_MS);
        return Number.isFinite(batchValue) && batchValue > 0 ? batchValue : 60 * 60 * 1000;
    }
    if (kind === "conversation-batch-export") {
        const exportValue = Number(process.env.MEMORY_STORE_CONVERSATION_BATCH_EXPORT_BACKGROUND_MAX_RUN_MS);
        return Number.isFinite(exportValue) && exportValue > 0 ? exportValue : 30 * 60 * 1000;
    }
    if (kind === "stage-guard-check") {
        const guardValue = Number(process.env.MEMORY_STORE_STAGE_GUARD_BACKGROUND_MAX_RUN_MS);
        return Number.isFinite(guardValue) && guardValue > 0 ? guardValue : 15 * 60 * 1000;
    }
    if (kind === "golden-extract") {
        const goldenValue = Number(process.env.MEMORY_STORE_GOLDEN_EXTRACT_BACKGROUND_MAX_RUN_MS);
        return Number.isFinite(goldenValue) && goldenValue > 0 ? goldenValue : 15 * 60 * 1000;
    }
    return DEFAULT_MAX_RUN_MS;
}

function cleanupExpiredTasksFromMemory(): void {
    const now = Date.now();
    for (const id of terminalTasks) {
        const task = tasks.get(id);
        if (!task || !TERMINAL_TASK_STATUSES.has(task.status)) {
            terminalTasks.delete(id);
            continue;
        }
        const updatedMs = new Date(task.updatedAt).getTime();
        if (Number.isFinite(updatedMs) && now - updatedMs > DEFAULT_TTL_MS) {
            forgetTaskFromMemory(id);
            // 这里只逐出内存缓存；落盘历史统一由 cleanOldTasks 的 15 天策略和 .preserve 规则管理。
        }
    }
}

function scheduleBackgroundTask(
    task: BackgroundTask,
    run: (context: BackgroundTaskContext) => Promise<string>,
    options: BackgroundTaskOptions = {},
    onSettled?: () => void,
    startImmediately = true,
): BackgroundTask {
    cleanupExpiredTasksFromMemory();
    loadTaskIntoMemory(task);
    try {
        persistTask(task, "admission");
    } catch (error) {
        forgetTaskFromMemory(task.id);
        throw error;
    }

    const enqueue = (): void => {
        backgroundQueue.enqueue(getBackgroundTaskLane(task.kind), async () => {
            let timeout: ReturnType<typeof setTimeout> | undefined;
            let settled = false;
            const syncSharedTaskState = (): void => {
                const changed = syncTaskFromPersistedState(task);
                if (!changed || task.status === "running") return;
                settled = true;
                if (timeout) {
                    clearTimeout(timeout);
                    timeout = undefined;
                }
                if (TERMINAL_TASK_STATUSES.has(task.status)) discardBackgroundTaskExecution(task.id, task);
            };

            const updateProgress = (progress: BackgroundTaskProgress) => {
                syncSharedTaskState();
                if (task.status !== "running") return;
                const updatedAt = nowIso();
                const previous = task.progress;
                const stageChanged = progress.stage !== undefined && progress.stage !== previous?.stage;
                const progressShapeChanged = progress.total !== undefined && previous?.total !== undefined && progress.total !== previous.total;
                task.progress = {
                    ...(previous || {}),
                    ...progress,
                    stageStartedAt: progress.stageStartedAt
                        || (stageChanged || progressShapeChanged ? updatedAt : previous?.stageStartedAt)
                        || updatedAt,
                    updatedAt,
                };
                task.updatedAt = updatedAt;
                if (task.kind === "stage-guard-check" && stageChanged) persistTask(task, "progress");
                else persistTaskThrottled(task);
            };

            const settle = (status: Exclude<BackgroundTaskStatus, "running" | "suspended">, payload: { result?: string; error?: string; timedOut?: boolean }): boolean => {
                syncSharedTaskState();
                if (settled || task.status !== "running") return true;
                const previousTask = { ...task };
                if (timeout) clearTimeout(timeout);
                task.status = status;
                task.result = payload.result;
                task.error = payload.error;
                task.timedOut = payload.timedOut;
                task.finishedAt = nowIso();
                task.updatedAt = task.finishedAt;
                try {
                    persistTask(task, "settle");
                    settled = true;
                    discardBackgroundTaskExecution(task.id, task);
                    return true;
                } catch (error) {
                    Object.assign(task, previousTask);
                    console.error("后台任务结算未持久化，保留 running 供恢复处理：", error instanceof Error ? error.message : String(error));
                    return false;
                }
            };

            try {
                syncSharedTaskState();
                if (task.status !== "running") return;
                const maxRunMs = task.maxRunMs ?? options.maxRunMs ?? getBackgroundTaskMaxRunMs(task.kind);
                task.maxRunMs = maxRunMs;
                if (maxRunMs > 0) {
                    task.deadlineAt = new Date(Date.now() + maxRunMs).toISOString();
                    timeout = setTimeout(() => {
                        settle("error", {
                            timedOut: true,
                            error: options.timeoutMessage || `后台任务超时（${Math.round(maxRunMs / 1000)}s）`,
                        });
                    }, maxRunMs);
                    if (typeof (timeout as { unref?: () => void }).unref === "function") {
                        (timeout as { unref: () => void }).unref();
                    }
                }
                const context: BackgroundTaskContext = {
                    taskId: task.id,
                    updateProgress,
                    isCancelled: () => {
                        syncSharedTaskState();
                        return task.status === "cancelled";
                    },
                    isSettled: () => {
                        syncSharedTaskState();
                        return task.status !== "running";
                    },
                };
                updateProgress({ stage: "running", detail: task.recovered ? "后台任务恢复后继续执行" : "后台任务已开始执行" });
                if (task.status !== "running") return;
                persistTask(task, "dispatch");
                const result = await run(context);
                settle("done", { result });
            } catch (err) {
                if (isBackgroundTaskSuspension(err)) {
                    suspendBackgroundTaskExecution(task, err);
                    return;
                }
                settle("error", { error: err instanceof Error ? err.message : String(err) });
            } finally {
                if (timeout) clearTimeout(timeout);
                onSettled?.();
            }
        }, task);
    };

    clearSuspensionTimer(task.id);
    backgroundTaskExecutions.set(task.id, { task, enqueue });
    if (task.status === "suspended") scheduleSuspensionTimer(task);
    else if (startImmediately) enqueue();

    return task;
}

export function wakeBackgroundTask(taskId: string, options: WakeBackgroundTaskOptions): WakeBackgroundTaskResult {
    if (!isValidBackgroundTaskId(taskId)) {
        return { outcome: "missing", task: null, reason: "taskId 格式非法" };
    }
    const persistedTask = readPersistedTask(taskId);
    if (!persistedTask) return { outcome: "missing", task: null, reason: "任务文件不存在或损坏" };
    if (
        persistedTask.status !== "suspended"
        || persistedTask.suspensionRevision !== options.suspensionRevision
        || persistedTask.suspensionLedgerRevision !== options.ledgerRevision
    ) {
        return { outcome: "ignored", task: persistedTask, reason: "任务状态或挂起 revision 已变化" };
    }
    const execution = backgroundTaskExecutions.get(taskId);
    if (!execution) {
        return { outcome: "ignored", task: persistedTask, reason: "当前进程尚未重建 suspended task 的执行器" };
    }
    const releaseClaim = tryClaimRecovery(taskId);
    if (!releaseClaim) return { outcome: "claimed", task: persistedTask, reason: "已被其他进程占用唤醒" };

    try {
        const latestTask = readPersistedTask(taskId);
        if (
            !latestTask
            || latestTask.status !== "suspended"
            || latestTask.suspensionRevision !== options.suspensionRevision
            || latestTask.suspensionLedgerRevision !== options.ledgerRevision
        ) {
            return { outcome: "ignored", task: latestTask, reason: "任务状态或挂起 revision 已变化" };
        }
        const updatedAt = nowIso();
        const wokenTask: BackgroundTask = {
            ...latestTask,
            status: "running",
            wakeAt: undefined,
            waitingReason: undefined,
            suspensionLedgerRevision: undefined,
            deadlineAt: undefined,
            timedOut: undefined,
            result: undefined,
            error: undefined,
            finishedAt: undefined,
            updatedAt,
            ownerPid: process.pid,
            progress: {
                ...(latestTask.progress || {}),
                stage: "queued",
                detail: "后台任务已唤醒，等待队列调度",
                updatedAt,
                stageStartedAt: updatedAt,
            },
        };
        persistTask(wokenTask, "wake");
        clearSuspensionTimer(taskId);
        Object.assign(execution.task, wokenTask);
        loadTaskIntoMemory(execution.task);
        execution.enqueue();
        return { outcome: "woken", task: execution.task };
    } catch (error) {
        return {
            outcome: "ignored",
            task: getBackgroundTask(taskId),
            reason: error instanceof Error ? error.message : String(error),
        };
    } finally {
        releaseClaim();
    }
}

function resumeBackgroundTaskWithSameId(
    persistedTask: BackgroundTask,
    action: RecoveryHandlerAction,
    releaseClaim: () => void,
): BackgroundTask {
    const updatedAt = nowIso();
    const resumedTask: BackgroundTask = {
        ...persistedTask,
        status: "running",
        updatedAt,
        finishedAt: undefined,
        deadlineAt: undefined,
        timedOut: undefined,
        result: undefined,
        error: undefined,
        recovered: true,
        recoveredAt: updatedAt,
        ownerPid: process.pid,
        maxRunMs: action.maxRunMs ?? persistedTask.maxRunMs ?? getBackgroundTaskMaxRunMs(persistedTask.kind),
        progress: {
            ...(persistedTask.progress || {}),
            stage: persistedTask.progress?.stage || "recovered",
            detail: "后台任务已恢复，等待队列调度",
            updatedAt,
            stageStartedAt: updatedAt,
        },
    };
    return scheduleBackgroundTask(resumedTask, action.run, {
        maxRunMs: resumedTask.maxRunMs,
        timeoutMessage: action.timeoutMessage,
        resumePayload: resumedTask.resumePayload,
        resumeVersion: resumedTask.resumeVersion,
        resumeHash: resumedTask.resumeHash,
    }, releaseClaim);
}

export function checkpointBackgroundTaskResumePayload(taskId: string, resumePayload: unknown): void {
    const task = tasks.get(taskId);
    if (!task || task.status !== "running" || task.ownerPid !== process.pid) {
        throw new Error("Background task cannot checkpoint after cancellation or settlement");
    }
    const previous = { ...task };
    Object.assign(task, prepareResumeMetadata({ resumePayload }));
    try { persistTask(task, "progress"); }
    catch (error) { Object.assign(task, previous); throw error; }
}

export function startBackgroundTask(
    kind: string,
    run: (context: BackgroundTaskContext) => Promise<string>,
    options: BackgroundTaskOptions = {},
): BackgroundTask {
    const requestedTaskId = options.taskId === undefined ? undefined : options.taskId.trim();
    if (requestedTaskId !== undefined && !isValidBackgroundTaskId(requestedTaskId)) {
        throw new Error(`后台任务 taskId 格式非法: ${options.taskId}`);
    }
    if (requestedTaskId) {
        const existingTask = getBackgroundTask(requestedTaskId);
        if (existingTask) {
            if (existingTask.kind !== kind) {
                throw new Error(`后台任务 taskId=${requestedTaskId} 已属于 ${existingTask.kind}，不能复用于 ${kind}`);
            }
            return existingTask;
        }
    }
    const maxRunMs = options.maxRunMs ?? getBackgroundTaskMaxRunMs(kind);
    const startedAtMs = Date.now();
    const resume = prepareResumeMetadata(options);
    const task: BackgroundTask = {
        id: requestedTaskId || makeTaskId(kind),
        kind,
        status: "running",
        startedAt: new Date(startedAtMs).toISOString(),
        updatedAt: new Date(startedAtMs).toISOString(),
        maxRunMs,
        progress: {
            stage: "queued",
            detail: "等待后台任务队列调度",
            updatedAt: new Date(startedAtMs).toISOString(),
            stageStartedAt: new Date(startedAtMs).toISOString(),
        },
        ...resume,
        ownerPid: process.pid,
    };
    return scheduleBackgroundTask(task, run, options);
}

export async function startRecordSchedulerBackgroundTask(
    kind: "record-update" | "record-batch-update",
    run: (context: BackgroundTaskContext) => Promise<string>,
    options: RecordSchedulerBackgroundTaskOptions,
): Promise<BackgroundTask> {
    if (!RECORD_SCHEDULER_TASK_KINDS.has(kind)) {
        throw new Error(`不支持的 Record scheduler task kind=${kind}`);
    }
    const admissionReceipt = await verifyRecordSchedulerAdmissionReceipt(options.admissionReceipt, kind);
    assertRecordSchedulerProjectionCanStart(admissionReceipt.taskId);
    if (!isValidBackgroundTaskId(admissionReceipt.taskId)) {
        throw new Error("Record scheduler taskId 格式非法");
    }
    if (tasks.has(admissionReceipt.taskId) || fs.existsSync(taskFilePath(admissionReceipt.taskId))) {
        throw new Error(`Record scheduler taskId=${admissionReceipt.taskId} 已有 envelope，拒绝覆盖`);
    }
    const projection = options.projection === undefined ? undefined : normalizeResumePayload(options.projection);
    const schedulerAdmission = normalizeRecordSchedulerEnvelope({
        admission: admissionReceipt,
        ...(projection === undefined ? {} : { projection }),
    });

    const startedAt = nowIso();
    const task: BackgroundTask = {
        id: admissionReceipt.taskId,
        kind,
        status: "running",
        startedAt,
        updatedAt: startedAt,
        maxRunMs: 0,
        progress: {
            stage: "queued",
            detail: "Record scheduler 已持久接纳，等待 owner lease 调度",
            updatedAt: startedAt,
            stageStartedAt: startedAt,
        },
        ...prepareResumeMetadata(options),
        schedulerAdmission,
        ownerPid: process.pid,
    };
    return scheduleBackgroundTask(task, async context => {
        assertRecordSchedulerProjectionCanStart(admissionReceipt.taskId);
        return run(context);
    }, { ...options, maxRunMs: 0 });
}

export interface EnsureRecordSchedulerBackgroundProjectionOptions extends RecordSchedulerBackgroundTaskOptions {
    replacePersistedTerminal?: boolean;
}

export interface EnsureRecordSchedulerBackgroundProjectionResult {
    disposition: "loaded" | "rebuilt";
    task: BackgroundTask;
    quarantinedPath?: string;
}

export async function ensureRecordSchedulerBackgroundProjection(
    kind: "record-update" | "record-batch-update",
    run: (context: BackgroundTaskContext) => Promise<string>,
    options: EnsureRecordSchedulerBackgroundProjectionOptions,
): Promise<EnsureRecordSchedulerBackgroundProjectionResult> {
    const admissionReceipt = await verifyRecordSchedulerAdmissionReceipt(options.admissionReceipt, kind);
    assertRecordSchedulerProjectionCanStart(admissionReceipt.taskId);
    const inMemory = tasks.get(admissionReceipt.taskId);
    if (inMemory) {
        if (!hasSameImmutableAdmissionBinding(inMemory, admissionReceipt, kind)) {
            throw new Error(`Record scheduler taskId=${admissionReceipt.taskId} 的内存 projection admission binding 冲突`);
        }
        return { disposition: "loaded", task: inMemory };
    }

    const unchecked = readPersistedTaskUnchecked(admissionReceipt.taskId);
    const persisted = readPersistedTask(admissionReceipt.taskId);
    if (persisted && hasSameImmutableAdmissionBinding(persisted, admissionReceipt, kind)) {
        const ownerAlive = typeof persisted.ownerPid === "number"
            && persisted.ownerPid !== process.pid
            && isProcessAlive(persisted.ownerPid);
        if (persisted.status !== "running" && !options.replacePersistedTerminal) {
            return { disposition: "loaded", task: loadTaskIntoMemory(persisted) };
        }
        if (persisted.status === "running" && ownerAlive) {
            return { disposition: "loaded", task: loadTaskIntoMemory(persisted) };
        }
    }

    const quarantinedPath = unchecked || fs.existsSync(taskFilePath(admissionReceipt.taskId))
        ? quarantineRecordSchedulerProjection(admissionReceipt.taskId)
        : undefined;
    const task = await startRecordSchedulerBackgroundTask(kind, run, {
        admissionReceipt,
        projection: options.projection,
        resumePayload: options.resumePayload,
        resumeVersion: options.resumeVersion,
        resumeHash: options.resumeHash,
        timeoutMessage: options.timeoutMessage,
    });
    return {
        disposition: "rebuilt",
        task,
        ...(quarantinedPath ? { quarantinedPath } : {}),
    };
}

export async function rebuildRecordSchedulerBackgroundProjection(
    kind: "record-update" | "record-batch-update",
    run: (context: BackgroundTaskContext) => Promise<string>,
    options: RecordSchedulerBackgroundTaskOptions,
): Promise<BackgroundTask> {
    return startRecordSchedulerBackgroundTask(kind, run, options);
}

function hasSameImmutableAdmissionBinding(
    task: BackgroundTask,
    receipt: RecordSchedulerAdmissionReceipt,
    kind: "record-update" | "record-batch-update",
): boolean {
    const candidate = task.schedulerAdmission?.admission;
    return task.id === receipt.taskId
        && task.kind === kind
        && candidate !== undefined
        && candidate.taskId === receipt.taskId
        && candidate.taskKind === receipt.taskKind
        && candidate.admissionIdentity !== undefined
        && candidate.admissionIdentity.requestKey === receipt.admissionIdentity.requestKey
        && candidate.admissionIdentity.requestHash === receipt.admissionIdentity.requestHash
        && path.resolve(candidate.ledgerAnchor.path) === path.resolve(receipt.ledgerAnchor.path)
        && candidate.ledgerAnchor.revision === receipt.ledgerAnchor.revision
        && candidate.ledgerAnchor.hash === receipt.ledgerAnchor.hash
        && path.resolve(candidate.capsuleRef.path) === path.resolve(receipt.capsuleRef.path)
        && candidate.capsuleRef.hash === receipt.capsuleRef.hash
        && candidate.capsuleRef.byteLength === receipt.capsuleRef.byteLength;
}

function quarantineRecordSchedulerProjection(taskId: string): string | undefined {
    const source = taskFilePath(taskId);
    if (!fs.existsSync(source)) return undefined;
    fs.mkdirSync(TASKS_DIR, { recursive: true });
    const quarantinedPath = `${source}.corrupt.${Date.now()}.${process.pid}.${Math.random().toString(16).slice(2)}`;
    fs.renameSync(source, quarantinedPath);
    taskDirectoryListing = undefined;
    forgetTaskFromMemory(taskId);
    return quarantinedPath;
}

export function peekGuardCheckTask(taskId: string): BackgroundTask | null {
    if (!isValidBackgroundTaskId(taskId) || !taskId.startsWith("stage-guard-check-")) return null;
    const task = readPersistedTaskUnchecked(taskId);
    return task?.kind === "stage-guard-check" && validateRecoverableTask(task).ok ? task : null;
}

export function getBackgroundTask(taskId: string): BackgroundTask | null {
    if (!isValidBackgroundTaskId(taskId)) return null;
    cleanupExpiredTasksFromMemory();
    // 内存优先：本进程的活任务（含 running 的真活任务）以内存态为真相源，不会被孤儿判定误杀。
    const inMemory = tasks.get(taskId);
    if (inMemory) {
        syncTaskFromPersistedState(inMemory);
        if (terminalTasks.has(taskId)) rememberPersistedTerminalTask(inMemory);
        return inMemory;
    }
    // 文件兜底：本进程没有 → 可能是另一进程创建的任务，或本进程重启前的历史任务。
    const persisted = readPersistedTask(taskId);
    if (!persisted) return null;
    if (TERMINAL_TASK_STATUSES.has(persisted.status)) return loadTaskIntoMemory(persisted);
    // 文件态 running 的孤儿任务（无对应定时器/协程、永不 settle）按陈旧判定转 error。
    return reconcileStaleTask(persisted);
}

export function findActiveBackgroundTaskByPrefix(prefix: string): BackgroundTask | null {
    if (!/^[a-z0-9-]+-$/u.test(prefix)) return null;
    const taskIds = new Set([...tasks.values()]
        .filter(task => !TERMINAL_TASK_STATUSES.has(task.status) && task.id.startsWith(prefix))
        .map(task => task.id));
    for (const taskId of listPersistedBackgroundTaskIds()) {
        if (taskId.startsWith(prefix)) taskIds.add(taskId);
    }
    return [...taskIds].map(taskId => getBackgroundTask(taskId))
        .filter((task): task is BackgroundTask => Boolean(task && (task.status === "running" || task.status === "suspended")))
        .sort((left, right) => left.startedAt.localeCompare(right.startedAt))[0] || null;
}

function emptyTaskCleanupSummary(): CleanOldTasksSummary {
    return {
        deletedTaskIds: [],
        preservedTaskIds: [],
        keptRunningTaskIds: [],
        invalidTaskFiles: [],
        deletedDanglingPreserveFiles: [],
        deletedDanglingClaimFiles: [],
        deletedDanglingRecoveryFiles: [],
    };
}

function isTaskStateFilename(entry: string): boolean {
    return entry.endsWith(".json") && !entry.includes(".json.corrupt.");
}

export function listPersistedBackgroundTaskIds(): readonly string[] {
    try {
        const before = fileStamp(fs.statSync(TASKS_DIR, { bigint: true }));
        if (before && taskDirectoryListing?.stamp === before && Date.now() - taskDirectoryListing.checkedAt < 1000) {
            return taskDirectoryListing.ids;
        }
        const ids = fs.readdirSync(TASKS_DIR).filter(isTaskStateFilename).map(name => name.slice(0, -5));
        taskDirectoryListing = before && ids.length <= 8192 && fileStamp(fs.statSync(TASKS_DIR, { bigint: true })) === before
            ? { stamp: before, ids, checkedAt: Date.now() }
            : undefined;
        return ids;
    } catch (error) {
        taskDirectoryListing = undefined;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
}

function cleanTaskSnapshot(
    entry: string,
    task: BackgroundTask | null,
    entries: Set<string>,
    cutoffMs: number,
    summary: CleanOldTasksSummary,
): boolean {
    if (!task) {
        summary.invalidTaskFiles.push(entry);
        return false;
    }
    const taskId = task.id;
    if (!TERMINAL_TASK_STATUSES.has(task.status)) {
        summary.keptRunningTaskIds.push(taskId);
        return false;
    }
    if (entries.has(`${taskId}.preserve`)) {
        summary.preservedTaskIds.push(taskId);
        return false;
    }
    const updatedMs = Date.parse(task.updatedAt);
    if (!Number.isFinite(updatedMs) || updatedMs >= cutoffMs) return false;
    if (fs.existsSync(taskPreservePath(taskId))) {
        summary.preservedTaskIds.push(taskId);
        return false;
    }
    try {
        fs.rmSync(taskFilePath(taskId), { force: true });
        taskDirectoryListing = undefined;
        fs.rmSync(taskClaimPath(taskId), { force: true });
        fs.rmSync(path.join(TASKS_DIR, `${taskId}.guard-pass`), { force: true });
        forgetTaskFromMemory(taskId);
        summary.deletedTaskIds.push(taskId);
        entries.delete(entry);
        entries.delete(`${taskId}.claim`);
        entries.delete(`${taskId}.guard-pass`);
        return true;
    } catch {
        summary.invalidTaskFiles.push(entry);
        return false;
    }
}

function removeDanglingTaskMarker(entry: string, entries: ReadonlySet<string>, summary: CleanOldTasksSummary): void {
    if (entry.includes(".json.corrupt.")) return;
    const suffix = entry.endsWith(".preserve") ? ".preserve"
        : entry.endsWith(".claim") ? ".claim"
        : entry.endsWith(".guard-pass") ? ".guard-pass" : null;
    if (!suffix) return;
    const taskId = entry.slice(0, -suffix.length);
    if (entries.has(`${taskId}.json`) || fs.existsSync(taskFilePath(taskId))) return;
    try {
        fs.rmSync(path.join(TASKS_DIR, entry), { force: true });
        const removed = suffix === ".preserve" ? summary.deletedDanglingPreserveFiles
            : suffix === ".claim" ? summary.deletedDanglingClaimFiles : summary.deletedDanglingRecoveryFiles;
        removed.push(entry);
    } catch {
        summary.invalidTaskFiles.push(entry);
    }
}

export function cleanOldTasks(maxAgeDays = DEFAULT_CLEAN_OLD_TASK_DAYS): CleanOldTasksSummary {
    const summary = emptyTaskCleanupSummary();
    if (!fs.existsSync(TASKS_DIR)) return summary;
    const entries = new Set(fs.readdirSync(TASKS_DIR));
    const cutoff = Date.now() - Math.max(0, maxAgeDays) * 24 * 60 * 60 * 1000;
    for (const entry of entries) {
        if (isTaskStateFilename(entry)) cleanTaskSnapshot(entry, readPersistedTask(entry.slice(0, -5)), entries, cutoff, summary);
    }
    for (const entry of entries) removeDanglingTaskMarker(entry, entries, summary);
    return summary;
}

export async function recoverBackgroundTask(taskId: string): Promise<BackgroundTaskRecoveryResult> {
    return await recoverTaskSnapshot(taskId);
}

async function recoverTaskSnapshot(taskId: string, snapshotTask?: BackgroundTask | null): Promise<BackgroundTaskRecoveryResult> {
    if (!isValidBackgroundTaskId(taskId)) {
        return {
            outcome: "ignored",
            taskId,
            kind: "unknown",
            task: null,
            reason: "taskId 格式非法",
        };
    }
    const persistedTask = snapshotTask === undefined ? readPersistedTask(taskId) : snapshotTask;
    if (!persistedTask) {
        return {
            outcome: "ignored",
            taskId,
            kind: "unknown",
            task: null,
            reason: "任务文件不存在或损坏",
        };
    }

    if (persistedTask.status === "suspended") {
        return recoverSuspendedBackgroundTask(persistedTask);
    }

    if (persistedTask.status !== "running") {
        return {
            outcome: "loaded",
            taskId,
            kind: persistedTask.kind,
            task: loadTaskIntoMemory(persistedTask),
        };
    }

    const recordTaskBlockReason = getRecordTaskGenericRecoveryBlockReason(persistedTask);
    if (recordTaskBlockReason) {
        if (!isRecordSchedulerTask(persistedTask)) {
            return {
                outcome: "error",
                taskId,
                kind: persistedTask.kind,
                task: settleTaskAsError(persistedTask, `后台任务恢复失败：${recordTaskBlockReason}`),
                reason: recordTaskBlockReason,
            };
        }
        return {
            outcome: "ignored",
            taskId,
            kind: persistedTask.kind,
            task: persistedTask,
            reason: "Record scheduler 任务不按 background stale/max-run 结案，等待后续 ledger owner lease 恢复",
        };
    }

    const liveness = shouldRecoverRunningTask(persistedTask);
    if (!liveness.ok) {
        return {
            outcome: "ignored",
            taskId,
            kind: persistedTask.kind,
            task: persistedTask,
            reason: liveness.reason,
        };
    }

    const validation = validateRecoverableTask(persistedTask);
    if (!validation.ok) {
        return {
            outcome: "error",
            taskId,
            kind: persistedTask.kind,
            task: settleTaskAsError(persistedTask, `后台任务恢复失败：${validation.reason}`),
            reason: validation.reason,
        };
    }

    let handler: Awaited<ReturnType<typeof loadBackgroundTaskRecoveryHandler>>;
    try {
        handler = await loadBackgroundTaskRecoveryHandler(persistedTask.kind);
    } catch (error) {
        return {
            outcome: "error",
            taskId,
            kind: persistedTask.kind,
            task: persistedTask,
            reason: `恢复入口加载失败，原任务保留：${error instanceof Error ? error.message : String(error)}`,
        };
    }
    if (!handler) {
        const reason = persistedTask.kind.includes("deep-locate")
            ? "deep-locate 任务不支持自动恢复"
            : `未注册 kind=${persistedTask.kind} 的恢复 handler`;
        return {
            outcome: "error",
            taskId,
            kind: persistedTask.kind,
            task: settleTaskAsError(persistedTask, `后台任务恢复失败：${reason}`),
            reason,
        };
    }

    const releaseClaim = tryClaimRecovery(taskId);
    if (!releaseClaim) {
        return {
            outcome: "claimed",
            taskId,
            kind: persistedTask.kind,
            task: getBackgroundTask(taskId),
            reason: "已被其他进程 claim，跳过重复恢复",
        };
    }

    try {
        const latestTask = readPersistedTask(taskId) || persistedTask;
        if (latestTask.status !== "running") {
            return {
                outcome: "loaded",
                taskId,
                kind: latestTask.kind,
                task: loadTaskIntoMemory(latestTask),
            };
        }

        const action = await handler(latestTask);
        if (!action) {
            const reason = `恢复 handler 未返回 action（kind=${latestTask.kind}）`;
            return {
                outcome: "error",
                taskId,
                kind: latestTask.kind,
                task: settleTaskAsError(latestTask, `后台任务恢复失败：${reason}`),
                reason,
            };
        }

        if (action.mode === "resume") {
            const resumedTask = resumeBackgroundTaskWithSameId(latestTask, action, releaseClaim);
            return {
                outcome: "resumed",
                taskId,
                kind: latestTask.kind,
                task: resumedTask,
                recoveredTaskId: resumedTask.id,
            };
        }

        const restartedTask = startBackgroundTask(action.kind || latestTask.kind, action.run, {
            maxRunMs: action.maxRunMs ?? latestTask.maxRunMs,
            timeoutMessage: action.timeoutMessage,
            resumePayload: latestTask.resumePayload,
            resumeVersion: latestTask.resumeVersion,
            resumeHash: latestTask.resumeHash,
        });
        restartedTask.recovered = true;
        restartedTask.recoveredFrom = latestTask.id;
        restartedTask.recoveredAt = nowIso();
        persistTask(restartedTask, "recovery");
        const oldTask = settleTaskAsError(
            latestTask,
            `后台任务已恢复到新 taskId=${restartedTask.id}`,
            { recovered: true, recoveredBy: restartedTask.id, recoveredAt: restartedTask.recoveredAt },
        );
        return {
            outcome: "restarted",
            taskId,
            kind: latestTask.kind,
            task: oldTask,
            recoveredTaskId: restartedTask.id,
        };
    } catch (error) {
        releaseClaim();
        const reason = error instanceof Error ? error.message : String(error);
        return {
            outcome: "error",
            taskId,
            kind: persistedTask.kind,
            task: settleTaskAsError(persistedTask, `后台任务恢复失败：${reason}`),
            reason,
        };
    } finally {
        const latestTask = readPersistedTask(taskId);
        if (!latestTask || latestTask.status !== "running") {
            releaseClaim();
        }
    }
}

export async function scanOrphanedTasks(): Promise<ScanOrphanedTasksSummary> {
    return await scanTaskFiles();
}

async function scanTaskFiles(cleanup?: CleanOldTasksSummary): Promise<ScanOrphanedTasksSummary> {
    const summary: ScanOrphanedTasksSummary = {
        scanned: 0,
        loaded: 0,
        resumed: 0,
        restarted: 0,
        errored: 0,
        claimed: 0,
        ignored: 0,
        results: [],
    };
    let listing: string[];
    try {
        listing = await fs.promises.readdir(TASKS_DIR);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return summary;
        throw error;
    }
    const entries = cleanup ? new Set(listing) : undefined;
    const cutoff = Date.now() - DEFAULT_CLEAN_OLD_TASK_DAYS * 24 * 60 * 60 * 1000;
    let visited = 0;
    for (const entry of listing.filter(isTaskStateFilename).sort()) {
        if (visited++ % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        const taskId = entry.slice(0, -5);
        const snapshotTask = cleanup ? readPersistedTask(taskId) : undefined;
        if (cleanup && entries && cleanTaskSnapshot(entry, snapshotTask ?? null, entries, cutoff, cleanup)) continue;
        summary.scanned++;
        const result = await recoverTaskSnapshot(taskId, snapshotTask);
        if (!cleanup || result.outcome === "error") summary.results.push(result);
        if (result.outcome === "loaded") summary.loaded++;
        else if (result.outcome === "resumed") summary.resumed++;
        else if (result.outcome === "restarted") summary.restarted++;
        else if (result.outcome === "error") summary.errored++;
        else if (result.outcome === "claimed") summary.claimed++;
        else summary.ignored++;
    }
    if (cleanup && entries) {
        for (const entry of entries) removeDanglingTaskMarker(entry, entries, cleanup);
    }

    return summary;
}

export async function scanRecordSchedulerTasks(): Promise<ScanRecordSchedulerTasksSummary> {
    const summary: ScanRecordSchedulerTasksSummary = {
        scanned: 0,
        loaded: 0,
        rebuilt: 0,
        terminal: 0,
        claimed: 0,
        unadmitted: 0,
        repairRequired: 0,
        unknownOutcome: 0,
        results: [],
    };
    for (const taskId of listRecordSchedulerLedgerTaskIds()) {
        if (summary.scanned % 8 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        summary.scanned++;
        const terminalLedger = readAuthoritativeTerminalRecordSchedulerLedger(taskId);
        if (terminalLedger) {
            clearRecordSchedulerRecoveryWatch(taskId);
            const persisted = readPersistedTask(taskId);
            pushRecordSchedulerRecoveryResult(summary, {
                outcome: "terminal",
                taskId,
                kind: taskKindFromRequestMode(terminalLedger.task.requestMode),
                task: persisted,
                reason: `ledger task state=${terminalLedger.task.state}`,
            });
            continue;
        }
        const verification = await verifyOrRecoverTaskAdmission(taskId);
        if (verification.kind === "unadmitted") {
            const releaseClaim = tryClaimRecovery(taskId);
            if (!releaseClaim) {
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "claimed",
                    taskId,
                    kind: taskKindFromRequestMode(verification.ledger.task.requestMode),
                    task: null,
                    reason: "已被其他进程 claim，跳过 L1 projection 隔离",
                });
                continue;
            }
            try {
                const quarantinedPath = quarantineRecordSchedulerProjection(taskId);
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "unadmitted",
                    taskId,
                    kind: taskKindFromRequestMode(verification.ledger.task.requestMode),
                    task: null,
                    reason: verification.reason,
                    ...(quarantinedPath ? { quarantinedPath } : {}),
                });
            } finally {
                releaseClaim();
            }
            continue;
        }
        if (verification.kind === "repair_required") {
            const releaseClaim = tryClaimRecovery(taskId);
            if (!releaseClaim) {
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "claimed",
                    taskId,
                    kind: verification.ledger ? taskKindFromRequestMode(verification.ledger.task.requestMode) : "unknown",
                    task: null,
                    reason: "已被其他进程 claim，跳过 RepairRequired 转换",
                });
                continue;
            }
            try {
                const quarantinedPath = quarantineRecordSchedulerProjection(taskId);
                let reason = verification.reason;
                if (verification.ledger) {
                    try {
                        await markRecordSchedulerAdmissionRepairRequired(taskId, reason);
                    } catch (error) {
                        reason = `${reason}; repair transition failed: ${error instanceof Error ? error.message : String(error)}`;
                    }
                }
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "repair_required",
                    taskId,
                    kind: verification.ledger ? taskKindFromRequestMode(verification.ledger.task.requestMode) : "unknown",
                    task: null,
                    reason,
                    ...(quarantinedPath ? { quarantinedPath } : {}),
                });
            } finally {
                releaseClaim();
            }
            continue;
        }

        const kind = verification.receipt.taskKind;
        if (isTerminalTaskState(verification.ledger.task.state)) {
            const persisted = readPersistedTask(taskId);
            pushRecordSchedulerRecoveryResult(summary, {
                outcome: "terminal",
                taskId,
                kind,
                task: persisted,
                reason: `ledger task state=${verification.ledger.task.state}`,
            });
            continue;
        }

        const inMemory = tasks.get(taskId);
        if (inMemory
            && hasSameImmutableAdmissionBinding(inMemory, verification.receipt, kind)
            && (inMemory.status === "running" || inMemory.status === "suspended")) {
            const localExecution = backgroundTaskExecutions.get(taskId)?.task === inMemory;
            const foreignOwner = typeof inMemory.ownerPid === "number" && inMemory.ownerPid !== process.pid;
            if (inMemory.status === "suspended" || localExecution || !foreignOwner) {
                clearRecordSchedulerRecoveryWatch(taskId);
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "loaded",
                    taskId,
                    kind,
                    task: inMemory,
                    reason: inMemory.status === "suspended"
                        ? "本进程 scheduler projection 已挂起，保留同 taskId 等待唤醒"
                        : "本进程 scheduler projection 仍在运行",
                });
                continue;
            }
            if (hasLiveRecordSchedulerOwnerLease(verification.ledger)) {
                registerRecordSchedulerRecoveryWatch(taskId, inMemory.ownerPid!);
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "loaded",
                    taskId,
                    kind,
                    task: inMemory,
                    reason: `projection owner PID=${inMemory.ownerPid} 与 owner lease 仍有效，已登记非阻塞 watch/rescan`,
                });
                continue;
            }
            clearRecordSchedulerRecoveryWatch(taskId);
            evictForeignRecordSchedulerProjection(taskId, inMemory.ownerPid!);
        }
        const persisted = readPersistedTask(taskId);
        if (
            persisted
            && hasSameImmutableAdmissionBinding(persisted, verification.receipt, kind)
            && persisted.status === "suspended"
        ) {
            clearRecordSchedulerRecoveryWatch(taskId);
            pushRecordSchedulerRecoveryResult(summary, {
                outcome: "loaded",
                taskId,
                kind,
                task: loadTaskIntoMemory(persisted),
                reason: "scheduler projection 已挂起，等待 generic suspended recovery 重建 timer",
            });
            continue;
        }
        if (persisted
            && hasSameImmutableAdmissionBinding(persisted, verification.receipt, kind)
            && persisted.status === "running"
            && typeof persisted.ownerPid === "number"
            && persisted.ownerPid !== process.pid
            && hasLiveRecordSchedulerOwnerLease(verification.ledger)) {
            registerRecordSchedulerRecoveryWatch(taskId, persisted.ownerPid);
            pushRecordSchedulerRecoveryResult(summary, {
                outcome: "loaded",
                taskId,
                kind,
                task: loadTaskIntoMemory(persisted),
                reason: `projection owner PID=${persisted.ownerPid} 与 owner lease 仍有效，已登记非阻塞 watch/rescan`,
            });
            continue;
        }

        const releaseClaim = tryClaimRecovery(taskId);
        if (!releaseClaim) {
            pushRecordSchedulerRecoveryResult(summary, {
                outcome: "claimed",
                taskId,
                kind,
                task: getBackgroundTask(taskId),
                reason: "已被其他进程 claim，跳过重复 scheduler 恢复",
            });
            continue;
        }
        let quarantinedPath: string | undefined;
        try {
            const handler = await loadBackgroundTaskRecoveryHandler(kind);
            quarantinedPath = fs.existsSync(taskFilePath(taskId))
                ? quarantineRecordSchedulerProjection(taskId)
                : undefined;
            if (!handler) {
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "unknown_outcome",
                    taskId,
                    kind,
                    task: null,
                    reason: `admission 已验证，但未注册 kind=${kind} 的恢复 handler`,
                    ...(quarantinedPath ? { quarantinedPath } : {}),
                });
                continue;
            }
            const candidate = createSchedulerRecoveryCandidate(verification.capsule, verification.receipt, verification.ledger.task.createdAt);
            const action = await handler(candidate);
            if (!action) {
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "unknown_outcome",
                    taskId,
                    kind,
                    task: null,
                    reason: `恢复 handler 未返回 action（kind=${kind}）`,
                    ...(quarantinedPath ? { quarantinedPath } : {}),
                });
                continue;
            }
            if (action.kind !== undefined && action.kind !== kind) {
                pushRecordSchedulerRecoveryResult(summary, {
                    outcome: "unknown_outcome",
                    taskId,
                    kind,
                    task: null,
                    reason: `恢复 handler 试图把 scheduler kind 改为 ${action.kind}`,
                    ...(quarantinedPath ? { quarantinedPath } : {}),
                });
                continue;
            }
            const background = verification.capsule.backgroundProjection;
            const ensured = await ensureRecordSchedulerBackgroundProjection(kind, action.run, {
                admissionReceipt: verification.receipt,
                ...backgroundTaskOptionsFromCapsule(background),
                timeoutMessage: action.timeoutMessage,
                replacePersistedTerminal: true,
            });
            pushRecordSchedulerRecoveryResult(summary, {
                outcome: ensured.disposition,
                taskId,
                kind,
                task: ensured.task,
                ...(ensured.quarantinedPath || quarantinedPath
                    ? { quarantinedPath: ensured.quarantinedPath || quarantinedPath }
                    : {}),
            });
        } catch (error) {
            pushRecordSchedulerRecoveryResult(summary, {
                outcome: "unknown_outcome",
                taskId,
                kind,
                task: null,
                reason: error instanceof Error ? error.message : String(error),
                ...(quarantinedPath ? { quarantinedPath } : {}),
            });
        } finally {
            releaseClaim();
        }
    }
    return summary;
}

export async function runBackgroundTaskStartupRecovery({ cleanOld = false } = {}): Promise<BackgroundTaskStartupRecoverySummary> {
    const cleanup = cleanOld ? emptyTaskCleanupSummary() : undefined;
    const generic = await scanTaskFiles(cleanup);
    const recordScheduler = await scanRecordSchedulerTasks();
    return { generic, recordScheduler, ...(cleanup ? { cleanup } : {}) };
}

function createSchedulerRecoveryCandidate(
    capsule: SchedulerAdmissionCapsule,
    admissionReceipt: RecordSchedulerAdmissionReceipt,
    startedAt: string,
): BackgroundTask {
    const background = capsule.backgroundProjection;
    const now = nowIso();
    return {
        id: capsule.taskId,
        kind: capsule.taskKind,
        status: "running",
        startedAt,
        updatedAt: now,
        maxRunMs: 0,
        progress: {
            stage: "recovery",
            detail: "从 immutable admission capsule 重建 projection",
            updatedAt: now,
            stageStartedAt: now,
        },
        ...(background.resumePayload === undefined ? {} : {
            resumePayload: normalizeResumePayload(background.resumePayload),
            resumeVersion: background.resumeVersion,
            resumeHash: background.resumeHash,
        }),
        schedulerAdmission: {
            admission: admissionReceipt,
            ...(background.projection === undefined
                ? {}
                : { projection: normalizeResumePayload(background.projection) }),
        },
    };
}

function backgroundTaskOptionsFromCapsule(
    background: SchedulerAdmissionBackgroundProjection,
): Pick<RecordSchedulerBackgroundTaskOptions, "projection" | "resumePayload" | "resumeVersion" | "resumeHash"> {
    return {
        ...(background.projection === undefined ? {} : { projection: background.projection }),
        ...(background.resumePayload === undefined ? {} : {
            resumePayload: background.resumePayload,
            resumeVersion: background.resumeVersion,
            resumeHash: background.resumeHash,
        }),
    };
}

function taskKindFromRequestMode(requestMode: "update" | "batch_update"): "record-update" | "record-batch-update" {
    return requestMode === "update" ? "record-update" : "record-batch-update";
}

function pushRecordSchedulerRecoveryResult(
    summary: ScanRecordSchedulerTasksSummary,
    result: RecordSchedulerStartupRecoveryResult,
): void {
    summary.results.push(result);
    if (result.outcome === "loaded") summary.loaded++;
    else if (result.outcome === "rebuilt") summary.rebuilt++;
    else if (result.outcome === "terminal") summary.terminal++;
    else if (result.outcome === "claimed") summary.claimed++;
    else if (result.outcome === "unadmitted") summary.unadmitted++;
    else if (result.outcome === "repair_required") summary.repairRequired++;
    else summary.unknownOutcome++;
}

export function cancelBackgroundTask(taskId: string, reason = "用户取消"): BackgroundTask | null {
    const task = getBackgroundTask(taskId);
    if (!task) return null;
    if (isRecordSchedulerTask(task)) {
        throw new Error(
            `Record scheduler ${task.kind} ${task.id} 必须由权威 scheduler ledger 取消；generic cancel 已拒绝，ledger 不可读取时需按 RepairRequired 处理`,
        );
    }
    if (task.status !== "running" && task.status !== "suspended") return task;
    const previousTask = { ...task };
    task.status = "cancelled";
    task.error = reason;
    task.finishedAt = nowIso();
    task.updatedAt = task.finishedAt;
    try {
        // 取消态落盘；同 DATA_ROOT 的活任务会在下一次同步检查时感知该终态并停止写回。
        persistTask(task, "cancel");
        discardBackgroundTaskExecution(task.id, task);
    } catch (error) {
        Object.assign(task, previousTask);
        throw error;
    }
    return task;
}

export async function waitForBackgroundTask(taskId: string, waitSeconds = 0): Promise<BackgroundTask | null> {
    const deadline = Date.now() + Math.max(0, Math.min(waitSeconds, 300)) * 1000;
    while (Date.now() < deadline) {
        const task = getBackgroundTask(taskId);
        if (!task || task.status !== "running") return task;
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return getBackgroundTask(taskId);
}

function formatDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return "";
    if (seconds < 60) return `${Math.ceil(seconds)}s`;
    const minutes = Math.floor(seconds / 60);
    const restSeconds = Math.ceil(seconds % 60);
    if (minutes < 60) return restSeconds > 0 ? `${minutes}m${restSeconds}s` : `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const restMinutes = minutes % 60;
    return restMinutes > 0 ? `${hours}h${restMinutes}m` : `${hours}h`;
}

function formatProgress(task: BackgroundTask): string[] {
    const progress = task.progress;
    if (!progress) return [];

    const lines: string[] = [];
    if (progress.stage) lines.push(`🔄 阶段: ${progress.stage}`);
    if (progress.total !== undefined && progress.current !== undefined && progress.total > 0) {
        const unit = progress.unit || "项";
        const current = Math.min(Math.max(progress.current, 0), progress.total);
        const percent = ((current / progress.total) * 100).toFixed(1);
        lines.push(`📈 进度: ${current}/${progress.total} ${unit} (${percent}%)`);

        if (current > 0 && current < progress.total) {
            const etaBase = progress.stageStartedAt || task.startedAt;
            const elapsedSeconds = (Date.now() - new Date(etaBase).getTime()) / 1000;
            const etaSeconds = (elapsedSeconds / current) * (progress.total - current);
            lines.push(`⏳ 预计剩余: ${formatDuration(etaSeconds)}`);
        }
    }
    if (progress.detail) lines.push(`🧩 当前: ${progress.detail}`);
    if (progress.updatedAt) lines.push(`🕒 进度更新时间: ${progress.updatedAt}`);
    return lines;
}

function formatBackgroundTaskState(task: BackgroundTask | null): string {
    if (!task) return "❌ 未找到后台任务";
    if (task.status === "running") {
        const elapsed = ((Date.now() - new Date(task.startedAt).getTime()) / 1000).toFixed(0);
        return [
            `⏳ 后台任务运行中`,
            `🆔 taskId: ${task.id}`,
            `📌 类型: ${task.kind}`,
            `⏱ 已用: ${elapsed}s`,
            ...formatProgress(task),
            task.deadlineAt ? `⏳ 截止: ${task.deadlineAt}` : "",
        ].filter(Boolean).join("\n");
    }
    if (task.status === "suspended") {
        return [
            `⏸️ 后台任务已挂起`,
            `🆔 taskId: ${task.id}`,
            `📌 类型: ${task.kind}`,
            task.wakeAt ? `⏰ 唤醒时间: ${task.wakeAt}` : "",
            task.waitingReason ? `🧩 等待原因: ${task.waitingReason}` : "",
            task.suspensionRevision !== undefined ? `🔐 挂起 revision: ${task.suspensionRevision}` : "",
            ...formatProgress(task),
        ].filter(Boolean).join("\n");
    }
    if (task.status === "error") {
        return [
            `❌ 后台任务失败`,
            `🆔 taskId: ${task.id}`,
            `📌 类型: ${task.kind}`,
            task.timedOut ? `⏰ timedOut: true` : "",
            task.deadlineAt ? `⏳ 截止: ${task.deadlineAt}` : "",
            `📋 错误: ${task.error || "unknown error"}`,
        ].filter(Boolean).join("\n");
    }
    if (task.status === "cancelled") {
        return [
            `🛑 后台任务已取消`,
            `🆔 taskId: ${task.id}`,
            `📌 类型: ${task.kind}`,
            task.error ? `📋 原因: ${task.error}` : "",
        ].filter(Boolean).join("\n");
    }
    return task.result || `✅ 后台任务完成: ${task.id}`;
}

export function formatBackgroundTask(task: BackgroundTask | null): string {
    const stateText = formatBackgroundTaskState(task);
    const diagnostics = task?.kind === "stage-guard-check" ? readBackgroundTaskDiagnostics(task.id) : null;
    if (!diagnostics) return stateText;
    return [stateText, "", `🧾 CLI诊断关联: taskId=${diagnostics.taskId}；Guard=${diagnostics.guardId}；Stage=${diagnostics.stageId}；scope=${diagnostics.childScopeId}`,
        ...diagnostics.references.map(reference => `🧾 CLI诊断: ${reference.manifestPath || reference.callId}；callId=${reference.callId}；事件覆盖=${reference.eventCoverage}；观察到的拒绝=${reference.rejectedCommandCount}${reference.manifestSha256 ? `；sha256=${reference.manifestSha256}` : ""}${reference.captureError ? `；captureError=${reference.captureError}` : ""}`),
        diagnostics.references.length === 0 ? "🧾 当前没有已保存的CLI诊断引用" : "",
        diagnostics.omittedReferences > 0 ? `🧾 另有 ${diagnostics.omittedReferences} 项诊断引用超出展示上限，按原 taskId 核对私有诊断目录` : "",
    ].filter(Boolean).join("\n");
}

// ============= 测试专用钩子（仅供单测模拟「另一进程」场景，勿在业务代码使用） =============

/** 把任务从内存 Map 逐出，仅保留文件态——模拟「在另一进程查询该任务」。 */
export function __testEvictFromMemory(taskId: string): void {
    forgetTaskFromMemory(taskId);
}

/** 直接往 tasks/{id}.json 写入一个任意文件态——模拟「另一进程/重启前残留」的孤儿任务。 */
export function __testWritePersistedTask(task: BackgroundTask): void {
    persistTask(task, "test", false);
}

export function __testSetBackgroundTaskPersistFaultInjector(injector?: BackgroundTaskPersistFaultInjector): void {
    persistFaultInjector = injector;
}

export function __testHasTaskInMemory(taskId: string): boolean {
    return tasks.has(taskId);
}

export function __testTaskFilePath(taskId: string): string {
    return taskFilePath(taskId);
}

export function __testTaskPreservePath(taskId: string): string {
    return taskPreservePath(taskId);
}

export function __testRecordSchedulerRecoveryWatchTaskIds(): string[] {
    return [...recordSchedulerRecoveryWatches.keys()].sort();
}

export function __testResetBackgroundTasksForTest(): void {
    for (const taskId of suspensionTimers.keys()) clearSuspensionTimer(taskId);
    for (const taskId of recordSchedulerRecoveryWatches.keys()) clearRecordSchedulerRecoveryWatch(taskId);
    backgroundTaskExecutions.clear();
    tasks.clear();
    lastPersistMs.clear();
    terminalTasks.clear();
    observedTaskFiles.clear();
    taskDirectoryListing = undefined;
    persistFaultInjector = undefined;
    recordSchedulerRecoveryRescanTail = Promise.resolve();
    resetBackgroundTaskQueueForTest();
}
