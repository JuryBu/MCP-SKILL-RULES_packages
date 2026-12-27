import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CorpusMessage } from "../src/conversation-corpus-types.ts";

const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "cr-"));
const home = path.join(root, "home");
const sessions = path.join(home, ".codex", "sessions");
const temp = path.join(root, "t");
await fs.mkdir(sessions, { recursive: true });
await fs.mkdir(temp);
Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: path.dirname(sessions), TEMP: temp, TMP: temp, TMPDIR: temp,
    MEMORY_STORE_DATA_ROOT: path.join(root, "data"), MEMORY_STORE_AUTO_RECORD: "0",
    MEMORY_STORE_ENABLE_DUPLICATE_RETIREMENT: "0", MEMORY_STORE_LIFECYCLE_ENABLED: "false",
});
const { registerConversation } = await import("../src/tools/conversation.ts");
const { exportProgressiveReadyRange } = await import("../src/conversation-progressive-export.ts");
const server = new McpServer({ name: "role-fixture", version: "1" });
const client = new Client({ name: "role-reader", version: "1" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const owner = randomUUID();
const parent = randomUUID();
const child = randomUUID();
const inheritedChild = randomUUID();
const legacyChild = randomUUID();
const source = { subagent: { thread_spawn: { parent_thread_id: parent, agent_nickname: "Reader", agent_role: "explorer" } } };
const message = (role: string, text: string, phase?: string) => ({ type: "response_item", payload: {
    type: "message", role, phase, content: [{ type: role === "user" ? "input_text" : "output_text", text }],
} });
const event = (type: string, data: object = {}) => ({ type: "event_msg", payload: { type, ...data } });
const write = async (id: string, label: string, metadata: Record<string, unknown>) => {
    const rows = [{ type: "session_meta", payload: { id, cwd: home, ...metadata } },
        event("task_started"), message("user", label + "_PROMPT_1"),
        { type: "response_item", payload: { type: "function_call", call_id: "one", name: "fixture_tool", arguments: "{}" } },
        { type: "response_item", payload: { type: "function_call_output", call_id: "one", output: "PRIVATE_TOOL_BODY" } },
        message("assistant", label + "_PROGRESS", "commentary"), message("assistant", label + "_FINAL_1", "final_answer"),
        event("task_complete", { last_agent_message: label + "_FINAL_1" }),
        event("task_started"), message("user", label + "_PROMPT_2"), message("assistant", label + "_FINAL_2", "final_answer"),
        event("task_complete", { last_agent_message: label + "_FINAL_2" })];
    const body = rows.map(row => JSON.stringify({ ...row, timestamp: "2026-01-01T00:00:00Z" })).join("\n") + "\n";
    await fs.writeFile(path.join(sessions, "rollout-2026-01-01T00-00-00-" + id + ".jsonl"), body);
    return { end_ordinal_exclusive: rows.length, end_byte_offset: Buffer.byteLength(body) };
};
const invoke = (params: Record<string, unknown>) => client.callTool({ name: "conversation_read_original",
    arguments: { conversationId: owner, dataChain: "codex", format: "json", ...params } });
const raw = async (params: Record<string, unknown>) => {
    const result = await invoke(params);
    const body = (result.content as { text?: string }[]).map(item => item.text).join("\n");
    assert.notEqual(result.isError, true, body);
    assert.notEqual(result.structuredContent?.ok, false, body);
    return body;
};
const call = async (params: Record<string, unknown>) => JSON.parse(await raw(params));
const active = new Set<string>();
const settlePreparation = async (target: string, messageRoles?: string[], full = false, depth = "normal") => {
    const initial = await call({ action: "read_fast", conversationIds: [target], messageRoles, lastRounds: 2,
        depth, prepareCache: full, waitSeconds: 0 });
    const taskId = initial.taskId;
    active.add(taskId);
    const limit = Date.now() + 30000;
    for (;;) {
        const state = await call({ action: "prepare_status", taskId });
        if (!state.cancellationPending && ["done", "error", "partial", "cancelled"].includes(state.status)) {
            active.delete(taskId);
            return { taskId, state };
        }
        assert.ok(Date.now() < limit, JSON.stringify(state));
        await sleep(70);
    }
};
const prepare = async (target: string, messageRoles?: string[], full = false, depth = "normal") => {
    const result = await settlePreparation(target, messageRoles, full, depth);
    assert.equal(result.state.status, "done", JSON.stringify(result.state));
    assert.equal(result.state.requestedRangeComplete, true);
    assert.equal(result.state.fullSourceComplete, full);
    return result;
};
const replies = ["CHILD_PROGRESS", "CHILD_FINAL_1", "CHILD_FINAL_2"];
const texts = (messages: CorpusMessage[]) => messages.map(item => item.text);
test.before(async () => {
    const parentEnd = await write(parent, "MAIN", { source: "cli" });
    await write(child, "CHILD", { source });
    await write(inheritedChild, "INHERITED_CHILD", { source, history_base: { thread_id: parent, ...parentEnd } });
    await write(legacyChild, "LEGACY_CHILD", { parent_thread_id: parent });
    registerConversation(server);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
});
test.after(async () => {
    for (const taskId of active) await invoke({ action: "prepare_cancel", taskId }).catch(() => undefined);
    await client.close();
    await server.close();
    assert.equal(await fs.realpath(root), root);
    assert.ok((await fs.readdir(root, { recursive: true, withFileTypes: true })).every(entry => !entry.isSymbolicLink()));
    await fs.rm(root, { recursive: true, maxRetries: 3 });
});

for (const mode of ["assistant", "default", "subagent", "both", "full-cache"]) {
    test("closed child answers, references and role boundaries: " + mode, async () => {
        const roles = mode === "default" ? undefined : mode === "both" ? ["assistant", "subagent"]
            : mode === "subagent" ? ["subagent"] : ["assistant"];
        const { taskId, state } = await prepare(child, roles, mode === "full-cache");
        const read = await call({ action: "read_ready", taskId, lastRounds: 2 });
        assert.equal(read.conversation.isChildThread, true);
        assert.equal(read.conversation.parentConversationId, parent);
        assert.ok(read.messages.every((item: CorpusMessage) => item.sourceThreadId === child && item.authorKind === "subagent"));
        assert.equal(new Set(read.rounds.map((row: { ref: string }) => row.ref)).size, 2);
        assert.deepEqual(texts(read.messages), roles?.length === 1 && roles[0] === "assistant" ? replies
            : ["CHILD_PROMPT_1", ...replies.slice(0, 2), "CHILD_PROMPT_2", replies[2]]);
        assert.deepEqual(texts((await call(state.next)).messages), texts(read.messages));
        const ref = read.rounds[1].ref;
        if (mode === "subagent") {
            assert.ok(read.messages.every((item: CorpusMessage) => item.role === "subagent"));
            assert.deepEqual(texts((await call({ action: "read_ready", taskId, rangeRef: ref })).messages),
                ["CHILD_PROMPT_2", "CHILD_FINAL_2"]);
            return;
        }
        const only = { taskId, messageRoles: ["assistant"] };
        const narrowed = await call({ action: "read_ready", ...only, lastRounds: 2 });
        assert.deepEqual(texts(narrowed.messages), replies);
        assert.ok(narrowed.messages.every((item: CorpusMessage) => item.role === "assistant" && item.authorKind === "subagent"));
        const markdown = await raw({ action: "read_ready", ...only, lastRounds: 2, format: "markdown" });
        assert.match(markdown, /子代理回复/u);
        assert.match(markdown, /CHILD_FINAL_1[\s\S]+CHILD_FINAL_2/u);
        assert.doesNotMatch(markdown, /PROMPT_|PRIVATE_TOOL_BODY|MAIN_FINAL/u);
        for (const action of ["locate_ready", "read_ready", "extract_ready"]) {
            const last = await call({ action, ...only, rangeRef: ref });
            assert.deepEqual(texts(last.messages), ["CHILD_FINAL_2"]);
        }
        const search = await call({ action: "search_ready", ...only, query: "CHILD_FINAL_2" });
        assert.ok(search.hits.some((hit: { ref: string }) => hit.ref === ref));
        assert.equal((await call({ action: "search_ready", ...only, query: "CHILD_PROMPT" })).hits.length, 0);
        const exported = await exportProgressiveReadyRange({ conversationId: owner, dataChain: "codex", progressiveTaskId: taskId,
            rangeRef: ref, messageRoles: ["assistant"], exportFormat: "markdown", outputDir: path.join(root, mode) });
        const markdownFile = await fs.readFile(exported.markdownPath!, "utf8");
        assert.deepEqual(JSON.parse(await fs.readFile(exported.manifestPath, "utf8")).messageRoles, ["assistant"]);
        assert.match(markdownFile, /子代理回复/u);
        assert.match(markdownFile, /CHILD_FINAL_2/u);
        assert.doesNotMatch(markdownFile, /CHILD_PROMPT|PRIVATE_TOOL_BODY|MAIN_FINAL/u);
    });
}

test("export of an all-role child range does not inherit tool access", async () => {
    const { taskId } = await prepare(child, undefined, false, "full");
    const original = await call({ action: "read_ready", taskId, lastRounds: 2, messageRoles: ["tool"] });
    assert.match(JSON.stringify(original.messages), /PRIVATE_TOOL_BODY/u);
    for (const depth of ["normal", "full"] as const) {
        const exported = await exportProgressiveReadyRange({ conversationId: owner, dataChain: "codex", progressiveTaskId: taskId,
            rangeRef: original.rounds[0].ref, exportFormat: "markdown", depth, outputDir: path.join(root, "omit-" + depth) });
        const markdown = await fs.readFile(exported.markdownPath!, "utf8");
        assert.match(markdown, /CHILD_FINAL_1/u);
        assert.doesNotMatch(markdown, /PRIVATE_TOOL_BODY|fixture_tool/u);
        assert.deepEqual(JSON.parse(await fs.readFile(exported.manifestPath, "utf8")).messageRoles, ["subagent"]);
    }
});

test("both direct fast read routes return answers without the assignment or tool result", async () => {
    for (const range of [{ startRound: 1, endRound: 2 }, { lastRounds: 2, progressive: false }]) {
        const read = await call({ action: "read_fast", conversationIds: [child], messageRoles: ["assistant"],
            prepareCache: false, depth: "normal", ...range });
        assert.deepEqual(texts(read.messages), replies);
        assert.ok(read.messages.every((item: CorpusMessage) => item.authorKind === "subagent" && item.sourceThreadId === child));
        assert.doesNotMatch(JSON.stringify(read), /CHILD_PROMPT|PRIVATE_TOOL_BODY|MAIN_FINAL/u);
    }
});

test("non-progressive export of a verified child writes only replies and excludes inherited history", async () => {
    const { conversationExportSourceMetadata, exportConversation } = await import("../src/conversation-exporter.ts");
    const { loadConversationData } = await import("../src/conversation-bridge.ts");
    const loaded = await loadConversationData("codex", child, { source: "local", link: "reference", includeRounds: true });
    assert.ok(loaded?.codexData?.historySource?.segments.length);
    const codexData = loaded.codexData;
    const sourceMetadata = conversationExportSourceMetadata(loaded);
    assert.equal(sourceMetadata.codexChildThreadId, child);
    const mixed = { ...loaded.codexData.historySource, segments: loaded.codexData.historySource.segments.map(segment => ({ ...segment, threadId: parent })) };
    assert.equal(conversationExportSourceMetadata({ ...loaded, codexData: { ...codexData, historySource: mixed } }).codexChildThreadId, undefined);
    for (const scope of ["rounds", "full"] as const) {
        const exported = await exportConversation({ ...loaded, sourceMetadata, scope, format: "markdown", messageRoles: ["assistant"],
            depth: "full", outputDir: path.join(root, "ordinary-" + scope) });
        const markdown = await fs.readFile(exported.markdownPath!, "utf8");
        for (const response of replies) assert.ok(markdown.includes(response), response);
        assert.doesNotMatch(markdown, /CHILD_PROMPT|PRIVATE_TOOL_BODY|MAIN_FINAL/u);
    }
});

test("the registered export tool keeps real rollout-only child identity for ranges, full and search", async () => {
    for (const [scope, role] of [["rounds", "assistant"], ["rounds", "user"], ["full", "assistant"], ["search", "assistant"]] as const) {
        const outputDir = path.join(root, "actual-" + scope + "-" + role);
        const receipt = await raw({ action: "export", conversationIds: [child], source: "local", background: false,
            exportFormat: "markdown", exportScope: scope, messageRoles: [role], outputDir, overwrite: true,
            ...(scope === "rounds" ? { startRound: 1, endRound: 2 } : {}),
            ...(scope === "search" ? { query: "CHILD_FINAL_2", mode: "exact", contextRounds: 0 } : {}) });
        assert.match(receipt, /Conversation exported/u);
        const saved = JSON.parse(await fs.readFile(path.join(outputDir, "manifest.json"), "utf8"));
        assert.equal(saved.source.isSubagent, true);
        assert.equal(saved.source.codexChildThreadId, child);
        const markdown = await fs.readFile(path.join(outputDir, "conversation.md"), "utf8");
        const body = markdown.split("## Conversation\n").at(-1) ?? "";
        assert.doesNotMatch(markdown, /CHILD_PROMPT|PRIVATE_TOOL_BODY|MAIN_FINAL/u);
        if (scope === "search") {
            assert.deepEqual([saved.startRound, saved.endRound, saved.roundsExported], [2, 2, 1]);
            assert.match(body, /CHILD_FINAL_2/u);
            assert.doesNotMatch(body, /CHILD_FINAL_1/u);
        } else if (role === "assistant") assert.match(body, /CHILD_FINAL_2/u);
        else assert.doesNotMatch(body, /CHILD_FINAL|CHILD_PROGRESS/u);
    }
});

test("reading the parent as assistant does not include the child", async () => {
    const { taskId } = await prepare(parent, ["assistant"]);
    const read = await call({ action: "read_ready", taskId });
    assert.deepEqual(texts(read.messages), ["MAIN_PROGRESS", "MAIN_FINAL_1", "MAIN_FINAL_2"]);
    assert.ok(read.messages.every((item: CorpusMessage) => item.authorKind === "assistant" && item.sourceThreadId === parent));
});

test("full preparation of an explicit child does not attribute cross-thread history_base to it", async () => {
    const expectedReplies = ["INHERITED_CHILD_PROGRESS", "INHERITED_CHILD_FINAL_1", "INHERITED_CHILD_FINAL_2"];
    const direct = await call({ action: "read_fast", conversationIds: [inheritedChild], startRound: 1, endRound: 4,
        messageRoles: ["assistant"], depth: "normal", prepareCache: false });
    assert.deepEqual(texts(direct.messages), expectedReplies);
    assert.ok(direct.messages.every((item: CorpusMessage) => item.sourceThreadId === inheritedChild && item.authorKind === "subagent"));

    const { taskId, state } = await settlePreparation(inheritedChild, ["assistant"], true);
    if (state.status !== "done") {
        assert.ok(["error", "partial"].includes(state.status), JSON.stringify(state));
        assert.equal(state.fullSourceComplete, false);
        const detail = String(state.preparationError ?? state.error ?? "");
        if (detail !== "Codex window source conversation mismatch") {
            assert.match(detail, /\bhistory_base\b/iu);
            assert.match(detail, /cross[- ]thread|another thread|different thread|跨线程|另一个线程/iu);
        }
        if (!state.rangeAvailable) return;
    } else {
        assert.equal(state.requestedRangeComplete, true);
        assert.equal(state.fullSourceComplete, true);
        assert.ok(state.fullCacheGeneration);
    }

    const read = await call({ action: "read_ready", taskId, lastRounds: 4 });
    const messages: CorpusMessage[] = read.messages;
    const own = messages.filter(item => item.sourceThreadId === inheritedChild);
    if (state.status === "done") assert.deepEqual(texts(own), expectedReplies);
    assert.ok(own.every(item => item.authorKind === "subagent" && expectedReplies.includes(item.text)));
    for (const item of messages.filter(item => item.text.startsWith("MAIN_"))) {
        assert.equal(item.sourceThreadId, parent);
        assert.equal(item.authorKind, "assistant");
    }
});

for (const full of [false, true]) {
    test("legacy parent_thread_id only preserves default task and replies without exposing them as user: " + (full ? "full" : "range"), async () => {
        const defaults = await prepare(legacyChild, undefined, full);
        const read = await call({ action: "read_ready", taskId: defaults.taskId, lastRounds: 2 });
        assert.deepEqual(texts(read.messages), [
            "LEGACY_CHILD_PROMPT_1", "LEGACY_CHILD_PROGRESS", "LEGACY_CHILD_FINAL_1", "LEGACY_CHILD_PROMPT_2", "LEGACY_CHILD_FINAL_2",
        ]);
        assert.ok(read.messages.every((item: CorpusMessage) => item.sourceThreadId === legacyChild && item.authorKind === "subagent"));

        const users = await prepare(legacyChild, ["user"], full);
        const filtered = await call({ action: "read_ready", taskId: users.taskId, lastRounds: 2 });
        assert.deepEqual(texts(filtered.messages), []);
        assert.doesNotMatch(JSON.stringify(filtered), /LEGACY_CHILD_PROMPT/u);
    });
}
