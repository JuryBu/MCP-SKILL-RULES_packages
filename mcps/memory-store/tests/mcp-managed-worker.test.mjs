import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const entry = process.env.MEMORY_STORE_TEST_ENTRY
    ? resolve(process.env.MEMORY_STORE_TEST_ENTRY)
    : fileURLToPath(new URL("../dist/index.js", import.meta.url));
const deadlineMs = 12_000;

async function waitFor(getValue, matches, label) {
    const deadline = performance.now() + deadlineMs;
    let last;
    do {
        last = await getValue();
        if (matches(last)) return last;
        await delay(20);
    } while (performance.now() < deadline);
    assert.fail(`${label}: ${JSON.stringify(last)}`);
}

async function within(promise, label, milliseconds = deadlineMs) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), milliseconds);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

async function openWorker(isolated, managed, environment = {}) {
    await mkdir(isolated, { recursive: true });
    const dataRoot = join(isolated, "data");
    const home = join(isolated, "home");
    await mkdir(home, { recursive: true });
    const child = spawn(process.execPath, [entry], {
        cwd: isolated, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
        env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
            TEMP: isolated, TMP: isolated, TMPDIR: isolated,
            CODEX_MCP_WRAPPER: "1", MEMORY_STORE_AUTO_RECORD: "0",
            MEMORY_STORE_DATA_ROOT: dataRoot,
            MEMORY_STORE_MANAGED_BY_RUST: managed ? "1" : "0",
            MEMORY_STORE_ENABLE_DUPLICATE_RETIREMENT: "0",
            ...environment,
        },
    });
    const closed = once(child, "close");
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-12_000); });
    const byId = new Map();
    let requestId = 0;
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
        const message = JSON.parse(line);
        if (!byId.has(message.id)) return;
        const reply = byId.get(message.id);
        byId.delete(message.id);
        reply(message);
    });
    function requestRaw(method, params) {
        const id = ++requestId;
        const result = new Promise(resolveReply => { byId.set(id, resolveReply); });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        return within(result, method);
    }
    async function request(method, params) {
        const reply = await requestRaw(method, params);
        assert.equal(reply.error, undefined, `${method}: ${JSON.stringify(reply.error)}\n${stderr}`);
        return reply.result;
    }
    async function close() {
        if (!child.stdin.writableEnded) child.stdin.end();
        const [code, signal] = await within(closed, "worker graceful EOF", 14_000);
        assert.equal(code, 0, stderr);
        assert.equal(signal, null);
        assert.doesNotMatch(stderr, /shutdown .*timed out|forced exit fallback/i);
    }
    try {
        await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "managed-worker-stdio", version: "1" } });
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        return { dataRoot, pid: child.pid, request, requestRaw, close };
    } catch (error) {
        await close();
        throw error;
    }
}

test("managed stdio preserves tool definitions and never turns an old drain into a shutdown after resume", { timeout: 55_000 }, async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "memory-store-worker-control-"));
    let legacy;
    let worker;
    let releaseLock;
    try {
        legacy = await openWorker(join(root, "legacy"), false);
        const legacyTools = await legacy.request("tools/list");
        assert.equal(legacyTools.tools.length, 13);
        const privateControl = await legacy.requestRaw("memory-store/workerStatus");
        assert.equal(privateControl.error?.code, -32601);
        await legacy.close();
        legacy = undefined;

        worker = await openWorker(join(root, "managed"), true);
        const status = () => worker.request("memory-store/workerStatus");
        const initial = await waitFor(status, value => value.canDrain, "ready worker");
        assert.equal(initial.ownerPid, worker.pid);
        assert.equal(initial.providerReady, true);
        assert.equal(initial.recordReady, true);
        assert.equal(initial.nextWakeAtMs, null);
        assert.equal(initial.pendingAutoSummaries, 0);
        assert.deepEqual(await worker.request("tools/list"), legacyTools);
        const owner = { expectedOwnerGeneration: initial.ownerGeneration };
        const generalLock = join(worker.dataRoot, ".memory-locks", `index-${createHash("sha256").update("general").digest("hex")}.lock`);
        await mkdir(dirname(generalLock), { recursive: true });
        await writeFile(generalLock, JSON.stringify({ pid: process.pid, nonce: randomUUID(), createdAt: new Date().toISOString() }), { flag: "wx" });
        releaseLock = () => unlink(generalLock);
        const acceptedCall = worker.request("tools/call", { name: "memory_batch", arguments: {
            workspace: "general",
            operations: [{ action: "write", title: "Worker handoff fixture", content: "accepted once", searchSummary: "worker handoff", tags: ["worker-handoff"] }],
        }});
        void acceptedCall.catch(() => undefined);
        await waitFor(status, value => value.inFlight === 1, "accepted tool holds its slot");
        const busy = await worker.request("memory-store/workerDrain", { ...owner, drainTimeoutMs: 0 });
        assert.equal(busy.canShutdown, false);
        assert.ok(busy.blockingReasons.includes("inFlight"));
        const denied = await worker.request("tools/call", { name: "memory_stats", arguments: { action: "overview" } });
        assert.equal(denied.isError, true);
        assert.deepEqual(denied._meta["memory-store/worker"], {
            code: "WORKER_DRAINING", accepted: false, ownerPid: initial.ownerPid, ownerGeneration: initial.ownerGeneration,
        });
        assert.equal((await worker.request("memory-store/workerResume", owner)).acceptingNewWork, true);
        const pendingDrain = worker.request("memory-store/workerDrain", { ...owner, drainTimeoutMs: 3000 });
        void pendingDrain.catch(() => undefined);
        await waitFor(status, value => !value.acceptingNewWork, "drain paused admission");
        const mismatch = await worker.requestRaw("memory-store/workerResume", { expectedOwnerGeneration: randomUUID() });
        assert.equal(mismatch.error?.code, -32602);
        assert.match(mismatch.error?.message ?? "", /WORKER_GENERATION_MISMATCH/);
        assert.equal((await status()).acceptingNewWork, false);
        assert.equal((await worker.request("memory-store/workerResume", owner)).acceptingNewWork, true);
        const superseded = await pendingDrain;
        assert.equal(superseded.canShutdown, false);
        assert.ok(superseded.blockingReasons.includes("drainSuperseded"));
        await releaseLock();
        releaseLock = undefined;
        const written = await acceptedCall;
        assert.notEqual(written.isError, true);
        assert.match(written.content[0].text, /Worker handoff fixture/);
        const ready = await worker.request("memory-store/workerDrain", { ...owner, drainTimeoutMs: 1000 });
        assert.deepEqual(ready, {
            ownerPid: initial.ownerPid, ownerGeneration: initial.ownerGeneration,
            drained: true, canShutdown: true, blockingReasons: [], pendingTaskIds: [], unknownOutcomeTaskIds: [],
            nextWakeAtMs: null, wakeOwner: null,
        });
        await worker.close();
        worker = undefined;
    } finally {
        if (releaseLock) await releaseLock();
        if (worker) await worker.close();
        if (legacy) await legacy.close();
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
});

test("an accepted memory write retains the worker until its detached summary is committed", { timeout: 40_000 }, async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "memory-store-managed-summary-"));
    const summary = "这次演练记录了写入应答后仍在等待的摘要，以及摘要保存后才允许旧进程退出的结果。";
    let releaseReply;
    const replyGate = new Promise(resolveReply => { releaseReply = resolveReply; });
    let completeRequest;
    const posted = new Promise(resolvePosted => { completeRequest = resolvePosted; });
    let requests = 0;
    const localProvider = createServer((request, response) => {
        response.setHeader("content-type", "application/json");
        if (request.method === "GET" && request.url === "/v1/models") {
            response.end('{"data":[]}');
        } else if (request.method === "POST" && request.url === "/v1/chat/completions") {
            request.resume();
            request.once("end", () => {
                requests++;
                completeRequest();
                void replyGate.then(() => {
                    response.end(JSON.stringify({ choices: [{ message: { content: summary }, finish_reason: "stop" }] }));
                });
            });
        } else {
            response.writeHead(404);
            response.end("{}");
        }
    });
    localProvider.listen(0, "127.0.0.1");
    let worker;
    try {
        await once(localProvider, "listening");
        worker = await openWorker(root, true, {
            MEMORY_STORE_GROK_PROXY_URL: `http://127.0.0.1:${localProvider.address().port}`,
            MEMORY_STORE_GROK_API_KEY: "local-test-only",
        });
        const status = () => worker.request("memory-store/workerStatus");
        const initial = await waitFor(status, value => value.canDrain, "initialized summary worker");
        const owner = { expectedOwnerGeneration: initial.ownerGeneration, drainTimeoutMs: 0 };
        const accepted = await worker.request("tools/call", { name: "memory_write", arguments: {
            workspace: "general", title: "Managed summary fixture", content: "隔离运行的写入与摘要交棒试验。",
            tags: ["managed-summary"], searchSummary: "隔离测试", modelChain: "grok",
        }});
        assert.notEqual(accepted.isError, true);
        assert.match(accepted.content[0].text, /Managed summary fixture/);
        await within(posted, "local summary request");
        const stillWriting = await status();
        assert.equal(stillWriting.inFlight, 0);
        assert.equal(stillWriting.pendingAutoSummaries, 1);
        const blocked = await worker.request("memory-store/workerDrain", owner);
        assert.equal(blocked.canShutdown, false);
        assert.ok(blocked.blockingReasons.includes("pendingAutoSummaries"));
        releaseReply();
        await waitFor(status, value => value.canDrain, "detached summary returned to idle");
        const directory = join(worker.dataRoot, "general", "entries");
        const [file, ...extra] = (await readdir(directory)).filter(name => name.endsWith(".md"));
        assert.equal(extra.length, 0);
        assert.ok((await readFile(join(directory, file), "utf8")).includes(summary));
        assert.equal(requests, 1);
        assert.equal((await worker.request("memory-store/workerDrain", owner)).canShutdown, true);
        await worker.close();
        worker = undefined;
    } finally {
        releaseReply();
        try {
            if (worker) await worker.close();
        } finally {
            await new Promise(resolveClose => localProvider.close(resolveClose));
            await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
    }
});

test("Windows Job remains active through verified process-tree cleanup", { skip: process.platform !== "win32", timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "memory-store-managed-job-"));
    const environment = { MEMORY_STORE_MANAGED_BY_RUST: "1", TMP: root, TEMP: root, TMPDIR: root };
    const original = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    let job;
    try {
        Object.assign(process.env, environment);
        const { spawnWindowsJobProcess } = await import(pathToFileURL(join(dirname(entry), "windows-job-process.js")).href);
        const { sampleManagedWorkerActivity } = await import(pathToFileURL(join(dirname(entry), "managed-worker-activity.js")).href);
        job = await spawnWindowsJobProcess(process.execPath, ["-e", "process.stdin.resume()"], { cwd: root });
        job.stdout.resume();
        job.stderr.resume();
        assert.equal(sampleManagedWorkerActivity().counts.activeIsolatedWorkers, 1);
        const result = await job.terminate();
        assert.equal(result.cancelled, true);
        assert.throws(() => process.kill(job.childPid, 0), { code: "ESRCH" });
        const idle = sampleManagedWorkerActivity();
        assert.equal(idle.counts.activeIsolatedWorkers, 0);
        assert.ok(!idle.blockingReasons.includes("windowsJobTreeUnverified"));
    } finally {
        try {
            if (job) await job.terminate();
        } finally {
            for (const [key, value] of Object.entries(original)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
    }
});
