import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const expectedTools = [
    "sandbox_agent", "sandbox_batch", "sandbox_codex", "sandbox_council", "sandbox_exec",
    "sandbox_grok", "sandbox_launch", "sandbox_session", "sandbox_status", "smart_search",
].sort();

const launchProbePath = fileURLToPath(import.meta.url);
const [mode, ...inputs] = process.argv.slice(2);
const probeOwner = "sandbox-rust-stdio-test";
const foreignOwner = "other-sandbox-rust-stdio-test";
const runFile = promisify(execFile);

async function startEndpoint(executable, args, dataRoot, replyToServer = undefined, settings = {}) {
    const workingRoot = path.join(dataRoot, "workspace");
    await fs.mkdir(workingRoot, { recursive: true });
    const child = spawn(executable, args, {
        cwd: workingRoot,
        env: {
            ...process.env,
            CODEX_TOOLKIT_DATA_ROOT: dataRoot,
            SANDBOX_DATA_ROOT: dataRoot,
            SANDBOX_LAUNCH_DIR: path.join(dataRoot, "launches"),
            SANDBOX_BG_TASKS_DIR: path.join(dataRoot, "bg-tasks"),
            SANDBOX_COUNCIL_TASK_ROOT: path.join(dataRoot, "council-tasks"),
            SANDBOX_MCP_ROOT: workingRoot,
            SANDBOX_ENABLE_DUPLICATE_RETIREMENT: "0",
            SANDBOX_COUNCIL_AUTO_GC: "0",
            SANDBOX_COLD_WORKER_MODE: "0",
            ...settings,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
    });
    const requests = new Map();
    let seq = 0;
    let recentError = "";
    let processExit;
    child.once("exit", (code, signal) => { processExit = { code, signal }; });
    child.stderr.on("data", chunk => { recentError = (recentError + chunk.toString()).slice(-4000); });
    const failure = error => {
        for (const pending of requests.values()) pending.reject(error);
        requests.clear();
    };
    const exited = new Promise(resolve => {
        child.once("close", (code, signal) => {
            failure(new Error(`Endpoint closed (${code ?? signal}): ${recentError}`));
            resolve();
        });
        child.once("error", failure);
    });
    child.stdin.on("error", failure);

    const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", line => {
        try {
            const message = JSON.parse(line);
            if (message.method) {
                if (replyToServer) {
                    Promise.resolve(replyToServer(message, send)).catch(failure);
                }
            } else if (requests.has(message.id)) {
                requests.get(message.id).resolve(message);
            }
        } catch (error) {
            failure(error);
        }
    });
    const beginRequest = (method, params = {}) => {
        const id = ++seq;
        const result = new Promise((resolve, reject) => {
            const budget = setTimeout(() => {
                requests.delete(id);
                reject(new Error(`${method} did not return: ${recentError}`));
            }, 22_000);
            requests.set(id, {
                resolve: message => {
                    clearTimeout(budget);
                    requests.delete(id);
                    if (message.error) reject(new Error(`${method}: ${JSON.stringify(message.error)}`));
                    else resolve(message.result);
                },
                reject: error => { clearTimeout(budget); reject(error); },
            });
            send({ id, method, params });
        });
        return { id, result };
    };
    const request = (method, params) => beginRequest(method, params).result;
    const initialized = await request("initialize", {
        protocolVersion: "2025-11-25",
        clientInfo: { name: "sandbox-rust-stdio-probe", version: "1" },
        capabilities: {},
    }).catch(async error => {
        child.stdin.end();
        if (!await Promise.race([exited.then(() => true), delay(6000, false, { ref: false })])) child.kill();
        throw error;
    });
    assert.ok(initialized.serverInfo?.name);
    send({ method: "notifications/initialized" });
    let closing;
    return {
        pid: child.pid,
        version: initialized.serverInfo.version,
        stderr: () => recentError,
        request,
        beginRequest,
        cancel: id => {
            send({ method: "notifications/cancelled", params: { requestId: id, reason: "isolated test cancellation" } });
            requests.get(id)?.reject(new Error("Isolated test cancelled the request"));
            requests.delete(id);
        },
        call: (name, args) => request("tools/call", { name, arguments: args }),
        close: () => closing ??= (async () => {
            child.stdin.end();
            const natural = await Promise.race([exited.then(() => true), delay(6_000, false, { ref: false })]);
            assert.equal(natural, true, `Endpoint ${child.pid} did not finish closing after stdin EOF: processExit=${JSON.stringify(processExit ?? null)}, stdoutEnded=${child.stdout.readableEnded}, stderrEnded=${child.stderr.readableEnded}; stderr=${recentError}`);
        })(),
    };
}

function resultText(result) {
    return (result?.content ?? []).filter(block => block.type === "text").map(block => block.text).join("\n");
}

function modelVisibleText(result) {
    return result?.structuredContent !== undefined
        ? JSON.stringify(result.structuredContent)
        : resultText(result);
}

function success(result) {
    assert.notEqual(result?.isError, true, resultText(result));
    assert.notEqual(result?.structuredContent?.ok, false, resultText(result));
    return resultText(result);
}

function assertVisibleSuccess(result, pattern) {
    const text = success(result);
    assert.match(text, pattern, text);
    const visible = modelVisibleText(result);
    assert.match(visible, pattern, `structured-only view lost text: ${visible}`);
    return text;
}

async function probeColdEntry(entry, dataRoot) {
    let permission;
    const grants = [];
    const notices = [];
    const api = await startEndpoint(process.execPath, [entry, "--sandbox-cold-worker"], dataRoot, (message, respond) => {
        if (message.id === undefined) {
            notices.push(message);
            return;
        }
        assert.equal(message.method, "sandbox/cold/acquire");
        assert.equal(message.params.ownerId, probeOwner);
        return permission(message, respond);
    }, { SANDBOX_COLD_WORKER_MODE: "1" });
    try {
        const tools = (await api.request("tools/list")).tools.map(tool => tool.name).sort();
        assert.deepEqual(tools, ["sandbox_agent", "sandbox_council", "sandbox_grok", "sandbox_status", "smart_search"]);
        assert.equal((await api.request("sandbox/cold/status")).coldProtocol, 1);
        const workspace = path.join(dataRoot, "workspace");
        await fs.writeFile(path.join(workspace, "source.txt"), "rust-cold-contract-8207\n");
        const query = { mode: "exact", query: "rust-cold-contract-8207", searchPath: workspace, ownerId: probeOwner };
        const parentPressure = {
            activeReservedMB: 152, admissionLimitMB: 1536, observedMemoryMB: 144, hardLimitMB: 2048,
            systemAvailableMemoryMB: 480, systemHeadroomMB: 512, commitAvailableMemoryMB: 5200,
            commitHeadroomMB: 4096, commitCriticalFloorMB: 1536, pressureLevel: "red", queued: 4,
        };
        permission = (message, respond) => respond({
            id: message.id,
            result: { ok: false, code: "admission_timeout", message: "fixture denial", queueWaitMs: 7, retryAfterMs: 10, memoryPressure: parentPressure },
        });
        const denied = await api.call("smart_search", query);
        assert.equal(denied.structuredContent?.error?.type, "admission_timeout", resultText(denied));
        assert.equal(denied.structuredContent.error.commandStarted, false);
        assert.deepEqual(denied.structuredContent.error.memoryPressure, parentPressure);
        let releaseGrant;
        const requested = new Promise(resolve => {
            permission = (message, respond) => {
                grants.push(message.params);
                releaseGrant = () => respond({
                    id: message.id,
                    result: { ok: true, leaseId: String(message.id), reservedMB: 64, acquiredAt: Date.now(), queueWaitMs: 7, control: false },
                });
                resolve();
            };
        });
        const live = api.call("smart_search", query);
        try {
            await Promise.race([requested, live.then(() => assert.fail("The search returned without requesting permission"))]);
            const busy = await api.request("sandbox/cold/status");
            assert.ok(busy.activeCalls >= 1 && !busy.canRetire);
        } finally {
            releaseGrant?.();
        }
        assert.match(success(await live), /source\.txt/u);
        const idle = await api.request("sandbox/cold/status");
        assert.equal(idle.heldLeases, 0);
        assert.equal(idle.canRetire, true);
        assert.equal(grants.length, 1);
        const requestedAgain = new Promise(resolve => {
            permission = message => resolve(message.id);
        });
        const interrupted = api.beginRequest("tools/call", { name: "smart_search", arguments: query });
        const interruptedOutcome = assert.rejects(interrupted.result, /test cancelled/u);
        const internalId = await requestedAgain;
        api.cancel(interrupted.id);
        await interruptedOutcome;
        await eventually(() => notices.some(event => event.method === "notifications/cancelled"
            && event.params?.requestId === internalId), 3000, "Node did not cancel its pending permission request");
        const afterCancellation = await api.request("sandbox/cold/status");
        assert.equal(afterCancellation.canRetire, true);
        console.log("Cold stdio: real exact search respected permission and owner; cancellation reached the parent before work began.");
    } finally {
        await api.close();
    }
}

function pidIsAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        if (error.code === "ESRCH") return false;
        throw error;
    }
}

async function eventually(check, budgetMs, label) {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
        const result = await check();
        if (result) return result;
        await delay(150);
    }
    assert.fail(label);
}

async function readLaunch(dataRoot, id) {
    const file = path.join(dataRoot, "launches", "tasks", `${id}.json`);
    return JSON.parse(await fs.readFile(file, "utf8"));
}

async function probeDetachedEndpoint(nativeBinary, dataRoot) {
    const api = await startEndpoint(nativeBinary, [], dataRoot);
    const markers = new Set();
    try {
        const task = await launchProbe(api, dataRoot, "stdout-owner", markers);
        await api.close();
        assert.ok(pidIsAlive(task.pid) && pidIsAlive(task.childPid));
        console.log("Native endpoint and both stdio pipes closed while its detached task remained live.");
    } finally {
        for (const marker of markers) await fs.writeFile(marker, "finish").catch(() => {});
    }
}

async function launchProbe(api, dataRoot, runtimeMode, markers) {
    const workspace = path.join(dataRoot, "workspace");
    const marker = path.join(workspace, `${runtimeMode}.signal`);
    markers.add(marker);
    const command = `"${process.execPath}" "${launchProbePath}" --launch-fixture "${marker}"`;
    const result = await api.call("sandbox_launch", { command, cwd: workspace, ownerId: probeOwner, maxMemoryMB: 256 });
    const content = success(result);
    const id = result.structuredContent?.taskId ?? content.match(/taskId[：:]\s*([\w-]+)/u)?.[1];
    assert.ok(id, content);
    const record = await readLaunch(dataRoot, id);
    assert.equal(record.ownerId, probeOwner);
    assert.equal(record.status, "running");
    assert.equal(record.processIdentity?.pid, record.pid);
    const childPid = await eventually(async () => {
        const log = await fs.readFile(record.stdoutLog, "utf8").catch(() => "");
        return Number(log.match(/SANDBOX_RUST_CHILD (\d+)/u)?.[1]);
    }, 6000, "Fixture grandchild did not start");
    return { ...record, childPid, marker };
}

async function readCatalog(api) {
    const tools = (await api.request("tools/list")).tools.sort((left, right) => left.name.localeCompare(right.name));
    assert.deepEqual(tools.map(tool => tool.name).sort(), expectedTools);
    return tools.map(({ name, inputSchema }) => ({ name, inputSchema }));
}

async function probeLegacyCatalog(entry, dataRoot) {
    const api = await startEndpoint(process.execPath, [entry], dataRoot, undefined, { SANDBOX_COLD_WORKER_MODE: "1" });
    try {
        const retainedCatalog = JSON.parse(await fs.readFile(new URL("../mcps/sandbox/rust/assets/schema-snapshot.json", import.meta.url), "utf8"));
        const recorded = retainedCatalog.tools
            .map(({ name, inputSchema }) => ({ name, inputSchema }))
            .sort((left, right) => left.name.localeCompare(right.name));
        assert.deepEqual(await readCatalog(api), recorded);
        const guide = await api.request("resources/read", { uri: "sandbox://guide" });
        assert.ok(guide.contents?.[0]?.text.includes("sandbox_launch"));
        await assert.rejects(api.request("sandbox/cold/status"), /Method not found/iu);
        console.log("Legacy stdio: installed tools match retained catalog, guide remains available, private cold controls are absent.");
    } finally {
        await api.close();
    }
}

async function probeHotTools(api, workspace) {
    assertVisibleSuccess(await api.call("sandbox_exec", {
        command: "echo SANDBOX_RUST_STDIO_OK", language: "cmd", cwd: workspace, ownerId: probeOwner,
    }), /SANDBOX_RUST_STDIO_OK/u);
    const batch = await api.call("sandbox_batch", {
        ownerId: probeOwner,
        tasks: ["ALPHA", "BETA"].map(label => ({ language: "cmd", command: `echo SANDBOX_${label}`, cwd: workspace })),
    });
    assertVisibleSuccess(batch, /SANDBOX_ALPHA/u);
    assertVisibleSuccess(batch, /SANDBOX_BETA/u);
    const session = await api.call("sandbox_session", { action: "start", language: "node", cwd: workspace, ownerId: probeOwner });
    const sessionText = success(session);
    const sessionId = session.structuredContent?.sessionId ?? sessionText.match(/sessionId[：:]\s*([\w-]+)/u)?.[1];
    assert.ok(sessionId, sessionText);
    try {
        const entry = { action: "exec", sessionId, ownerId: probeOwner };
        await api.call("sandbox_session", { ...entry, code: "let sandboxProbe = 'SANDBOX_REAL_SESSION';" });
        assertVisibleSuccess(await api.call("sandbox_session", { ...entry, code: "console.log(sandboxProbe)" }), /SANDBOX_REAL_SESSION/u);
    } finally {
        success(await api.call("sandbox_session", { action: "close", sessionId, ownerId: probeOwner }));
    }
    await fs.writeFile(path.join(workspace, "source.txt"), "SANDBOX_NATIVE_EXACT\n");
    const search = { mode: "exact", query: "SANDBOX_NATIVE_EXACT", searchPath: workspace, ownerId: probeOwner };
    assertVisibleSuccess(await api.call("smart_search", search), /source\.txt/u);
    const saved = await api.call("sandbox_exec", {
        command: "echo SANDBOX_RUST_FILE", language: "cmd", cwd: workspace, ownerId: probeOwner, deliveryMode: "file",
    });
    const fileText = assertVisibleSuccess(saved, /SANDBOX_RUST_FILE/u);
    const stdoutPath = saved.structuredContent?.artifact?.stdoutPath;
    assert.ok(stdoutPath, fileText);
    const artifactRoot = await fs.realpath(path.join(workspace, "..", "output-artifacts"));
    const resolvedOutput = await fs.realpath(stdoutPath);
    const relative = path.relative(artifactRoot, resolvedOutput);
    assert.ok(relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative), fileText);
    assert.match(await fs.readFile(resolvedOutput, "utf8"), /SANDBOX_RUST_FILE/u);
}

async function nativeWorkerPids(parent) {
    assert.ok(Number.isSafeInteger(parent) && parent > 0);
    const command = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${parent}' | Where-Object {$_.Name -eq 'node.exe' -and $_.CommandLine -like '*cold-worker-entry.js*'} | ForEach-Object {$_.ProcessId}`;
    const { stdout } = await runFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 5000 });
    return stdout.trim().split(/\r?\n/u).filter(Boolean).map(Number);
}

async function occupiedMiB(...pids) {
    assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 0));
    const command = `(Get-Process -Id ${pids.join(",")} | Measure-Object -Property PrivateMemorySize64 -Sum).Sum`;
    const { stdout } = await runFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 5000 });
    const memory = Number(stdout.trim());
    assert.ok(Number.isFinite(memory) && memory > 0);
    return Math.round(memory / (1024 * 1024) * 10) / 10;
}

async function probeNativeCold(binary, coldEntry, dataRoot) {
    const api = await startEndpoint(binary, [], dataRoot, undefined, {
        SANDBOX_COLD_WORKER_ENTRY: coldEntry,
        SANDBOX_COLD_NODE_CMD: process.execPath,
        SANDBOX_COLD_WORKER_IDLE_SECS: "15",
    });
    try {
        await readCatalog(api);
        assert.deepEqual(await nativeWorkerPids(api.pid), []);
        const beforeMiB = await occupiedMiB(api.pid);
        const missingTask = "council-sandbox-rust-stdio-does-not-exist";
        const collect = () => api.call("sandbox_council", { taskId: missingTask, ownerId: probeOwner });
        const missing = await collect();
        const before = resultText(missing);
        assert.notEqual(missing.isError, true, before);
        assert.equal(missing.structuredContent?.ok, false, before);
        assert.ok(before.includes(missingTask), before);
        const [firstPid, otherPid] = await nativeWorkerPids(api.pid);
        assert.ok(firstPid > 0 && otherPid === undefined);
        const warmMiB = await occupiedMiB(api.pid, firstPid);
        const workspace = path.join(dataRoot, "workspace");
        await fs.writeFile(path.join(workspace, "background-source.txt"), "SANDBOX_COLD_BACKGROUND\n");
        const requested = await api.call("smart_search", {
            query: "SANDBOX_COLD_BACKGROUND", mode: "exact", searchPath: workspace, background: true, ownerId: probeOwner,
        });
        const taskText = success(requested);
        const taskId = requested.structuredContent?.taskId ?? taskText.match(/taskId[：:]\s*([\w-]+)/u)?.[1];
        assert.ok(taskId, `Explicit background search did not return a task: ${taskText}`);
        const full = await api.call("smart_search", { taskId, waitSeconds: 8, ownerId: probeOwner });
        assert.match(success(full), /background-source\.txt/u);
        await eventually(() => !pidIsAlive(firstPid), 23_000, "Cold worker did not exit after its configured idle period");
        const afterMiB = await occupiedMiB(api.pid);
        const restarted = await api.call("smart_search", { taskId, waitSeconds: 5, ownerId: probeOwner });
        assert.match(success(restarted), /background-source\.txt/u);
        const [secondPid] = await nativeWorkerPids(api.pid);
        assert.ok(secondPid > 0 && secondPid !== firstPid, "A later standalone call did not start a fresh cold worker");
        console.log("Native stdio: read-only Council lookup started Node, background exact search held and released real admission, and the process retired and reopened.");
        console.log(JSON.stringify({ nativePrivateMiB: beforeMiB, withColdWorkerPrivateMiB: warmMiB, afterRetirementPrivateMiB: afterMiB }));
    } finally {
        await api.close();
    }
}

async function probeColdLifetime(binary, dataRoot) {
    const entry = path.join(dataRoot, "cold-worker-entry.js");
    await fs.copyFile(new URL("./fixtures/sandbox-cold-lifetime.cjs", import.meta.url), entry);
    const progress = [];
    const api = await startEndpoint(binary, [], dataRoot, message => {
        if (message.method === "notifications/progress") progress.push(message.params);
    }, { SANDBOX_COLD_WORKER_ENTRY: entry, SANDBOX_COLD_NODE_CMD: process.execPath });
    const call = (taskId, token) => api.request("tools/call", {
        name: "sandbox_council",
        arguments: { taskId, ownerId: probeOwner },
        ...(token ? { _meta: { progressToken: token } } : {}),
    });
    let testFailure;
    try {
        const started = await call("lookup-before-exit");
        success(started);
        const oldPid = started.structuredContent?.workerPid;
        assert.ok(pidIsAlive(oldPid));
        await eventually(() => api.stderr().includes("SANDBOX_COLD_FIXTURE_STARTED"), 2500, "Cold worker diagnostics did not reach the server");
        const crash = await call("crash-with-lease", "first-request");
        assert.equal(crash.structuredContent?.error?.code, "cold_worker_result_unknown");
        assert.equal(crash.structuredContent.error.mayHaveStarted, true);
        assert.deepEqual(progress[0], { progressToken: "first-request", progress: 1, total: 2 });
        await eventually(async () => {
            const status = await api.call("sandbox_status", { action: "overview" });
            return !pidIsAlive(oldPid) && status.structuredContent?.admission?.activeLeases === 0;
        }, 8000, "Closed Node kept ownership of the old admission leases");
        const lookup = await call("lookup-original-task");
        assert.match(success(lookup), /lookup-original-task/u);
        const newPid = lookup.structuredContent?.workerPid;
        assert.ok(newPid !== oldPid && pidIsAlive(newPid));
        const inFlight = call("busy-shutdown", "last-request").catch(() => null);
        const detachedPid = await eventually(
            () => Number(progress.find(entry => entry.progressToken === "last-request")?.message),
            8000, "Busy fixture did not start its detached child",
        );
        assert.ok(pidIsAlive(detachedPid));
        await api.close();
        await inFlight;
        assert.equal(pidIsAlive(newPid), false, "Busy cold worker survived parent shutdown");
        assert.equal(pidIsAlive(detachedPid), true, "The independent child was stopped with the cold worker");
        console.log("Cold lifetime: progress preserved; crashed worker released leases, original lookup restarted on a new worker; busy shutdown did not stop the independent child.");
    } catch (error) {
        testFailure = error;
        throw error;
    } finally {
        await fs.writeFile(path.join(dataRoot, "cold-lifetime-finish"), "finish");
        await api.close().catch(error => { if (!testFailure) throw error; });
    }
}

async function probePublicEndpoints(legacyEntry, nativeBinary, coldEntry, dataRoot) {
    const runtime = { SANDBOX_COLD_WORKER_ENTRY: coldEntry, SANDBOX_COLD_NODE_CMD: process.execPath };
    const old = () => startEndpoint(process.execPath, [legacyEntry], dataRoot);
    const native = () => startEndpoint(nativeBinary, [], dataRoot, undefined, runtime);
    let api = await old();
    const markers = new Set();
    const identity = task => [task.id, task.ownerId, task.pid, task.processIdentity?.startId, task.stdoutLog];
    const manage = (action, taskId, ownerId = probeOwner) => api.call("sandbox_launch", { action, taskId, ownerId });
    let testFailure;
    const assertStopped = async task => {
        await eventually(() => !pidIsAlive(task.pid) && !pidIsAlive(task.childPid), 9000, "Process tree is still alive");
        const state = await readLaunch(dataRoot, task.id);
        assert.equal(state.status, "failed");
        assert.equal(state.exitCode, -1);
    };
    try {
        const baseline = await readCatalog(api);
        const before = await launchProbe(api, dataRoot, "legacy-before-cutover", markers);
        await api.close();
        api = await native();
        const nativeCatalog = await readCatalog(api);
        if (/^2\.1\./u.test(api.version)) {
            const execProperties = nativeCatalog.find(tool => tool.name === "sandbox_exec").inputSchema.properties;
            const taskProperties = nativeCatalog.find(tool => tool.name === "sandbox_batch").inputSchema.properties.tasks.items.properties;
            assert.equal(execProperties.media?.type, "boolean");
            assert.match(execProperties.media.description, /emit_audio/u);
            assert.deepEqual(taskProperties.media, execProperties.media);
            delete execProperties.media;
            delete taskProperties.media;
        }
        assert.deepEqual(nativeCatalog, baseline);
        await probeHotTools(api, path.join(dataRoot, "workspace"));
        assert.equal((await manage("status", before.id)).structuredContent?.ok, true);
        assert.deepEqual(identity(await readLaunch(dataRoot, before.id)), identity(before));
        assert.equal((await manage("kill", before.id, foreignOwner)).structuredContent?.ok, false);
        assert.ok(pidIsAlive(before.pid) && pidIsAlive(before.childPid), "another owner stopped a task");
        assert.equal((await manage("kill", before.id)).structuredContent?.ok, true);
        await assertStopped(before);
        assert.equal((await manage("status", before.id)).structuredContent?.error?.code, "launch_task_failed");
        const after = await launchProbe(api, dataRoot, "native-before-rollback", markers);
        const completes = await launchProbe(api, dataRoot, "native-natural-end", markers);
        await fs.writeFile(completes.marker, "finish");
        const completion = await eventually(async () => {
            const record = await readLaunch(dataRoot, completes.id);
            return record.status !== "running" ? record : null;
        }, 35000, "Natural exit was not written by the background reaper");
        assert.equal(completion.status, "done");
        assert.equal(completion.exitCode, 0);
        success(await api.call("sandbox_status", { action: "gc", gcScope: "council", gcMode: "dryRun" }));
        await api.close();
        api = await old();
        await manage("status", after.id);
        assert.deepEqual(identity(await readLaunch(dataRoot, after.id)), identity(after));
        await manage("kill", after.id);
        await assertStopped(after);
        console.log("Public stdio: legacy schemas preserved, Node→Rust→Node preserved owned tasks, reaper wrote without polling.");
    } catch (error) {
        testFailure = error;
        throw error;
    } finally {
        for (const marker of markers) await fs.writeFile(marker, "finish").catch(() => {});
        await api.close().catch(error => {
            if (!testFailure) throw error;
            if (error !== testFailure) console.error(error.message);
        });
    }
}

if (mode === "--launch-child") {
    await delay(100_000);
} else if (mode === "--launch-fixture") {
    const [marker] = inputs;
    const child = spawn(process.execPath, [launchProbePath, "--launch-child"], { stdio: "ignore", windowsHide: true });
    console.log(`SANDBOX_RUST_CHILD ${child.pid}`);
    const deadline = Date.now() + 100_000;
    while (Date.now() < deadline) {
        if (await fs.stat(marker).then(() => true, () => false)) break;
        await delay(150);
    }
    child.kill();
} else {
    assert.ok(["--cold", "--legacy", "--native-cold", "--cold-lifetime", "--detached-stdio", "--public"].includes(mode), "Use --cold <entry.js>, --legacy <legacy-index.js>, --native-cold <native-binary> <entry.js>, --cold-lifetime <native-binary>, --detached-stdio <native-binary>, or --public <legacy-index.js> <native-binary> <entry.js>");
    const required = mode === "--public" ? 3 : mode === "--native-cold" ? 2 : 1;
    assert.equal(inputs.length, required);
    const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-rust-stdio-测试-"));
    console.log(`Isolated test state: ${dataRoot}`);
    const paths = inputs.map(input => path.resolve(input));
    for (const file of paths) assert.ok((await fs.stat(file)).isFile());
    if (mode === "--cold") await probeColdEntry(paths[0], dataRoot);
    else if (mode === "--legacy") await probeLegacyCatalog(paths[0], dataRoot);
    else if (mode === "--detached-stdio") await probeDetachedEndpoint(paths[0], dataRoot);
    else if (mode === "--native-cold") await probeNativeCold(...paths, dataRoot);
    else if (mode === "--cold-lifetime") await probeColdLifetime(paths[0], dataRoot);
    else await probePublicEndpoints(...paths, dataRoot);
}
