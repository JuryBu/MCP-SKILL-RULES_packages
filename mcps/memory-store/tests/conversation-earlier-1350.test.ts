import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { caller, thread, rollout, turn, agentHeader, quote, serialize } from "./read-1350-fixtures.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "conversation-earlier-"));
const home = path.join(root, "home");
const cli = path.join(home, ".gemini", "antigravity-cli");
const gui = path.join(home, ".gemini", "antigravity");
const temp = path.join(root, "temp");
await fs.mkdir(temp);
await fs.mkdir(gui, { recursive: true });
Object.assign(process.env, {
    USERPROFILE: home, HOME: home, CODEX_HOME: path.join(home, ".codex"), TEMP: temp, TMP: temp, TMPDIR: temp,
    MEMORY_STORE_DATA_ROOT: path.join(root, "data"), MEMORY_STORE_AUTO_RECORD: "0",
    MEMORY_STORE_LIFECYCLE_ENABLED: "false", MEMORY_STORE_ENABLE_DUPLICATE_RETIREMENT: "0",
    MEMORY_STORE_ANTIGRAVITY_ROOT: gui, MEMORY_STORE_ANTIGRAVITY_CLI_ROOT: cli,
});
const [{ McpServer }, { Client }, { InMemoryTransport }, { registerConversation }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/mcp.js"), import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/inMemory.js"), import("../src/tools/conversation.js"),
]);
const server = new McpServer({ name: "synthetic-page-server", version: "1.0.0" });
registerConversation(server);
const client = new Client({ name: "synthetic-page-reader", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
await client.connect(clientTransport);
const running = new Map<string, string>();
type Args = Record<string, unknown>;
const send = async (args: Args) => {
    const result = await client.callTool({ name: "conversation_read_original",
        arguments: { conversationId: caller, format: "json", ...args } }, undefined, { timeout: 45000 });
    const text = (result.content as Array<{ text?: string }>).map(block => block.text ?? "").join("\n");
    assert.equal(Boolean(result.isError), false, text.slice(0, 300));
    return text;
};
async function call(args: Args) {
    const body = await send(args);
    assert.equal(body.includes("earlierAnchor"), false, "private page proof escaped");
    assert.equal(body.includes("earlierInput"), false, "private resume payload escaped");
    let result = JSON.parse(body);
    if (result.delivery === "paged") {
        const parts: string[] = [];
        let offset = 0;
        const original = result;
        while (result.delivery === "paged") {
            assert.equal(result.taskId, original.taskId);
            assert.equal(result.sha256, original.sha256);
            assert.equal(result.startByte, offset);
            assert.ok(result.endByte > offset);
            offset = result.endByte;
            parts.push(result.text);
            if (!result.next) break;
            assert.equal(result.next.action, "read_result");
            result = JSON.parse(await send(result.next));
        }
        const combined = parts.join("");
        assert.equal(Buffer.byteLength(combined), original.bytes);
        assert.equal(combined.includes("earlierAnchor") || combined.includes("earlierInput"), false);
        result = JSON.parse(combined);
    }
    if (typeof result.taskId === "string" && result.taskId.startsWith("progressive-")) {
        if (["running", "suspended"].includes(result.status)) running.set(result.taskId, String(args.dataChain));
        if (["done", "cancelled", "error", "partial"].includes(result.status)) running.delete(result.taskId);
    }
    return result;
}
test.after(async () => {
    for (const [taskId, dataChain] of running) await send({ action: "prepare_cancel", taskId, dataChain }).catch(() => undefined);
    await client.close();
    await server.close();
    await (await import("../src/conversation-progressive-worker-client.js")).retireIdleProgressiveWorkers();
    await fs.rm(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 });
});

async function ready(args: Args, expectError = false) {
    let result = await call({ ...args, waitSeconds: 0 });
    const taskId = result.taskId;
    assert.match(taskId, /^progressive-/u);
    for (let count = 0; count < 15 && ["running", "suspended"].includes(result.status); count++) {
        result = await call({ action: "prepare_status", taskId, dataChain: args.dataChain, waitSeconds: 2, afterProgressRevision: result.revision });
    }
    assert.equal(result.status, expectError ? "error" : "done", JSON.stringify(result).slice(0, 1300));
    return result;
}

test("relative hits outside log windows use their local numbering throughout the response", async () => {
    const { formatCorpusReadableResult } = await import("../src/conversation-readable-output.js");
    const rendered = formatCorpusReadableResult({
        match: { conversation: { id: "relative-test" }, rounds: [2], snippets: [{ round: 2, text: "synthetic", role: "user" }] },
        hits: [{ kind: "relative", round: 2 }],
    }, { action: "search_ready", conversationId: caller, dataChain: "codex" });
    assert.match(rendered!, /相对轮次：2/u);
    assert.match(rendered!, /### 相对轮次 2/u);
    assert.match(rendered!, /### 命中相对轮次 2/u);
});

test("unpublished head changes offer a same-task retry only for an unfixed recent request", async () => {
    const { pageRecovery } = await import("../src/conversation-earlier.js");
    const taskId = "progressive-92c5eb18-1111-4444-8888-999900000000";
    const request = { ownerId: caller, conversationId: thread, dataChain: "codex" as const,
        initialRounds: 3, direction: "latest" as const, buildFull: false };
    const error = "Codex history changed while reading its session header";
    const result = pageRecovery(request, taskId, error);
    assert.deepEqual(result.afterWrite, { action: "prepare_resume", taskId, conversationId: caller, dataChain: "codex" });
    assert.equal(result.newestPage, undefined);
    assert.deepEqual(pageRecovery({ ...request, direction: "oldest" }, taskId, error), {});
    assert.deepEqual(pageRecovery({ ...request, fullFetchCache: true }, taskId, error), {});
    assert.deepEqual(pageRecovery({ ...request, forceRawCacheRebuild: true }, taskId, error), {});
    assert.deepEqual(pageRecovery({ ...request, before: { taskId, revision: "f".repeat(64) } }, taskId, error), {});
    assert.deepEqual(pageRecovery(request, taskId, "AbortError"), {});
    const changed = pageRecovery({ ...request, dataChain: "antigravity", before: { taskId, revision: "f".repeat(64) } },
        taskId, "ANTIGRAVITY_WINDOW_CHANGED: concurrent append");
    assert.equal(changed.newestPage?.action, "read_fast");
    assert.equal(changed.afterWrite, undefined);
    assert.deepEqual(pageRecovery(request, taskId, "ANTIGRAVITY_WINDOW_CHANGED"), {});
    assert.deepEqual(pageRecovery({ ...request, dataChain: "antigravity" }, taskId, "ANTIGRAVITY_WINDOW_CONFLICT"), {});
    assert.equal(pageRecovery({ ...request, dataChain: "antigravity" }, taskId, "ANTIGRAVITY_WINDOW_CHANGED").afterWrite?.taskId, taskId);
});

test("full recent projections never store physical log paths in semantic source records", async () => {
    const id = "log-path";
    const target = "antigravity-cli:" + id;
    const logs = path.join(cli, "brain", id, ".system_generated", "logs");
    await fs.mkdir(logs, { recursive: true });
    const events = Array.from({ length: 18 }, (_, index) => [
        { step_index: index * 3, type: "USER_INPUT", content: "keep sourcePath in the message-" + index },
        { step_index: index * 3 + 1, type: "GENERIC", content: "z".repeat(64000) },
        { step_index: index * 3 + 2, type: "PLANNER_RESPONSE", content: "reply-" + index, status: "DONE" },
    ]).flat().map(item => JSON.stringify(item) + "\n");
    await fs.writeFile(path.join(logs, "transcript_full.jsonl"), events.join(""));
    const args = { action: "read_fast", depth: "full", dataChain: "antigravity", conversationIds: [target],
        prepareCache: false, lastRounds: 2, messageRoles: ["user", "assistant", "subagent", "tool"] };
    const page = await ready(args);
    assert.ok(page.logWindow);
    const { openProgressiveTaskCache } = await import("../src/conversation-progressive-task.js");
    const { cache } = await openProgressiveTaskCache({ ownerId: caller, taskId: page.taskId });
    const stored = await cache.read();
    const markers = stored.rows.flatMap(row => row.round.semanticEvents ?? []).filter(item => item.kind === "source_record");
    assert.ok(markers.length > 0);
    assert.equal(JSON.stringify(stored).includes("transcript_full.jsonl"), false);
    for (const marker of markers) {
        const meta = JSON.parse(marker.text!);
        assert.equal(meta.sourcePath, undefined);
        assert.ok(Number.isSafeInteger(meta.step_index));
        assert.equal(meta.line, 0);
    }
    const direct = await call({ ...args, progressive: false });
    const read = await call(page.next);
    for (const result of [direct, read]) {
        assert.equal(JSON.stringify(result).includes("transcript_full.jsonl"), false);
        assert.ok(Array.isArray(result.messages), JSON.stringify(Object.keys(result)));
        assert.ok(result.messages.some((message: { text: string }) => message.text === "keep sourcePath in the message-17"));
    }
});

test("registered search on a real bounded log: empty page, earlier, hit, expand and reread original ref", async () => {
    const id = "page-test";
    const target = "antigravity-cli:" + id;
    const logs = path.join(cli, "brain", id, ".system_generated", "logs");
    await fs.mkdir(logs, { recursive: true });
    const file = path.join(logs, "transcript_full.jsonl");
    const padding = "x".repeat(64000);
    const events = Array.from({ length: 26 }, (_, index) => [
        { step_index: index * 3, type: "USER_INPUT", content: index === 5 ? "exact-NEEDLE" : "question-" + index },
        { step_index: index * 3 + 1, type: "GENERIC", content: padding },
        { step_index: index * 3 + 2, type: "PLANNER_RESPONSE", content: "response-" + index, status: "DONE" },
    ]).flat().map(item => JSON.stringify(item) + "\n");
    await fs.writeFile(file, events.join(""));
    const seed = { action: "read_fast", dataChain: "antigravity", conversationIds: [target],
        query: "exact-NEEDLE", caseSensitive: true, messageRoles: ["user"], lastRounds: 12, prepareCache: false };
    const latest = await ready(seed);
    assert.equal(latest.logWindow.startStep, 42);
    assert.equal(latest.searchNext.query, seed.query);
    const firstRead = await call(latest.next);
    const firstRef = firstRead.rounds[0].ref;
    assert.match(firstRef, /^(?:pcache:v1|p2):/u);
    const miss = await call(latest.searchNext);
    assert.equal(miss.totalHits, 0);
    assert.equal(miss.fullSourceComplete, false);
    assert.match(miss.searchScopeNote, /不能/u);
    assert.equal(miss.earlier.beforeTaskId, latest.taskId);
    assert.equal(miss.earlier.query, seed.query);
    assert.deepEqual(miss.earlier.messageRoles, ["user"]);
    const markdown = await send({ ...latest.searchNext, format: "markdown" });
    assert.match(markdown, /不能.*整段/u);
    assert.match(markdown, /"beforeTaskId"/);
    const middle = await ready(miss.earlier);
    assert.deepEqual([middle.logWindow.startStep, middle.logWindow.endStep], [6, 41]);
    const found = await call(middle.searchNext);
    assert.equal(found.totalHits, 1);
    const hit = await call(found.hits[0].next);
    assert.deepEqual(hit.messages.map((message: { text: string }) => message.text), ["exact-NEEDLE"]);
    const oldest = await ready(found.earlier);
    assert.deepEqual([oldest.logWindow.startStep, oldest.logWindow.endStep], [0, 5]);
    assert.equal(oldest.earlier, undefined);
    const atStart = await send({ ...oldest.searchNext, format: "markdown" });
    assert.match(atStart, /已到这份日志的开头/u);
    const hitText = await send({ ...middle.searchNext, format: "markdown" });
    assert.match(hitText, /命中相对轮次/u);
    assert.equal(JSON.stringify([latest, miss, found, hit]).includes("transcript_full.jsonl"), false);
    assert.equal(oldest.requestedRangeComplete, true);
    assert.equal((await call(oldest.next)).requestedRangeComplete, true);
    const fixed = await call({ action: "read_ready", taskId: latest.taskId, dataChain: "antigravity", rangeRef: firstRef });
    assert.equal(fixed.messages[0].text, "question-14");
    assert.equal(fixed.earlier, undefined);
    assert.match(await send({ ...miss.earlier, beforeTaskId: "../" + latest.taskId }), /EARLIER_PAGE_OPTIONS/u);
    for (const mismatch of [{ conversationId: "another-caller" }, { conversationIds: ["wrong"] }, { messageRoles: ["assistant"] },
        { cacheGeneration: "invalid" }, { continuationCursor: "incompatible" },
        { sourceRevision: "0".repeat(64) }, { startRound: 1 }, { prepareCache: true }, { dataChain: "codex" }]) {
        assert.match(await send({ ...miss.earlier, ...mismatch }), /EARLIER_PAGE_/u);
    }
    await fs.writeFile(file, events.join("").replace("question-1", "question-X") + "\n");
    const changed = await ready(miss.earlier, true);
    assert.match(changed.error, /ANTIGRAVITY_ANCHOR_INVALID/u);
    assert.equal(changed.rangeAvailable, false);
    assert.equal(changed.newestPage.beforeTaskId, undefined);
    assert.equal(changed.newestPage.action, "read_fast");
    assert.equal(changed.newestPage.query, seed.query);
    assert.equal(changed.afterWrite, undefined);
    assert.equal((await call(found.hits[0].next)).messages[0].text, "exact-NEEDLE");
});

test("a full zero-hit page from a nonzero first step does not claim the beginning was reached", async () => {
    const id = "missing-start";
    const logs = path.join(cli, "brain", id, ".system_generated", "logs");
    await fs.mkdir(logs, { recursive: true });
    const events = Array.from({ length: 12 }, (_, index) => [
        { step_index: 301 + index * 3, type: "USER_INPUT", content: "question-" + index },
        { step_index: 302 + index * 3, type: "GENERIC", content: "x".repeat(106000) },
        { step_index: 303 + index * 3, type: "PLANNER_RESPONSE", content: "response-" + index, status: "DONE" },
    ]).flat().map(item => JSON.stringify(item) + "\n");
    await fs.writeFile(path.join(logs, "transcript_full.jsonl"), events.join(""));
    const subject = await ready({ action: "read_fast", dataChain: "antigravity", conversationIds: ["antigravity-cli:" + id],
        query: "not-present", messageRoles: ["user"], lastRounds: 12, prepareCache: false });
    assert.equal(subject.logWindow.earlierUnavailableReason, "missing_prefix");
    const plain = await call({ action: "read_fast", dataChain: "antigravity", conversationIds: ["antigravity-cli:" + id],
        lastRounds: 12, progressive: false, prepareCache: false });
    assert.match(plain.pageBoundaryNote, /301.*没有覆盖/u);
    assert.equal(subject.earlier, undefined);
    const empty = await call(subject.searchNext);
    assert.equal(empty.totalHits, 0);
    assert.equal(empty.earlier, undefined);
    const markdown = await send({ ...subject.searchNext, format: "markdown" });
    assert.match(markdown, /301.*没有覆盖/u);
    assert.doesNotMatch(markdown, /已到这份日志的开头|transcript_full\.jsonl/u);
});

test("registered Codex personal reads keep previous generation stable and preserve caller and role checks", async () => {
    const events = [...turn("oldest", "first"), ...turn("before", "second"),
        ...turn(agentHeader + "\n\nbackground\n\n消息 ID：test", "notice", true), ...turn(quote, "third", false, true), ...turn("latest", "fourth")];
    const { file } = await rollout(path.join(home, ".codex", "sessions"), events);
    const seed = { action: "read_fast", dataChain: "codex", conversationIds: [thread], lastRounds: 2,
        interactionView: "personal", prepareCache: false, messageRoles: ["user"] };
    const result = await ready(seed);
    assert.equal(result.interactionCoverage.matched, 2);
    const read = await call(result.next);
    assert.deepEqual(read.messages.map((message: { text: string }) => message.text), [quote, "latest"]);
    assert.equal(read.earlier.beforeTaskId, result.taskId);
    assert.equal(read.earlier.interactionView, "personal");
    assert.equal(read.earlier.format, "json");
    assert.match(await send({ ...read.earlier, interactionView: "all" }), /EARLIER_PAGE_OPTIONS/u);
    const complete = await ready({ ...seed, action: "prepare", prepareCache: true });
    assert.equal(complete.phase, "complete");
    assert.ok(complete.fullCacheGeneration);
    assert.equal(complete.earlier?.beforeTaskId, complete.taskId);
    const current = await call(complete.next);
    assert.equal(current.earlier?.beforeTaskId, complete.taskId);
    const earlierWithFullCache = await ready(current.earlier);
    const priorPage = await call(earlierWithFullCache.next);
    assert.deepEqual(priorPage.messages.map((message: { text: string }) => message.text), ["oldest", "before"]);
    await fs.appendFile(file, serialize(turn("new", "five"), events.length + 1));
    const prior = await ready(read.earlier);
    const earlier = await call(prior.next);
    assert.deepEqual(earlier.messages.map((message: { text: string }) => message.text), ["oldest", "before"]);
    assert.equal(earlier.interactionCoverage.earlierPage, true);
    assert.equal(earlier.earlier, undefined);
    const expand = await call({ ...prior.next, lastRounds: 3 });
    assert.equal(expand.next.beforeTaskId, result.taskId);
    assert.equal(expand.next.sourceRevision, read.earlier.sourceRevision);
    const expanded = await call((await ready(expand.next)).next);
    assert.deepEqual(expanded.messages.map((message: { text: string }) => message.text), ["oldest", "before"]);
    assert.equal((await call({ action: "read_ready", dataChain: "codex", taskId: result.taskId, rangeRef: read.rounds[1].ref })).messages[0].text, "latest");
    assert.equal((await call((await ready(seed)).next)).messages.at(-1).text, "new");
});
