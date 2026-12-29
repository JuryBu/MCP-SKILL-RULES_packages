import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { z } from "zod";
import { corpusSearchContinuation, type CorpusSearchContinuationState } from "../src/conversation-corpus-search-next.js";
import type { CorpusSearchStatus } from "../src/conversation-corpus-task.js";
import type { CorpusConversation, CorpusProvider } from "../src/conversation-corpus-types.js";
import type { CorpusToolImplementation } from "../src/tools/conversation-corpus-tool.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-store-search-1350-"));
after(() => fs.rm(root, { recursive: true, force: true }));
const gui = path.join(root, "agy-gui");
const cli = path.join(root, "agy-cli");
process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "store");
process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = gui;
process.env.MEMORY_STORE_ANTIGRAVITY_CLI_ROOT = cli;
const roots = [{ kind: "gui" as const, root: gui }, { kind: "cli" as const, root: cli }];

const { discoverDirectLocalCandidate, loadAntigravityLocalConversation } = await import("../src/antigravity-local-history.js");
const { readAntigravityRecent } = await import("../src/antigravity-recent.js");
const { projectHostCorpus } = await import("../src/conversation-host-projection.js");
const { getCorpusSearchStatus, startCorpusSearch, cancelCorpusSearch, resumeCorpusSearch } = await import("../src/conversation-corpus-task.js");
const { corpusToolResult, runCorpusAction } = await import("../src/tools/conversation-corpus-tool.js");
const { conversationTool } = await import("../src/tools/tool-definitions.js");
const { isProgressiveRequest, isProgressiveTaskPayload } = await import("../src/conversation-progressive-task-types.js");
const { recentSearch } = await import("../src/conversation-earlier.js");

const caller = "synthetic-owner";
const tail = "antigravity-cli:tail-1350";
const noLog = "no-log-1350";
const searchParams = {
    action: "search_all", conversationId: caller, dataChain: "antigravity",
    query: "Alpha ", allTerms: ["Basis"], anyTerms: ["Selected", "Alternate"], excludeTerms: ["Skip"],
    searchExpression: { not: { term: "Excluded" } }, intersectionScope: "message" as const,
    maxHits: 4, messageRoles: ["user", "model", "user"], caseSensitive: false, searchSort: "messages" as const,
};
const expectedNext = {
    ...searchParams, action: "read_fast", conversationIds: [tail], lastRounds: 12, prepareCache: false,
    messageRoles: ["user", "assistant"],
};
const progressiveRequest = { ownerId: caller, conversationId: tail, dataChain: "antigravity", direction: "latest", initialRounds: 12, buildFull: false };
const progressivePayload = { version: 1, taskId: "progressive-00000000-0000-4000-8000-000000000001", directory: root };

test("persisted recentSearch keeps old requests, defaults and combined literal conditions", () => {
    const combined = recentSearch(searchParams);
    assert.ok(combined);
    for (const search of [undefined, { query: " [原句] + " }, { query: "字".repeat(4097) }, combined,
        { query: " Alpha ", allTerms: [], anyTerms: [], excludeTerms: [], maxHits: 100000 },
        { searchExpression: { any: [{ term: "A" }, { not: { all: [{ term: "B" }, { term: "C" }] } }] } }]) {
        const candidate = { ...progressiveRequest, recentSearch: search };
        const serialized = JSON.stringify(candidate);
        const stored = JSON.parse(serialized);
        assert.equal(isProgressiveRequest(candidate), true);
        assert.equal(isProgressiveRequest(stored), true);
        assert.equal(isProgressiveTaskPayload({ ...progressivePayload, request: stored }), true);
        assert.equal(JSON.stringify(candidate), serialized);
        assert.equal(JSON.stringify(stored), serialized);
    }
});

test("persisted recentSearch rejects malformed and excessive recovery data", () => {
    const nested = Array.from({ length: 80 }).reduce<unknown>(child => ({ not: child }), { term: "needle" });
    const broad = { all: Array.from({ length: 11 }, () => ({ any: Array.from({ length: 100 }, () => ({ term: "needle" })) })) };
    const cases: [string, unknown][] = [
        ["unknown own key", { query: "needle", extra: true }],
        ["prototype key from JSON", JSON.parse('{"query":"needle","__proto__":{"hidden":true}}')],
        ["non-object", "needle"], ["null", null], ["array", [{ query: "needle" }]], ["missing condition", {}],
        ["excluded-only page", { excludeTerms: ["needle"] }],
        ["non-string query", { query: 42 }], ["blank query with another condition", { query: " ", allTerms: ["needle"] }],
        ["invalid term element", { query: "needle", anyTerms: [null] }], ["blank term", { allTerms: [" "] }],
        ["overlong term", { allTerms: ["字".repeat(4097)] }], ["too many terms", { allTerms: Array(101).fill("needle") }],
        ["wrong term collection type", { query: "needle", excludeTerms: "skip" }],
        ["invalid scope", { query: "needle", intersectionScope: "" }], ["invalid sort", { query: "needle", searchSort: "random" }],
        ["wrong boolean type", { query: "needle", caseSensitive: "false" }],
        ["too many hits", { query: "needle", maxHits: 100001 }], ["zero hits", { query: "needle", maxHits: 0 }],
        ["fractional hits", { query: "needle", maxHits: 1.5 }], ["string hit limit", { query: "needle", maxHits: "1" }],
        ["empty expression branch", { searchExpression: { all: [] } }],
        ["multiple expression operators", { searchExpression: { term: "needle", any: [{ term: "other" }] } }],
        ["unknown expression operator", { searchExpression: { not: { xor: [{ term: "needle" }] } } }],
        ["overlong expression term", { searchExpression: { term: "字".repeat(4097) } }],
        ["overdeep expression", { searchExpression: nested }], ["oversized expression tree", { searchExpression: broad }],
    ];
    if (!process.env.MEMORY_STORE_BACKGROUND_RESUME_PAYLOAD_MAX_BYTES) {
        cases.push(["exceeds the default resume payload budget", { query: "字".repeat(100000) }]);
    }
    for (const [label, search] of cases) {
        const candidate = { ...progressiveRequest, recentSearch: search };
        assert.equal(isProgressiveRequest(candidate), false, label);
        assert.equal(isProgressiveTaskPayload({ ...progressivePayload, request: candidate }), false, label);
    }
});

async function writeFixtures(): Promise<void> {
    const logs = path.join(cli, "brain", "tail-1350", ".system_generated", "logs");
    const conversations = path.join(gui, "conversations");
    await fs.mkdir(logs, { recursive: true });
    await fs.mkdir(conversations, { recursive: true });
    const rows = Array.from({ length: 14 }, (_, index) => [
        { step_index: index * 2, type: "USER_INPUT", content: "Alpha Basis Selected " + index },
        { step_index: index * 2 + 1, type: "PLANNER_RESPONSE", content: "Reply " + index, status: "DONE" },
    ]).flat();
    await fs.writeFile(path.join(logs, "transcript_full.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    await fs.writeFile(path.join(conversations, noLog + ".pb"), Buffer.alloc(256));
}
before(writeFixtures);

const targets: CorpusConversation[] = [tail, noLog].map(id => ({ id, source: "antigravity", title: id, workspace: "" }));
const provider: CorpusProvider = {
    list: async request => targets.filter(target => request.conversationIds?.includes(target.id)),
    read: async (conversation, control) => {
        await loadAntigravityLocalConversation(conversation.id, { roots, maxBytes: 128, deadlineMs: control.deadlineAt, isCancelled: control.isCancelled });
        throw new Error("Fixture must trigger the full-source budget before parsing");
    },
};
const api: CorpusToolImplementation = {
    provider, start: startCorpusSearch, status: getCorpusSearchStatus, cancel: cancelCorpusSearch, resume: resumeCorpusSearch,
    readFast: async (conversation, request, control) => {
        const candidate = await discoverDirectLocalCandidate(conversation.id, { roots });
        assert.ok(candidate);
        assert.equal(request.lastRounds, 12);
        const source = await readAntigravityRecent(candidate, conversation, request.lastRounds, { roots });
        return projectHostCorpus(conversation, source, request, { ...control, messageRoles: request.messageRoles });
    },
    readRounds: async () => assert.fail("The continuation must not guess an absolute round"),
    prepareCache: async () => assert.fail("The continuation must not prepare the full cache"),
};
type Receipt = CorpusSearchStatus & ReturnType<typeof corpusSearchContinuation>;

async function terminalReceipt(conversationId: string): Promise<Receipt> {
    const started = await runCorpusAction({ ...searchParams, conversationIds: [" " + conversationId + " "] }, api) as Receipt;
    const original = { action: "search_all_status", conversationId: caller, taskId: started.taskId, waitSeconds: 1 };
    for (let attempt = 0; attempt < 12; attempt++) {
        const status = await runCorpusAction({ ...original, dataChain: "antigravity", conversationIds: ["wrong-target"],
            query: "wrong-term", maxHits: 1, caseSensitive: true, messageRoles: ["assistant"], searchSort: "activity" }, api) as Receipt;
        if (status.status !== "running") return status;
    }
    assert.fail("Synthetic corpus search did not settle");
}

test("persisted Antigravity byte-budget receipt keeps the exact target, owner and original conditions", async () => {
    const status = await terminalReceipt(tail);
    assert.equal(status.status, "partial");
    assert.equal(status.coverage.complete, false);
    assert.equal(status.totalMatches, 0);
    assert.deepEqual(status.results, []);
    assert.equal(status.coverage.errors[0]?.conversationId, tail);
    assert.match(status.coverage.errors[0]?.message ?? "", /^ANTIGRAVITY_LOCAL_BYTE_BUDGET:/u);
    assert.equal(status.nextKind, "recent");
    assert.deepEqual(status.next, expectedNext);
    assert.match(status.warnings?.join("\n") ?? "", /包括 0.*不代表全对话结果/u);
    const markdown = await corpusToolResult(status, { action: "search_all_status", conversationId: caller });
    assert.match(markdown.content[0]!.text, /不代表全对话结果/u);
    assert.doesNotMatch(markdown.content[0]!.text, /search_all_resume/u);

    const returnedAtStart = await runCorpusAction(searchParams, { ...api, start: async () => status }) as Receipt;
    assert.deepEqual(returnedAtStart.next, expectedNext);
    assert.equal(returnedAtStart.warnings?.length, 1);
    const accepted = z.object(conversationTool.inputSchema).strict().parse(status.next);
    for (const [field, value] of Object.entries(expectedNext)) assert.deepEqual(Reflect.get(accepted, field), value, field);
    const recent = await runCorpusAction(accepted, api) as { messages: Array<{ text: string }>; requestedRangeComplete: boolean };
    assert.equal(recent.requestedRangeComplete, true);
    assert.equal(recent.messages.length, 24);
    assert.ok(recent.messages.some(message => message.text.includes("Alpha Basis Selected 13")));
    assert.ok(!recent.messages.some(message => message.text === "Alpha Basis Selected 0"));
});

test("an oversize PB without a selectable JSONL produces no unusable next call", async () => {
    const status = await terminalReceipt(noLog);
    assert.equal(status.status, "partial");
    assert.equal(status.coverage.errors[0]?.conversationId, noLog);
    assert.match(status.coverage.errors[0]?.message ?? "", /没有可局部读取的 JSONL/u);
    assert.equal(status.nextKind, "error");
    assert.equal(status.next, undefined);
    assert.match(status.warnings?.join("\n") ?? "", /不能从近期范围继续搜索/u);
});

test("keep pending results, increment pages, retryable partials, and cancellations on their original task", () => {
    const state: CorpusSearchContinuationState = {
        ownerId: caller, taskId: "synthetic-task", status: "partial", revision: 8,
        request: { dataChains: ["antigravity"], conversationIds: [tail], query: "Alpha" },
        coverage: { candidateConversations: 1, errors: [{ source: "antigravity", conversationId: tail,
            message: "ANTIGRAVITY_LOCAL_BYTE_BUDGET: 调小轮数不会降低整组开销。仅需近期正文可用 read_fast(dataChain=antigravity, lastRounds=3, prepareCache=false)" }] },
    };
    const snapshot = corpusSearchContinuation({ ...state, nextAfterRevision: 2, hasMore: true, nextCursor: "frozen-page" });
    assert.equal(snapshot.nextKind, "page");
    assert.deepEqual(snapshot.next, { action: "search_all_status", conversationId: caller, dataChain: "antigravity",
        conversationIds: [tail], taskId: state.taskId, continuationCursor: "frozen-page", waitSeconds: 0 });
    const increments = corpusSearchContinuation({ ...state, changes: { throughRevision: 2, hasMore: true } });
    assert.equal(increments.nextKind, "page");
    assert.deepEqual(increments.next, { action: "search_all_status", conversationId: caller, dataChain: "antigravity",
        conversationIds: [tail], taskId: state.taskId, afterRevision: 2, waitSeconds: 0 });
    assert.equal(corpusSearchContinuation({ ...state, status: "running" }).nextKind, "wait");
    assert.equal(corpusSearchContinuation({ ...state, status: "cancelled" }).next?.action, "search_all_resume");
    for (const request of [
        { ...state.request, dataChains: ["codex"] },
        { ...state.request, dataChains: ["antigravity", "codex"] },
        { ...state.request, conversationIds: [tail, noLog] },
        { ...state.request, conversationIds: ["not-the-budget-target"] },
        { ...state.request, conversationIds: undefined },
    ]) {
        assert.equal(corpusSearchContinuation({ ...state, request }).next?.action, "search_all_resume");
    }
    assert.equal(corpusSearchContinuation({ ...state, coverage: { candidateConversations: 1, errors: [] } }).next?.action, "search_all_resume");
});
