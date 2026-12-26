import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const target = "10000000-0000-4000-8000-000000001340";
const emptyTarget = "10000000-0000-4000-8000-000000001341";
const owner = "20000000-0000-4000-8000-000000001340";
const clientId = "30000000-0000-4000-8000-000000001340";
const timestamp = "2026-12-26T08:00:00.000Z";
const quoted = "<codex_delegation>\n<source_thread_id>fictional-thread</source_thread_id>\n<input>本人贴来讨论的例子</input>\n</codex_delegation>";
const ownerHeader = "【主人猫猫连线（CatLink）来信，经可信交流核心转交】";
const agentHeader = "【外部代理协作，来源：codex】";
const ownerText = `${ownerHeader}\n\n路由带来源的主人转达\n\n消息 ID：fixture-owner`;
const unknownText = `${ownerHeader}\n\n只有正文声称本人`;
const agentText = (label: string) => `${agentHeader}\n\n${label}\n\n消息 ID：fixture-agent`;
const isolatedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-mcp-1340-"));
const home = path.join(isolatedRoot, "home");
const sessions = path.join(home, ".codex", "sessions");
const scratch = path.join(isolatedRoot, "temp");
await fs.mkdir(sessions, { recursive: true });
await fs.mkdir(scratch, { recursive: true });
const settings = {
    USERPROFILE: home, HOME: home, TEMP: scratch, TMP: scratch, TMPDIR: scratch,
    MEMORY_STORE_DATA_ROOT: path.join(isolatedRoot, "data"), MEMORY_STORE_AUTO_RECORD: "0",
    MEMORY_STORE_LIFECYCLE_ENABLED: "false", MEMORY_STORE_ENABLE_DUPLICATE_RETIREMENT: "0",
};
const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
Object.assign(process.env, settings);
test.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    await fs.rm(isolatedRoot, { recursive: true, force: true });
});

const input = (message: string, metadata: Record<string, unknown> = {}) => ({ type: "event_msg", payload: { type: "user_message", message, ...metadata } });
const assistant = (text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
const undifferentiated = (text: string) => ({ type: "response_item", metadata: { client_authored: false }, payload: {
    type: "message", role: "user", id: "no-mirror",
    internal_chat_message_metadata_passthrough: { turn_id: "no-mirror-turn", content_item_kinds: ["user.text"], content_item_metadata: [{ provenance: { type: "user" } }] },
    content: [{ type: "input_text", text }],
} });
const bridgeId = (delivery: string) => `communication-${createHash("sha256").update(delivery, "utf8").digest("hex")}`;
const taskStart = (turnId: string, turn_trigger: string | null) => ({ type: "event_msg", payload: { type: "task_started",
    turn_id: turnId, turn_attribution: { turn_id: turnId, turn_trigger, root_turn_id: turnId, parent_turn_id: null, initiating_agent_path: null } } });
const pair = (text: string, turnId: string, client_id: string, options: { suffix?: string; thread?: string; annotations?: unknown[]; contentKind?: string; provenance?: string } = {}) => [
    { type: "response_item", metadata: { client_authored: false }, payload: { type: "message", role: "user", id: `raw-${turnId}${options.suffix || ""}`,
        content: [{ type: "input_text", text }], ...(options.annotations ? { annotations: options.annotations } : {}),
        internal_chat_message_metadata_passthrough: { turn_id: turnId, content_item_kinds: [options.contentKind || "user.text"],
            content_item_metadata: [{ provenance: { type: options.provenance || "user" } }] } } },
    { type: "event_msg", payload: { type: "item_completed", thread_id: options.thread || target, turn_id: turnId,
        item: { type: "UserMessage", id: `completed-${turnId}${options.suffix || ""}`, client_id, content: [{ type: "text", text, text_elements: [] }] } } },
] as const;
const direct = (text: string, turnId: string, annotations?: unknown[]) => [taskStart(turnId, "composer"), ...pair(text, turnId, clientId, { annotations })];
const bridge = (text: string, turnId: string, thread = target) => [taskStart(turnId, null), ...pair(text, turnId, bridgeId(turnId), { thread })];
const terminal = { type: "event_msg", payload: { type: "task_complete" } };

const history = [
    input("过早的未知来源"), assistant("过早的答复"),
    ...direct(quoted, "personal-one"), assistant("本人引用的答复"), terminal,
    ...bridge(ownerText, "owner-relay"), assistant("转达的答复"), terminal,
    ...direct("最后一次本人说明", "annotated", [{ selectedText: "最后一次", comment: "保留批注" }]),
    ...pair(agentText("混在同轮的协作消息"), "annotated", bridgeId("mixed"), { suffix: "-bridge" }), assistant("同一轮的联合答复"), terminal,
    ...bridge(unknownText, "unknown-bridge"), assistant("未知来源的对应答复"), terminal,
    ...pair("不应混作本人的环境材料", "non-user", clientId, { contentKind: "environments.context", provenance: "environment" }), assistant("环境后的输出"), terminal,
    ...[1, 2, 3].flatMap(index => [...bridge(agentText(`尾部协作 ${index}`), `collaboration-${index}`), assistant(`尾部协作回复 ${index}`), terminal]),
];

async function writeHistory(sessions: string, events: readonly unknown[], identifier = target, explicitOrdinals = true) {
    const file = path.join(sessions, `rollout-2026-12-26T08-00-00-${identifier}.jsonl`);
    const lines = [{ type: "session_meta", payload: { id: identifier, cwd: sessions, source: "vscode" } }, ...events];
    await fs.writeFile(file, lines.map((event, ordinal) => JSON.stringify({ timestamp, ...(explicitOrdinals ? { ordinal } : {}), ...(event as object) })).join("\n") + "\n", "utf8");
    return file;
}

type FixtureMessage = { role: string; authorKind: string; text: string; sourceThreadId: string;
    interactionOrigin?: { kind: string; evidence: string }; interactionContext?: string; annotations?: Array<{ selectedText: string; comment: string }> };
const users = (messages: readonly { role: string; text: string }[]) => messages.filter(message => message.role === "user").map(message => message.text);

test("paired native evidence requires exact position, turn, segment, provenance and text", async () => {
    const { classifyBoundCodexUserInput, classifyCodexTransportEnvelope, isCodexStructuredNonUserContent,
        matchCodexUserInputPair, readCodexComposerTurn } = await import("../src/codex-interaction-origin.js");
    const positioned = (event: object, ordinal: number, filename = "fixture-segment") => ({ event: { ...event, ordinal },
        position: { ordinal, path: filename, startByte: ordinal * 80, endByte: (ordinal + 1) * 80 } });
    const verify = (records: readonly object[]) => matchCodexUserInputPair(positioned(records[0], 10), positioned(records[1], 11), target);
    const composer = readCodexComposerTurn(positioned(taskStart("turn", "composer"), 1), target)!;
    const typed = pair(agentText("本人手工贴来的完整代理封套"), "turn", clientId);
    const matched = verify(typed)!;
    assert.notEqual(matched.responseId, matched.itemId);
    assert.deepEqual(classifyBoundCodexUserInput(matched, composer), { kind: "personal", evidence: "native-composer-pair" });
    assert.equal(classifyBoundCodexUserInput(matched).kind, "unknown");
    assert.equal(classifyBoundCodexUserInput(matched, { ...composer, turnId: "other-turn" }).kind, "unknown");
    assert.equal(classifyBoundCodexUserInput(verify(pair(quoted, "turn", clientId.replace("-4000-", "-7000-")))!, composer).kind, "unknown");
    assert.equal(readCodexComposerTurn(positioned(taskStart("turn", null), 1), target), undefined);
    assert.equal(matchCodexUserInputPair(positioned(typed[0], 10), positioned(typed[1], 12), target), undefined);
    assert.equal(matchCodexUserInputPair(positioned(typed[0], 10), positioned(typed[1], 11, "other-segment"), target), undefined);
    assert.equal(matchCodexUserInputPair(positioned(typed[0], 10), { ...positioned(typed[1], 11),
        position: { ...positioned(typed[1], 11).position, startByte: 881 } }, target), undefined);
    assert.equal(verify([typed[0], pair("different text", "turn", clientId)[1]]), undefined);
    assert.equal(verify([typed[0], pair(typed[0].payload.content[0].text, "other-turn", clientId)[1]]), undefined);
    assert.equal(verify(pair(quoted, "turn", clientId, { thread: emptyTarget })), undefined);
    const identical = typed[0].payload.content[0].text;
    const matchWithMirror = (event: object) => matchCodexUserInputPair(positioned(typed[0], 10), positioned(typed[1], 12), target, positioned(event, 11));
    assert.equal(matchWithMirror(input(identical))?.itemId, "completed-turn");
    assert.equal(matchWithMirror(input(identical, { turn_id: "other-turn" })), undefined);
    assert.equal(matchWithMirror(input(identical, { item_id: "another-item" })), undefined);
    assert.equal(matchWithMirror(input(identical, { annotations: [{ selectedText: identical, comment: "额外留存的批注" }] })), undefined);
    for (const contentKind of ["agents_md.instructions", "environments.context", "multi_agent.subagent_notification"]) {
        const event = pair(quoted, "turn", clientId, { contentKind, provenance: "synthetic" });
        assert.equal(isCodexStructuredNonUserContent(event[0]), true);
        assert.equal(verify(event), undefined);
    }
    const relay = verify(pair(ownerText, "relay", bridgeId("relay")))!;
    assert.deepEqual(classifyBoundCodexUserInput(relay), { kind: "personal", evidence: "transport-envelope" });
    assert.deepEqual(classifyBoundCodexUserInput(relay, undefined, () => undefined), { kind: "unknown", evidence: "bridge-origin-missing" });
    assert.deepEqual(classifyBoundCodexUserInput(relay, undefined, (input, envelope) => {
        assert.equal(input.threadId, target);
        assert.equal(envelope.messageId, "fixture-owner");
        return { kind: "unknown", evidence: "bridge-origin-missing" };
    }), { kind: "unknown", evidence: "bridge-origin-missing" });
    const nested = verify(pair(agentText(ownerText), "turn", bridgeId("nested")))!;
    assert.deepEqual(classifyBoundCodexUserInput(nested, composer), { kind: "collaboration", evidence: "transport-envelope" });
    assert.equal(classifyBoundCodexUserInput(verify(pair(unknownText, "turn", bridgeId("from-composer")))!, composer).kind, "unknown");
    assert.equal(classifyCodexTransportEnvelope(`prefix\n\n${ownerText}`), undefined);
    assert.equal(classifyCodexTransportEnvelope(`${ownerText}\nextra`), undefined);
    assert.equal(classifyCodexTransportEnvelope(agentText(ownerText))?.messageId, "fixture-agent");
    for (const host of ["codex", "antigravity", "windsurf"]) {
        assert.equal(classifyCodexTransportEnvelope(agentText("协作演示").replace("来源：codex", `来源：${host}`))?.kind, "collaboration");
    }
    for (const host of ["claude-code", "dsh", "catlink", "qq", "wechat"]) {
        assert.equal(classifyCodexTransportEnvelope(agentText("不是已支持的代理转发").replace("来源：codex", `来源：${host}`)), undefined);
    }
});

test("native user-message mirrors neither duplicate personal inputs nor expose collaboration", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const { projectCodexPersonalRow } = await import("../src/codex-interaction-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-mirror-1340-"));
    try {
        const text = "重复发出的同一句话";
        const first = pair(text, "first", clientId, { annotations: [{ selectedText: text, comment: "正文原有批注" }] });
        const second = pair(text, "second", clientId);
        const collaboration = agentText("不能从镜像漏出的协作");
        const collaborationPair = pair(collaboration, "collaboration", bridgeId("mirrored-agent"));
        const events = [
            taskStart("first", "composer"), first[0], input(text, { images: [], text_elements: [] }), first[1],
            assistant("第一轮答复"), terminal,
            taskStart("second", "composer"), input(text), ...second,
            input(text, { item_id: "completed-second" }), assistant("第二轮另一个答复"), terminal,
            taskStart("collaboration", null), ...collaborationPair, input(collaboration),
            assistant("不该混入的协作答复"), terminal,
            taskStart("distinct", null), input(text, { message_id: "new-input", turn_id: "distinct" }), assistant("第三次同文的答复"), terminal,
        ];
        const sourcePath = await writeHistory(fixture, events);
        const result = await readCodexHistoryWindow({ conversationId: target, sourcePath, roots: [fixture], interactionView: "personal", maxRounds: 5 });
        const rendered = result.rows.flatMap(row => projectCodexPersonalRow({ round: row.canonical, messages: row.messages,
            ref: "mirror-fixture-ref", blockId: "mirror-fixture-block", anchorId: "mirror-fixture-anchor", kind: "relative" }).messages);
        assert.deepEqual(rendered.filter(message => message.role === "user").map(message =>
            [message.text, message.position.messageId, message.interactionOrigin?.kind]),
            [[text, "raw-first", "personal"], [text, "raw-second", "personal"], [text, "new-input", "unknown"]]);
        assert.deepEqual(rendered.find(message => message.position.messageId === "raw-first")?.annotations, [{ selectedText: text, comment: "正文原有批注" }]);
        assert.deepEqual(rendered.filter(message => message.role === "assistant").map(message => [message.text, message.interactionContext]),
            [["第一轮答复", "personal"], ["第二轮另一个答复", "personal"], ["第三次同文的答复", "unknown"]]);
        assert.equal(result.interactionCoverage?.matched, 2);
        assert.equal(result.interactionCoverage?.coveredUnknownRounds, 1);
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("steered deliveries require a bound transport pair, not a task start or just duplicate wording", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const { projectCodexPersonalRow } = await import("../src/codex-interaction-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-steered-input-"));
    const mirror = (message: string) => input(message, { images: [], local_images: [], text_elements: [] });
    const collaboration = agentText("中途转交");
    const read = async (events: readonly object[]) => {
        const sourcePath = await writeHistory(fixture, events);
        const result = await readCodexHistoryWindow({ conversationId: target, sourcePath, roots: [fixture],
            interactionView: "personal", maxRounds: 4 });
        const messages = result.rows.flatMap(row => projectCodexPersonalRow({ round: row.canonical, messages: row.messages,
            ref: "steered-ref", blockId: "steered-block", anchorId: "steered-anchor", kind: "relative" }).messages);
        return { coverage: result.interactionCoverage, messages };
    };
    try {
        for (const placement of ["before", "after"]) {
            const transfer = (text: string, id: string) => {
                const bound = pair(text, id, bridgeId(id));
                return placement === "before" ? [mirror(text), ...bound] : [...bound, mirror(text)];
            };
            const result = await read([
                ...direct(collaboration, "pasted"), assistant("本人粘贴"), terminal,
                ...transfer(collaboration, "agent"), assistant("协作回复"), terminal,
                ...transfer(ownerText, "owner"), assistant("本人转交"), terminal,
                ...direct("再次确认", "next"), assistant("已确认"), terminal,
            ]);
            assert.deepEqual(users(result.messages), [collaboration, ownerText, "再次确认"]);
            assert.equal(result.messages.some(entry => entry.text === "协作回复"), false);
            assert.equal(result.coverage?.matched, 3);
            assert.equal(result.coverage?.coveredUnknownRounds, 0);
        }
        for (const event of [{ ...mirror(collaboration), timestamp: "2026-12-25T08:00:00.000Z" },
            input(collaboration, { images: [], local_images: [], text_elements: [], id: "distinct" }),
            input(collaboration, { images: [], local_images: [], text_elements: [], annotations: [{ comment: "保留" }] })]) {
            const result = await read([event, ...pair(collaboration, "distinct-turn", bridgeId("agent")), assistant("不同来源"), terminal]);
            assert.deepEqual(users(result.messages), [collaboration]);
            assert.equal(result.coverage?.coveredUnknownRounds, 1);
        }
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("reverse scan keeps looking beyond the last three raw rounds while all stays unchanged", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-window-1340-"));
    try {
        const sourcePath = await writeHistory(fixture, history);
        const options = { conversationId: target, sourcePath, roots: [fixture], maxRounds: 3 };
        const legacy = await readCodexHistoryWindow(options);
        const all = await readCodexHistoryWindow({ ...options, interactionView: "all" });
        const personal = await readCodexHistoryWindow({ ...options, interactionView: "personal" });
        assert.deepEqual(users(legacy.messages), [1, 2, 3].map(index => agentText(`尾部协作 ${index}`)));
        assert.deepEqual(all, legacy);
        assert.equal(personal.interactionCoverage?.matched, 3);
        assert.equal(personal.interactionCoverage?.coveredUnknownRounds, 1);
        assert.equal(personal.interactionCoverage?.snapshotEndReached, true);
        assert.equal(personal.coverage.requestedRangeComplete, false);
        assert.equal(personal.messages.find(message => message.text === quoted)?.interactionOrigin?.kind, "personal");
        assert.deepEqual(personal.messages.filter(message => message.text === "最后一次本人说明").map(message => message.annotations),
            [[{ selectedText: "最后一次", comment: "保留批注" }]]);
        assert.ok(personal.messages.every(message => !message.text.includes("尾部协作")));
        assert.ok(personal.messages.every(message => message.text !== "过早的未知来源"));
        assert.equal(personal.messages.find(message => message.text === "同一轮的联合答复")?.interactionContext, "mixed");
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("short personal budgets do not mislabel an unread prefix as the latest range", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-budget-1340-"));
    try {
        const sourcePath = await writeHistory(fixture, history);
        const options = { conversationId: target, sourcePath, roots: [fixture], maxRounds: 3, interactionView: "personal" as const, interactionRecordBudget: 5 };
        const reverse = await readCodexHistoryWindow(options);
        assert.equal(reverse.interactionCoverage?.stopReason, "scan-limit");
        assert.equal(reverse.interactionCoverage?.limit, "records");
        assert.equal(reverse.interactionCoverage?.inspectedRecords, 5);
        assert.equal(reverse.interactionCoverage?.matched, 0);
        assert.equal(reverse.interactionCoverage?.snapshotEndReached, true);
        assert.equal(reverse.coverage.requestedRangeComplete, false);
        await writeHistory(fixture, history, target, false);
        const forward = await readCodexHistoryWindow(options);
        assert.deepEqual(forward.messages, []);
        assert.equal(forward.interactionCoverage?.stopReason, "scan-limit");
        assert.equal(forward.interactionCoverage?.snapshotEndReached, false);
        assert.equal(forward.interactionCoverage?.historyStartReached, false);
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("an unrequested activity body does not crowd out personal exchanges or lift any raw scan cap", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-activity-"));
    try {
        const unit = 1024 * 1024;
        const prior = [...direct("actual first", "input-a"), assistant("reply one"), terminal,
            ...direct("actual second", "input-b"), assistant("reply two"), terminal];
        const activity = { type: "response_item", payload: { type: "custom_tool_call_output",
            call_id: "non-personal", output: "x".repeat(3 * unit) } };
        const tail = [...bridge(agentText("not a direct input"), "bridge-end"), assistant("other reply"), terminal];
        const sourcePath = await writeHistory(fixture, [...prior, ...Array(6).fill(activity), ...tail]);
        const options = { conversationId: target, sourcePath, roots: [fixture], maxRounds: 2, interactionView: "personal" as const };
        const actual = await readCodexHistoryWindow(options);
        assert.equal(actual.interactionCoverage?.matched, 2);
        assert.deepEqual(users(actual.messages), ["actual first", "actual second"]);
        assert.equal(actual.progress.bytesRead, (await fs.stat(sourcePath)).size);
        assert.ok(actual.progress.bytesRead > 16 * unit && actual.progress.bytesRead <= 48 * unit);
        for (const restricted of [{ maxReadBytes: 12 * unit }, { interactionBodyBudget: 10 * unit },
            { messageRoles: ["user", "assistant", "tool"] as Array<"user" | "assistant" | "tool"> }]) {
            const limited = await readCodexHistoryWindow({ ...options, ...restricted });
            assert.equal(limited.interactionCoverage?.limit, "bytes");
            assert.equal(limited.interactionCoverage?.matched, 0);
            assert.equal(limited.coverage.requestedRangeComplete, false);
        }
        const ordinary = assistant("z".repeat(3 * unit));
        await writeHistory(fixture, [...prior, ...Array(6).fill(ordinary), ...tail]);
        const bounded = await readCodexHistoryWindow(options);
        assert.equal(bounded.interactionCoverage?.limit, "bytes");
        assert.equal(bounded.interactionCoverage?.matched, 0);
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("large compaction does not hide actual exchanges, affect the body limit or invent an exchange", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-compaction-"));
    try {
        const prior = [...direct("visible", "origin"), assistant("prior reply"), terminal];
        const pad = "z".repeat(5 * 1024 * 1024);
        const compacted = { type: "compacted", payload: { replacement_history: [...direct("not part of this turn", "foreign")],
            guardian_history: [{ body: pad }] } };
        const sourcePath = await writeHistory(fixture, [...prior, compacted, ...bridge(agentText("not counted"), "last")]);
        const options = { conversationId: target, sourcePath, roots: [fixture], maxRounds: 1, interactionView: "personal" as const };
        const selected = await readCodexHistoryWindow(options);
        assert.equal(selected.interactionCoverage?.matched, 1);
        assert.deepEqual(users(selected.messages), ["visible"]);
        assert.ok(selected.interactionCoverage!.readBytes > pad.length);
        const limited = await readCodexHistoryWindow({ ...options, maxRecordBytes: 1024 * 1024 });
        assert.equal(limited.interactionCoverage?.limit, "record-size");
        assert.equal(limited.interactionCoverage?.matched, 0);
        await writeHistory(fixture, [...prior, assistant(pad)]);
        const ordinary = await readCodexHistoryWindow(options);
        assert.equal(ordinary.interactionCoverage?.limit, "record-size");
        assert.equal(ordinary.interactionCoverage?.matched, 0);
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("deferred personal ancestry charges a leaf above 8 MiB exactly once", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-adopted-1340-"));
    try {
        const parentEvents = [...direct("祖先的本人消息", "parent-turn"), assistant("祖先答复"), terminal];
        const parent = await writeHistory(fixture, parentEvents);
        const parentBytes = (await fs.stat(parent)).size;
        const firstLeafOrdinal = parentEvents.length + 1;
        const leaf = path.join(fixture, `rollout-2026-12-26T08-00-00-${target}_${emptyTarget}.jsonl`);
        const padding = { type: "response_item", payload: { type: "function_call_output", call_id: "padded-call", output: "x".repeat(3 * 1024 * 1024) } };
        const leafEvents = [{ type: "session_meta", payload: { id: target, history_base: {
            thread_id: target, end_ordinal_exclusive: firstLeafOrdinal, end_byte_offset: parentBytes,
        } } }, ...bridge(agentText("先把段首闭合"), "leaf-boundary"), assistant("段首答复"), terminal,
        ...direct("末段的本人消息", "leaf-turn"), padding, padding, padding, assistant("末段答复"), terminal];
        await fs.writeFile(leaf, leafEvents.map((event, index) => JSON.stringify({ timestamp, ordinal: firstLeafOrdinal + index, ...event })).join("\n") + "\n", "utf8");
        const leafBytes = (await fs.stat(leaf)).size;
        assert.ok(leafBytes > 8 * 1024 * 1024 && leafBytes + parentBytes < 16 * 1024 * 1024);
        const options = { conversationId: target, sourcePath: leaf, roots: [fixture], maxRounds: 2, interactionView: "personal" as const };
        const publications: string[][] = [];
        const result = await readCodexHistoryWindow({ ...options, onRange(range) { publications.push(users(range.messages)); } });
        assert.deepEqual(publications, [["末段的本人消息"], ["祖先的本人消息", "末段的本人消息"]]);
        assert.deepEqual(users(result.messages), ["祖先的本人消息", "末段的本人消息"]);
        assert.equal(result.progress.bytesRead, leafBytes + parentBytes);
        assert.equal(result.progress.recordsRead, leafEvents.length + firstLeafOrdinal);
        assert.equal(result.progress.segmentsRead, 2);
        assert.equal(result.interactionCoverage?.readBytes, result.progress.bytesRead);
        assert.equal(result.interactionCoverage?.inspectedRecords, result.progress.recordsRead);
        assert.equal(result.interactionCoverage?.historyStartReached, true);
        assert.equal(result.coverage.requestedRangeComplete, true);

        const limited = await readCodexHistoryWindow({ ...options, interactionBodyBudget: leafBytes - leafEvents.length + 1 });
        assert.deepEqual(users(limited.messages), ["末段的本人消息"]);
        assert.equal(limited.interactionCoverage?.limit, "bytes");
        assert.equal(limited.interactionCoverage?.inspectedRecords, leafEvents.length);
        assert.equal(limited.progress.bytesRead, leafBytes + parentBytes);
        assert.equal(limited.interactionCoverage?.snapshotEndReached, true);
        assert.equal(limited.coverage.requestedRangeComplete, false);
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("same-shape response_item provenance preserves both bodies as unknown", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-legacy-1340-"));
    try {
        const sourcePath = await writeHistory(fixture, [undifferentiated(quoted), assistant("原答复"), undifferentiated(unknownText), assistant("另一条原答复")]);
        const result = await readCodexHistoryWindow({ conversationId: target, sourcePath, roots: [fixture], interactionView: "personal", maxRounds: 3 });
        assert.deepEqual(users(result.messages), [quoted, unknownText]);
        assert.deepEqual(result.messages.filter(message => message.role === "user").map(message => message.interactionOrigin?.kind), ["unknown", "unknown"]);
        assert.ok(result.messages.filter(message => message.role === "assistant").every(message => message.interactionContext === "unknown" && message.authorKind === "assistant"));
        assert.equal(result.interactionCoverage?.matched, 0);
        assert.equal(result.interactionCoverage?.coveredUnknownRounds, 2);
        assert.equal(result.interactionCoverage?.stopReason, "history-start");
        assert.equal(result.coverage.requestedRangeComplete, false);
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("a mixed personal and unknown round keeps both texts and the original response identity", async () => {
    const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
    const { projectCodexPersonalRow } = await import("../src/codex-interaction-window.js");
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "codex-interaction-mixed-1340-"));
    try {
        const pasted = "  <heartbeat>\n<automation_id>quoted</automation_id>\n<current_time_iso>2026-12-26T08:00:00.000Z</current_time_iso>\n<instructions>请把它当原文</instructions>\n</heartbeat>  ";
        const sourcePath = await writeHistory(fixture, [...direct(pasted, "mixed-turn"), undifferentiated(unknownText),
            ...pair(agentText("已知是协作"), "mixed-turn", bridgeId("known"), { suffix: "-bridge" }), assistant("同轮回复")]);
        const result = await readCodexHistoryWindow({ conversationId: target, sourcePath, roots: [fixture], interactionView: "personal", maxRounds: 1 });
        assert.equal(result.interactionCoverage?.matched, 1);
        assert.equal(result.interactionCoverage?.coveredUnknownRounds, 1);
        assert.equal(result.coverage.requestedRangeComplete, false);
        const selected = result.rows[0]!;
        const personal = projectCodexPersonalRow({ round: selected.canonical, messages: selected.messages,
            ref: "fixture-ref", blockId: "fixture-block", anchorId: "fixture-anchor", kind: "relative" });
        assert.deepEqual(users(personal.messages), [pasted, unknownText]);
        assert.doesNotMatch(JSON.stringify(personal.round), /已知是协作/u);
        assert.doesNotMatch(JSON.stringify(personal.round), /Codex literal input/u);
        const response = personal.messages.find(message => message.role === "assistant");
        assert.deepEqual([response?.text, response?.role, response?.authorKind, response?.sourceThreadId, response?.interactionContext],
            ["同轮回复", "assistant", "assistant", target, "mixed"]);
        assert.ok(users(selected.messages).includes(agentText("已知是协作")), "immutable backing row should still contain its original input");
    } finally { await fs.rm(fixture, { recursive: true, force: true }); }
});

test("registered tool prepares and reads the same view across the isolated background worker", async () => {
    const exerciseFullCache = process.env.CODEX_INTERACTION_TEST_FULL_CACHE === "1";
    const trace = (stage: string): void => {
        if (process.env.CODEX_INTERACTION_TEST_TRACE === "1") process.stderr.write(`[codex-interaction-fixture] ${stage}\n`);
    };
    await writeHistory(sessions, history);
    await writeHistory(sessions, [...bridge(agentText("全部是协作"), "only-agent", emptyTarget), assistant("协作回复")], emptyTarget);
    const [{ McpServer }, { Client }, { InMemoryTransport }, { registerConversation }] = await Promise.all([
        import("@modelcontextprotocol/sdk/server/mcp.js"), import("@modelcontextprotocol/sdk/client/index.js"),
        import("@modelcontextprotocol/sdk/inMemory.js"), import("../src/tools/conversation.js"),
    ]);
    const server = new McpServer({ name: "synthetic-codex-interactions", version: "1.0.0" });
    registerConversation(server);
    const client = new Client({ name: "synthetic-view-reader", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    trace("connected isolated tool");
    const running = new Set<string>();
    const invoke = (args: Record<string, unknown>) => client.callTool({ name: "conversation_read_original",
        arguments: { conversationId: owner, dataChain: "codex", format: "json", ...args } }, undefined, { timeout: 10000 });
    const call = async (args: Record<string, unknown>) => {
        const response = await invoke(args);
        const body = (response.content as Array<{ type: string; text?: string }>).map(block => block.text || "").join("\n");
        assert.equal(Boolean(response.isError), false, body);
        const value = JSON.parse(body);
        if (value.taskId && ["read_fast", "prepare"].includes(String(args.action)) && !["done", "cancelled", "error"].includes(value.status)) running.add(value.taskId);
        if (["done", "cancelled", "error"].includes(value.status)) running.delete(value.taskId);
        return value;
    };
    const wait = async (taskId: string, done: boolean) => {
        const deadline = Date.now() + 25000;
        for (;;) {
            const state = await call({ action: "prepare_status", taskId });
            assert.ok(!["error", "partial", "cancelled"].includes(state.status), JSON.stringify(state));
            if (done ? state.status === "done" : state.rangeAvailable) return state;
            assert.ok(Date.now() < deadline, JSON.stringify(state));
            await sleep(40);
        }
    };
    try {
        const inputSchema = (await client.listTools()).tools.find(tool => tool.name === "conversation_read_original")?.inputSchema;
        assert.deepEqual((inputSchema?.properties?.interactionView as { enum?: string[] }).enum, ["all", "personal"]);
        const started = await call({ action: "read_fast", conversationIds: [target], interactionView: "personal", ...(exerciseFullCache ? { prepareCache: true } : {}), waitSeconds: 0 });
        assert.equal(started.request.initialRounds, 3);
        assert.equal(started.request.interactionView, "personal");
        assert.equal(started.request.buildFull, exerciseFullCache);
        const initial = await wait(started.taskId, false);
        trace("personal range published");
        assert.equal(initial.next.interactionView, "personal");
        const first = await call({ ...initial.next });
        assert.deepEqual(users(first.messages), [quoted, ownerText, "最后一次本人说明", unknownText]);
        assert.equal(first.interactionCoverage.matched, 3);
        assert.equal(first.interactionCoverage.coveredUnknownRounds, 1);
        assert.equal(first.messages.find((message: FixtureMessage) => message.text === unknownText).interactionOrigin.kind, "unknown");
        const reply: FixtureMessage = first.messages.find((message: FixtureMessage) => message.text === "同一轮的联合答复");
        assert.deepEqual([reply.role, reply.authorKind, reply.sourceThreadId, reply.interactionContext], ["assistant", "assistant", target, "mixed"]);
        trace("personal body and reply verified");
        const full = await wait(started.taskId, true);
        assert.equal(full.fullSourceComplete, exerciseFullCache);
        if (exerciseFullCache) assert.equal(full.fullFetchCache.sourcePartial, false);
        const later = await call({ action: "read_ready", taskId: started.taskId });
        assert.deepEqual(later.messages, first.messages);
        assert.deepEqual(later.rounds.map((round: { ref: string }) => round.ref), first.rounds.map((round: { ref: string }) => round.ref));
        const mixedRef = first.rounds.at(-2).ref;
        for (const args of [{ action: "search_ready", query: "混在同轮的协作消息" }, { action: "extract_ready", rangeRef: mixedRef }]) {
            const response = await invoke({ ...args, taskId: started.taskId });
            const body = (response.content as Array<{ type: string; text?: string }>).map(block => block.text || "").join("\n");
            assert.equal(response.isError, undefined, body);
            assert.equal(response.structuredContent?.ok, false, body);
            assert.equal(response.structuredContent?.code, "CODEX_PERSONAL_VIEW_ONLY", body);
            assert.match(body, /本人交流/u);
            assert.match(body, /原样/u);
            assert.doesNotMatch(body, /^\s*[\[{]|混在同轮的协作消息/u);
        }
        const rawFixed = await call({ action: "read_ready", taskId: started.taskId, rangeRef: mixedRef });
        assert.deepEqual(users(rawFixed.messages), ["最后一次本人说明", agentText("混在同轮的协作消息")]);
        assert.ok(rawFixed.messages.every((message: FixtureMessage) => message.interactionOrigin === undefined));
        trace(exerciseFullCache ? "full history did not replace personal view" : "ready result kept its view and references");
        if (exerciseFullCache) return;
        const shorter = await call({ action: "read_ready", taskId: started.taskId, lastRounds: 1 });
        assert.deepEqual(users(shorter.messages), ["最后一次本人说明", unknownText]);
        const repliesOnly = await call({ action: "read_ready", taskId: started.taskId, messageRoles: ["assistant"] });
        assert.equal(repliesOnly.interactionCoverage.matched, 3);
        assert.ok(repliesOnly.messages.every((message: FixtureMessage) => message.role === "assistant"));
        assert.equal(shorter.rounds[0].ref, mixedRef);
        assert.equal((await call({ action: "read_ready", taskId: started.taskId, lastRounds: 4 })).status, "needs_preparation");

        const allStart = await call({ action: "prepare", conversationIds: [target], lastRounds: 3, prepareCache: false, interactionView: "all" });
        const allState = await wait(allStart.taskId, true);
        assert.equal(allState.request.interactionView, undefined);
        const raw = await call({ action: "read_ready", taskId: allStart.taskId });
        assert.deepEqual(users(raw.messages), [1, 2, 3].map(index => agentText(`尾部协作 ${index}`)));
        const oldRef = await call({ action: "read_ready", taskId: allStart.taskId, interactionView: "personal", rangeRef: raw.rounds[1].ref });
        assert.deepEqual(users(oldRef.messages), [agentText("尾部协作 2")]);
        const oldSearch = await call({ action: "search_ready", taskId: allStart.taskId, query: "尾部协作 2" });
        assert.ok(oldSearch.hits.some((hit: { ref: string }) => hit.ref === raw.rounds[1].ref));
        const oldExtract = await call({ action: "extract_ready", taskId: allStart.taskId, rangeRef: raw.rounds[1].ref });
        assert.match(oldExtract.text, /尾部协作 2/u);
        trace("default and fixed references verified");

        const none = await call({ action: "prepare", conversationIds: [emptyTarget], interactionView: "personal", prepareCache: false });
        const empty = await wait(none.taskId, true);
        assert.equal(empty.rangeAvailable, true);
        assert.equal(empty.requestedRangeComplete, false);
        const emptyRead = await call(empty.next);
        assert.deepEqual(emptyRead.messages, []);
        assert.equal(emptyRead.interactionCoverage.matched, 0);
        assert.equal(emptyRead.interactionCoverage.stopReason, "history-start");
        trace("empty personal range verified");
    } finally {
        for (const taskId of running) {
            await call({ action: "prepare_cancel", taskId }).catch(() => undefined);
            for (let attempt = 0; attempt < 30; attempt++) {
                const state = await call({ action: "prepare_status", taskId }).catch(() => undefined);
                if (!state?.cancellationPending) break;
                await sleep(40);
            }
        }
        await client.close();
        await server.close();
    }
});
