import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiFault } from "../src/opencode/api.ts";
import { parseCommand } from "../src/opencode/contract.ts";
import { OpenCodeController } from "../src/opencode/controller.ts";
import { OpenCodeReceipts } from "../src/opencode/receipts.ts";
import { permissionRules, sessionPath } from "../src/opencode/session.ts";
import { ResourceAdmissionError } from "../src/resource-admission.ts";
import { handleOpenCodeCall } from "../src/tools/opencode.ts";
import { managedPlugin } from "./opencode-managed-fixture.mjs";

const userRow = id => ({ id, type: "user" });
const answerRow = { id: "answer", type: "assistant", model: { providerID: "fixture", id: "model" },
    finish: "stop", content: [{ type: "text", text: "fixture answer" }] };
const idleRow = { id: "idle", type: "idle", outcome: "succeeded" };

function fixture(context) {
    const cwd = mkdtempSync(join(tmpdir(), "opencode-recovery-220-"));
    const receipts = new OpenCodeReceipts(join(cwd, "receipts"));
    const calls = [];
    const sessions = new Map();
    const input = { ownerId: "recovery-test", cwd, model: "fixture/model", requestId: "first", prompt: "fixture prompt", waitSeconds: 2 };
    const fake = {
        bootCalls: 0,
        messages: session => ({ data: session.rows }),
        prompt(session, body) {
            session.rows.unshift(idleRow, answerRow, userRow(body.id));
            return { data: { ...userRow(body.id), sessionID: session.info.id, payload: { text: body.text } } };
        },
    };
    const api = async (method, route, body, signal) => {
        if (route.startsWith("/api/plugin?")) return managedPlugin(route);
        calls.push([method, route]);
        if (method === "POST" && route === "/api/session") {
            sessions.set(body.id, { info: body, rows: [] });
            return { data: body };
        }
        const [, , , id, suffix] = route.split("/");
        const session = sessions.get(id);
        assert.ok(session, "fixture session must be bound before access");
        if (method === "GET" && !suffix) return { data: session.info };
        if (method === "PATCH" && !suffix) return {};
        if (method === "POST" && suffix === "prompt") return fake.prompt(session, body, signal);
        if (method === "GET" && suffix?.startsWith("message?")) return fake.messages(session);
        if (method === "GET" && suffix === "message") throw new ApiFault(503);
        if (method === "POST" && suffix === "interrupt?resume=false") {
            session.rows.unshift({ ...idleRow, outcome: "interrupted" });
            return {};
        }
        assert.fail(`unexpected fake service request: ${method} ${route}`);
    };
    const pool = {
        async use(_key, _standalone, options, work) {
            fake.bootCalls++;
            fake.retry = options.retry;
            if (fake.admissionError) throw fake.admissionError;
            return work({ api, readyMs: 0, queuedMs: 0 }, false);
        },
        async close() {},
    };
    const controller = new OpenCodeController(receipts, pool);
    context.after(async () => {
        try { await controller.close(); }
        finally { rmSync(cwd, { recursive: true, force: true }); }
    });
    const run = (overrides = {}) => controller.invoke(parseCommand({ ...input, ...overrides }));
    const lookup = (task, action = "status", waitSeconds = 2) => controller.invoke({ action, taskId: task.taskId, ownerId: input.ownerId, waitSeconds });
    const view = async task => (await handleOpenCodeCall({
        action: "status", taskId: task.taskId, ownerId: input.ownerId, waitSeconds: 0,
    }, undefined, controller)).structuredContent;
    const read = task => receipts.read(input.ownerId, task.taskId);
    const orphan = (state, newestRows) => {
        const { task } = receipts.reserve(parseCommand(input));
        task.state = state;
        task.submittedAt = Date.now();
        task.workerPid = 2147483647;
        if (state === "cancelling") task.cancelReason = "user";
        receipts.update(task);
        const checkProcess = process.kill;
        context.mock.method(process, "kill", (pid, signal) => {
            if (pid !== task.workerPid) return checkProcess(pid, signal);
            assert.equal(signal, 0);
            throw Object.assign(new Error("fixture worker exited"), { code: "ESRCH" });
        });
        sessions.set(task.sessionId, {
            info: { id: task.sessionId, location: { directory: cwd }, permissions: permissionRules(false) },
            rows: [...newestRows, userRow(task.messageId)],
        });
        return task;
    };
    return { controller, receipts, fake, calls, sessions, run, lookup, view, read, orphan };
}

for (const [state, receipt, rows] of [
    ["running", "user", []],
    ["running", "assistant", [answerRow]],
    ["cancelling", "compaction", [{ id: "summary", type: "compaction", status: "completed" }]],
]) {
    test(`orphaned ${state} status reports ${receipt} without replay or interrupt`, async context => {
        const { calls, orphan, lookup, read } = fixture(context);
        const original = orphan(state, rows);
        assert.equal((await lookup(original, "cancel")).task.state, "unknown");
        assert.equal((await lookup(original, "status", 0)).task.state, "unknown");
        assert.deepEqual(calls, []);
        const { task } = await lookup(original);
        assert.equal(task.state, "unknown");
        assert.equal(task.stats.lastReceipt, receipt);
        assert.equal(read(original).state, state);
        assert.deepEqual(calls, [["GET", sessionPath(original)], ["GET", sessionPath(original) + "/message?order=desc&limit=16"]]);
    });
}

test("a historic permission set can be read back but never continued or interrupted as current", async context => {
    const { calls, sessions, orphan, lookup, run } = fixture(context);
    const original = orphan("running", [idleRow, answerRow]);
    sessions.get(original.sessionId).info.permissions = [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "allow" },
    ];
    assert.equal((await lookup(original)).task.state, "succeeded");
    const { task } = await run({ requestId: "next", sessionId: original.sessionId });
    assert.equal(task.fault.code, "OPENCODE_SESSION_MISMATCH");
    assert.equal(task.submittedAt, undefined);
    assert(calls.every(([verb]) => verb === "GET"));
});

test("an orphan with a different directory, missing directory or wrong ID cannot be read back", async context => {
    const { calls, sessions, orphan, lookup } = fixture(context);
    const original = orphan("running", [idleRow, answerRow]);
    const info = sessions.get(original.sessionId).info;
    const directory = info.location.directory;
    for (const shape of [
        { location: { directory: directory + "-different" } }, { location: {} },
        { id: original.sessionId + "X", location: { directory } },
    ]) {
        Object.assign(info, shape);
        const { task } = await lookup(original);
        assert.equal(task.state, "unknown");
        assert.equal(task.text, undefined);
    }
    assert(calls.every(([verb, route]) => verb === "GET" && !route.includes("message")));
});

test("recovery saves a matching final receipt before exposing the result", async context => {
    const { calls, orphan, lookup, read, view } = fixture(context);
    const original = orphan("running", [idleRow, answerRow]);
    const { task } = await lookup(original);
    assert.equal(task.state, "succeeded");
    assert.equal(task.text, "fixture answer");
    assert.equal(read(task).state, "succeeded");
    assert.equal(read(task).acceptedAt, undefined);
    const presented = await view(task);
    assert.equal(presented.accepted, true);
    assert.equal(presented.sessionId, original.sessionId);
    assert.equal(calls.filter(([method]) => method !== "GET").length, 0);
});

test("a timed-out status snapshot cannot acquire an unpublished result from background recovery", async context => {
    const { receipts, fake, orphan, lookup, read } = fixture(context);
    const original = orphan("running", [idleRow, answerRow]);
    const release = Promise.withResolvers();
    fake.messages = async session => {
        await release.promise;
        return { data: session.rows };
    };
    const update = receipts.update.bind(receipts);
    let commits = 0;
    context.mock.method(receipts, "update", task => {
        if (task.state === "succeeded") {
            commits++;
            throw new Error("fixture final receipt write failed");
        }
        update(task);
    });
    try {
        const { task } = await lookup(original, "status", 1);
        assert.equal(task.state, "unknown");
        const second = lookup(original);
        release.resolve();
        assert.equal((await second).task.state, "unknown");
        assert.equal(commits, 1);
        assert.equal(read(original).state, "running");
        assert.equal(task.state, "unknown");
        assert.equal(task.text, undefined);
    } finally { release.resolve(); }
});

test("prompt HTTP 404 ends the original request without locking a prior session or replaying the POST", async context => {
    const { calls, fake, lookup, run, read } = fixture(context);
    const { task: first } = await run();
    assert.equal(first.state, "succeeded");
    const accept = fake.prompt;
    fake.prompt = () => { throw new ApiFault(404); };
    const input = { requestId: "rejected", sessionId: first.sessionId };
    const { task } = await run(input);
    assert.equal(task.state, "failed");
    assert.equal(task.fault.code, "OPENCODE_MISSING");
    assert.equal(task.acceptedAt, undefined);
    assert.equal(task.stats.recoveredByMessage, undefined);
    assert.equal(read(task).state, "failed");
    const before = calls.length;
    assert.equal((await lookup(task)).task.state, "failed");
    assert.equal((await run(input)).replayed, true);
    assert.equal(calls.length, before);
    fake.prompt = accept;
    const { task: next } = await run({ ...input, requestId: "explicit-next" });
    assert.equal(next.state, "succeeded");
    assert.equal(next.sessionId, first.sessionId);
    assert.equal(calls.filter(([method, path]) => method === "POST" && path.endsWith("/prompt")).length, 3);
});

test("an ambiguous prompt remains unknown and cannot be replayed or queried by another owner", async context => {
    const { calls, controller, fake, lookup, run } = fixture(context);
    fake.prompt = () => { throw new Error("fixture lost prompt reply"); };
    const { task } = await run();
    assert.equal(task.state, "unknown");
    assert.equal(task.stats.recoveredByMessage, undefined);
    assert.equal(task.fault.code, "OPENCODE_RESULT_UNKNOWN");
    const before = calls.length;
    await assert.rejects(controller.invoke({ action: "status", taskId: task.taskId, ownerId: "other-fixture-owner" }), { code: "OPENCODE_TASK" });
    assert.equal(calls.length, before);
    assert.equal((await lookup(task)).task.state, "unknown");
    const replay = await run();
    assert.equal(replay.replayed, true);
    assert.equal(replay.task.state, "unknown");
    assert.equal(calls.filter(([method, path]) => method === "POST" && path.endsWith("/prompt")).length, 1);
});

for (const outcome of ["cancelled", "succeeded"]) {
    test(`cancel before prompt acknowledgement preserves matched acceptance for ${outcome}, without timestamp`, async context => {
        const { calls, fake, lookup, run, read, view } = fixture(context);
        const entered = Promise.withResolvers();
        fake.prompt = (session, body, signal) => {
            session.rows.unshift(...(outcome === "succeeded" ? [idleRow, answerRow] : []), userRow(body.id));
            entered.resolve();
            return new Promise((_, reject) => signal.addEventListener("abort", () => {
                fake.retry({ reason: "aborted caller retry", retryNumber: 1, retryAfterMs: 1000 });
                reject(signal.reason);
            }, { once: true }));
        };
        const { task: active } = await run({ waitSeconds: 0 });
        await entered.promise;
        const { task } = await lookup(active, "cancel");
        assert.equal(task.state, outcome);
        assert.equal(task.sessionId, active.sessionId);
        assert.equal(task.stats.recoveredByMessage, true);
        assert.equal(task.acceptedAt, undefined);
        assert.equal(task.stats.acceptMs, undefined);
        assert.equal(task.stats.connectionRetries, undefined);
        assert.equal(read(task).stats.recoveredByMessage, true);
        assert.equal(read(task).acceptedAt, undefined);
        const presented = await view(task);
        assert.equal(presented.accepted, true);
        assert.equal(presented.sessionId, active.sessionId);
        assert.equal(calls.filter(([, path]) => path.endsWith("/prompt")).length, 1);
        assert.equal(calls.filter(([, path]) => path.includes("/interrupt?")).length, outcome === "cancelled" ? 1 : 0);
    });
}

test("a retry callback arriving after completion cannot change the active view or final receipt", async context => {
    const { fake, run, read } = fixture(context);
    const { task } = await run();
    assert.equal(task.state, "succeeded");
    const final = structuredClone(task);
    fake.retry({ reason: "late retry", retryNumber: 1, retryAfterMs: 1000 });
    assert.deepEqual(task, final);
    assert.deepEqual(read(task), final);
});

test("malformed admission reply is a nonretryable protocol error before submission, with prior session unchanged", async context => {
    const { calls, fake, run, view } = fixture(context);
    const { task: first } = await run();
    assert.equal(first.state, "succeeded");
    fake.admissionError = new ResourceAdmissionError("admission_invalid_reply", "fixture raw parser output", 56, 1000);
    const before = calls.length;
    for (const sessionId of [undefined, first.sessionId]) {
        const bootCalls = fake.bootCalls;
        const { task } = await run({ requestId: sessionId ? "protocol-continue" : "protocol-fresh", sessionId });
        assert.equal(task.state, "failed");
        assert.equal(task.fault.code, "OPENCODE_ADMISSION_PROTOCOL");
        assert.equal(task.fault.retryable, false);
        assert.match(task.fault.message, /资源许可回包格式不匹配，任务未启动/u);
        assert.match(task.fault.hint, /核对 Sandbox 与冷工作进程版本，不要反复重试/u);
        assert.equal(task.submittedAt, undefined);
        assert.equal(task.acceptedAt, undefined);
        assert.equal(task.stats.canContinueSession, sessionId ? true : undefined);
        assert.equal(task.stats.retryAfterMs, undefined);
        assert.equal(fake.bootCalls, bootCalls + 1);
        const presented = await view(task);
        assert.equal(presented.accepted, false);
        assert.equal(presented.sessionId, sessionId);
    }
    assert.equal(calls.length, before);
});
