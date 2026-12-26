import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test, { after } from "node:test";

const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ms-read-feedback-"));
process.env.MEMORY_STORE_DATA_ROOT = directory;
process.env.MEMORY_STORE_LIFECYCLE_ENABLED = "false";
const { formatCorpusReadableResult } = await import("../src/conversation-readable-output.js");
const { readBusinessFailure, readLimit } = await import("../src/conversation-read-guidance.js");
const { classifyError } = await import("../src/error-format.js");
const { createConversationToolHandler } = await import("../src/tools/conversation.js");
const { reconcileProgressiveWarnings } = await import("../src/conversation-progressive-presentation.js");
after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.match(path.basename(directory), /^ms-read-feedback-/u);
    await fs.rm(directory, { recursive: true, force: true });
});

const sourceError = "ANTIGRAVITY_LOCAL_BYTE_BUDGET: 整组来源（不含数据库）145891234 字节，超过完整读取上限 134217728 字节。调小轮数不会降低整组开销。";
const params = { conversationId: "reader", conversationIds: ["target"], dataChain: "antigravity", action: "read_fast" };

test("direct over-budget read reports whole-source limit and a usable quick selection without tool failure", async () => {
    const never = async (): Promise<never> => { throw new Error("unexpected work"); };
    const handler = createConversationToolHandler({ corpus: {
        provider: { list: async () => [{ id: "target", source: "antigravity", title: "example", workspace: "" }], read: never },
        start: never, status: never, cancel: never, resume: never, readRounds: never, prepareCache: never,
        readFast: async () => { throw new Error(sourceError); },
    } });
    const response = await handler({ ...params, startRound: 1, endRound: 4, prepareCache: false } as never, {} as never);
    assert.notEqual(response.isError, true);
    assert.equal(response.structuredContent?.ok, false);
    assert.equal(response.structuredContent?.code, "ANTIGRAVITY_LOCAL_BYTE_BUDGET");
    assert.deepEqual(response.structuredContent?.next, { ...params, lastRounds: 3, prepareCache: false });
    assert.match(JSON.stringify(response.content), /调小轮数不会降低整组开销/u);
    assert.equal(classifyError(new Error(sourceError)).category, "budget_exhausted");
    const limit = readLimit(sourceError)!;
    assert.equal(limit.limitBytes, 134217728);
    assert.equal(limit.observedBytes, 145891234);
    assert.equal(limit.fewerRoundsHelp, false);
    assert.ok(!readBusinessFailure(new Error("invalid owner"), params));
});

test("record, window, one serialized round and aggregate result are not the same problem", () => {
    assert.equal(readLimit("ANTIGRAVITY_JSONL_LINE_BUDGET: 单条日志超过 16777216 字节。")?.stage, "record");
    assert.equal(readLimit("ANTIGRAVITY_WINDOW_BUDGET: 所选尾段在 12582912 字节或 100000 条记录内没有完整轮次。")?.stage, "tail");
    const round = readLimit("Single canonical round 1 exceeds the progressive block/row budget; serialized row=17999999 UTF-8 bytes. Block/row budget exceeded; row limit=16777216; block limit=67108864");
    assert.equal(round?.stage, "round");
    assert.equal(round?.limitBytes, 16777216);
    assert.equal(round?.fewerRoundsHelp, false);
    const result = new Error("Latest read result budget exceeded; PROGRESSIVE_RESULT_BUDGET: 68134567/67108864; rows=7");
    const reply = readBusinessFailure(result, { ...params, action: "read_ready", taskId: "progressive-task", lastRounds: 14 });
    assert.deepEqual(reply?.structuredContent?.next, { action: "read_ready", conversationId: "reader", dataChain: "antigravity",
        taskId: "progressive-task", lastRounds: 1 });
    assert.equal(readLimit(result.message)?.fewerRoundsHelp, true);
    assert.equal(readLimit(result.message.replace("rows=7", "rows=0"))?.fewerRoundsHelp, false);
    assert.equal(readBusinessFailure(new Error("ANTIGRAVITY_WINDOW_CONFLICT: 来源冲突"), params)?.structuredContent?.ok, false);
});

test("mixed interaction Markdown identifies unknown messages, retains quoted envelopes, and does not re-label raw reads", () => {
    const inputs = { action: "read_ready", lastRounds: 2, dataChain: "codex" };
    const result = { conversation: { title: "示例", source: "codex", id: "sample" },
        interactionCoverage: { matched: 1, requested: 2, coveredUnknownRounds: 1 },
        rounds: [{ round: 1, roundNumbering: "relative", userMessage: "unused", aiResponses: [], ref: "stable" }],
        messages: [
            { round: 1, role: "user", text: "我引用了【外部代理协作，来源：example】", interactionOrigin: { kind: "personal", evidence: "native-composer-pair" },
                annotations: [{ selectedText: "引用", comment: "别遗漏" }] },
            { round: 1, role: "user", text: "另一条输入", interactionOrigin: { kind: "unknown", evidence: "missing" } },
            { round: 1, role: "assistant", text: "答复", interactionContext: "mixed" },
        ] };
    const text = formatCorpusReadableResult(result, inputs)!;
    assert.match(text, /本人交流（找到 1 \/ 请求 2 次）/u);
    for (const expected of ["本人（宿主输入）", "来源未核实", "同轮有多种来源", "我引用了【外部代理协作", "别遗漏", "答复", "stable"]) assert.ok(text.includes(expected), expected);
    assert.doesNotMatch(text, /末2轮/u);
    assert.match(formatCorpusReadableResult({ rounds: [], messages: [{ round: 1, role: "user", text: "raw" }] }, inputs)!, /👤 用户/u);
});

test("a finished partial task never says to wait for full history or presents its range as the latest", () => {
    const warning = "ANTIGRAVITY_WINDOW: 固定日志范围";
    const result = { taskId: "task", status: "partial", backgroundPreparation: { status: "error" }, rangeAvailable: true,
        requestedRangeComplete: false, fullSourceComplete: false, preparationError: sourceError,
        warnings: [warning, sourceError, "PREPARATION_FAILED_WITH_READABLE_RANGE: " + sourceError],
        next: { action: "read_ready", taskId: "task", lastRounds: 3, conversationId: "reader", dataChain: "antigravity" } };
    const status = formatCorpusReadableResult(result, { action: "prepare_status" })!;
    assert.match(status, /本任务已结束/u);
    assert.match(status, /read_ready/u);
    assert.equal(status.split("整组来源").length, 2);
    assert.doesNotMatch(status, /仍在准备/u);
    const text = formatCorpusReadableResult({ ...result, messages: [{ round: 1, role: "user", text: "visible" }] }, { action: "read_ready", lastRounds: 3 })!;
    assert.match(text, /已固定的日志范围/u);
    assert.doesNotMatch(text, /末3轮/u);
    const final = reconcileProgressiveWarnings([warning, "ANTIGRAVITY_WINDOW_LOG_ONLY: snapshot", "keep-me"], true);
    assert.deepEqual(final.warnings, ["keep-me"]);
    assert.equal(final.historicalWarnings.length, 2);
});
