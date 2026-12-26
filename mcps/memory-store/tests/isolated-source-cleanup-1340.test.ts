import assert from "node:assert/strict";
import childProcess, { ChildProcess, type ForkOptions, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate as nextImmediate, setTimeout as delay } from "node:timers/promises";
import test, { after, mock } from "node:test";
import { z } from "zod";
import type { WindowsIsolatedSourceJobReceipt } from "../src/isolated-source-cleanup.js";
import type { IsolatedSourceOptions } from "../src/conversation-isolated-source.js";

process.env.MEMORY_STORE_MANAGED_BY_RUST = "1";
process.env.MEMORY_STORE_SOURCE_WORKERS = "2";
const tempParent = path.resolve(os.tmpdir());
const tempRoot = fs.mkdtempSync(path.join(tempParent, "ms-isolated-source-job-1340-"));
process.env.TEMP = tempRoot;
process.env.TMP = tempRoot;
process.env.TMPDIR = tempRoot;
process.env.TSX_DISABLE_CACHE = "1";
process.env.MEMORY_STORE_DATA_ROOT = path.join(tempRoot, "data");
process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = path.join(tempRoot, "gui");
process.env.MEMORY_STORE_ANTIGRAVITY_CLI_ROOT = path.join(tempRoot, "cli");
delete process.env.MEMORY_STORE_ANTIGRAVITY_PB_ACTIVE_ROOT;
delete process.env.MEMORY_STORE_ANTIGRAVITY_PB_IMPLICIT_ROOT;
const { runIsolatedSource } = await import("../src/conversation-isolated-source.js");
const { sampleManagedWorkerActivity } = await import("../src/managed-worker-activity.js");
const { runWindowsIsolatedSourceJob } = await import("../src/isolated-source-job.js");
const { ensureWindowsJobRunner, spawnWindowsJobProcess } = await import("../src/windows-job-process.js");
const { isolatedSourceMaxFrameBytes, readIsolatedSourceFrames, reserveIsolatedSourceProtocolOutput } = await import("../src/isolated-source-job-protocol.js");
after(async () => {
    assert.equal(path.dirname(path.resolve(tempRoot)), tempParent);
    assert.match(path.basename(tempRoot), /^ms-isolated-source-job-1340-/);
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
});
const windows = { skip: process.platform !== "win32" };
const target = { file: import.meta.filename };
const isBlocked = (): boolean => sampleManagedWorkerActivity().blockingReasons.includes("isolatedSourceTreeUnverified");
const count = (): number => sampleManagedWorkerActivity().counts.activeIsolatedWorkers;

function deferred<Value>() {
    let resolve!: (result: Value) => void;
    const promise = new Promise<Value>(done => { resolve = done; });
    return { promise, resolve };
}

function worker(pid = 41000) {
    const child = new ChildProcess();
    Object.defineProperty(child, "pid", { value: pid });
    const sent = deferred<void>();
    const disconnected = deferred<void>();
    const send = mock.fn(() => { sent.resolve(); return true; });
    const kill = mock.fn(() => true);
    Object.assign(child, {
        connected: true,
        send,
        kill,
        disconnect: () => {
            if (!child.connected) return;
            Object.assign(child, { connected: false });
            child.emit("disconnect");
            disconnected.resolve();
        },
    });
    const exit = (code = 0) => { Object.assign(child, { exitCode: code }); child.emit("exit", code, null); };
    const close = (code = child.exitCode ?? 0) => {
        if (child.exitCode === null) exit(code);
        child.disconnect();
        child.emit("close", code, null);
    };
    return { child, send, sent: sent.promise, disconnected: disconnected.promise, kill, exit, close };
}

function replaceFork(replacement: typeof childProcess.fork) {
    const fork = mock.method(childProcess, "fork", replacement);
    syncBuiltinESMExports();
    return () => { fork.mock.restore(); syncBuiltinESMExports(); };
}

function observedJob() {
    const receipt = deferred<WindowsIsolatedSourceJobReceipt | undefined>();
    const verify = mock.fn((_owner: ChildProcess) => receipt.promise);
    return { receipt, verify, options: { target, verifyWindowsIsolatedSourceJob: verify } satisfies IsolatedSourceOptions };
}

function spawnIpcFixture(script: string) {
    return replaceFork(((_file: string, _args: readonly string[], options: ForkOptions & { windowsHide?: boolean }) => {
        assert.equal(options.windowsHide, true);
        assert.equal(options.detached, false);
        return childProcess.spawn(process.execPath, ["-e", script], {
            windowsHide: options.windowsHide, serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
    }) as typeof childProcess.fork);
}

function realJobFixture(mode: "normal" | "orphan" | "hold" | "junk", onReady: (descendant: number) => void,
    signal?: AbortSignal, stopped: () => Error | undefined = () => undefined) {
    const program = String.raw`const assert = require('node:assert/strict');
const { serialize } = require('node:v8');
const { spawn } = require('node:child_process');
const mode = ${JSON.stringify(mode)};
function emit(value) { const body = serialize(value); const header = Buffer.alloc(8); header.writeUInt32LE(0x314a534d,0); header.writeUInt32LE(body.length,4); return process.stdout.write(Buffer.concat([header,body])); }
process.stdin.resume();
process.stdin.once('end',() => {
  if (mode === 'junk') { process.stdout.write('unexpected output\n'); return; }
  let descendant = 0;
  if (mode === 'orphan' || mode === 'hold') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { detached:true, windowsHide:true, stdio:'ignore' });
    assert.ok(child.pid); child.unref(); descendant = child.pid;
  }
  process.stderr.write('fixture stderr\n');
  emit({ descendant, tty: Boolean(process.stdout.isTTY || process.stdin.isTTY) });
  if (mode === 'hold') setTimeout(() => {}, 12000);
  if (mode === 'orphan') setTimeout(() => process.exit(0), 100);
});`;
    return runWindowsIsolatedSourceJob(import.meta.filename, ["-e", program], () => ({ type: "run" }), {
        signal, stopped,
        aborted: () => Object.assign(new Error("fixture abort"), { code: "FIXTURE_ABORT" }),
        shutdown: () => new Error("fixture shutdown"),
        hold: () => () => {},
        onMessage: message => {
            const status = message as { descendant: number; tty: boolean };
            assert.equal(status.tty, false);
            assert.ok(count() > 0);
            onReady(status.descendant);
        },
    });
}

async function readManagedWorkerStatus() {
    const [{ Server }, { Client }, { InMemoryTransport }, { registerManagedWorkerControl }] = await Promise.all([
        import("@modelcontextprotocol/sdk/server/index.js"), import("@modelcontextprotocol/sdk/client/index.js"),
        import("@modelcontextprotocol/sdk/inMemory.js"), import("../src/managed-worker-control.js"),
    ]);
    const server = new Server({ name: "source-job-test-worker", version: "0.0.0" });
    const client = new Client({ name: "source-job-test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    registerManagedWorkerControl(server, () => ({ providerReady: true, recordReady: true, closing: false }));
    try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        return await client.request({ method: "memory-store/workerStatus" }, z.object({ canDrain: z.boolean(), blockingReasons: z.array(z.string()) }).passthrough());
    } finally {
        await client.close();
        await server.close();
    }
}

const runnerCache = path.join(tempRoot, "memory-store-windows-job-runner");
const nativeSource = new URL("../native/windows-model-runner.cs", import.meta.url);

function watchRunner(inspect: (command: string, args: readonly string[], options: SpawnOptions) => ReturnType<typeof childProcess.spawn>) {
    const original = childProcess.spawn;
    const replacement = mock.method(childProcess, "spawn", ((command: string, args: readonly string[], options: SpawnOptions) =>
        path.dirname(command) === runnerCache && path.basename(command).startsWith("runner-")
            ? inspect(command, args, options) : original(command, args, options)) as typeof childProcess.spawn);
    syncBuiltinESMExports();
    return () => { replacement.mock.restore(); syncBuiltinESMExports(); };
}

async function waitUntil(check: () => boolean, milliseconds = 3000) {
    const until = performance.now() + milliseconds;
    while (!check() && performance.now() < until) await delay(10);
    assert.ok(check(), "fixture did not reach the expected state");
}

test("Windows: cold compile recovers only an expired and unowned Job cache lock", { ...windows, timeout: 18000 }, async () => {
    fs.mkdirSync(runnerCache, { recursive: true });
    const hash = createHash("sha256").update("memory-store-windows-job-v1\n").update(fs.readFileSync(nativeSource)).digest("hex");
    const runner = path.join(runnerCache, `runner-${hash}.exe`);
    const expired = new Date(Date.now() - 120_000);
    const lockOwner = childProcess.spawn(process.execPath, ["-e", String.raw`const fs = require('node:fs');
const fd = fs.openSync(process.argv[1], 'wx');
const stale = new Date(Date.now() - 120000);
fs.futimesSync(fd, stale, stale);
setTimeout(() => {}, 10000);`, runner + ".lock"], { windowsHide: true, stdio: "ignore" });
    const ownerClosed = new Promise<void>(resolve => lockOwner.once("close", () => resolve()));
    try {
        await waitUntil(() => fs.existsSync(runner + ".lock") && Date.now() - fs.statSync(runner + ".lock").mtimeMs > 11000);
    } finally {
        lockOwner.kill();
        await ownerClosed;
    }
    assert.equal(fs.statSync(runner + ".lock").size, 0);
    fs.utimesSync(runner + ".lock", expired, expired);
    const options = { deadlineAt: Date.now() + 12_000 };
    assert.deepEqual(await Promise.all([ensureWindowsJobRunner(options), ensureWindowsJobRunner(options)]), [runner, runner]);
    assert.equal(fs.existsSync(runner + ".lock"), false);
    for (const kind of ["held", "fresh", "nonempty"] as const) {
        const lockPath = path.join(runnerCache, `runner-${kind.padEnd(64, "0").replace(/[^a-f0-9]/gu, "0")}.exe.lock`);
        const lock = fs.openSync(lockPath, "wx");
        try {
            if (kind === "nonempty") fs.writeFileSync(lock, "unknown owner");
            if (kind !== "fresh") fs.futimesSync(lock, expired, expired);
            if (kind !== "held") fs.closeSync(lock);
            const reaper = childProcess.spawnSync(runner, ["--reap-compile-lock", lockPath], { windowsHide: true, timeout: 3000, encoding: "utf8" });
            assert.ifError(reaper.error);
            assert.equal(reaper.status, 1, kind);
            assert.equal(fs.readFileSync(lockPath, "utf8"), kind === "nonempty" ? "unknown owner" : "");
        } finally { if (kind === "held") fs.closeSync(lock); }
    }
});

test("Windows: native Assign and Resume failures publish clear receipts only after verification", { ...windows, timeout: 18000 }, async () => {
    const source = fs.readFileSync(nativeSource, "utf8");
    const framework = path.join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET");
    const compiler = ["Framework64", "Framework"].map(folder => path.join(framework, folder, "v4.0.30319", "csc.exe")).find(candidate => fs.existsSync(candidate));
    assert.ok(compiler);
    const cleanupStart = "if (process == IntPtr.Zero) return true;";
    const move = "File.Move(temporary, statusPath);";
    const originalSpawn = childProcess.spawn;
    for (const operation of ["AssignProcessToJobObject", "ResumeThread"] as const) {
        const call = operation === "AssignProcessToJobObject" ? "AssignProcessToJobObject(job, process.hProcess)" : "ResumeThread(process.hThread)";
        assert.ok(source.includes(call) && source.includes(cleanupStart) && source.includes(move));
        const fixture = source.replace(call, operation === "AssignProcessToJobObject" ? "AssignProcessToJobObject(IntPtr.Zero, process.hProcess)" : "ResumeThread(IntPtr.Zero)")
            .replace(cleanupStart, `${cleanupStart}
        string gate = Environment.GetEnvironmentVariable("MEMORY_STORE_JOB_TEST_GATE");
        File.WriteAllText(gate + ".ready", "created");
        Stopwatch wait = Stopwatch.StartNew();
        while (!File.Exists(gate) && wait.ElapsedMilliseconds < 4000) Thread.Sleep(10);`)
            .replace(move, `string gate = Environment.GetEnvironmentVariable("MEMORY_STORE_JOB_TEST_GATE");
        File.WriteAllText(gate + ".staged", temporary);
        Stopwatch wait = Stopwatch.StartNew();
        while (!File.Exists(gate + ".publish") && wait.ElapsedMilliseconds < 4000) Thread.Sleep(10);
        ${move}`);
        const root = path.join(tempRoot, operation);
        fs.mkdirSync(root);
        const fixtureSource = path.join(root, "fault.cs");
        const fixtureRunner = path.join(root, "fault.exe");
        const gate = path.join(root, "continue");
        const executed = path.join(root, "executed");
        fs.writeFileSync(fixtureSource, fixture, "utf8");
        const build = childProcess.spawnSync(compiler, ["/nologo", "/target:exe", `/out:${fixtureRunner}`, fixtureSource],
            { cwd: root, windowsHide: true, timeout: 6000, encoding: "utf8" });
        assert.ifError(build.error);
        assert.equal(build.status, 0, build.stdout + build.stderr);
        let receipt: string | undefined;
        const restore = watchRunner((_command, args, options) => {
            receipt = args[0];
            return originalSpawn(fixtureRunner, args, { ...options, env: { ...process.env, MEMORY_STORE_JOB_TEST_GATE: gate } });
        });
        const outcome = spawnWindowsJobProcess(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", executed],
            { deadlineAt: Date.now() + 7000 }).then(() => undefined, error => error as Error & { launchMayHaveStarted?: boolean });
        try {
            await waitUntil(() => fs.existsSync(gate + ".ready"));
            assert.ok(receipt && !fs.existsSync(receipt));
            assert.ok(count() > 0);
            fs.writeFileSync(gate, "");
            await waitUntil(() => fs.existsSync(gate + ".staged"));
            const staged = fs.readFileSync(gate + ".staged", "utf8");
            assert.match(fs.readFileSync(staged, "utf8"), /^error:not-started-cleared:Win32Exception:\d+$/u);
            assert.ok(!fs.existsSync(receipt));
            assert.ok(count() > 0);
        } finally {
            fs.writeFileSync(gate, "");
            fs.writeFileSync(gate + ".publish", "");
            await outcome;
            restore();
        }
        const error = await outcome;
        assert.ok(error);
        assert.match(error.message, /error:not-started-cleared:Win32Exception:\d+/u);
        assert.notEqual(error.launchMayHaveStarted, true);
        assert.equal(fs.existsSync(executed), false);
        assert.equal(count(), 0);
        assert.deepEqual(sampleManagedWorkerActivity().blockingReasons, []);
    }
});

test("framed Job transport handles fragmented input, backpressure and bounded headers", async () => {
    const stream = new PassThrough();
    const diagnostics = new PassThrough();
    const fragments: Buffer[] = [];
    stream.on("data", chunk => fragments.push(chunk));
    const write = reserveIsolatedSourceProtocolOutput(stream, diagnostics);
    stream.write("ordinary diagnostic");
    assert.equal(String(diagnostics.read()), "ordinary diagnostic");
    const payload = { text: "分片".repeat(42000), buffer: Buffer.from([4, 5]), value: 37n };
    await Promise.all([write(payload), write({ type: "complete" })]);
    const input = new PassThrough();
    const values: unknown[] = [];
    const finished = new Promise<void>((resolve, reject) => readIsolatedSourceFrames(input, value => values.push(value), reject, resolve));
    const bytes = Buffer.concat(fragments);
    for (let offset = 0; offset < bytes.length; offset += 127) input.write(bytes.subarray(offset, offset + 127));
    input.end();
    await finished;
    assert.deepEqual(values, [payload, { type: "complete" }]);
    const overLimit = new PassThrough();
    const rejected = new Promise<void>(resolve => readIsolatedSourceFrames(overLimit, () => assert.fail("oversized frame parsed"), error => {
        assert.match(error.message, /length/);
        resolve();
    }));
    const header = Buffer.alloc(8);
    header.writeUInt32LE(0x314a534d, 0);
    header.writeUInt32LE(isolatedSourceMaxFrameBytes + 1, 4);
    overLimit.end(header);
    await rejected;
});

test("Windows: built-in managed Job reads and reassembles a large local result", { ...windows, timeout: 18000 }, async () => {
    const directory = path.join(tempRoot, "gui", "brain", "fixture-job-1340", ".system_generated", "logs");
    await fs.promises.mkdir(directory, { recursive: true });
    const large = "跨帧相同".repeat(37000) + "job-fixture-tail";
    const rows = [
        { step_index: 0, type: "USER_INPUT", content: "user-fixture", created_at: "2026-01-01T00:00:00.000Z" },
        { step_index: 1, type: "PLANNER_RESPONSE", content: large, status: "DONE", created_at: "2026-01-01T00:00:01.000Z" },
    ];
    await fs.promises.writeFile(path.join(directory, "transcript_full.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const result = await runIsolatedSource("host-read", { source: "antigravity", options: {}, request: { lastRounds: 1 },
        conversation: { source: "antigravity", id: "fixture-job-1340", workspace: "", title: "synthetic" } }, {}, { timeoutMs: 15000 });
    assert.ok(JSON.stringify(result).includes(large));
    assert.equal(count(), 0);
    assert.equal(isBlocked(), false);
    assert.deepEqual(sampleManagedWorkerActivity().blockingReasons, []);
    const { runCorpusAction } = await import("../src/tools/conversation-corpus-tool.js");
    const corpus = await runCorpusAction({ action: "read_fast", dataChain: "antigravity", source: "local",
        conversationId: "fixture-caller", conversationIds: ["fixture-job-1340"], lastRounds: 1, prepareCache: false });
    assert.ok(JSON.stringify(corpus).includes("user-fixture"));
    assert.deepEqual(sampleManagedWorkerActivity().blockingReasons, []);
    const controller = new AbortController();
    const pending = assert.rejects(runIsolatedSource("host-cached", { source: "antigravity", options: {},
        conversation: { source: "antigravity", id: "cancel-at-launch", workspace: "" } }, { signal: controller.signal }, { timeoutMs: 5000 }),
    { code: "SOURCE_WORKER_CANCELLED" });
    const deadline = Date.now() + 2000;
    while (count() === 0 && Date.now() < deadline) await delay(2);
    assert.ok(count() > 0, "the native launcher must be active before cancellation");
    controller.abort();
    await pending;
    assert.deepEqual(sampleManagedWorkerActivity().blockingReasons, []);
});

test("Windows: real Job cancellation, deadline and orphan each finish without sticking the reload blocker", { ...windows, timeout: 18000 }, async () => {
    for (const scenario of ["cancel", "deadline", "orphan"] as const) {
        let descendant = 0;
        let deadline = Infinity;
        const controller = new AbortController();
        const result = realJobFixture(scenario === "orphan" ? "orphan" : "hold", pid => {
            descendant = pid;
            if (scenario === "cancel") controller.abort();
            if (scenario === "deadline") deadline = Date.now() + 40;
        }, controller.signal, () => Date.now() >= deadline ? Object.assign(new Error("fixture deadline"), { code: "FIXTURE_DEADLINE" }) : undefined);
        const expected = scenario === "cancel" ? "FIXTURE_ABORT" : scenario === "deadline" ? "FIXTURE_DEADLINE" : "SOURCE_WORKER_EXIT";
        const outcome = await result.then(value => ({ value }), error => ({ error }));
        assert.ok("error" in outcome, `${scenario} unexpectedly resolved: ${JSON.stringify(outcome)}`);
        assert.equal(outcome.error.code, expected, `${scenario}: ${String(outcome.error.cause ?? outcome.error)}`);
        if (scenario === "orphan") assert.equal(outcome.error.cause?.cleanupVerified, true);
        assert.ok(descendant > 0);
        assert.throws(() => process.kill(descendant, 0), { code: "ESRCH" });
        assert.equal(count(), 0);
        assert.deepEqual(sampleManagedWorkerActivity().blockingReasons, []);
    }
    await assert.rejects(realJobFixture("junk", () => assert.fail("stray stdout was accepted")), { code: "SOURCE_WORKER_PROTOCOL" });
    const after = await realJobFixture("normal", descendant => assert.equal(descendant, 0));
    assert.equal(after.exitCode, 0);
    assert.match(after.stderr, /fixture stderr/);
    const normal = await runIsolatedSource("host-cached", { source: "antigravity", options: {},
        conversation: { source: "antigravity", id: "second-synthetic", workspace: "" } }, {}, { timeoutMs: 5000 });
    assert.deepEqual(normal, { projection: null, identity: undefined });
    assert.equal(count(), 0);
    assert.deepEqual(sampleManagedWorkerActivity().blockingReasons, []);
    assert.equal((await readManagedWorkerStatus()).canDrain, true);
});

test("Windows: exit before a 128 response still blocks, then the matching Job receipt clears it", windows, async () => {
    const source = worker();
    const terminate = deferred<void>();
    const started = deferred<void>();
    const job = observedJob();
    const controller = new AbortController();
    const restore = replaceFork(() => source.child);
    try {
        const result = runIsolatedSource("host-read", {}, { signal: controller.signal }, {
            ...job.options,
            terminateProcessTree: async owner => {
                assert.equal(owner, source.child);
                started.resolve();
                await terminate.promise;
                throw Object.assign(new Error("fixture taskkill 128"), { code: 128 });
            },
        });
        const rejected = assert.rejects(result, { code: "SOURCE_WORKER_CANCELLED" });
        await source.sent;
        controller.abort();
        await started.promise;
        source.exit();
        source.child.disconnect();
        assert.equal(count(), 1);
        terminate.resolve();
        await rejected;
        assert.equal(count(), 0);
        assert.equal(isBlocked(), true);
        assert.deepEqual(job.verify.mock.calls.map(call => call.arguments), [[source.child]]);
        job.receipt.resolve({ kind: "windows-job-empty", owner: source.child });
        await nextImmediate();
        assert.equal(isBlocked(), false);
        assert.equal(source.kill.mock.callCount(), 0);
    } finally { restore(); }
});

test("Windows: a reused PID cannot remove a different worker or clear its blocker", windows, async () => {
    const source = worker();
    const next = worker();
    const children = [source.child, next.child];
    const originalJob = observedJob();
    const nextJob = observedJob();
    const originalAbort = new AbortController();
    const nextAbort = new AbortController();
    const restore = replaceFork(() => children.shift()!);
    try {
        const original = assert.rejects(runIsolatedSource("host-read", {}, { signal: originalAbort.signal }, originalJob.options), { code: "SOURCE_WORKER_CANCELLED" });
        await source.sent;
        source.exit();
        const newer = assert.rejects(runIsolatedSource("host-read", {}, { signal: nextAbort.signal }, nextJob.options), { code: "SOURCE_WORKER_CANCELLED" });
        await next.sent;
        originalAbort.abort();
        source.close();
        await original;
        assert.equal(count(), 1);
        assert.equal(isBlocked(), true);
        nextAbort.abort();
        await next.disconnected;
        next.close();
        await newer;
        assert.equal(count(), 0);
        originalJob.receipt.resolve({ kind: "windows-job-empty", owner: source.child });
        await nextImmediate();
        assert.equal(isBlocked(), true);
        nextJob.receipt.resolve({ kind: "windows-job-empty", owner: next.child });
        await nextImmediate();
        assert.equal(isBlocked(), false);
    } finally { restore(); }
});

test("Windows: timeout and interrupted IPC do not become successful reads", windows, async () => {
    for (const scenario of ["timeout", "disconnect"] as const) {
        const source = worker();
        const job = observedJob();
        const restore = replaceFork(() => source.child);
        try {
            const result = runIsolatedSource("host-read", {}, {}, { ...job.options, timeoutMs: scenario === "timeout" ? 120 : 5000 });
            const rejected = assert.rejects(result, { code: scenario === "timeout" ? "SOURCE_WORKER_DEADLINE" : "SOURCE_WORKER_EXIT" });
            await source.sent;
            if (scenario === "disconnect") source.child.disconnect();
            else await delay(150);
            await source.disconnected;
            source.close();
            await rejected;
            assert.equal(isBlocked(), true);
            job.receipt.resolve({ kind: "windows-job-empty", owner: source.child });
            await nextImmediate();
            assert.equal(isBlocked(), false);
        } finally { restore(); }
    }
});

test("Windows: the built-in JS worker cancelled before send cannot have run its source operation", windows, async () => {
    const source = worker();
    const controller = new AbortController();
    const inheritedOptions = process.env.NODE_OPTIONS;
    delete process.env.NODE_OPTIONS;
    const existsSync = fs.existsSync;
    const file = mock.method(fs, "existsSync", (candidate: fs.PathLike) => String(candidate).endsWith("conversation-isolated-source-worker.js") || existsSync(candidate));
    const restore = replaceFork(() => { controller.abort(); return source.child; });
    try {
        const result = assert.rejects(runIsolatedSource("host-read", {}, { signal: controller.signal }, {
            terminateProcessTree: async owner => { owner.disconnect(); },
        }), { code: "SOURCE_WORKER_CANCELLED" });
        await source.disconnected;
        assert.equal(source.send.mock.callCount(), 0);
        source.close();
        await result;
        assert.equal(count(), 0);
        assert.equal(isBlocked(), false);
    } finally {
        restore();
        file.mock.restore();
        if (inheritedOptions !== undefined) process.env.NODE_OPTIONS = inheritedOptions;
    }
});

test("Windows: normal results and ordinary worker errors still leave no blocker", windows, async () => {
    for (const scenario of ["complete", "error"] as const) {
        const source = worker();
        const restore = replaceFork(() => source.child);
        try {
            const result = runIsolatedSource("host-read", {}, {}, { target });
            await source.sent;
            if (scenario === "complete") {
                source.child.emit("message", { type: "patch", patch: { type: "set", path: [], value: "fixture" } });
                source.child.emit("message", { type: "complete" });
                source.close();
                assert.equal(await result, "fixture");
            } else {
                const rejected = assert.rejects(result, { code: "FIXTURE_ERROR" });
                source.child.emit("message", { type: "error", code: "FIXTURE_ERROR", message: "fixture" });
                source.close(1);
                await rejected;
            }
            assert.equal(count(), 0);
            assert.equal(isBlocked(), false);
        } finally { restore(); }
    }
});

test("Windows: a stuck worker keeps its slot until exit; an open stderr is abandoned without clearing the tree", { ...windows, timeout: 6000 }, async () => {
    const source = worker();
    const job = observedJob();
    const controller = new AbortController();
    const stream = new PassThrough();
    Object.defineProperty(source.child, "stderr", { value: stream });
    const restore = replaceFork(() => source.child);
    try {
        const result = runIsolatedSource("host-read", {}, { signal: controller.signal }, job.options);
        const rejected = assert.rejects(result, (error: any) => error.code === "SOURCE_WORKER_CLEANUP"
            && error.cause.code === "SOURCE_WORKER_CANCELLED");
        await source.sent;
        controller.abort();
        await rejected;
        assert.equal(count(), 1);
        assert.equal(isBlocked(), true);
        assert.equal(source.kill.mock.callCount(), 0);
        source.exit();
        assert.equal(stream.destroyed, false);
        await delay(300);
        assert.equal(stream.destroyed, true);
        assert.equal(count(), 0);
        assert.equal(isBlocked(), true);
        job.receipt.resolve({ kind: "windows-job-empty", owner: source.child });
        await nextImmediate();
        assert.equal(isBlocked(), false);
    } finally { restore(); }
});

test("Windows: real child-initiated disconnect drains the successful result", { ...windows, timeout: 5000 }, async () => {
    const restore = spawnIpcFixture(`process.once('message', () => {
process.send({type:'patch',patch:{type:'set',path:[],value:'natural'}});
process.send({type:'complete'}, () => process.disconnect());
});`);
    try {
        assert.equal(await runIsolatedSource("host-read", {}, {}, { target, timeoutMs: 1800 }), "natural");
        assert.equal(count(), 0);
        assert.equal(isBlocked(), false);
    } finally { restore(); }
});

test("Windows: unverified work blocks after a real hidden Node IPC child exits on cancellation", { ...windows, timeout: 5000 }, async () => {
    const script = `process.once('message', () => process.send({type:'progress',progress:{phase:'fixture-ready'}}));
process.once('disconnect', () => { process.exitCode = 0; });`;
    const restore = spawnIpcFixture(script);
    const controller = new AbortController();
    try {
        const job = observedJob();
        const result = runIsolatedSource("host-read", {}, { signal: controller.signal, onProgress: () => controller.abort() }, { ...job.options, timeoutMs: 1500 });
        await assert.rejects(result, { code: "SOURCE_WORKER_CANCELLED" });
        assert.equal(count(), 0);
        assert.equal(isBlocked(), true);
        const owner = job.verify.mock.calls[0].arguments[0];
        const impostor = worker(owner.pid);
        job.receipt.resolve({ kind: "windows-job-empty", owner: impostor.child });
        await nextImmediate();
        assert.equal(isBlocked(), true);
    } finally { restore(); }
});

test("Windows: a missing native Job receipt stays blocked instead of becoming a cancellation success", { ...windows, timeout: 10000 }, async () => {
    const controller = new AbortController();
    const cache = path.join(tempRoot, "memory-store-windows-job-runner");
    const result = realJobFixture("hold", () => {
        const runDirectories = fs.readdirSync(cache, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && entry.name.startsWith(`run-${process.pid}-`));
        assert.equal(runDirectories.length, 1);
        fs.mkdirSync(path.join(cache, runDirectories[0].name, "status"));
        controller.abort();
    }, controller.signal);
    await assert.rejects(result, (error: any) => error.code === "SOURCE_WORKER_CLEANUP" && error.originalFailure?.code === "FIXTURE_ABORT");
    assert.equal(count(), 0);
    const status = await readManagedWorkerStatus();
    assert.equal(status.canDrain, false);
    assert.ok(status.blockingReasons.includes("windowsJobTreeUnverified"));
});

test("Windows: real stdin backpressure and an unavailable cancellation write have bounded cleanup", { ...windows, timeout: 26000 }, async context => {
    const originalSpawn = childProcess.spawn;
    const script = String.raw`const { serialize } = require('node:v8');
const body = serialize({ ready: true });
const header = Buffer.alloc(8);
header.writeUInt32LE(0x314a534d, 0);
header.writeUInt32LE(body.length, 4);
process.stdout.write(Buffer.concat([header, body]));
setTimeout(() => {}, 20000);`;
    for (const marker of ["normal", "denied", "stalled"] as const) {
        const controller = new AbortController();
        let runner: ReturnType<typeof childProcess.spawn> | undefined;
        let cancelPath: string | undefined;
        let observedBackpressure = false;
        let cancelledAt = 0;
        let intercepted = false;
        const restore = watchRunner((command, args, options) => {
            cancelPath = args[1];
            runner = originalSpawn(command, args, options);
            return runner;
        });
        const originalWrite = fs.promises.writeFile;
        const stalled = marker === "stalled" && mock.method(fs.promises, "writeFile", (...args: Parameters<typeof originalWrite>) => {
            if (args[0] !== cancelPath) return originalWrite(...args);
            intercepted = true;
            return new Promise<void>(() => {});
        });
        if (stalled) syncBuiltinESMExports();
        try {
            const result = await runWindowsIsolatedSourceJob(import.meta.filename, ["-e", script], () => ({ payload: Buffer.alloc(8 * 1024 * 1024) }), {
                signal: controller.signal, stopped: () => undefined,
                aborted: () => Object.assign(new Error("fixture abort"), { code: "FIXTURE_ABORT" }),
                shutdown: () => new Error("fixture shutdown"),
                hold: () => () => {},
                onMessage() {
                    assert.ok(cancelPath && runner?.stdin && runner.stdin.writableLength > 0);
                    observedBackpressure = true;
                    if (marker === "denied") fs.mkdirSync(cancelPath);
                    cancelledAt = performance.now();
                    controller.abort();
                },
            }).then(() => undefined, error => error);
            assert.ok(observedBackpressure);
            const elapsed = performance.now() - cancelledAt;
            if (marker === "stalled") {
                assert.ok(intercepted);
                assert.match(result?.message, /13000 ms/u);
                assert.ok(elapsed >= 12500 && elapsed < 16000, `cleanup took ${Math.round(elapsed)} ms`);
                context.diagnostic(`receipt timeout returned after ${Math.round(elapsed)} ms`);
            } else assert.ok(elapsed < 4000, `cleanup took ${Math.round(elapsed)} ms`);
            assert.equal(result?.code, marker === "normal" ? "FIXTURE_ABORT" : "SOURCE_WORKER_CLEANUP");
            if (marker !== "normal") {
                assert.equal(result.originalFailure?.code, "FIXTURE_ABORT");
                assert.equal((await readManagedWorkerStatus()).canDrain, false);
                await waitUntil(() => count() === 0);
                assert.ok(sampleManagedWorkerActivity().blockingReasons.includes("windowsJobTreeUnverified"));
            } else {
                assert.equal(count(), 0);
            }
        } finally {
            if (stalled) stalled.mock.restore();
            restore();
        }
    }
});

test("Windows: an old not-started error is not proof of pre-resume cleanup", { ...windows, timeout: 7000 }, async () => {
    const originalSpawn = childProcess.spawn;
    const restore = watchRunner((_command, args, options) => originalSpawn(process.execPath, [
        "-e", "require('node:fs').writeFileSync(process.argv[1], 'error:not-started:Win32Exception:6')", args[0],
    ], options));
    try {
        await assert.rejects(spawnWindowsJobProcess(process.execPath, ["-e", ""], { deadlineAt: Date.now() + 5000 }), {
            launchMayHaveStarted: true, cleanupVerified: false,
        });
        assert.equal(count(), 0);
        const status = await readManagedWorkerStatus();
        assert.equal(status.canDrain, false);
        assert.ok(status.blockingReasons.includes("windowsJobTreeUnverified"));
    } finally { restore(); }
});
