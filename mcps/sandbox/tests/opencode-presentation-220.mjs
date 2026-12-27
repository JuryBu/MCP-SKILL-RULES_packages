import assert from "node:assert/strict";
import test from "node:test";
import { OpenCodeFault } from "../src/opencode/contract.ts";
import { OpenCodeController } from "../src/opencode/controller.ts";
import { managedPlugin } from "./opencode-managed-fixture.mjs";
import { classifyRound, observe } from "../src/opencode/observe.ts";
import { OpenCodePool } from "../src/opencode/pool.ts";
import { ResourceAdmissionError } from "../src/resource-admission.ts";
import { handleOpenCodeCall } from "../src/tools/opencode.ts";

const ownerId = "opencode-presentation-fixture";
const sessionId = "ses_fixture_session";
const model = { providerID: "fixture", id: "model" };
const newPrompt = { ownerId, cwd: process.cwd(), model: "fixture/model", requestId: "presentation", prompt: "fixture prompt" };

function taskWith(overrides = {}) {
    return {
        taskId: "oc-12345678-1234-1234-1234-123456789abc", requestId: "presentation", sessionId, messageId: "msg_fixture",
        cwd: newPrompt.cwd, owner: ownerId, model: newPrompt.model, mode: "read", state: "running", phase: "处理中", createdAt: 100,
        stats: {}, ...overrides,
    };
}

async function show(task, { action = "status", responseOffset, byRequest = false, replayed = false } = {}) {
    const result = await handleOpenCodeCall({ ownerId, action,
        ...(byRequest ? { requestId: task.requestId } : { taskId: task.taskId }),
        ...(responseOffset === undefined ? {} : { responseOffset }),
    }, undefined, { invoke: async command => {
        assert.equal(command.action, action);
        assert.equal(command.ownerId, ownerId);
        assert.equal(byRequest ? command.requestId : command.taskId, byRequest ? task.requestId : task.taskId);
        return { task, replayed };
    } });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.text, result.content[0].text);
    return result.structuredContent;
}

function assistant(id, text, finish, error) {
    return { type: "assistant", id, model, finish, error, content: text ? [{ type: "text", text }] : [] };
}

const idle = (outcome, error) => ({ type: "idle", id: "idle", outcome, error });

function withPool(task, boot) {
    const receipts = {
        reserve: () => ({ task, fresh: true }),
        readRequest(owner, requestId) {
            assert.equal(owner, ownerId);
            assert.equal(requestId, task.requestId);
            return task;
        },
        update() {},
        bindModel() {},
        isLatest: () => true,
        finish(current, state, fault) { Object.assign(current, { state, fault, finishedAt: Date.now() }); },
    };
    return new OpenCodeController(receipts, new OpenCodePool(boot, 0));
}

const admissionCases = [
    ["OPENCODE_ADMISSION", "等待本机资源，未能启动。", "原问题没有发送。待资源恢复后，保留原 sessionId，换新 requestId 继续。", true],
    ["OPENCODE_ADMISSION_TRANSPORT", "没有收到资源调度回复。", "模型未启动。先检查本机 Sandbox 连接和资源状态。", false],
    ["OPENCODE_ADMISSION_PROTOCOL", "收到的资源许可回复格式不匹配。", "提问尚未提交。请先核对本机 Sandbox 版本。", false],
];

for (const [code, message, hint, retryable] of admissionCases) {
    test(`${code}: a first turn cannot disclose an unconfirmed session`, async () => {
        const task = taskWith({ state: "failed", phase: message, fault: new OpenCodeFault(code, message, hint, retryable) });
        const result = await show(task, { byRequest: true });
        assert.equal(result.ok, false);
        assert.equal(result.error.code, code);
        assert.equal(result.error.retryable, retryable);
        assert.equal(result.submitted, false);
        assert.equal(result.accepted, false);
        assert.ok(result.text.includes(message));
        assert.equal(Object.hasOwn(result, "sessionId"), false);
        assert.ok(!result.text.includes(sessionId));
    });

    test(`${code}: a known previous session remains available without claiming this request was sent`, async () => {
        const task = taskWith({ state: "failed", phase: message, fault: new OpenCodeFault(code, message, hint, retryable),
            stats: { canContinueSession: true } });
        const result = await show(task, { replayed: true });
        assert.equal(result.submitted, false);
        assert.equal(result.accepted, false);
        assert.equal(result.replayed, true);
        assert.equal(result.error.hint, hint);
        assert.equal(result.sessionId, sessionId);
        assert.ok(result.text.includes("会话：" + sessionId));
        assert.ok(result.text.includes(hint));
    });
}

test("the controller distinguishes a malformed lease reply from missing transport before any submission", async () => {
    for (const [reason, code, label] of [
        ["admission_invalid_reply", "OPENCODE_ADMISSION_PROTOCOL", /资源许可回包格式不匹配/u],
        ["admission_transport_failed", "OPENCODE_ADMISSION_TRANSPORT", /没有收到资源调度回复/u],
    ]) {
        for (const continuing of [false, true]) {
            const task = taskWith({ state: "starting", stats: continuing ? { canContinueSession: true } : {} });
            let bootAttempts = 0;
            const controller = withPool(task, async () => {
                bootAttempts++;
                throw new ResourceAdmissionError(reason, "raw fixture line is not for display");
            });
            try {
                const { structuredContent: result } = await handleOpenCodeCall({ ...newPrompt, waitSeconds: 1,
                    ...(continuing ? { sessionId } : {}),
                }, undefined, controller);
                assert.equal(bootAttempts, 1);
                assert.equal(task.startedAt, undefined);
                assert.equal(result.error.code, code);
                assert.equal(result.error.retryable, false);
                assert.match(result.text, label);
                assert.equal(result.submitted, false);
                assert.equal(result.accepted, false);
                assert.equal(result.sessionId, continuing ? sessionId : undefined);
                assert.equal(result.text.includes("会话：" + sessionId), continuing);
                assert.doesNotMatch(result.text, /raw fixture line/u);
                if (continuing && code === "OPENCODE_ADMISSION_PROTOCOL") assert.match(result.text, /沿原 sessionId 续聊/u);
            } finally { await controller.close(); }
        }
    }
});

test("cancel only shows the session after acceptance; recovery from the original message also counts", async () => {
    const task = taskWith({ state: "cancelled", phase: "已取消，未发送" });
    const before = await show(task, { action: "cancel", byRequest: true });
    assert.equal(before.accepted, false);
    assert.equal(Object.hasOwn(before, "sessionId"), false);
    assert.ok(!before.text.includes(sessionId));
    task.phase = "已停止";
    task.submittedAt = 110;
    task.acceptedAt = 115;
    const after = await show(task, { action: "cancel", byRequest: true });
    assert.equal(after.submitted, true);
    assert.equal(after.accepted, true);
    assert.equal(after.sessionId, sessionId);
    assert.ok(after.text.includes("会话：" + sessionId));
    delete task.acceptedAt;
    task.stats.recoveredByMessage = true;
    const recovered = await show(task);
    assert.equal(recovered.accepted, true);
    assert.equal(recovered.sessionId, sessionId);
    assert.ok(recovered.text.includes("会话：" + sessionId));
});

test("a submitted unknown result retains the session for checking, not for sending again", async () => {
    const fault = new OpenCodeFault("OPENCODE_RESULT_UNKNOWN", "尚未确认原任务的结果。", "用原 taskId 查原任务，不要重复发送。");
    const task = taskWith({ state: "unknown", phase: fault.message, submittedAt: 110, fault });
    const result = await show(task, { replayed: true });
    assert.equal(result.accepted, false);
    assert.equal(result.submitted, true);
    assert.equal(result.replayed, true);
    assert.equal(result.sessionId, sessionId);
    assert.match(result.text, /待确认的会话编号：ses_fixture_session/u);
    assert.match(result.text, /仅供核对.*不要重发/u);
    assert.equal(result.error.code, "OPENCODE_RESULT_UNKNOWN");
});

test("cancel by original request finds a lost acknowledgement without sending a second prompt", async () => {
    const task = taskWith({ state: "starting" });
    const posting = Promise.withResolvers();
    let binding;
    let interrupted = false;
    let submitted = 0;
    const controller = withPool(task, async () => ({ alive: true, readyMs: 1, queuedMs: 0, async stop() {},
        async api(method, path, body, signal) {
            if (path.startsWith("/api/plugin?")) return managedPlugin(path);
            if (method === "POST" && path === "/api/session") {
                binding = body;
                return { data: binding };
            }
            if (method === "PATCH" || method === "GET" && path.endsWith(sessionId)) return { data: binding };
            if (method === "GET" && path.includes("/message?")) {
                const user = { type: "user", id: task.messageId, text: newPrompt.prompt };
                return { data: interrupted ? [idle("interrupted"), user] : [user] };
            }
            if (method === "POST" && path.endsWith("/prompt")) {
                submitted++;
                assert.equal(body.id, task.messageId);
                posting.resolve();
                return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
            }
            if (method === "POST" && path.endsWith("/interrupt?resume=false")) { interrupted = true; return {}; }
            assert.fail(`unexpected request: ${method} ${path}`);
        },
    }));
    const deadline = AbortSignal.timeout(1_000);
    try {
        const started = await handleOpenCodeCall(newPrompt, undefined, controller);
        assert.equal(started.structuredContent.accepted, false);
        assert.equal(started.structuredContent.sessionId, sessionId);
        assert.match(started.structuredContent.text, /待确认的会话编号：ses_fixture_session/u);
        await Promise.race([posting.promise, new Promise((resolve, reject) =>
            deadline.addEventListener("abort", () => reject(deadline.reason), { once: true }))]);
        const { structuredContent: result } = await handleOpenCodeCall({ action: "cancel", ownerId, requestId: task.requestId, waitSeconds: 1 }, undefined, controller);
        assert.equal(task.acceptedAt, undefined);
        assert.equal(result.state, "cancelled");
        assert.equal(result.accepted, true);
        assert.equal(result.stats.recoveredByMessage, true);
        assert.equal(result.sessionId, sessionId);
        assert.match(result.text, /会话：ses_fixture_session/u);
        assert.equal(submitted, 1);
        assert.equal(interrupted, true);
    } finally { await controller.close(); }
});

test("an isolated high surrogate at the end cannot create a cursor that points to itself", async () => {
    const task = taskWith({ state: "succeeded", acceptedAt: 115, text: "A".repeat(5_999) + "\ud800" });
    const first = await show(task);
    assert.equal(first.response.length, 6_000);
    assert.equal(first.response.at(-1), "\ufffd");
    assert.equal(first.nextResponseOffset, null);
});

test("an isolated low surrogate at the start of the next page remains readable", async () => {
    const task = taskWith({ state: "succeeded", acceptedAt: 115, text: "A".repeat(6_000) + "\udc00尾" });
    const first = await show(task);
    assert.equal(first.nextResponseOffset, 6_000);
    const second = await show(task, { responseOffset: first.nextResponseOffset });
    assert.equal(second.ok, true);
    assert.equal(second.response, "\ufffd尾");
    assert.equal(second.nextResponseOffset, null);
});

test("the supplied cursor keeps valid pairs intact and cannot split unstable or finished text", async () => {
    const task = taskWith({ state: "succeeded", acceptedAt: 115, text: "\u0000" + "A".repeat(5_999) + "😀尾" });
    const first = await show(task);
    assert.equal(first.nextResponseOffset, 5_999);
    const second = await show(task, { responseOffset: first.nextResponseOffset });
    assert.equal(second.response, "😀尾");
    assert.equal(second.nextResponseOffset, null);
    assert.equal((await show(task, { responseOffset: 6_000 })).error.code, "OPENCODE_OUTPUT_OFFSET");
    assert.equal((await show(task, { responseOffset: 6_002 })).error.code, "OPENCODE_OUTPUT_OFFSET");
    for (const state of ["running", "unknown"]) {
        task.state = state;
        assert.equal((await show(task)).nextResponseOffset, null);
        assert.equal((await show(task, { responseOffset: 5_999 })).error.code, "OPENCODE_OUTPUT_OFFSET");
    }
});

test("a failed edit is counted during a retry without a premature missing-edit warning", async () => {
    const task = taskWith({ mode: "workspace", stats: { modelSteps: 1, toolCalls: 1, failedTools: 1, completedEdits: 0, failedEdits: 1 } });
    const running = await show(task);
    assert.match(running.text, /文件修改失败 1 次/u);
    assert.doesNotMatch(running.text, /本轮没有文件修改成功回执/u);
    task.state = "failed";
    assert.match((await show(task)).text, /本轮没有文件修改成功回执/u);
    task.stats.completedEdits = 1;
    assert.doesNotMatch((await show(task)).text, /本轮没有文件修改成功回执/u);
});

test("wall clock skew uses the same nonnegative elapsed time in both views", async () => {
    const result = await show(taskWith({ state: "failed", createdAt: 1_000, finishedAt: 500 }));
    assert.match(result.text, / · 0\.0 秒/u);
    assert.equal(result.elapsedMs, 0);
    assert.equal((await show(taskWith({ state: "failed", createdAt: 1_000, finishedAt: 1_500 }))).elapsedMs, 500);
});

test("the read-only observer preserves a model failure after a successful compaction", async () => {
    const task = taskWith({ submittedAt: 110, acceptedAt: 115 });
    const rawRows = [idle("failed"), { type: "compaction", id: "compact", status: "completed" },
        assistant("assistant", "partial answer", "error", { type: "provider.go-limit", status: 429, message: "weekly limit" }),
        { type: "user", id: task.messageId }];
    let reads = 0;
    const outcome = await observe(async (method, path) => {
        assert.equal(method, "GET");
        assert.match(path, /\/message\?/u);
        reads++;
        return { data: rawRows };
    }, task, new AbortController().signal, phase => { task.phase = phase; });
    assert.equal(reads, 1);
    task.state = outcome.outcome;
    task.fault = outcome.problem;
    const result = await show(task);
    assert.equal(result.state, "failed");
    assert.equal(result.error.code, "OPENCODE_LIMIT");
    assert.equal(result.stats.providerStatus, 429);
    assert.equal(result.submitted, true);
    assert.equal(result.accepted, true);
    assert.equal(result.response, "partial answer");
    assert.match(result.text, /OpenCode Go 每周用量已达上限/u);
    assert.match(result.text, /未完成的回复片段/u);
    assert.match(result.text, /不会自动重发或启用额外付费/u);
    assert.doesNotMatch(result.text, /资源许可|请核对登录/u);
});

test("explicit idle errors win; a failed compaction is relevant but a completed one is not", () => {
    const busy = assistant("busy", "", "error", { category: "busy", status: 529 });
    const compaction = { type: "compaction", id: "compact", error: { category: "compaction" } };
    const classify = (status, error) => classifyRound(taskWith(), [busy, { ...compaction, status }, idle("failed", error)]).problem;
    assert.equal(classify("failed", { category: "login", status: 401 }).code, "OPENCODE_LOGIN");
    assert.equal(classify("failed").code, "OPENCODE_COMPACTION");
    assert.equal(classify("completed").code, "OPENCODE_PROVIDER_UNAVAILABLE");
});

for (const [finish, outcome] of [["error", "failed"], [undefined, "interrupted"]]) {
    test(`a textless last step cannot surface the preceding step's text (${outcome})`, async () => {
        const task = taskWith({ submittedAt: 110, acceptedAt: 115 });
        const prior = assistant("prior", "working on it", "tool-calls");
        classifyRound(task, [prior]);
        assert.equal(task.text, "working on it");
        const last = assistant("last", "", finish);
        const final = [prior, last, idle(outcome)];
        const result = classifyRound(task, final);
        assert.equal(result.outcome, outcome === "interrupted" ? "cancelled" : outcome);
        const recovered = taskWith();
        classifyRound(recovered, final);
        assert.equal(task.text, recovered.text);
        const visible = await show({ ...task, state: result.outcome, fault: result.problem });
        assert.equal(visible.response, undefined);
        assert.doesNotMatch(visible.text, /working on it|未完成的回复片段/u);
    });
}

test("live snapshots replace stale text and retain a genuine final partial reply", async () => {
    const task = taskWith({ acceptedAt: 115 });
    const broken = assistant("broken", "interrupted draft", "error");
    const next = assistant("next", "");
    classifyRound(task, [broken]);
    assert.equal(task.text, "interrupted draft");
    const firstVisibleMs = task.stats.firstVisibleMs;
    classifyRound(task, [broken, next]);
    assert.equal(task.text, undefined);
    assert.equal(task.stats.discardedPartial, true);
    const partial = assistant("next", "actual partial");
    const outcome = classifyRound(task, [broken, partial, idle("interrupted")]);
    assert.equal(task.stats.firstVisibleMs, firstVisibleMs);
    const visible = await show({ ...task, state: outcome.outcome });
    assert.equal(visible.response, "actual partial");
    assert.match(visible.text, /未完成的回复片段/u);
    assert.doesNotMatch(visible.text, /interrupted draft/u);
});
