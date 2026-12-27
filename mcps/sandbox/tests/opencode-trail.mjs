import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { classifyRound } from "../src/opencode/observe.ts";
import { readRound } from "../src/opencode/session.ts";
import { OpenCodePool } from "../src/opencode/pool.ts";
import { OpenCodeFault } from "../src/opencode/contract.ts";

const user = { type: "user", id: "msg-own" };
const model = { providerID: "provider", id: "local" };
const task = () => ({ model: "provider/local", sessionId: "ses_this", messageId: user.id,
    createdAt: 100, submittedAt: 110, acceptedAt: 120, stats: {} });
const read = (id, result = "same page", offset = 0) => ({
    type: "assistant", id, model, finish: "tool-calls", time: { created: 126, completed: 150 },
    content: [{ type: "tool", id: id + "-call", name: "read",
        state: { status: "completed", input: { path: "private-example", offset }, content: [{ type: "text", text: result }] } }],
});
const summary = id => ({ type: "compaction", id, status: "completed", summary: "private-summary" });
const done = { id: "last", type: "idle", outcome: "succeeded" };
const answer = { type: "assistant", model, finish: "stop", id: "result", content: [{ type: "text", text: "verified" }] };
const paged = (rows, calls) => async (_method, route) => {
    calls.push(route);
    const value = Number(new URL("http://example.invalid" + route).searchParams.get("cursor") ?? 0);
    return { data: rows.slice(value,value + 2), cursor: value + 2 < rows.length ? { next: String(value + 2) } : {} };
};

test("unchanged results after compaction are counted, changed files and different slices are not duplicates", async () => {
    const current = task();
    const entries = [user,read("first"),read("next","changed"),read("part","changed",30),
        summary("cut"),read("a"),read("b"),read("c"),summary("cut2"),read("d")];
    const latest = await readRound(paged(entries.reverse(),[]),current,new AbortController().signal);
    classifyRound(current,latest);
    assert.equal(current.stats.completedReads,7);
    assert.equal(current.stats.repeatedReads,4);
    assert.equal(current.stats.repeatedAfterCompaction,4);
    assert.equal(current.stats.compactionsCompleted,2);
    assert.doesNotMatch(JSON.stringify(current.stats),/private|same page/);
    const footer=classifyRound(current,[...latest, answer, done]);
    assert.equal(footer.outcome,"succeeded");
    assert.equal(current.stats.repeatedReads,4);
    assert.equal(current.text,"verified");
});

test("polling stops at a prior completed anchor, keeps the whole turn, drops tool payloads and rejects new turns", async () => {
    const current=task();
    const rows=[user,...Array.from({length:19},(_,index)=>read("step-"+index))].reverse();
    const signal=new AbortController().signal;
    const previous=await readRound(paged(rows,[]),current,signal);
    const calls=[];
    const latest=await readRound(paged([done,answer,...rows],calls),current,signal,previous);
    assert.equal(latest.length,21);
    assert.ok(calls.length<=2);
    assert.doesNotMatch(JSON.stringify(previous),/private-example|same page/);
    assert.equal(classifyRound(current,latest).outcome,"succeeded");
    await assert.rejects(readRound(paged([done,answer,{type:"user",id:"new",time:{created:500}},...rows],[]),
        current,signal,previous),{code:"OPENCODE_SESSION_CHANGED"});
});

test("a completed answer cannot retain a compaction missing from the final page set", async () => {
    const current = task();
    const signal = new AbortController().signal;
    const before = await readRound(paged([read("anchor"),summary("removed"),user], []),current,signal);
    const final = await readRound(paged([done,answer,read("anchor"),user], []),current,signal,before);
    assert.equal(classifyRound(current,final).outcome, "succeeded");
    assert.equal(current.stats.compactionsCompleted, 0);
});

test("cancel one cold-start waiter without cancelling a different live client of the same owner", async () => {
    const controller=new AbortController();
    let boots=0,stops=0;
    const pool=new OpenCodePool(async input=>{
        boots++;
        await wait(50,undefined,{signal:input.signal});
        return {alive:true,stop:async ()=>{stops++;}};
    });
    const base={cwd:process.cwd(),ownerId:"current",retry:()=>{},onPhase:()=>{}};
    const first=pool.use("same",false,{...base,signal:controller.signal},async ()=>"early");
    const second=pool.use("same",false,{...base,signal:new AbortController().signal},async ()=>"other");
    controller.abort();
    const results=await Promise.allSettled([first,second]);
    await pool.close();
    assert.equal(results[0].status,"rejected");
    assert.equal(results[1].value,"other");
    assert.equal(boots,1);
    assert.equal(stops,1);
});

test("a low-memory signal sheds an idle service, never an active user or an in-flight sibling", async () => {
    let low = false;
    let stops = 0;
    const pool = new OpenCodePool(async () => ({
        alive: true, async stop() { stops++; },
    }), 60_000, () => !low);
    const base = { cwd: process.cwd(), ownerId: "owner", signal: new AbortController().signal, retry() {}, onPhase() {} };
    const ready = Promise.withResolvers();
    const done = Promise.withResolvers();
    const running = pool.use("same", false, base, async () => { ready.resolve(); await done.promise; });
    await ready.promise;
    low = true;
    await pool.use("same", false, base, async (_server, reused) => assert.equal(reused, true));
    assert.equal(stops, 0);
    done.resolve();
    await running;
    assert.equal(stops, 1);
    assert.equal(pool.size, 0);
    await pool.close();
});

test("when parallel projects finish only the most recent healthy service stays warm", async () => {
    let boots = 0;
    const stops = [];
    const pool = new OpenCodePool(async () => {
        const order = ++boots;
        return { alive: true, async stop() { stops.push(order); } };
    }, 60_000, () => true);
    const base = { cwd: process.cwd(), ownerId: "owner", signal: new AbortController().signal, retry() {}, onPhase() {} };
    const ready = Promise.withResolvers();
    const done = Promise.withResolvers();
    const first = pool.use("older", false, base, async () => { ready.resolve(); await done.promise; });
    await ready.promise;
    await pool.use("newer", false, base, async () => {});
    assert.deepEqual(stops, []);
    done.resolve();
    await first;
    assert.equal(pool.size, 1);
    assert.deepEqual(stops, [2]);
    await pool.use("older", false, base, async (_server, reused) => assert.equal(reused, true));
    await pool.close();
    assert.deepEqual(stops, [2, 1]);
});

test("no restart of a submission or account error", async () => {
    let count=0;
    const pool=new OpenCodePool(async ()=>{count++;throw new OpenCodeFault('OPENCODE_LOGIN','login','user')});
    await assert.rejects(pool.use("login",false,{signal:new AbortController().signal},async ()=>{}),{code:"OPENCODE_LOGIN"});
    await pool.close();
    assert.equal(count,1);
});

test("a provider error survives projection without forwarding the body, credentials or tool arguments", async () => {
    const failure = { type: "provider.quota", status: 402, message: "No eligible Google AI Ultra plan for private-example",
        response: { body: "private-example" } };
    const edits = { ...read("edits"), content: ["edit", "write", "edit"].map((name, index) => ({
        type: "tool", id: "write-" + index, name, state: { status: index === 2 ? "error" : "completed", input: { path: "private-example" } },
    })) };
    const rows = [{ ...done, outcome: "failed", error: failure }, { ...answer, finish: "error", error: failure, content: [] }, edits, user];
    const current = task();
    const round = await readRound(paged(rows, []), current, new AbortController().signal);
    const result = classifyRound(current, round);
    assert.equal(result.outcome, "failed");
    assert.equal(result.problem.code, "OPENCODE_PLAN");
    assert.equal(result.problem.retryable, false);
    assert.match(result.phase, /402/);
    assert.match(result.problem.hint, /订阅/);
    assert.match(result.problem.hint, /验证/);
    assert.match(result.problem.hint, /不能证明月额度用尽/);
    assert.equal(current.stats.providerStatus, 402);
    assert.equal(current.stats.completedEdits, 2);
    assert.doesNotMatch(JSON.stringify({ round, result, current }), /private-example/);
});

test("a Go limit during compaction carries the server window and a stable retry time without leaking provider text", async () => {
    const timestamp = Date.now() - 1_000;
    const failure = { type: "provider.go-limit", status: 429, retryAfterMs: 12084000,
        message: "OpenCode Go 5 hour usage limit reached. private-example", response: { body: "private-example" } };
    for (const source of ["idle", "compaction"]) {
        const current = task();
        const rows = [{ ...done, time: { created: timestamp }, outcome: "failed", error: source === "idle" ? failure : {} },
            { ...summary("checkpoint"), time: { created: timestamp - 600 }, status: "failed", error: failure }, user];
        const round = await readRound(paged(rows, []), current, new AbortController().signal);
        const result = classifyRound(current, round);
        assert.equal(result.problem.code, "OPENCODE_LIMIT");
        assert.equal(result.problem.retryable, false);
        assert.equal(current.stats.providerRetryAfterMs, 12084000);
        assert.equal(current.stats.providerRetryAt, timestamp + 12084000);
        assert.equal(current.stats.providerLimitWindow, "5h");
        assert.equal(current.stats.compactionsFailed, 1);
        assert.match(result.problem.message, /Go.*5 小时/);
        assert.match(result.problem.hint, /本机时间/);
        assert.doesNotMatch(JSON.stringify({ round, result, current }), /private-example/);
    }
});

test("a generic 429 does not imply the Go five hour window or a finite reset", async () => {
    for (const value of [null, -1, 0, 1.25, Number.MAX_SAFE_INTEGER, "not-a-delay", true]) {
        const current = task();
        const rows = [{ ...done, outcome: "failed", error: { status: 429, type: "provider.quota", retryAfterMs: value } }, user];
        const result = classifyRound(current, await readRound(paged(rows, []), current, new AbortController().signal));
        assert.equal(result.problem.code, "OPENCODE_LIMIT");
        assert.equal(current.stats.providerRetryAt, undefined);
        assert.equal(current.stats.providerLimitWindow, undefined);
        assert.doesNotMatch(result.problem.message, /5 小时/);
    }
});

test("returned text is not verified delivery; only a pre-answer compaction without a retained tail raises a warning", async () => {
    const cut = { ...summary("early"), reason: "auto" };
    const inputs = [
        [[done, answer, cut, user], true],
        [[done, answer, { ...cut, metadata: { keepID: user.id } }, user], false],
        [[done, answer, { ...cut, keepID: user.id }, user], false],
        [[done, answer, cut, read("first"), user], false],
        [[done, answer, user], false],
    ];
    for (const [rows, warning] of inputs) {
        const current = task();
        const projected = await readRound(paged(rows, []), current, new AbortController().signal);
        const result = classifyRound(current, projected);
        assert.equal(result.outcome, "succeeded");
        assert.equal(result.phase, "已收到回复");
        assert.equal(current.stats.inputRetentionUnconfirmed === true, warning);
        assert.equal(current.text, "verified");
        assert.doesNotMatch(JSON.stringify(projected), /private-summary/);
    }
});

test("a second automatic compaction with no eligible messages is not a network or quota failure", async () => {
    const current = task();
    const failure = { type: "compaction.unavailable", message: "Nothing to compact yet" };
    const started = { ...answer, finish: "error", error: failure, content: [] };
    const prior = { ...summary("prior"), metadata: { keepID: user.id } };
    const failed = { ...summary("empty"), status: "failed", error: failure };
    const retry = { attempt: 2, at: Date.now() + 30_000, error: { status: 200, type: "provider.network", message: "private-example" } };
    const pending = await readRound(paged([{ ...answer, finish: undefined, retry }, prior, user], []), current, new AbortController().signal);
    const progress = classifyRound(current, pending);
    assert.match(progress.phase, /HTTP 200.*未完成/);
    assert.equal(current.stats.nativeRetry, 2);
    for (const error of [failure, {}]) {
        const rows = [{ ...done, outcome: "failed", error }, failed, started, prior, user];
        const projected = await readRound(paged(rows, []), current, new AbortController().signal);
        const result = classifyRound(current, projected);
        assert.equal(result.outcome, "failed");
        assert.equal(result.problem.code, "OPENCODE_COMPACTION");
        assert.match(result.phase, /没有可压缩/);
        assert.match(result.problem.hint, /实际完成/);
        assert.equal(result.problem.retryable, false);
        assert.equal(current.stats.compactionsCompleted, 1);
        assert.equal(current.stats.compactionsFailed, 1);
        assert.doesNotMatch(JSON.stringify(projected), /private-example|private-summary/);
        assert.doesNotMatch(result.phase, /网络|余额|成功/);
    }
});

test("a native provider busy wait exposes the next attempt and time without leaking the provider payload", async () => {
    const current = task();
    const at = Date.now() + 30_000;
    const error = { status: 503, type: "provider.internal", message: "This model is currently experiencing high demand, private-example",
        response: { body: "private-example" }, retryAfterMs: 30_000 };
    const retry = { attempt: 10, at, error };
    const started = { type: "assistant", id: "retry", model, retry, content: [] };
    const rows = await readRound(paged([started, user], []), current, new AbortController().signal);
    const waiting = classifyRound(current, rows);
    assert.match(waiting.phase, /503.*繁忙.*第 10 次尝试/);
    assert.equal(waiting.outcome, undefined);
    assert.equal(current.stats.nativeRetryAt, at);
    assert.equal(current.stats.nativeRetryStatus, 503);
    assert.equal(current.stats.providerLimitWindow, undefined);
    assert.doesNotMatch(JSON.stringify([current, waiting, rows]), /private-example/);
    const stopped = await readRound(paged([{ ...done, outcome: "failed", error }, user], []), current, new AbortController().signal);
    const result = classifyRound(current, stopped);
    assert.equal(result.problem.code, "OPENCODE_PROVIDER_UNAVAILABLE");
    assert.match(result.problem.message, /繁忙/);
    assert.doesNotMatch(JSON.stringify([stopped, result]), /private-example/);
});

test("an HTTP 200 stream can contain a provider busy error, not a successful answer", async () => {
    const current = task();
    const error = { status: 200, type: "provider.internal", message: "This model is currently experiencing high demand, private-example" };
    const retry = { attempt: 2, at: Date.now() + 2000, error };
    const pending = await readRound(paged([{ ...answer, finish: undefined, retry }, user], []), current, new AbortController().signal);
    const progress = classifyRound(current, pending);
    assert.match(progress.phase, /HTTP 200.*繁忙.*第 2 次尝试/);
    assert.equal(progress.outcome, undefined);
    assert.equal(current.stats.nativeRetryStatus, 200);
    const ended = await readRound(paged([{ ...done, outcome: "failed", error }, user], []), current, new AbortController().signal);
    const stopped = classifyRound(current, ended);
    assert.equal(stopped.problem.code, "OPENCODE_PROVIDER_UNAVAILABLE");
    assert.match(stopped.problem.message, /繁忙/);
    assert.doesNotMatch(JSON.stringify([pending, ended, stopped]), /private-example/);
});

test("a retry does not display incomplete output from a preceding failed stream as the current reply", () => {
    const current = task();
    const failed = { ...answer, id: "preceding", finish: "error", content: [{ type: "text", text: "incomplete" }] };
    classifyRound(current, [user, { ...failed, finish: undefined }]);
    assert.equal(current.text, "incomplete");
    const next = { ...answer, finish: undefined, content: [], retry: { attempt: 4, error: { status: 503, category: "busy" } } };
    const retry = classifyRound(current, [user, failed, next]);
    assert.equal(retry.outcome, undefined);
    assert.match(retry.phase, /繁忙/);
    assert.equal(current.text, undefined);
    assert.equal(current.stats.discardedPartial, true);
    const final = classifyRound(current, [user, failed, answer, done]);
    assert.equal(final.outcome, "succeeded");
    assert.equal(current.text, "verified");
    assert.equal(current.stats.modelSteps, 2);
});

test("missing local model route distinguishes a runtime package from a subscription failure", async () => {
    for (const [message, expected] of [["Unsupported package for fixture/probe: private-example", /提供方.*package/],
        ["No route to private-example", /提供方.*模型/]]) {
        const current = task();
        const error = { type: "provider.no-route", message };
        const rows = await readRound(paged([{ ...done, outcome: "failed", error }, user], []), current, new AbortController().signal);
        const result = classifyRound(current, rows);
        assert.equal(result.problem.code, "OPENCODE_MODEL");
        assert.equal(result.problem.retryable, false);
        assert.match(result.problem.hint, expected);
        assert.doesNotMatch(JSON.stringify([rows, result]), /private-example/);
    }
});

test("prepay depletion is different from a subscription issue, even with a quota wrapper", async () => {
    const current = task();
    const error = { status: 402, type: "provider.quota", message: "Your prepayment credits are depleted. private-example" };
    const rows = await readRound(paged([{ ...done, outcome: "failed", error }, user], []), current, new AbortController().signal);
    const result = classifyRound(current, rows);
    assert.equal(result.problem.code, "OPENCODE_BILLING");
    assert.match(result.problem.message, /预付余额/);
    assert.doesNotMatch(JSON.stringify([rows, result]), /private-example/);
});

test("monthly allowance, unavailable features, login and transport errors are not all plan failures", async () => {
    for (const [status, type, message, code] of [
        ["402", "provider.quota", "You've reached your monthly allowance", "OPENCODE_LIMIT"],
        ["402", "provider.quota", "Your account must be verified before it can continue using the Gemini API.", "OPENCODE_VERIFICATION"],
        [403, "provider.permission", "Verify your account at https://aistudio.google.com/verify-account", "OPENCODE_VERIFICATION"],
        [403, "provider.permission", "Your account must be verified, private-example", "OPENCODE_PERMISSION"],
        [402, "provider.quota", "This model isn't included in your plan", "OPENCODE_MODEL"],
        [402, "provider.quota", "quota", "OPENCODE_LIMIT"],
        [429, "provider.quota", "", "OPENCODE_LIMIT"],
        [401, "provider.auth", "", "OPENCODE_LOGIN"],
        [403, "provider.forbidden", "", "OPENCODE_PERMISSION"],
        [403, "provider.go-access", "private-example", "OPENCODE_GO_ACCESS"],
        ["403", "provider.go-access", "access suspended", "OPENCODE_GO_ACCESS"],
        [503, "provider.network", "private-example", "OPENCODE_PROVIDER_UNAVAILABLE"],
        [undefined, "compaction.unavailable", "private-example", "OPENCODE_COMPACTION"],
        [undefined, "provider.network", "private-example", "OPENCODE_PROVIDER_UNAVAILABLE"],
    ]) {
        const current = task();
        const messages = [{ ...done, outcome: "failed", error: {} },
            { ...answer, finish: "error", content: [], error: { status, type, message } }, user];
        const result = classifyRound(current, await readRound(paged(messages, []), current, new AbortController().signal));
        assert.equal(result.problem.code, code);
        assert.equal(result.problem.retryable, false);
        assert.doesNotMatch(JSON.stringify(current), /private-example/);
    }
});

test("projection of overloaded providers and rate errors cannot classify arbitrary words as quota or login", async () => {
    for (const [status, type, expected] of [
        [429, "OAUTH_RATE_LIMIT", "quota"], [529, "provider.internal", "busy"],
        [undefined, "rate_limit_exceeded", "quota"], [undefined, "provider.rate-limit", "quota"],
        [undefined, "provider.generate", undefined], [undefined, "moderate", undefined],
        [undefined, "operate", undefined], [undefined, "provider.limited", undefined],
        [401, "authorization", "login"], [403, "provider.forbidden", "permission"],
    ]) {
        const rows = await readRound(paged([{ ...done, outcome: "failed", error: { status, type, message: "private-example" } }, user], []),
            task(), new AbortController().signal);
        assert.equal(rows[0].error?.category, expected, type);
        assert.doesNotMatch(JSON.stringify(rows), /private-example/u);
    }
});

test("policy denials distinguish named actions from operating system file errors", async () => {
    const fake = (name, error) => ({ type: "tool", name, state: { status: "error", error } });
    const denied = message => ({ type: "permission.rejected", message: "Permission denied: " + message });
    const returned = { ...answer, content: [
        fake("read", "Permission denied: config.json"), fake("edit", denied("config.json")),
        fake("mcp:fs/write", denied("mcp:fs/write")), fake("read", denied("read")),
        fake("write", denied("edit")), fake("read", { type: "permission.rejected", message: "change the target" }),
    ] };
    const rows = await readRound(paged([returned, user], []), task(), new AbortController().signal);
    assert.deepEqual(rows[0].content.map(part => part.policyBlocked), [false, false, true, true, true, false]);
});
