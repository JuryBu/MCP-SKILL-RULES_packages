import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import { basename } from "node:path";
import test from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";

function setEnv(name, value) {
    const previous = process.env[name];
    process.env[name] = value;
    return () => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
    };
}

const restoreMonitor = setEnv("SANDBOX_WINDOWS_JOB_RUNNER_PATH", process.execPath + ".fixture-missing");
const restoreMode = setEnv("SANDBOX_ADMISSION_MODE", "fixed");
const { resourceAdmission } = await import("../src/resource-admission-runtime.ts");
const { startServer } = await import("../src/opencode/native.ts");
const { OpenCodePool } = await import("../src/opencode/pool.ts");
restoreMode();
restoreMonitor();

const windows = { skip: process.platform !== "win32" };
const MiB = 1024 * 1024;
const bootOptions = overrides => ({ cwd: process.cwd(), ownerId: "opencode-process-220", signal: new AbortController().signal,
    retry() {}, onPhase() {}, ...overrides });

function nativeFixture(context) {
    const restorePath = setEnv("SANDBOX_OPENCODE_PATH", process.execPath);
    const restoreRunner = setEnv("SANDBOX_WINDOWS_JOB_RUNNER_PATH", process.execPath);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
    const launched = Promise.withResolvers();
    const cancellation = Promise.withResolvers();
    const baseline = resourceAdmission.getState();
    const filesRemoved = [];
    let lease;
    let metadataPath;
    let metadata;
    const originalRead = fs.readFileSync;
    const originalRemove = fs.rmSync;
    context.mock.method(resourceAdmission, "acquire", async () => (lease = resourceAdmission.adopt(256)));
    context.mock.method(childProcess, "spawn", (_executable, args) => {
        const marker = args.indexOf("--metadata");
        if (marker !== -1) metadataPath = args[marker + 1];
        launched.resolve();
        return child;
    });
    context.mock.method(net, "createServer", () => Object.assign(new EventEmitter(), {
        listen(_port, _host, ready) { queueMicrotask(ready); }, address: () => ({ port: 43912 }), close: queueMicrotask,
    }));
    context.mock.method(globalThis, "fetch", async (_url, options) => options?.headers?.authorization
        ? Response.json({ data: { ready: true } }) : new Response(null, { status: 401 }));
    context.mock.method(fs, "readFileSync", (file, ...args) => {
        if (file === metadataPath) {
            if (!metadata) throw new Error("fixture metadata unavailable");
            return JSON.stringify(metadata);
        }
        return originalRead(file, ...args);
    });
    context.mock.method(fs, "rmSync", (file, ...args) => {
        if (metadataPath && (file === metadataPath || file === `${metadataPath}.control`)) filesRemoved.push(basename(file));
        else originalRemove(file, ...args);
    });
    const originalWrite = fsPromises.writeFile;
    context.mock.method(fsPromises, "writeFile", async (file, ...args) => {
        if (!metadataPath || file !== `${metadataPath}.control`) return originalWrite(file, ...args);
        cancellation.resolve(args);
    });
    syncBuiltinESMExports();
    context.after(() => {
        lease?.release();
        context.mock.restoreAll();
        syncBuiltinESMExports();
        restorePath();
        restoreRunner();
    });
    return {
        child, launched: launched.promise, cancellation: cancellation.promise, baseline, filesRemoved,
        setMetadata(value) { metadata = value; },
        start(announce = true) {
            child.pid = 4815;
            child.emit("spawn");
            if (announce) child.stdout.emit("data", Buffer.from("ready on http://127.0.0.1:43912"));
        },
    };
}

const confirmed = { peakMemoryBytes: 0, memoryLimitHit: false, childExitCode: 0, commandStarted: true,
    terminalConfirmed: true, activeProcessesAtRelease: 0, cleanupState: "released" };

test("a pre-spawn EACCES returns without close and releases the permit once", async context => {
    const fake = nativeFixture(context);
    const result = startServer(bootOptions()).then(server => ({ server }), error => ({ error }));
    await fake.launched;
    fake.child.emit("error", Object.assign(new Error("fixture spawn"), { code: "EACCES" }));
    try {
        const reply = await Promise.race([result, delay(350, "awaiting close")]);
        assert.notEqual(reply, "awaiting close");
        assert.equal(reply.error?.code, "OPENCODE_START_FAILED");
        assert.equal(resourceAdmission.getState().activeLeases, fake.baseline.activeLeases);
    } finally {
        fake.child.emit("close", -1);
        await result;
    }
    assert.equal(resourceAdmission.getState().activeLeases, fake.baseline.activeLeases);
});

test("after spawn, errors do not replace cancellation or confirmed tree release", windows, async context => {
    const fake = nativeFixture(context);
    const pending = startServer(bootOptions());
    await fake.launched;
    fake.start();
    const server = await pending;
    let finished = false;
    const stop = server.stop().then(() => { finished = true; });
    try {
        const [request, flags] = await fake.cancellation;
        assert.equal(request, "cancel");
        assert.equal(flags.flag, "wx");
        fake.child.emit("error", new Error("first post-spawn error"));
        fake.child.emit("error", new Error("second post-spawn error"));
        await tick();
        assert.equal(finished, false);
        assert.equal(resourceAdmission.getState().activeLeases, fake.baseline.activeLeases + 1);
    } finally {
        fake.setMetadata(confirmed);
        fake.child.emit("close", 0);
        await stop;
    }
    assert.equal((await server.closed).stopped, true);
    assert.equal(resourceAdmission.getState().activeLeases, fake.baseline.activeLeases);
    assert.equal(fake.filesRemoved.length, 2);
});

test("runner close with a live tree does not release its permit or discard the receipt", windows, async context => {
    const fake = nativeFixture(context);
    const pending = startServer(bootOptions());
    await fake.launched;
    fake.start();
    const server = await pending;
    fake.setMetadata({ ...confirmed, activeProcessesAtRelease: 1 });
    fake.child.emit("close", 1);
    assert.equal((await server.closed).stopped, false);
    assert.equal(server.alive, false);
    assert.equal(resourceAdmission.getState().activeLeases, fake.baseline.activeLeases + 1);
    assert.equal(fake.filesRemoved.length, 0);
    await server.stop();
});

test("runner closes before readiness without tree confirmation: no automatic boot retry", windows, async context => {
    const fake = nativeFixture(context);
    const fault = assert.rejects(startServer(bootOptions()), { code: "OPENCODE_START_FAILED", retryable: false });
    await fake.launched;
    fake.start(false);
    fake.child.emit("close", 1);
    await fault;
    assert.equal(resourceAdmission.getState().activeLeases, fake.baseline.activeLeases + 1);
});

test("the Windows tree sample is charged to local admission until confirmed exit", windows, async context => {
    const fake = nativeFixture(context);
    const pending = startServer(bootOptions());
    await fake.launched;
    fake.start();
    const server = await pending;
    const peakMB = fake.baseline.limits.hardLimitMB + 1;
    fake.setMetadata({ ...confirmed, peakMemoryBytes: peakMB * MiB, terminalConfirmed: false });
    try {
        await delay(1_100);
        const state = resourceAdmission.getState();
        assert.equal(state.observedMemoryMB, fake.baseline.observedMemoryMB + peakMB);
        assert.equal(state.hardLimitExceeded, true);
    } finally {
        fake.setMetadata({ ...confirmed, peakMemoryBytes: peakMB * MiB });
        fake.child.emit("close", 0);
    }
    assert.equal((await server.closed).peakBytes, peakMB * MiB);
    assert.equal(resourceAdmission.getState().observedMemoryMB, fake.baseline.observedMemoryMB);
});

test("concurrent callers arriving before the same cold boot charge startup to only one", async () => {
    const ready = Promise.withResolvers();
    let boots = 0;
    const pool = new OpenCodePool(() => { boots++; return ready.promise; }, 60_000, () => true);
    try {
        const use = () => pool.use("same", false, bootOptions(), async (_server, reused) => reused);
        const first = use();
        const second = use();
        ready.resolve({ alive: true, async stop() {} });
        assert.deepEqual(await Promise.all([first, second]), [false, true]);
        assert.equal(boots, 1);
    } finally { await pool.close(); }
});

test("an arrival at a failed boot boundary does not reuse the rejected startup", async () => {
    const started = Promise.withResolvers();
    const ready = Promise.withResolvers();
    let boots = 0;
    const pool = new OpenCodePool(async () => {
        if (++boots === 1) { started.resolve(); return ready.promise; }
        return { alive: true, async stop() {} };
    }, 60_000, () => true);
    try {
        const use = () => pool.use("same", false, bootOptions(), async (_server, reused) => reused);
        const waiting = Promise.all([assert.rejects(use(), /bad boot/), assert.rejects(use(), /bad boot/)]);
        await started.promise;
        const retry = pool.slots.get("same").pending.catch(use);
        ready.reject(new Error("bad boot"));
        await waiting;
        assert.equal(await retry, false);
        assert.equal(boots, 2);
        assert.equal(await use(), true);
    } finally { await pool.close(); }
});

test("an invalidated slot drains in-flight work without evicting its replacement", async () => {
    const { OpenCodeFault } = await import("../src/opencode/contract.ts");
    const ready = Promise.withResolvers();
    const done = Promise.withResolvers();
    const stopped = [];
    let boots = 0;
    const pool = new OpenCodePool(async () => {
        const number = ++boots;
        return { number, alive: true, async stop() { stopped.push(number); } };
    }, 60_000, () => true);
    const use = work => pool.use("same", false, bootOptions(), work);
    const first = use(async server => { ready.resolve(); await done.promise; return server.number; });
    try {
        await ready.promise;
        await assert.rejects(use(async () => { throw new OpenCodeFault("OPENCODE_TOOL_POLICY", "bad", "fixture"); }));
        assert.deepEqual(stopped, []);
        assert.equal(await use(async server => server.number), 2);
        done.resolve();
        assert.equal(await first, 1);
        assert.deepEqual(stopped, [1]);
        assert.equal(await use(async server => server.number), 2);
    } finally {
        done.resolve();
        await first;
        await pool.close();
    }
    assert.deepEqual(stopped, [1, 2]);
});

test("a cancelled cold-boot caller no longer receives startup phases or retries", async () => {
    const ready = Promise.withResolvers();
    const launched = Promise.withResolvers();
    const cancel = new AbortController();
    const callbacks = [];
    const pool = new OpenCodePool(input => { launched.resolve(input); return ready.promise; }, 60_000, () => true);
    try {
        const first = pool.use("same", false, bootOptions({ signal: cancel.signal,
            onPhase: phase => callbacks.push(phase), retry: info => callbacks.push(info.reason) }), async () => "cancelled");
        const second = pool.use("same", false, bootOptions(), async (_server, reused) => reused);
        const boot = await launched.promise;
        boot.onPhase("initial phase");
        await tick();
        const rejected = assert.rejects(first, { name: "AbortError" });
        cancel.abort();
        await rejected;
        assert.equal(boot.signal.aborted, false);
        boot.onPhase("stale phase");
        boot.retry({ reason: "stale retry", retryAfterMs: 1, retryNumber: 1 });
        ready.resolve({ alive: true, async stop() {} });
        const reused = await second;
        assert.deepEqual(callbacks, ["initial phase"]);
        assert.equal(reused, true);
    } finally {
        ready.resolve({ alive: true, async stop() {} });
        await pool.close();
    }
});

test("delayed boot callbacks stop when the boot has settled, without aborting its caller", async () => {
    const callbacks = [];
    let startup;
    const pool = new OpenCodePool(async input => {
        startup = input;
        input.onPhase("initial phase");
        return { alive: true, async stop() {} };
    }, 60_000, () => true);
    try {
        const options = bootOptions({ onPhase: phase => callbacks.push(phase), retry: info => callbacks.push(info.reason) });
        await pool.use("same", false, options, async () => {
            assert.equal(options.signal.aborted, false);
            startup.onPhase("stale phase");
            startup.retry({ reason: "stale retry", retryAfterMs: 1, retryNumber: 1 });
        });
        assert.deepEqual(callbacks, ["initial phase"]);
    } finally { await pool.close(); }
});

test("shutdown waits for a pressure retirement even after the service leaves the reuse pool", async () => {
    const pressure = Promise.withResolvers();
    const stopping = Promise.withResolvers();
    const release = Promise.withResolvers();
    let stops = 0;
    let shutdown;
    const pool = new OpenCodePool(async () => ({ alive: true, probeIdle: () => pressure.promise, async stop() {
        stops++;
        stopping.resolve();
        await release.promise;
    } }), 60_000, () => true);
    try {
        assert.equal(await pool.use("same", false, bootOptions(), async () => "done"), "done");
        assert.equal(pool.size, 1);
        pressure.resolve(false);
        await stopping.promise;
        assert.equal(pool.size, 0);
        let finished = false;
        shutdown = pool.close().then(() => { finished = true; });
        await tick();
        assert.equal(finished, false);
    } finally {
        pressure.resolve(false);
        release.resolve();
        await (shutdown ?? pool.close());
    }
    assert.equal(stops, 1);
});

test("local idle retirement uses existing pressure and recovery state even when physical RAM is free", async context => {
    const initial = resourceAdmission.getState();
    const healthy = { ...initial, activeReservedMB: 100, pressureLevel: "green", queued: 0, recoveryPending: false,
        lowMemorySignaled: false, hardLimitExceeded: false };
    let snapshot = healthy;
    context.mock.method(os, "freemem", () => (initial.limits.yellowPhysicalMemoryMB + 10_000) * MiB);
    context.mock.method(resourceAdmission, "getState", () => snapshot);
    syncBuiltinESMExports();
    context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
    for (const [change, expected] of [
        [{}, true], [{ pressureLevel: "yellow", commitAvailableMemoryMB: 2000 }, false],
        [{ pressureLevel: "yellow" }, false], [{ recoveryPending: true }, false],
        [{ activeReservedMB: initial.limits.admissionLimitMB }, false], [{ queued: 1 }, false],
    ]) {
        snapshot = { ...healthy, ...change };
        let stops = 0;
        const pool = new OpenCodePool(async () => ({ alive: true, async stop() { stops++; } }));
        try {
            await pool.use("same", false, bootOptions(), async () => {});
            assert.equal(pool.size, Number(expected), JSON.stringify(change));
            assert.equal(stops, Number(!expected));
        } finally { await pool.close(); }
        assert.equal(stops, 1);
    }
});
