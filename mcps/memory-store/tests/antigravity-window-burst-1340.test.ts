import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test, { after } from "node:test";
import type { BurstWorkKey } from "../src/antigravity-window-burst.js";
import type { ProgressiveTaskPayload } from "../src/conversation-progressive-task-types.js";

const testFile = fileURLToPath(import.meta.url);
const fixtureMode = process.argv.at(2);
const leafMarker = "--memory-store-isolated-source";
const loader = "data:text/javascript," + encodeURIComponent(`import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
        try { return next(specifier, context); }
        catch (error) {
            if (error.code !== "ERR_MODULE_NOT_FOUND" || !specifier.startsWith(".") || !specifier.endsWith(".js")) throw error;
            return next(specifier.slice(0, -3) + ".ts", context);
        }
    } });`);
const sourceArgs = ["--experimental-transform-types", "--import", loader];

async function runProtocolFixture(mode: string): Promise<void> {
    if (mode === "held-range") {
        const send = process.send!.bind(process);
        process.send = ((message: Parameters<typeof send>[0], ...args: unknown[]) => {
            const event = message as { type?: string; stage?: string };
            if (event.type === "progress" && event.stage === "range-ready") return send(message, () => undefined);
            return Reflect.apply(send, process, [message, ...args]) as boolean;
        }) as typeof send;
        const buffered: unknown[] = [];
        const queue = (message: unknown) => { buffered.push(message); };
        process.on("message", queue);
        await import("../src/antigravity-window-worker.js");
        process.off("message", queue);
        for (const message of buffered) process.emit("message", message, undefined);
        return;
    }
    if (mode === "owner-loss" || mode === "owner-loss-busy") {
        const busy = mode === "owner-loss-busy";
        const target = busy ? testFile : fileURLToPath(new URL("../src/antigravity-window-worker.ts", import.meta.url));
        const child = fork(target, busy ? ["held-range", leafMarker] : [leafMarker], { execArgv: sourceArgs, windowsHide: true,
            stdio: ["ignore", "ignore", "pipe", "ipc"] });
        const stderr: Buffer[] = [];
        let reported = false;
        child.stderr?.on("data", chunk => { if (stderr.length < 16) stderr.push(chunk); });
        child.on("message", message => {
            const event = message as { type?: string; stage?: string };
            if (event.type === "result" || event.type === "error" || (busy && event.stage === "range-ready")) {
                reported = true;
                if (process.connected) process.send!({ pid: child.pid, type: event.type, stage: event.stage });
            }
        });
        child.once("exit", (code, signal) => {
            if (!reported && process.connected) {
                process.send!({ pid: child.pid, type: "child-exit", code, signal,
                    stderr: Buffer.concat(stderr).toString("utf8").slice(-1000) });
            }
        });
        process.once("message", message => child.send(message as object));
        return;
    }
    let previous: BurstWorkKey | undefined;
    process.on("disconnect", () => {
        if (mode === "stuck") setInterval(() => {}, 500);
        else if (mode === "high") setTimeout(() => process.exit(0), 150);
    });
    process.on("message", message => {
        const { key } = message as { key: BurstWorkKey };
        if (mode === "crash") { process.exit(71); return; }
        if (mode === "stuck") { process.send!({ type: "progress", key, stage: "running" }); return; }
        if (previous) {
            process.send!({ type: "progress", key: previous, stage: "late-old" });
            process.send!({ type: "error", key: { ...key, attemptId: previous.attemptId }, error: "late attempt" });
            process.send!({ type: "result", key: { ...key, dispatchId: previous.dispatchId }, result: "late dispatch" });
        }
        process.send!({ type: "progress", key, stage: "current" });
        process.send!({ type: "result", key, result: JSON.stringify({ taskId: mode === "wrong-body" ? "different" : key.taskId }),
            peakRssKiB: mode === "high" ? 200 * 1024 : 80 * 1024 });
        previous = key;
    });
}

async function runSuite(): Promise<void> {
    await import(loader);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ms-window-burst-1340-"));
    const gui = path.join(root, "gui");
    const home = path.join(root, "home");
    await fs.mkdir(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "data");
    process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = gui;
    for (const suffix of ["CLI_ROOT", "PB_ACTIVE_ROOT", "PB_IMPLICIT_ROOT"]) {
        process.env["MEMORY_STORE_ANTIGRAVITY_" + suffix] = path.join(root, suffix);
    }
    process.env.MEMORY_STORE_MANAGED_BY_RUST = "1";
    process.env.NODE_DISABLE_COMPILE_CACHE = "1";
    const { AntigravityWindowBurst, antigravityBurstHasHeadroom, isAntigravityBurstRequest } = await import("../src/antigravity-window-burst.js");
    const { sampleManagedWorkerActivity } = await import("../src/managed-worker-activity.js");
    const { afterIsolatedSourceExitAndStderrDrained } = await import("../src/isolated-source-cleanup.js");
    const { runProgressiveWorker } = await import("../src/conversation-progressive-worker-client.js");
    const { openProgressiveCache } = await import("../src/conversation-progressive-cache.js");
    const workers: Array<{ child: ChildProcess; closed: boolean; done: Promise<unknown>; peakRssKiB: number }> = [];
    const debug = (...parts: unknown[]) => { if (process.env.MEMORY_STORE_TEST_WINDOW_TRACE === "1") console.log(...parts); };
    const workerFile = fileURLToPath(new URL("../src/antigravity-window-worker.ts", import.meta.url));
    const coldFile = fileURLToPath(new URL("../src/conversation-progressive-worker.ts", import.meta.url));
    function createWorker(mode?: string): ChildProcess {
        const child = fork(mode ? testFile : workerFile, mode === "held-range" ? [mode, leafMarker] : [mode || leafMarker], {
            execArgv: sourceArgs, env: { ...process.env, NODE_OPTIONS: "" }, windowsHide: true,
            stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        const info = { child, closed: false, done: Promise.resolve() as Promise<unknown>, peakRssKiB: 0 };
        const stderr: Buffer[] = [];
        child.stderr?.on("data", data => stderr.push(data));
        child.on("message", message => {
            const event = message as { type?: string; stage?: string; peakRssKiB?: number; error?: string };
            debug(mode || "actual", child.pid, "message", event.type, event.stage, event.error);
            if (event.peakRssKiB) info.peakRssKiB = Math.max(info.peakRssKiB, event.peakRssKiB);
        });
        const markClosed = () => {
            if (info.closed) return;
            info.closed = true;
            debug(mode || "actual", child.pid, "close", child.exitCode, child.signalCode);
            if (stderr.length && child.exitCode !== 0 && child.exitCode !== null) console.error(Buffer.concat(stderr).toString("utf8").slice(-2500));
        };
        info.done = new Promise<void>(resolve => {
            const finish = () => { stop(); markClosed(); resolve(); };
            const stop = afterIsolatedSourceExitAndStderrDrained(child, finish);
            child.once("close", finish);
        });
        child.once("disconnect", () => debug(mode || "actual", child.pid, "disconnect"));
        child.once("exit", (code, signal) => debug(mode || "actual", child.pid, "exit", code, signal));
        workers.push(info);
        return child;
    }
    after(async () => {
        for (const { child, closed } of workers) if (!closed && child.connected) child.disconnect();
        const cleanup = setTimeout(() => {
            for (const { child, closed } of workers) {
                if (!closed && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            }
        }, 2500);
        cleanup.unref();
        try { await Promise.allSettled(workers.map(worker => worker.done)); }
        finally { clearTimeout(cleanup); }
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.match(path.basename(root), /^ms-window-burst-1340-/u);
        await fs.rm(root, { recursive: true, force: true });
    });

    function makePayload(conversationId: string, ownerId = randomUUID()): ProgressiveTaskPayload {
        const taskId = "progressive-" + randomUUID();
        return { version: 1, taskId, phase: "initial", initialDeadlineAt: Date.now() + 12_000, directory: path.join(root, ownerId, taskId),
            request: { ownerId, conversationId, initialRounds: 4, direction: "latest", dataChain: "antigravity",
                buildFull: false, messageRoles: ["user", "assistant"] } };
    }

    const contextFor = (payload: ProgressiveTaskPayload, attempt = 1) => {
        const progress: string[] = [];
        const state = { cancelled: false };
        const context = { taskId: payload.taskId + "-" + attempt, isCancelled: () => state.cancelled,
            isSettled: () => false, updateProgress: (event: { stage?: unknown }) => progress.push(String(event.stage)) };
        return { context, progress, state };
    };
    const run = (pool: InstanceType<typeof AntigravityWindowBurst>, payload: ProgressiveTaskPayload, receiver = contextFor(payload)) => {
        const result = pool.tryRun(payload, receiver.context);
        assert.ok(result, "candidate should be admitted");
        return result;
    };
    const active = () => sampleManagedWorkerActivity().counts.activeIsolatedWorkers;
    const turn = (tag: string, index: number, pad = "") => [
        { step_index: index * 2, type: "USER_INPUT", content: tag + index + pad },
        { step_index: index * 2 + 1, type: "PLANNER_RESPONSE", content: "答" + tag + index, status: "DONE" },
    ].map(row => JSON.stringify({ ...row, created_at: "2026-01-01T00:00:00Z" }) + "\n").join("");
    async function fixture(tag: string, paddedMiB = 0, sourceRoot = gui, conversationId = tag): Promise<string> {
        const directory = path.join(sourceRoot, "brain", conversationId, ".system_generated", "logs");
        await fs.mkdir(directory, { recursive: true });
        const filename = path.join(directory, "transcript_full.jsonl");
        const file = await fs.open(filename, "w");
        try {
            const pad = "x".repeat(1024 ** 2 - 200);
            for (let index = 0; index < paddedMiB; index++) await file.writeFile(turn(tag, index, pad));
            for (let index = 0; index < 6; index++) await file.writeFile(turn(tag, paddedMiB + index));
        } finally { await file.close(); }
        return filename;
    }
    async function assertLatest(payload: ProgressiveTaskPayload, result: string, expected: string): Promise<void> {
        const reply = JSON.parse(result);
        assert.equal(reply.taskId, payload.taskId);
        assert.equal(reply.ready.requestedRangeComplete, true, JSON.stringify({ tag: payload.request.conversationId, warnings: reply.ready.warnings }));
        assert.ok(path.relative(payload.directory, reply.ready.current.directory).startsWith("ranges" + path.sep));
        const cache = await openProgressiveCache({ root: reply.ready.current.directory, source: reply.ready.current.source });
        const output = await cache.readLatest({}, 4);
        assert.equal(output.rows.length, 4);
        assert.equal(output.rows[0]?.round.userMessage, expected);
        assert.deepEqual(await cache.locate(output.rows[0]!.ref), output.rows[0]);
    }

    async function readPublishedCache(payload: ProgressiveTaskPayload) {
        const ready = JSON.parse(await fs.readFile(path.join(payload.directory, "ready.json"), "utf8"));
        assert.ok(path.relative(payload.directory, ready.current.directory).startsWith("ranges" + path.sep));
        return openProgressiveCache({ root: ready.current.directory, source: ready.current.source });
    }

    async function waitForGone(pid: number): Promise<void> {
        const expires = Date.now() + 3_000;
        for (;;) {
            try { process.kill(pid, 0); }
            catch (error) {
                assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
                return;
            }
            assert.ok(Date.now() < expires, "isolated worker still exists after its actual parent exited");
            await delay(25);
        }
    }

    test("routes only initial built-in recent Antigravity requests", () => {
        const payload = makePayload("example");
        assert.equal(isAntigravityBurstRequest(payload), true);
        for (const request of [{ dataChain: "codex" }, { dataChain: "windsurf" }, { direction: "oldest" },
            { buildFull: true }, { fullFetchCache: true }, { forceRawCacheRebuild: true }, { initialRounds: 26 }] as const) {
            assert.equal(isAntigravityBurstRequest({ ...payload, request: { ...payload.request, ...request } }), false);
        }
        assert.equal(isAntigravityBurstRequest({ ...payload, phase: "full" }), false);
        const unavailable = new AntigravityWindowBurst(() => assert.fail("no fork without headroom"), () => false);
        assert.equal(unavailable.tryRun(payload, contextFor(payload).context), undefined);
    });

    test("anonymous A/B: two lanes, eight distinct owner/task pairs on the same source", { timeout: 30_000 }, async testContext => {
        const arm = process.env.MEMORY_STORE_TEST_WINDOW_ARM;
        if (arm !== "cold" && !antigravityBurstHasHeadroom()) { testContext.skip("not enough physical headroom for burst"); return; }
        const paddedMiB = Number(process.env.MEMORY_STORE_TEST_WINDOW_SAMPLE_MIB || "1");
        assert.ok(Number.isSafeInteger(paddedMiB) && paddedMiB >= 1 && paddedMiB <= 24);
        const filename = await fixture("bulk-", paddedMiB);
        const bytes = (await fs.stat(filename)).size;
        for (const name of arm === "cold" || arm === "burst" ? [arm] : ["cold", "burst"]) {
            const before = workers.length;
            let firstMs = Infinity;
            const started = performance.now();
            const pool = new AntigravityWindowBurst(() => createWorker());
            const job = async () => {
                const outputs: Array<{ payload: ProgressiveTaskPayload; result: string }> = [];
                for (let count = 0; count < 4; count++) {
                    const payload = makePayload("bulk-");
                    const result = await (name === "burst" ? run(pool, payload)
                        : runProgressiveWorker(payload, contextFor(payload).context, { target: { file: coldFile, execArgv: sourceArgs } }));
                    firstMs = Math.min(firstMs, performance.now() - started);
                    outputs.push({ payload, result });
                }
                return outputs;
            };
            const output = (await Promise.all([job(), job()])).flat();
            const endMs = performance.now() - started;
            pool.retireIdle();
            const spawned = workers.slice(before);
            await Promise.all(spawned.map(worker => worker.done));
            assert.equal(active(), 0);
            for (const { payload, result } of output) await assertLatest(payload, result, "bulk-" + (paddedMiB + 5));
            if (name === "burst") assert.ok(spawned.length < 8, "burst must save at least one real fork");
            console.log(JSON.stringify({ name, bytes, rounds: 4, correct: output.length, concurrency: 2,
                firstMs: Math.round(firstMs), endMs: Math.round(endMs), spawnCount: name === "burst" ? spawned.length : 8,
                rssPeakKiB: Math.max(0, ...spawned.map(worker => worker.peakRssKiB)), activeAfter: active() }));
        }
    });

    test("actual reused child rechecks source for different readers and sees an append", { timeout: 15_000 }, async () => {
        const before = workers.length;
        const firstFile = await fixture("left-");
        await fixture("right-");
        const pool = new AntigravityWindowBurst(() => createWorker(), () => true);
        const first = makePayload("left-");
        const second = makePayload("right-");
        const third = makePayload("left-");
        const old = await run(pool, first);
        assert.ok(active() > 0, "idle child still blocks managed drain");
        assert.ok(sampleManagedWorkerActivity().blockingReasons.includes("activeIsolatedWorkers"));
        const different = await run(pool, second);
        await fs.appendFile(firstFile, turn("left-", 6));
        const fresh = await run(pool, third);
        assert.equal(workers.length - before, 1);
        await workers[before]!.done;
        assert.equal(active(), 0);
        assert.ok(!sampleManagedWorkerActivity().blockingReasons.includes("activeIsolatedWorkers"));
        assert.equal(workers[before]!.closed, true);
        for (const [payload, result, expected] of [[first, old, "left-5"], [second, different, "right-5"], [third, fresh, "left-6"]] as const) {
            await assertLatest(payload, result, expected);
        }
    });

    test("real switch of the same conversation id never reuses a worker from the old source or store", { timeout: 15_000 }, async () => {
        const before = workers.length;
        const alternateGui = path.join(root, "alternate-gui");
        const conversationId = "same-id";
        await fixture("original-", 0, gui, conversationId);
        await fixture("alternate-", 0, alternateGui, conversationId);
        const oldDataRoot = process.env.MEMORY_STORE_DATA_ROOT;
        const pool = new AntigravityWindowBurst(() => createWorker(), () => true);
        try {
            const first = makePayload(conversationId);
            const original = await run(pool, first);
            assert.equal(workers[before]!.closed, false, "the first result left a reusable live worker");
            process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = alternateGui;
            const second = makePayload(conversationId);
            const switched = await run(pool, second);
            await workers[before]!.done;
            assert.equal(workers.length - before, 2, "source change must fork a new worker");
            assert.equal(workers[before + 1]!.closed, false);
            process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "alternate-data");
            const third = makePayload(conversationId);
            const sameSourceNewStore = await run(pool, third);
            assert.equal(workers.length - before, 3, "data-root-only change must invalidate the idle worker too");
            await assertLatest(first, original, "original-5");
            await assertLatest(second, switched, "alternate-5");
            await assertLatest(third, sameSourceNewStore, "alternate-5");
        } finally {
            await Promise.all(pool.retireIdle());
            await Promise.all(workers.slice(before).map(worker => worker.done));
            process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = gui;
            process.env.MEMORY_STORE_DATA_ROOT = oldDataRoot!;
        }
        assert.equal(active(), 0);
    });

    test("different callers interleave, idle retirement leaves busy work alone, and cancelled work resumes after exit", { timeout: 15_000 }, async () => {
        await fixture("cancel-left");
        await fixture("cancel-right");
        const before = workers.length;
        const pool = new AntigravityWindowBurst(() => createWorker(workers.length === before ? "held-range" : undefined), () => true);
        const cancelledPayload = makePayload("cancel-left");
        const otherPayload = makePayload("cancel-right");
        const receiver = contextFor(cancelledPayload);
        let reachedRange!: () => void;
        const rangeReady = new Promise<void>(resolve => { reachedRange = resolve; });
        receiver.context.updateProgress = event => {
            if (event.stage === "range-ready") reachedRange();
            return receiver.progress.push(String(event.stage));
        };
        const cancelled = assert.rejects(run(pool, cancelledPayload, receiver), /cancelled/u);
        const finished = await run(pool, otherPayload);
        await rangeReady;
        await Promise.all(pool.retireIdle());
        assert.equal(workers[before + 1]!.closed, true);
        assert.equal(workers[before]!.closed, false, "idle retirement must not disconnect the busy worker");
        assert.equal(active(), 1);
        receiver.state.cancelled = true;
        await cancelled;
        assert.equal(workers[before]!.closed, true);
        assert.equal(active(), 0);
        const retained = await readPublishedCache(cancelledPayload);
        const beforeResume = await retained.readLatest({}, 4);
        assert.equal((await retained.status()).state, "cancelled");
        assert.equal(beforeResume.rows[0]?.round.userMessage, "cancel-left5");
        await assertLatest(otherPayload, finished, "cancel-right5");
        const resume = { ...cancelledPayload, initialDeadlineAt: Date.now() + 6_000 };
        const resumed = await run(pool, resume, contextFor(resume, 2));
        await assertLatest(resume, resumed, "cancel-left5");
        assert.deepEqual(await retained.locate(beforeResume.rows[0]!.ref), beforeResume.rows[0]);
        await Promise.all(pool.retireIdle());
        await Promise.all(workers.slice(before).map(worker => worker.done));
        assert.equal(active(), 0);
    });

    test("real IPC rejects stale attempt/dispatch, cancels just one child, waits for close", { timeout: 15_000 }, async () => {
        const before = workers.length;
        let forks = 0;
        const pool = new AntigravityWindowBurst(() => createWorker(forks++ === 0 ? "stuck" : "sequence"), () => true);
        const blocked = makePayload("blocked");
        const receiver = contextFor(blocked);
        let reportRunning!: () => void;
        const stuckRunning = new Promise<void>(resolve => { reportRunning = resolve; });
        receiver.context.updateProgress = event => {
            if (event.stage === "running") reportRunning();
            return receiver.progress.push(String(event.stage));
        };
        try {
            const pending = run(pool, blocked, receiver);
            const cancelled = assert.rejects(pending, /cancelled/u);
            await stuckRunning;
            const healthy = makePayload("healthy");
            const first = contextFor(healthy);
            await run(pool, healthy, first);
            debug("first healthy returned");
            assert.deepEqual(first.progress, ["current"]);
            receiver.state.cancelled = true;
            const second = contextFor(healthy, 2);
            await run(pool, healthy, second);
            debug("second healthy returned");
            assert.deepEqual(second.progress, ["current"]);
            assert.equal(forks, 2);
            assert.ok(active() > 0);
            await cancelled;
            assert.equal(workers[before]!.closed, true);
            assert.equal(active(), 0);
        } finally {
            await Promise.all(pool.retireIdle());
            await Promise.all(workers.slice(before).map(worker => worker.done));
        }
    });

    test("failure never replays and peak RSS retires the child before releasing its slot", { timeout: 15_000 }, async () => {
        for (const mode of ["crash", "wrong-body", "high"] as const) {
            const before = workers.length;
            const pool = new AntigravityWindowBurst(() => createWorker(mode), () => true);
            const payload = makePayload(mode);
            const result = run(pool, payload);
            assert.equal(active(), 1);
            if (mode === "high") {
                await delay(40);
                assert.equal(active(), 1);
                assert.equal(JSON.parse(await result).taskId, payload.taskId);
            } else {
                await assert.rejects(result, mode === "crash" ? /disconnected|without a result/u : /Invalid .* result/u);
            }
            assert.equal(workers.length - before, 1);
            assert.equal(workers[before]!.closed, true);
            assert.equal(active(), 0);
        }
    });

    test("force-stop failure remains visible and blocks until this child is confirmed gone", { timeout: 10_000 }, async () => {
        const before = workers.length;
        const pool = new AntigravityWindowBurst(() => createWorker("stuck"), () => true);
        const payload = makePayload("failed-retire");
        const receiver = contextFor(payload);
        let reportRunning!: () => void;
        let reportFailure!: () => void;
        const running = new Promise<void>(resolve => { reportRunning = resolve; });
        const failed = new Promise<void>(resolve => { reportFailure = resolve; });
        receiver.context.updateProgress = event => {
            if (event.stage === "running") reportRunning();
            if (event.stage === "cleanup_failed") reportFailure();
            return receiver.progress.push(String(event.stage));
        };
        const pending = run(pool, payload, receiver);
        let settled = false;
        void pending.then(() => { settled = true; }, () => { settled = true; });
        const rejected = assert.rejects(pending, /cleanup unconfirmed/u);
        const { child } = workers[before]!;
        const kill = child.kill;
        child.kill = () => false;
        try {
            await running;
            receiver.state.cancelled = true;
            await failed;
            assert.equal(settled, false, "no release or retry before verified exit");
            assert.equal(workers[before]!.closed, false);
            assert.equal(active(), 1);
            assert.ok(sampleManagedWorkerActivity().blockingReasons.includes("antigravityWindowWorkerExitUnverified"));
        } finally {
            child.kill = kill;
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
        await rejected;
        assert.equal(workers[before]!.closed, true);
        assert.equal(active(), 0);
        assert.ok(!sampleManagedWorkerActivity().blockingReasons.includes("antigravityWindowWorkerExitUnverified"));
    });

    async function waitForOwnerMessage(owner: ChildProcess, exited: Promise<unknown[]>): Promise<{ pid?: number; type?: string; stage?: string }> {
        const outcome = await Promise.race([
            once(owner, "message").then(([message]) => ({ kind: "message" as const, message: message as { pid?: number; type?: string; stage?: string } })),
            exited.then(([code, signal]) => ({ kind: "exit" as const, code, signal })),
        ]);
        if (outcome.kind === "exit") {
            assert.fail(`owner exited before reporting child state (code=${String(outcome.code)}, signal=${String(outcome.signal)})`);
        }
        if (outcome.message.type === "child-exit") {
            assert.fail(`child exited before reporting target stage: ${JSON.stringify(outcome.message)}`);
        }
        return outcome.message;
    }

    test("actual idle child exits on abrupt parent loss", { timeout: 12_000 }, async () => {
        await fixture("parent-loss");
        const owner = createWorker("owner-loss");
        const exited = once(owner, "exit");
        const payload = makePayload("parent-loss");
        owner.send({ type: "run", payload, key: {
            taskId: payload.taskId, attemptId: contextFor(payload).context.taskId, dispatchId: randomUUID(),
        } });
        try {
            const message = await waitForOwnerMessage(owner, exited);
            assert.equal(message.type, "result");
            assert.equal(typeof message.pid, "number");
            assert.ok(owner.kill("SIGKILL"));
            await exited;
            await waitForGone(message.pid!);
        } finally {
            if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
        }
    });

    test("actual busy child exits on abrupt parent loss without losing its range or blocking resume", { timeout: 20_000 }, async () => {
        await fixture("busy-parent-loss");
        const owner = createWorker("owner-loss-busy");
        const exited = once(owner, "exit");
        const payload = makePayload("busy-parent-loss");
        owner.send({ type: "run", payload, key: {
            taskId: payload.taskId, attemptId: contextFor(payload).context.taskId, dispatchId: randomUUID(),
        } });
        try {
            const message = await waitForOwnerMessage(owner, exited);
            assert.equal(message.type, "progress");
            assert.equal(message.stage, "range-ready");
            assert.equal(typeof message.pid, "number");
            const cache = await readPublishedCache(payload);
            assert.equal((await cache.status()).state, "running", "the real writer is still active when the owner dies");
            const published = (await cache.readLatest({}, 4)).rows[0]!;
            assert.equal(published.round.userMessage, "busy-parent-loss5");
            const stoppedAt = performance.now();
            assert.ok(owner.kill("SIGKILL"));
            await exited;
            await waitForGone(message.pid!);
            const exitMs = Math.round(performance.now() - stoppedAt);
            const stateAfterExit = (await cache.status()).state;
            assert.ok(stateAfterExit === "cancelled" || (process.platform === "win32" && stateAfterExit === "running"));
            assert.deepEqual(await cache.locate(published.ref), published);
            const pool = new AntigravityWindowBurst(() => createWorker(), () => true);
            const resume = { ...payload, initialDeadlineAt: Date.now() + 12_000 };
            try {
                await assertLatest(resume, await run(pool, resume, contextFor(resume, 2)), "busy-parent-loss5");
                if ((await cache.status()).state === "running") {
                    const writer = await cache.beginWrite();
                    await cache.release(writer);
                }
                assert.deepEqual(await cache.locate(published.ref), published);
            } finally {
                await Promise.all(pool.retireIdle());
            }
            assert.equal(active(), 0);
            console.log(JSON.stringify({ busyParentLoss: { exitMs, stateAfterExit, resumed: true, fixedRefReadable: true } }));
        } finally {
            if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
        }
    });
}

if (fixtureMode) await runProtocolFixture(fixtureMode);
else await runSuite();
