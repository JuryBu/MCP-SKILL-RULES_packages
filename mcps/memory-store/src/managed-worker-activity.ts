export const managedByRust = process.env.MEMORY_STORE_MANAGED_BY_RUST === "1";

const activityKeys = [
    "activeBackgroundTasks", "suspendedTasks", "queuedBackgroundTasks",
    "activeRecoveryWatches", "activeSchedulerAttempts", "pendingRecords",
    "pendingAutoSummaries", "activeCorpusTasks", "activeIsolatedWorkers",
    "activeProgressiveTasks", "activeProviderOperations", "activeMaintenance",
] as const;

type ActivityKey = typeof activityKeys[number];
type ActivityCounts = Record<ActivityKey, number>;

export interface ManagedWorkerObservation {
    counts?: Partial<ActivityCounts>;
    pendingTaskIds?: readonly string[];
    unknownOutcomeTaskIds?: readonly string[];
    blockingReasons?: readonly string[];
    nextWakeAtMs?: number | null;
}

function emptyCounts(): ActivityCounts {
    return {
        activeBackgroundTasks: 0, suspendedTasks: 0, queuedBackgroundTasks: 0,
        activeRecoveryWatches: 0, activeSchedulerAttempts: 0, pendingRecords: 0,
        pendingAutoSummaries: 0, activeCorpusTasks: 0, activeIsolatedWorkers: 0,
        activeProgressiveTasks: 0, activeProviderOperations: 0, activeMaintenance: 0,
    };
}

const tracked = emptyCounts();
const probes = new Map<string, () => ManagedWorkerObservation>();
const unverifiedCleanup = new Set<string>();
const scopedUnverifiedCleanup = new Map<string, number>();
const releaseUnmanaged = () => undefined;
let retireIdleReader: (() => Promise<void>) | undefined;

export function registerIdleReaderRetirement(retire: () => Promise<void>): void {
    retireIdleReader = retire;
}

export async function retireIdleReaders(): Promise<void> {
    await retireIdleReader?.();
}

export function registerManagedWorkerProbe(name: string, probe: () => ManagedWorkerObservation): void {
    if (managedByRust) probes.set(name, probe);
}

export function trackManagedWorkerWork<Value>(kind: ActivityKey, start: () => Promise<Value>): Promise<Value> {
    if (!managedByRust) return start();
    const release = holdManagedWorkerActivity(kind);
    return (async () => {
        try {
            return await start();
        } finally {
            release();
        }
    })();
}

export function holdManagedWorkerActivity(kind: ActivityKey): () => void {
    if (!managedByRust) return releaseUnmanaged;
    tracked[kind]++;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        tracked[kind]--;
    };
}

export function noteManagedWorkerUnverifiedCleanup(reason: string): void {
    if (managedByRust) unverifiedCleanup.add(reason);
}

export function holdManagedWorkerUnverifiedCleanup(reason: string): () => void {
    if (!managedByRust) return releaseUnmanaged;
    scopedUnverifiedCleanup.set(reason, (scopedUnverifiedCleanup.get(reason) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const remaining = (scopedUnverifiedCleanup.get(reason) ?? 0) - 1;
        if (remaining > 0) scopedUnverifiedCleanup.set(reason, remaining);
        else scopedUnverifiedCleanup.delete(reason);
    };
}

export function sampleManagedWorkerActivity() {
    const counts = { ...tracked };
    const pendingTaskIds = new Set<string>();
    const unknownOutcomeTaskIds = new Set<string>();
    const blockingReasons = new Set([...unverifiedCleanup, ...scopedUnverifiedCleanup.keys()]);
    let nextWakeAtMs: number | null = null;
    for (const [name, probe] of probes) {
        try {
            const observed = probe();
            for (const key of activityKeys) counts[key] += observed.counts?.[key] ?? 0;
            for (const id of observed.pendingTaskIds ?? []) pendingTaskIds.add(id);
            for (const id of observed.unknownOutcomeTaskIds ?? []) unknownOutcomeTaskIds.add(id);
            for (const reason of observed.blockingReasons ?? []) blockingReasons.add(reason);
            if (typeof observed.nextWakeAtMs === "number" && Number.isFinite(observed.nextWakeAtMs)) {
                nextWakeAtMs = Math.min(nextWakeAtMs ?? Infinity, observed.nextWakeAtMs);
            }
        } catch {
            blockingReasons.add(`unavailable:${name}`);
        }
    }
    for (const key of activityKeys) {
        if (counts[key] > 0) blockingReasons.add(key);
    }
    if (pendingTaskIds.size > 0) blockingReasons.add("pendingTaskIds");
    if (unknownOutcomeTaskIds.size > 0) blockingReasons.add("unknownOutcomeTaskIds");
    if (nextWakeAtMs !== null) blockingReasons.add("scheduledWakeRetainedByNode");
    return {
        counts, nextWakeAtMs,
        pendingTaskIds: [...pendingTaskIds].sort(),
        unknownOutcomeTaskIds: [...unknownOutcomeTaskIds].sort(),
        blockingReasons: [...blockingReasons].sort(),
    };
}
