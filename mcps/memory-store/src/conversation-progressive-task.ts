import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { DATA_ROOT } from "./store.js";
import { registerManagedWorkerProbe } from "./managed-worker-activity.js";
import { ToolBusinessError } from "./tool-business-error.js";
import { logWindowFields, readLimit } from "./conversation-read-guidance.js";
import {
    cancelBackgroundTask, getBackgroundTask, registerBackgroundTaskRecoveryHandler,
    checkpointBackgroundTaskResumePayload, suspendBackgroundTask,
    startBackgroundTask, stableJsonHash, type BackgroundTask, type BackgroundTaskContext,
} from "./background-tasks.js";
import { acquireCorpusLease } from "./conversation-corpus-task-store.js";
import { withConversationSourcePressure } from "./conversation-source-pressure.js";
import { openProgressiveCache, ProgressiveCacheError } from "./conversation-progressive-cache.js";
import { runProgressiveWorker } from "./conversation-progressive-worker-client.js";
import { progressiveCompletedProgress, progressiveWarningView, selectedProgressiveStatus } from "./conversation-progressive-presentation.js";
import {
    isProgressiveRequest, isProgressiveTaskPayload, type EarlierPage, type ProgressiveReadyState,
    type ProgressiveRequest, type ProgressiveTaskPayload,
} from "./conversation-progressive-task-types.js";
import type { ProgressiveSource } from "./conversation-progressive-types.js";
import { availableProgressiveRoles } from "./conversation-progressive-projection.js";
import { earlierCall, pageRecovery } from "./conversation-earlier.js";

interface TaskRecord { version: 1; payload: ProgressiveTaskPayload; attempt: number; backgroundTaskId: string }
export interface ProgressiveTaskIdentity { ownerId: string; taskId: string; root?: string }
const running = new Map<string, Promise<string>>();
const starts = new Map<string, Promise<unknown>>();
registerManagedWorkerProbe("progressive", () => ({
    counts: { activeProgressiveTasks: running.size + starts.size },
    pendingTaskIds: [...running.keys()],
}));
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

function ownerDirectory(ownerId: string, root = path.join(DATA_ROOT, "progressive-tasks")): string {
    if (!ownerId?.trim() || ownerId.length > 4096) throw new Error("A stable owner conversationId is required");
    return path.resolve(root, hash(ownerId));
}

function taskDirectory(identity: ProgressiveTaskIdentity): string {
    if (!/^progressive-[a-f0-9-]{36}$/.test(identity.taskId)) throw new Error("Invalid progressive taskId");
    return path.join(ownerDirectory(identity.ownerId, identity.root), identity.taskId);
}

async function rejectLinks(filename: string): Promise<void> {
    let current = path.resolve(filename);
    for (;;) {
        try {
            if ((await fs.lstat(current)).isSymbolicLink()) throw new ProgressiveCacheError("unsafe_path", "Progressive task paths must not contain symlinks");
        } catch (error) { if (!missing(error)) throw error; }
        const parent = path.dirname(current);
        if (parent === current) return;
        current = parent;
    }
}

async function readJson<Value>(filename: string): Promise<Value> {
    await rejectLinks(filename);
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("Invalid progressive task state");
    try { return JSON.parse(await fs.readFile(filename, "utf8")) as Value; }
    catch (error) {
        if (error instanceof SyntaxError) throw new ProgressiveCacheError("corrupt_cache", "Invalid progressive task JSON");
        throw error;
    }
}

export async function writeProgressiveState(filename: string, value: unknown): Promise<void> {
    await rejectLinks(filename);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const temporary = filename + "." + randomUUID() + ".tmp";
    const handle = await fs.open(temporary, "wx");
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
    finally { await handle.close(); }
    for (let attempt = 0; ; attempt++) {
        try { await fs.rename(temporary, filename); return; }
        catch (error) {
            if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code || "")) {
                await fs.rm(temporary, { force: true });
                throw error;
            }
            await sleep(10 * 2 ** attempt);
        }
    }
}

async function recordFor(identity: ProgressiveTaskIdentity): Promise<TaskRecord> {
    const directory = taskDirectory(identity);
    const record = await readJson<TaskRecord>(path.join(directory, "request.json"));
    if (record.version !== 1 || !isProgressiveTaskPayload(record.payload)
        || record.payload.request.ownerId !== identity.ownerId || record.payload.taskId !== identity.taskId
        || path.resolve(record.payload.directory) !== path.resolve(directory)
        || !Number.isSafeInteger(record.attempt) || record.attempt < 1
        || record.backgroundTaskId !== identity.taskId + "-" + record.attempt) throw new Error("Progressive task owner or state mismatch");
    return record;
}

function pageKey(owner: ProgressiveRequest, taskId: string, revision: string, page: EarlierPage): string {
    return hash(JSON.stringify([owner.ownerId, taskId, owner.dataChain, owner.conversationId, revision, page]));
}

export async function saveEarlierPage(payload: ProgressiveTaskPayload, ready: ProgressiveReadyState, source: ProgressiveSource, page?: EarlierPage): Promise<void> {
    delete ready.earlierPage;
    if (!page || payload.request.direction !== "latest") return;
    const key = pageKey(payload.request, payload.taskId, source.revision, page);
    await writeProgressiveState(path.join(payload.directory, "earlier-" + key + ".json"), page);
    ready.earlierPage = { revision: source.revision, key };
}

async function earlierInput(request: ProgressiveRequest, root?: string): Promise<EarlierPage> {
    const before = request.before!;
    const unavailable = () => new ToolBusinessError("EARLIER_PAGE_UNAVAILABLE",
        "上一页与当前调用不匹配，或这一页没有可核实的更早范围。", "请复制同一调用者上一页返回的 earlier 参数；原 taskId 和固定引用仍可读。", "not_ready");
    try {
        const record = await recordFor({ ownerId: request.ownerId, taskId: before.taskId, root });
        const previous = record.payload.request;
        if (previous.dataChain !== request.dataChain || previous.conversationId !== request.conversationId
            || previous.direction !== "latest" || previous.interactionView !== request.interactionView
            || previous.depth !== request.depth || previous.link !== request.link) throw unavailable();
        const ready = await readyFor(record);
        if (!ready?.current || ready.current.source.revision !== before.revision
            || ready.earlierPage?.revision !== before.revision
            || !/^[a-f0-9]{64}$/.test(ready.earlierPage.key)) throw unavailable();
        const status = await (await openReadyGeneration(ready.current)).status();
        if (status.complete) throw unavailable();
        const allowed = availableProgressiveRoles(status.source);
        if (!request.messageRoles?.every(role => allowed.includes(role))) throw unavailable();
        const page = await readJson<EarlierPage>(path.join(record.payload.directory, "earlier-" + ready.earlierPage.key + ".json"));
        if (!page || pageKey(previous, before.taskId, before.revision, page) !== ready.earlierPage.key
            || (request.dataChain === "codex" ? page.kind !== "codex-personal"
                : !["antigravity-log", "antigravity-rounds"].includes(page.kind))) throw unavailable();
        return page;
    } catch (error) {
        if (error instanceof ToolBusinessError) throw error;
        throw unavailable();
    }
}

async function runRegisteredWorker(record: TaskRecord, context: BackgroundTaskContext): Promise<string> {
    const { payload } = record;
    if (running.has(payload.taskId)) throw new Error("Cancellation cleanup is still running; keep the original taskId");
    const phase = payload.phase ?? "initial";
    const deadlineAt = phase === "initial" ? payload.initialDeadlineAt : undefined;
    const work = withConversationSourcePressure(phase === "initial" ? "foreground" : "background", async () => {
        await readyFor(record);
        const page = payload.request.before ? await earlierInput(payload.request, path.dirname(path.dirname(payload.directory))) : undefined;
        return runProgressiveWorker({ ...payload, phase, ...(page ? { earlierInput: page } : {}) }, context, { deadlineAt });
    }, { deadlineAt, shouldCancel: () => context.isCancelled() || context.isSettled(),
        timeoutMessage: "Initial progressive range deadline exceeded; published ranges remain readable" });
    running.set(payload.taskId, work);
    try {
        const result = await work;
        if (phase === "initial" && payload.request.buildFull && JSON.parse(result).continueFull === true) {
            if (context.isCancelled() || context.isSettled()) throw new Error("Progressive preparation cancelled before full-history continuation");
            record.payload = { ...payload, phase: "full" };
            await writeProgressiveState(path.join(payload.directory, "request.json"), record);
            checkpointBackgroundTaskResumePayload(context.taskId, record.payload);
            suspendBackgroundTask({ taskId: context.taskId, wakeAt: new Date(Date.now() + 1).toISOString(),
                ledgerRevision: record.attempt, waitingReason: "Initial range preparation finished; full history queued separately" });
        }
        return result;
    }
    finally { if (running.get(payload.taskId) === work) running.delete(payload.taskId); }
}

function launch(record: TaskRecord): BackgroundTask {
    return startBackgroundTask("conversation-progressive", context => runRegisteredWorker(record, context),
        { taskId: record.backgroundTaskId, resumePayload: record.payload, maxRunMs: 30 * 60 * 1000 });
}

registerBackgroundTaskRecoveryHandler("conversation-progressive", async task => {
    if (!isProgressiveTaskPayload(task.resumePayload)) throw new Error("Invalid progressive recovery payload");
    const payload = task.resumePayload;
    const expected = taskDirectory({ ownerId: payload.request.ownerId, taskId: payload.taskId });
    if (path.resolve(payload.directory) !== path.resolve(expected)) throw new Error("Progressive recovery path mismatch");
    const record = await recordFor({ ownerId: payload.request.ownerId, taskId: payload.taskId });
    if (record.backgroundTaskId !== task.id || stableJsonHash(record.payload.request) !== stableJsonHash(payload.request)) throw new Error("Progressive recovery attempt mismatch");
    task.resumePayload = JSON.parse(JSON.stringify(record.payload));
    task.resumeHash = stableJsonHash(record.payload);
    return { mode: "resume", run: context => runRegisteredWorker(record, context) };
});

export async function startProgressivePreparation(request: ProgressiveRequest, options: { root?: string } = {}): Promise<unknown> {
    if (!isProgressiveRequest(request)) throw new Error("Invalid progressive preparation request");
    request = { ...request, ownerId: request.ownerId.trim(), conversationId: request.conversationId.trim() };
    if (request.before) await earlierInput(request, options.root);
    const owner = ownerDirectory(request.ownerId, options.root);
    const indexDirectory = path.join(owner, "requests", hash(JSON.stringify(request)));
    const existingStart = starts.get(indexDirectory);
    if (existingStart) return existingStart;
    const work = (async () => {
        await rejectLinks(indexDirectory);
        await fs.mkdir(indexDirectory, { recursive: true });
        const release = await acquireCorpusLease(indexDirectory);
        try {
            try {
                const previous = await readJson<{ taskId: string }>(path.join(indexDirectory, "current.json"));
                const record = await recordFor({ ownerId: request.ownerId, taskId: previous.taskId, ...options });
                const task = getBackgroundTask(record.backgroundTaskId);
                if (task?.status === "running" || task?.status === "suspended") {
                    return getProgressiveTaskStatus({ ownerId: request.ownerId, taskId: previous.taskId, ...options });
                }
            } catch (error) { if (!missing(error)) throw error; }
            const taskId = "progressive-" + randomUUID();
            const directory = taskDirectory({ ownerId: request.ownerId, taskId, ...options });
            const initialDeadlineAt = request.deadlineMs === undefined ? undefined : Date.now() + request.deadlineMs;
            if (initialDeadlineAt !== undefined && !Number.isSafeInteger(initialDeadlineAt)) throw new Error("Progressive deadlineMs exceeds the supported clock range");
            const payload: ProgressiveTaskPayload = { version: 1, taskId, directory, request, phase: "initial",
                initialDeadlineAt };
            const record: TaskRecord = { version: 1, payload, attempt: 1, backgroundTaskId: taskId + "-1" };
            await writeProgressiveState(path.join(directory, "request.json"), record);
            launch(record);
            await writeProgressiveState(path.join(indexDirectory, "current.json"), { taskId });
            return getProgressiveTaskStatus({ ownerId: request.ownerId, taskId, ...options });
        } finally { await release(); }
    })();
    starts.set(indexDirectory, work);
    try { return await work; }
    finally { if (starts.get(indexDirectory) === work) starts.delete(indexDirectory); }
}

async function readyFor(record: TaskRecord): Promise<ProgressiveReadyState | undefined> {
    let ready: ProgressiveReadyState;
    try { ready = await readJson<ProgressiveReadyState>(path.join(record.payload.directory, "ready.json")); }
    catch (error) { if (missing(error)) return undefined; throw error; }
    if (ready?.version !== 1 || !Array.isArray(ready.previous) || typeof ready.phase !== "string"
        || typeof ready.updatedAt !== "string" || !Number.isFinite(Date.parse(ready.updatedAt))
        || typeof ready.requestedRangeComplete !== "boolean" || !Array.isArray(ready.warnings)
        || ready.warnings.some(warning => typeof warning !== "string")) throw new ProgressiveCacheError("corrupt_cache", "Invalid progressive ready state");
    for (const generation of [ready.current, ...ready.previous].filter(item => item !== undefined)) {
        if (!generation || typeof generation.directory !== "string") throw new ProgressiveCacheError("corrupt_cache", "Invalid progressive ready generation");
        const relative = path.relative(record.payload.directory, generation.directory);
        if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw new ProgressiveCacheError("unsafe_path", "Progressive generation path mismatch");
        if (generation.source?.conversationId !== record.payload.request.conversationId || generation.source.host !== record.payload.request.dataChain) throw new ProgressiveCacheError("owner_mismatch", "Progressive ready source does not belong to this task");
        const manifest = path.join(generation.directory, "manifest.json");
        await rejectLinks(manifest);
        try {
            const directory = await fs.lstat(generation.directory);
            const file = await fs.lstat(manifest);
            if (!directory.isDirectory() || !file.isFile()) throw new ProgressiveCacheError("corrupt_cache", "Published progressive generation is not a regular cache");
        } catch (error) {
            if (missing(error)) throw new ProgressiveCacheError("corrupt_cache", "Published progressive generation is missing");
            throw error;
        }
    }
    return ready;
}

async function openReadyGeneration(generation: NonNullable<ProgressiveReadyState["current"]>) {
    try { return await openProgressiveCache({ root: generation.directory, source: generation.source }); }
    catch (error) {
        if (error instanceof SyntaxError) throw new ProgressiveCacheError("corrupt_cache", "Invalid progressive generation JSON");
        throw error;
    }
}

export function progressiveReadyReadNext(request: ProgressiveRequest, taskId: string, initialBlockIds?: string[]) {
    return { action: "read_ready", conversationId: request.ownerId, dataChain: request.dataChain,
        taskId, lastRounds: request.initialRounds,
        ...(request.direction === "oldest" ? { buildOrder: "oldest", ...(initialBlockIds?.length === 1 ? { blockId: initialBlockIds[0] } : {}) } : {}) };
}

export async function getProgressiveTaskStatus(identity: ProgressiveTaskIdentity & { waitMs?: number; afterRevision?: string }): Promise<unknown> {
    if (identity.waitMs !== undefined && (!Number.isFinite(identity.waitMs) || identity.waitMs < 0)) throw new Error("Invalid progressive status waitMs");
    if (identity.afterRevision !== undefined && !/^[a-f0-9]{64}$/.test(identity.afterRevision)) throw new Error("Invalid progressive status afterRevision");
    const record = await recordFor(identity);
    const deadline = Date.now() + Math.min(45000, Math.max(0, identity.waitMs || 0));
    let afterRevision = identity.afterRevision;
    for (;;) {
        const task = getBackgroundTask(record.backgroundTaskId);
        const storedReady = await readyFor(record);
        const cache = storedReady?.current ? await openReadyGeneration(storedReady.current) : undefined;
        const rawStatus = cache ? await cache.status() : undefined;
        const status = rawStatus ? selectedProgressiveStatus(rawStatus, storedReady?.preferredBlockIds) : undefined;
        const ready = storedReady ? progressiveWarningView(storedReady,
            status?.complete === true && storedReady.fullFetchCache?.sourcePartial !== true) : undefined;
        const cancellationPending = task?.status === "cancelled" && running.has(identity.taskId);
        const rangeAvailable = Boolean(status?.blocks.length);
        const partialFailure = rangeAvailable && task?.status === "error";
        const limit = readLimit(task?.error) ?? ready?.warnings.map(readLimit).find(value => value !== undefined);
        const updatedAt = [ready?.updatedAt, task?.updatedAt].filter((value): value is string => Boolean(value))
            .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
        const revision = hash(JSON.stringify({ backgroundTaskId: record.backgroundTaskId, task, ready, version: status?.version, sourceKey: status?.sourceKey, running: running.has(identity.taskId) }));
        afterRevision ??= revision;
        if (revision !== afterRevision || (!cancellationPending && task?.status !== "running" && task?.status !== "suspended") || Date.now() >= deadline) return {
            taskId: identity.taskId, backgroundTaskId: record.backgroundTaskId, request: record.payload.request,
            status: partialFailure ? "partial" : task?.status || "unknown", phase: ready?.phase || task?.progress?.stage || "queued",
            progress: partialFailure && task?.progress ? { ...task.progress,
                detail: "完整历史准备已结束并返回错误，已经就绪的范围仍可使用", updatedAt: task.updatedAt }
                : progressiveCompletedProgress(task?.progress, task?.status === "done" && ready?.phase === "complete" && Boolean(ready.fullFetchCache), ready?.fullFetchCache?.roundCount),
            error: partialFailure ? undefined : task?.error,
            ...(task?.status === "error" && !rangeAvailable && record.payload.phase !== "full"
                ? pageRecovery(record.payload.request, identity.taskId, task.error) : {}),
            preparationError: partialFailure ? task?.error : undefined,
            backgroundPreparation: { status: task?.status || "unknown", error: task?.error },
            updatedAt, revision,
            ready: status, requestedRangeComplete: ready?.requestedRangeComplete === true,
            fullSourceComplete: status?.complete === true, fullCacheGeneration: ready?.fullCacheGeneration,
            ...(ready?.fullFetchCache ? { fullFetchCache: { ...ready.fullFetchCache,
                next: { action: "read", conversationId: identity.ownerId, conversationIds: [ready.fullFetchCache.conversationId],
                    dataChain: record.payload.request.dataChain, source: "cache", cacheGeneration: ready.fullFetchCache.cacheGeneration,
                    link: record.payload.request.link || "reference", startRound: 1, endRound: Math.min(3, ready.fullFetchCache.roundCount) || 1 } } } : {}),
            rangeAvailable, cancellationPending,
            ...logWindowFields(status?.source),
            ...(status && !status.complete && ready?.earlierPage?.revision === status.source.revision
                ? { earlier: earlierCall(record.payload.request, identity.taskId, status.source) } : {}),
            ...(limit ? { readLimit: { ...limit, ...(rangeAvailable
                ? { nextStep: "已固定的正文可以直接用原 taskId 调用 read_ready，不用重新准备。" } : {}) } } : {}),
            warnings: [...(ready?.warnings || []), ...(partialFailure ? [`PREPARATION_FAILED_WITH_READABLE_RANGE: ${task?.error}`] : [])],
            historicalWarnings: ready?.historicalWarnings,
            next: rangeAvailable
                ? progressiveReadyReadNext(record.payload.request, identity.taskId,
                    ready?.preferredBlockIds?.filter(blockId => status?.blocks.some(block => block.blockId === blockId)))
                : task?.status === "running" || task?.status === "suspended"
                    ? { action: "prepare_status", conversationId: identity.ownerId, dataChain: record.payload.request.dataChain, taskId: identity.taskId, waitSeconds: 1, afterProgressRevision: revision }
                    : task?.status === "cancelled"
                        ? { action: "prepare_resume", conversationId: identity.ownerId, dataChain: record.payload.request.dataChain, taskId: identity.taskId }
                        : undefined,
        };
        await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    }
}

export async function openProgressiveTaskCache(identity: ProgressiveTaskIdentity, ref?: string) {
    const record = await recordFor(identity);
    const rangeNotReady = () => new ToolBusinessError(
        "PROGRESSIVE_RANGE_NOT_READY", "No range is ready yet; poll prepare_status with the same taskId",
        "请沿原 taskId 查询 prepare_status；范围就绪后再读，不重开任务。", "not_ready",
    );
    const storedReady = await readyFor(record);
    if (!storedReady) throw rangeNotReady();
    const currentStatus = storedReady.current ? await (await openReadyGeneration(storedReady.current)).status() : undefined;
    const ready = progressiveWarningView(storedReady, currentStatus?.complete === true && storedReady.fullFetchCache?.sourcePartial !== true);
    const generations = [ready.current, ...ready.previous].filter(item => item !== undefined);
    if (!generations.length) throw rangeNotReady();
    for (const generation of generations) {
        const cache = await openReadyGeneration(generation);
        if (!ref) return { cache, ready };
        try { const row = await cache.locate(ref); return { cache, ready, row }; }
        catch (error) {
            if (!["invalid_ref", "unpublished_ref"].includes((error as { code?: string }).code || "")) throw error;
        }
    }
    throw new ProgressiveCacheError("invalid_ref", "The range reference is not part of this task");
}

export async function cancelProgressivePreparation(identity: ProgressiveTaskIdentity): Promise<unknown> {
    const record = await recordFor(identity);
    cancelBackgroundTask(record.backgroundTaskId, "Progressive preparation cancelled; ready ranges retained");
    return getProgressiveTaskStatus(identity);
}

export async function resumeProgressivePreparation(identity: ProgressiveTaskIdentity & { deadlineMs?: number }): Promise<unknown> {
    const directory = taskDirectory(identity);
    await recordFor(identity);
    const release = await acquireCorpusLease(directory);
    try {
        const record = await recordFor(identity);
        const previous = getBackgroundTask(record.backgroundTaskId);
        if (previous?.status === "running" || previous?.status === "suspended") return getProgressiveTaskStatus(identity);
        if (running.has(identity.taskId)) throw new Error("Cancellation cleanup is still running; keep the original taskId");
        if (previous?.status === "done") return getProgressiveTaskStatus(identity);
        await readyFor(record);
        record.attempt++;
        if (identity.deadlineMs !== undefined) {
            if (!Number.isSafeInteger(identity.deadlineMs) || identity.deadlineMs < 1) throw new Error("deadlineMs must be a positive integer");
            record.payload.request = { ...record.payload.request, deadlineMs: identity.deadlineMs };
        }
        if (record.payload.phase !== "full" && record.payload.request.deadlineMs !== undefined) {
            const initialDeadlineAt = Date.now() + record.payload.request.deadlineMs;
            if (!Number.isSafeInteger(initialDeadlineAt)) throw new Error("Progressive deadlineMs exceeds the supported clock range");
            record.payload = { ...record.payload, initialDeadlineAt };
        }
        record.backgroundTaskId = identity.taskId + "-" + record.attempt;
        await writeProgressiveState(path.join(directory, "request.json"), record);
        launch(record);
        return getProgressiveTaskStatus(identity);
    } finally { await release(); }
}

