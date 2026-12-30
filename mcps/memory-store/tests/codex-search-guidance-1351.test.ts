import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { corpusSearchContinuation, type CorpusSearchContinuationState } from "../src/conversation-corpus-search-next.ts";
import type { CorpusToolImplementation } from "../src/tools/conversation-corpus-tool.ts";

const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "search-"));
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
const { createCodexCorpusProvider } = await import("../src/conversation-corpus-reader-codex.ts");
const { createMultiCorpusProvider } = await import("../src/conversation-corpus-reader-multi.ts");
const { getCorpusSearchStatus, startCorpusSearch, cancelCorpusSearch, resumeCorpusSearch } = await import("../src/conversation-corpus-task.js");
const { runCorpusAction } = await import("../src/tools/conversation-corpus-tool.js");
const server = new McpServer({ name: "corpus-check", version: "1" });
const caller = randomUUID();
const targetId = randomUUID();
const rollout = path.join(sessions, "rollout-2026-01-01T00-00-00-" + targetId + ".jsonl");
const encode = (event: object) => JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", ...event }) + "\n";
const turn = (label: string) => encode({ type: "event_msg", payload: { type: "user_message", message: label } })
    + encode({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: label + "-answer" }] } });
await fs.writeFile(rollout, encode({ type: "session_meta", payload: { id: targetId, source: "cli", cwd: home } })
    + turn("unrelated") + turn("Needle confirmed") + turn("Needle excluded"));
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
const call = async (params: Args) => JSON.parse(await send(params));
test.after(async () => {
    for (const [taskId, dataChain] of running) await send({ action: "prepare_cancel", taskId, dataChain }).catch(() => undefined);
    await client.close();
    await server.close();
    await (await import("../src/conversation-progressive-worker-client.js")).retireIdleProgressiveWorkers();
    await fs.rm(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 });
});

const search = {
    action: "search_all", conversationId: caller, dataChain: "codex", conversationIds: [targetId],
    query: "Needle", allTerms: ["confirmed"], anyTerms: ["confirmed", "match"], excludeTerms: ["excluded"],
    searchExpression: { not: { term: "never" } }, maxHits: 8, messageRoles: ["user", "model"],
    intersectionScope: "message" as const, searchSort: "messages" as const, caseSensitive: true,
};
const codex = createCodexCorpusProvider({ codexHome: path.dirname(sessions), listThreads: async () => [] });
function createApi(mutate: () => void): CorpusToolImplementation {
    const provider = createMultiCorpusProvider({ providers: { codex: {
        ...codex,
        read: (conversation, control) => codex.read(conversation, { ...control, onProgress: progress => {
            control.onProgress?.(progress);
            if (progress.phase === "role-proof-headers") mutate();
        } }),
    } } });
    return {
        provider, start: startCorpusSearch, status: getCorpusSearchStatus, cancel: cancelCorpusSearch, resume: resumeCorpusSearch,
        readFast: (conversation, request, control) => provider.readFast(conversation, request, { ...control, messageRoles: request.messageRoles }),
        readRounds: (conversation, request, control) => provider.readRounds(conversation, request, { ...control, messageRoles: request.messageRoles }),
        prepareCache: async () => assert.fail("no full cache preparation"),
    };
}

async function settle(taskId: string) {
    const query = { action: "search_all_status", dataChain: "codex", taskId, waitSeconds: 2 };
    const deadline = Date.now() + 24000;
    let revision: number | undefined;
    while (Date.now() < deadline) {
        const result = await call({ ...query, afterRevision: revision });
        if (result.status !== "running") return result;
        revision = result.revision;
    }
    assert.fail("Search did not settle by the deadline; last revision: " + revision);
}

test("a stopped search can either use the original filters nearby or resume the same task", async () => {
    const start = await runCorpusAction(search, createApi(() => utimesSync(rollout, 1000, 1000))) as { taskId: string };
    const stopped = await settle(start.taskId);
    assert.equal(stopped.status, "partial");
    assert.equal(stopped.coverage.scannedMessages, 0);
    assert.equal(stopped.nextKind, "recent");
    const { maxHits, ...recentFilters } = search;
    assert.equal(stopped.request.maxHits, maxHits);
    assert.deepEqual(stopped.next, { ...recentFilters, action: "read_fast", lastRounds: 12,
        prepareCache: false, messageRoles: ["user", "assistant"], format: "json" });
    assert.equal(stopped.afterWrite.action, "search_all_resume");
    assert.equal(stopped.afterWrite.taskId, start.taskId);
    const markdown = await send({ action: "search_all_status", dataChain: "codex", taskId: start.taskId, format: "markdown" });
    assert.match(markdown, /尚未扫描正文.*不代表没有命中/u);
    assert.doesNotMatch(markdown, /已找到0个对话/u);
    assert.match(markdown, /写入稳定后再续查原任务/u);
    assert.match(markdown, /只查最近 12 轮/u);
    const changedQuery = await call({ action: "search_all_status", taskId: start.taskId, query: "wrong", conversationIds: ["other"] });
    assert.deepEqual(changedQuery.next, stopped.next);

    let local = await call({ ...stopped.next, waitSeconds: 0 });
    running.set(local.taskId, "codex");
    for (let attempt = 0; attempt < 15 && !local.rangeAvailable; attempt++) {
        local = await call({ action: "prepare_status", dataChain: "codex", taskId: local.taskId, waitSeconds: 2,
            afterProgressRevision: local.revision });
        if (local.status === "error") assert.fail(JSON.stringify(local).slice(0, 1000));
    }
    assert.equal(local.searchNext.action, "search_ready");
    assert.equal(local.searchNext.query, search.query);
    assert.equal(local.searchNext.intersectionScope, search.intersectionScope);
    assert.deepEqual(local.searchNext.messageRoles, ["user", "assistant"]);
    assert.deepEqual(local.searchNext.searchExpression, search.searchExpression);
    const hits = await call(local.searchNext);
    assert.ok(hits.totalHits > 0);
    assert.ok(hits.hits.every((hit: { round: number }) => hit.round === 2));
    const selected = await call(hits.hits[0].next);
    assert.ok(selected.messages.some((message: { text: string }) => message.text === "Needle confirmed"));
    running.delete(local.taskId);

    const resumed = await call(stopped.afterWrite);
    assert.equal(resumed.taskId, start.taskId);
    const final = await settle(start.taskId);
    assert.equal(final.status, "completed", JSON.stringify(final.coverage).slice(0, 700));
    assert.equal(final.totalMatches, 1);
    assert.equal(final.next, undefined);
    assert.equal(final.afterWrite, undefined);
    assert.deepEqual(final.results[0].rounds, [2]);
    assert.equal(final.results[0].matchedMessages, 2);
    const match = final.results[0];
    const expanded = await call({ action: "read_hit", dataChain: "codex", conversationIds: [targetId],
        startRound: 2, endRound: 2, sourceRevision: match.sourceRevision, messageRoles: ["user", "assistant"] });
    assert.deepEqual(expanded.messages.map((message: { text: string }) => message.text), ["Needle confirmed", "Needle confirmed-answer"]);
});

test("growth during the role check reaches a committed, expandable result without a second search", async () => {
    appendFileSync(rollout, turn("before"));
    const api = createApi(() => appendFileSync(rollout, turn("Needle confirmed after")));
    const start = await runCorpusAction(search, api) as { taskId: string };
    const status = await settle(start.taskId);
    assert.equal(status.status, "completed", JSON.stringify(status.coverage).slice(0, 700));
    assert.equal(status.results[0].matchedMessages, 4);
    assert.deepEqual(status.results[0].rounds, [2, 5]);
    const hit = status.results[0].snippets.find((snippet: { round: number }) => snippet.round === 5);
    assert.ok(hit);
    const read = await runCorpusAction({ action: "read_hit", dataChain: "codex", conversationId: caller, conversationIds: [targetId],
        startRound: 5, endRound: 5, sourceRevision: status.results[0].sourceRevision }, api);
    assert.match(JSON.stringify(read), /Needle confirmed after-answer/u);
});

test("old role diagnostics offer recent search without overriding useful continuation or other hosts", () => {
    const roleError = { source: "codex" as const, codexMainHeaderVerified: true as const, conversationId: targetId, message: "Codex role-proof source changed after discovery" };
    const request = { dataChains: ["codex"], conversationIds: [targetId], query: "unchanged" };
    const coverage = { candidateConversations: 1, errors: [roleError], scannedMessages: 0 };
    const base: CorpusSearchContinuationState = { request, coverage, status: "partial", revision: 3, ownerId: caller, taskId: "fixture" };
    for (const message of [roleError.message, "Codex role-proof source chain changed while proving roles",
        "Codex role-proof source changed while reading metadata", "Codex role-proof source changed before completion"]) {
        const result = corpusSearchContinuation({ ...base, coverage: { ...coverage, errors: [{ ...roleError, message }] } });
        assert.equal(result.next?.action, "read_fast");
        assert.equal(result.afterWrite?.taskId, base.taskId);
    }
    const old = corpusSearchContinuation({ ...base, coverage: { ...coverage, errors: [{ ...roleError, codexMainHeaderVerified: undefined }] } });
    assert.equal(old.next, undefined);
    assert.equal(old.afterWrite?.action, "search_all_resume");
    const other = randomUUID();
    const multi = { ...base, request: { ...request, conversationIds: [targetId, other] },
        coverage: { ...coverage, candidateConversations: 2, pendingConversations: 1 } };
    const finishedOthers = corpusSearchContinuation({ ...multi, coverage: { ...multi.coverage,
        pendingConversations: 0, committedConversations: 1, scannedMessages: 50 } });
    assert.equal(finishedOthers.next, undefined);
    assert.equal(finishedOthers.afterWrite?.action, "search_all_resume");
    assert.match(finishedOthers.warnings![0]!, /已完成 1 个.*另有 1 个/u);
    assert.doesNotMatch(finishedOthers.warnings![0]!, /0 条/u);
    for (const state of [
        multi,
        { ...base, error: "pending host discovery" },
        { ...base, request: { ...request, dataChains: ["codex", "antigravity"] },
            coverage: { ...coverage, sourceStatuses: [{ source: "antigravity" as const, status: "error" as const, warnings: [], candidateCount: 0 }] } },
        { ...base, status: "cancelled" },
        { ...base, coverage: { ...coverage, errors: [] } },
        { ...base, request: { ...request, purpose: "prepare" as const } },
        { ...base, coverage: { ...coverage, errors: [{ ...roleError, source: "antigravity" as const }] } },
        { ...base, coverage: { ...coverage, errors: [{ ...roleError, message: "Codex history changed during parsing" }] } },
        { ...base, coverage: { ...coverage, errors: [{ ...roleError, message: "Codex replica inventory changed during body scan" }] } },
    ]) {
        const result = corpusSearchContinuation(state);
        assert.equal(result.next?.action, "search_all_resume");
        assert.equal(result.afterWrite, undefined);
    }
    for (const state of [{ ...base, nextCursor: "snapshot" }, { ...base, changes: { hasMore: true, throughRevision: 1 } }]) {
        const result = corpusSearchContinuation(state);
        assert.equal(result.nextKind, "page");
        assert.equal(result.next?.action, "search_all_status");
        assert.equal(result.afterWrite, undefined);
    }
    for (const candidate of [{ ...request, conversationIds: [other] }, { ...request, workspaces: ["limited"] },
        { ...request, parentConversationId: other }, { ...request, conversationIds: undefined }, { ...request, query: undefined }]) {
        const result = corpusSearchContinuation({ ...base, request: candidate });
        assert.notEqual(result.next?.action, "read_fast");
    }
    assert.equal(corpusSearchContinuation({ ...base, status: "running" }).nextKind, "wait");
    assert.equal(corpusSearchContinuation({ ...base, status: "completed" }).nextKind, "complete");
});

test("a limit of one conversation must not hide the second local matching round", async () => {
    const target = randomUUID();
    const file = path.join(sessions, "rollout-2026-01-01T00-00-00-" + target + ".jsonl");
    await fs.writeFile(file, encode({ type: "session_meta", payload: { id: target, source: "cli", cwd: home } })
        + turn("two-hits first") + turn("miss") + turn("two-hits second"));
    const advice = corpusSearchContinuation({
        taskId: "old", ownerId: caller, revision: 2, status: "partial",
        request: { dataChains: ["codex"], query: "two-hits", conversationIds: [target], messageRoles: ["assistant"], maxHits: 1 },
        coverage: { candidateConversations: 1, errors: [{ source: "codex", codexMainHeaderVerified: true, conversationId: target, message: "Codex role-proof source changed after discovery" }] },
    });
    assert.equal(advice.next?.action, "read_fast");
    let local = await call({ ...advice.next, waitSeconds: 0 });
    running.set(local.taskId, "codex");
    for (let attempt = 0; attempt < 15 && !local.rangeAvailable; attempt++) {
        local = await call({ action: "prepare_status", dataChain: "codex", taskId: local.taskId, waitSeconds: 2,
            afterProgressRevision: local.revision });
        if (local.status === "error") assert.fail(JSON.stringify(local).slice(0, 500));
    }
    const result = await call(local.searchNext);
    assert.equal(result.totalHits, 2);
    assert.equal(result.hits.length, 2);
    assert.equal(result.hasMoreHits, false);
    running.delete(local.taskId);
});

for (const mixed of [false, true]) {
    test("role drift on " + (mixed ? "mixed" : "pure") + " child cannot suggest a direct child search", async () => {
        const target = randomUUID();
        const parent = randomUUID();
        const file = path.join(sessions, "rollout-2026-01-01T00-00-00-" + target + ".jsonl");
        const previous = encode({ type: "session_meta", payload: { id: parent, source: "cli" } });
        if (mixed) await fs.writeFile(path.join(sessions, "rollout-2026-01-01T00-00-00-" + parent + ".jsonl"), previous);
        const source = { subagent: { thread_spawn: { parent_thread_id: parent } } };
        await fs.writeFile(file, encode({ type: "session_meta", payload: {
            id: target, source, cwd: home, ...(mixed ? { history_base: {
                thread_id: parent, end_ordinal_exclusive: 1, end_byte_offset: Buffer.byteLength(previous),
            } } : {}),
        } }) + turn("private child prompt"));
        const api = createApi(() => mixed ? utimesSync(file, 1000, 1000) : appendFileSync(file, turn("private child update")));
        const started = await runCorpusAction({ ...search, conversationIds: [target], threadMode: "all" }, api) as { taskId: string };
        const stopped = await settle(started.taskId);
        assert.equal(stopped.status, "partial");
        assert.equal(stopped.next, undefined);
        assert.equal(stopped.afterWrite?.action, "search_all_resume");
        assert.doesNotMatch(JSON.stringify(stopped), /private child prompt|private child update|"read_fast"/u);
    });
}

test("a batch rechecks a shared catalog before publishing and keeps unrelated hits", async () => {
    const ids = Array.from({ length: 4 }, () => randomUUID()).sort();
    const paths = ids.map(id => path.join(sessions, "rollout-2026-01-01T00-00-00-" + id + ".jsonl"));
    for (const [index, id] of ids.entries()) {
        await fs.writeFile(paths[index], encode({ type: "session_meta", payload: { id, source: "cli", cwd: home } }) + turn("catalog-query"));
    }
    const archive = path.join(home, ".codex", "archived_sessions");
    await fs.mkdir(archive, { recursive: true });
    const { zstdCompressSync } = await import("node:zlib");
    const replica = path.join(archive, path.basename(paths[0]) + ".zst");
    const original = createApi(() => undefined);
    const loads = new Set<unknown>();
    const monitored: CorpusToolImplementation = {
        ...original,
        provider: {
            ...original.provider,
            read: (conversation, control) => original.provider.read(conversation, {
                ...control,
                queueInventoryCheck: check => {
                    loads.add(check.load);
                    control.queueInventoryCheck!(check);
                },
                onProgress: event => {
                    control.onProgress?.(event);
                    if (event.phase === "codex_projection_publish" && conversation.id === ids[2]) {
                        const header = encode({ type: "session_meta", payload: { id: ids[0], source: "subagent" } });
                        writeFileSync(replica, zstdCompressSync(Buffer.from(header)), { flag: "wx" });
                    }
                },
            }),
        },
    };
    const started = await runCorpusAction({ action: "search_all", conversationId: caller, dataChain: "codex",
        conversationIds: ids, query: "catalog-query", messageRoles: ["user", "assistant"] }, monitored) as { taskId: string };
    const status = await settle(started.taskId);
    assert.equal(status.status, "partial");
    assert.equal(loads.size, 1);
    assert.equal(status.coverage.committedConversations, 3);
    assert.equal(status.coverage.errors.length, 1);
    assert.equal(status.coverage.errors[0].conversationId, ids[0]);
    assert.equal(status.totalMatches, 3);
    assert.deepEqual(status.results.map((result: { conversation: { id: string } }) => result.conversation.id).sort(), ids.slice(1));
    await fs.unlink(replica);
    const resumed = await call(status.next);
    assert.equal(resumed.taskId, started.taskId);
    const complete = await settle(started.taskId);
    assert.equal(complete.status, "completed");
    assert.equal(complete.totalMatches, 4);
});

test("a budget stop keeps the first verified result and can resume the remaining file", async () => {
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) {
        const file = path.join(sessions, "rollout-2026-01-01T00-00-00-" + id + ".jsonl");
        await fs.writeFile(file, encode({ type: "session_meta", payload: { id, source: "cli", cwd: home } }) + turn("budget-query"));
    }
    for (const budget of [{ maxFiles: 1 }, { maxHits: 1 }]) {
        const started = await runCorpusAction({ action: "search_all", conversationId: caller, dataChain: "codex",
            conversationIds: ids, query: "budget-query", messageRoles: ["user"], ...budget }, createApi(() => undefined)) as { taskId: string };
        const partial = await settle(started.taskId);
        assert.equal(partial.status, "partial");
        assert.equal(partial.totalMatches, 1);
        assert.equal(partial.coverage.committedConversations, 1);
        assert.deepEqual(partial.coverage.errors, []);
        assert.equal((await call(partial.next)).taskId, started.taskId);
        const complete = await settle(started.taskId);
        assert.equal(complete.status, "completed");
        assert.equal(complete.totalMatches, 2);
        assert.deepEqual(complete.coverage.errors, []);
    }
});
