import assert from "node:assert/strict";
import streams from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test, { after } from "node:test";
import type { CorpusConversation } from "../src/conversation-corpus-types.js";
import type { ProgressiveTaskPayload } from "../src/conversation-progressive-task-types.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "ms-recent-window-"));
const gui = path.join(root, "gui");
process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "private");
process.env.MEMORY_STORE_ANTIGRAVITY_ROOT = gui;
process.env.MEMORY_STORE_ANTIGRAVITY_CLI_ROOT = path.join(root, "cli");
delete process.env.MEMORY_STORE_ANTIGRAVITY_PB_ACTIVE_ROOT;
delete process.env.MEMORY_STORE_ANTIGRAVITY_PB_IMPLICIT_ROOT;
const { discoverDirectLocalCandidate, loadAntigravityLocalConversation } = await import("../src/antigravity-local-history.js");
const { readAntigravityRecent } = await import("../src/antigravity-recent.js");
const { RecentLog } = await import("../src/antigravity-recent-file.js");
const { antigravitySourceFile } = await import("../src/antigravity-local-sources.js");
const { createBinaryHostReader } = await import("../src/conversation-host-binary.js");
const { projectHostCorpus } = await import("../src/conversation-host-projection.js");
const { executeHostProgressivePreparation } = await import("../src/conversation-progressive-worker-hosts.js");
const { openProgressiveCache } = await import("../src/conversation-progressive-cache.js");
after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^ms-recent-window-/u);
    await fs.rm(root, { recursive: true, force: true });
});

function target(id: string): CorpusConversation {
    return { id, source: "antigravity", title: "synthetic", workspace: "" };
}

const row = (step_index: number, type: string, content: string, extra?: object) =>
    JSON.stringify({ step_index, type, content, created_at: "2026-01-01T00:00:00.000Z", ...extra }) + "\n";
const turn = (index: number, pad = "") => row(index * 2, "USER_INPUT", "问" + index + pad)
    + row(index * 2 + 1, "PLANNER_RESPONSE", "答" + index, { status: "DONE" });

async function fixture(id: string, contents: string, second?: string) {
    const directory = path.join(gui, "brain", id, ".system_generated", "logs");
    await fs.mkdir(directory, { recursive: true });
    const filename = path.join(directory, "transcript_full.jsonl");
    await fs.writeFile(filename, contents);
    if (second !== undefined) await fs.writeFile(path.join(directory, "transcript.jsonl"), second);
    return filename;
}

async function candidate(id: string) {
    const found = await discoverDirectLocalCandidate(id, {});
    assert.ok(found);
    return found;
}

test("large source: bounded latest projection, strict full budget unchanged, ordered blocks and fixed range survive", async () => {
    const id = "over-budget";
    const file = await fixture(id, "");
    const output = await fs.open(file, "a");
    try {
        const pad = "x".repeat(1024 * 1024);
        for (let index = 0; index < 129; index++) await output.writeFile(turn(index, pad));
        for (let index = 129; index < 169; index++) await output.writeFile(turn(index));
    } finally { await output.close(); }
    const source = await candidate(id);
    assert.ok(source.bytes > 128 * 1024 * 1024);
    const conversation = target(id);
    const reader = createBinaryHostReader("antigravity", {});
    const snapshot = await reader.read(conversation, { lastRounds: 26 }, {});
    assert.equal(snapshot.roundNumbering, "relative");
    assert.equal(snapshot.sourceComplete, false);
    assert.ok(snapshot.sourceBytes! <= 128 * 1024);
    assert.equal(snapshot.rounds.length, 26);
    assert.equal(snapshot.rounds.at(-1)!.aiResponses[0]!.response, "答168");
    assert.ok(snapshot.warnings?.some(item => item.includes("134217728") && item.includes("整组")));
    const projection = projectHostCorpus(conversation, snapshot, { lastRounds: 26 }, {});
    assert.equal(projection.requestedRangeComplete, true);
    assert.equal(projection.complete, false);
    assert.equal(projection.totalRounds, undefined);
    await assert.rejects(loadAntigravityLocalConversation(id), /ANTIGRAVITY_LOCAL_BYTE_BUDGET.*整组.*134217728.*read_fast/u);
    const payload: ProgressiveTaskPayload = { taskId: "progressive-11111111-1111-4111-8111-111111111111", version: 1,
        request: { ownerId: "synthetic-caller", dataChain: "antigravity", conversationId: id, direction: "latest", initialRounds: 26,
            buildFull: false, messageRoles: ["user", "assistant"] }, directory: path.join(root, "progress") };
    const result = JSON.parse(await executeHostProgressivePreparation(payload, { isCancelled: () => false, onActive: () => {},
        onProgress: async () => {}, provider: { list: async () => [conversation], readFast: async (_conversation, request) => {
            assert.equal(request.retryAntigravityWal, true);
            return projection;
        },
            readRounds: async () => { throw new Error("unexpected readRounds"); }, read: async () => { throw new Error("unexpected full read"); } } }));
    const cache = await openProgressiveCache({ root: result.ready.current.directory, source: result.ready.current.source });
    assert.equal((await cache.status()).complete, false);
    const read = await cache.readLatest({}, 26);
    assert.equal(read.rows.length, 26);
    assert.deepEqual(read.rows.map(item => item.round.userMessage), Array.from({ length: 26 }, (_, index) => "问" + (168 - index)));
    await fs.appendFile(file, turn(169));
    assert.deepEqual((await cache.readLatest({}, 26)).rows, read.rows);
    assert.deepEqual(await cache.locate(read.rows[0]!.ref), read.rows[0]);
    console.log("over-budget source bytes / parsed window bytes / rounds:", source.bytes, snapshot.sourceBytes, read.rows.length);
});

test("append after capture, including a partially written UTF-8 record, never joins later bytes", async () => {
    const id = "append";
    const filename = await fixture(id, turn(0) + turn(1) + turn(2));
    const later = Buffer.from(row(6, "USER_INPUT", "新🧩一轮"));
    const split = later.indexOf(Buffer.from("🧩")) + 2;
    await fs.appendFile(filename, later.subarray(0, split));
    const result = await readAntigravityRecent(await candidate(id), target(id), 2, {}, async () => {
        await fs.appendFile(filename, Buffer.concat([later.subarray(split), Buffer.from(row(7, "MODEL_RESPONSE", "新回答"))]));
        throw new Error("Antigravity JSONL grew during projection");
    });
    assert.equal(result.partial, true);
    assert.equal(result.rangeComplete, false);
    assert.ok(result.warnings!.some(item => item.includes("APPENDED")));
    assert.deepEqual(result.rounds.map(round => round.userMessage), ["问1", "问2"]);
    const next = await readAntigravityRecent(await candidate(id), target(id), 1);
    assert.equal(next.rounds[0]!.userMessage, "新🧩一轮");
});

test("pending tool call, consecutive users, and a changing DB are never promoted to the latest full answer", async () => {
    const id = "live";
    const filename = await fixture(id, turn(0) + row(2, "USER_INPUT", "A") + row(3, "USER_INPUT", "B")
        + row(4, "PLANNER_RESPONSE", "C") + row(5, "USER_INPUT", "D")
        + row(6, "PLANNER_RESPONSE", "working", { tool_calls: [{ name: "read" }] }));
    await fs.mkdir(path.join(gui, "conversations"), { recursive: true });
    const database = path.join(gui, "conversations", id + ".db");
    await fs.writeFile(database, "unrelated");
    const result = await readAntigravityRecent(await candidate(id), target(id), 1, {}, async () => {
        await fs.appendFile(database, "changed");
        await fs.appendFile(filename, row(7, "GENERIC", "tool output"));
        throw new Error("Antigravity local source set changed during projection");
    });
    assert.equal(result.rounds.length, 1);
    assert.deepEqual(result.rounds[0]!.userMessages?.map(message => message.text), ["A", "B"]);
    assert.equal(result.partial, true);
    assert.equal(result.rounds[0]!.aiResponses[0]!.response, "C");
    assert.ok(result.warnings!.some(line => line.includes("LOG_ONLY")));
});

test("same time but changed content, gaps, replacement, shrink, hidden prefix edits and cancellation are rejected", async () => {
    const source = turn(0) + turn(1);
    const conflict = "conflict";
    await fixture(conflict, source, source.replace("答1", "错1"));
    await assert.rejects(readAntigravityRecent(await candidate(conflict), target(conflict), 1), /WINDOW_CONFLICT/u);
    await fixture("gap", turn(0) + turn(2));
    const gap = await readAntigravityRecent(await candidate("gap"), target("gap"), 2);
    assert.equal(gap.partial, true);
    assert.equal(gap.rangeComplete, false);
    assert.deepEqual(gap.rounds.map(round => round.userMessage), ["问2"]);
    assert.equal(gap.logWindow?.startStep, 4);
    assert.equal(gap.logWindow?.endStep, 5);
    assert.equal(gap.logWindow?.hasEarlierSteps, false);
    assert.equal(gap.logWindow?.earlierAnchor, undefined);
    assert.equal(gap.logWindow?.earlierUnavailableReason, "step_conflict");
    assert.equal(gap.logWindow?.conflict?.kind, "step-gap");
    assert.equal(gap.logWindow?.conflict?.olderStep, 1);
    assert.equal(gap.logWindow?.conflict?.newerStep, 4);
    for (const [id, log] of [["gap-split-tail", turn(0) + row(5, "PLANNER_RESPONSE", "答2", { status: "DONE" })], ["repeated", turn(1) + turn(1)], ["broken", turn(0) + "{bad}\n"]]) {
        await fixture(id!, log!);
        await assert.rejects(readAntigravityRecent(await candidate(id!), target(id!), 2), /WINDOW_CONFLICT/u);
    }
    for (const id of ["replace", "truncate", "rewrite-append", "same-size"]) {
        const content = turn(0, "z".repeat(144 * 1024)) + turn(1) + turn(2) + turn(3);
        const file = await fixture(id, content);
        const captured = await candidate(id);
        const saved = await RecentLog.open(captured.files[0]!, {});
        try {
            await saved.witness();
            const line = await saved.lines(65536).next();
            assert.ok(!line.done);
            if (id === "replace") {
                await fs.rename(file, file + ".old");
                await fs.writeFile(file, content);
            } else if (id === "truncate") await fs.truncate(file, 1024);
            else if (id === "rewrite-append") await fs.writeFile(file, content.replace("问0", "错0") + turn(4));
            else await fs.writeFile(file, content.replace("问3", "错3"));
            await assert.rejects(saved.verify(), /WINDOW_CHANGED/u);
        } finally { await saved.close(); }
    }
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(readAntigravityRecent(await candidate("same-size"), target("same-size"), 1,
        { signal: abort.signal }), { name: "AbortError" });
    await assert.rejects(readAntigravityRecent(await candidate("same-size"), target("same-size"), 1,
        { deadlineMs: Date.now() - 1 }), /DEADLINE/u);
});

test("real host checks small paired sources, incomplete last answers, compact tool encodings and edits", async () => {
    const reader = createBinaryHostReader("antigravity", {});
    const inspect = (id: string) => reader.read(target(id), { lastRounds: 1 }, {});
    const pair = turn(0) + turn(1);
    await fixture("two-small", pair, pair);
    assert.equal((await inspect("two-small")).sourceComplete, true);
    await fixture("contradiction", pair, pair.replace("答1", "错1"));
    await assert.rejects(inspect("contradiction"), /WINDOW_CONFLICT/u);
    await assert.rejects(loadAntigravityLocalConversation("contradiction"), /WINDOW_CONFLICT/u);
    await fixture("new-tool", pair + row(4, "USER_INPUT", "unfinished")
        + row(5, "PLANNER_RESPONSE", "work", { status: "DONE", tool_calls: [{ name: "read" }] }));
    const pending = await inspect("new-tool");
    assert.equal(pending.rounds[0]!.userMessage, "问1");
    assert.equal(pending.logWindow?.openTailExcluded, true);
    await fixture("skew", pair, pair + turn(2));
    const skew = await inspect("skew");
    assert.equal(skew.partial, true);
    assert.equal(skew.logWindow?.paired, false);
    assert.equal(skew.rounds.at(-1)!.userMessage, "问1");
    const withArgs = (file: string, flag: boolean | string) => row(0, "USER_INPUT", "run")
        + row(1, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "read", args: { file, flag } }] })
        + row(2, "GENERIC", "result") + row(3, "PLANNER_RESPONSE", "done");
    const primary = withArgs("file-A", true);
    await fixture("tool-encoded", primary, withArgs(JSON.stringify("file-A"), "true"));
    assert.equal((await inspect("tool-encoded")).rounds[0]!.userMessage, "run");
    await fixture("tool-mismatch", primary, withArgs(JSON.stringify("file-B"), "true"));
    await assert.rejects(inspect("tool-mismatch"), /WINDOW_CONFLICT/u);
    await assert.rejects(readAntigravityRecent(await candidate("tool-mismatch"), target("tool-mismatch"), 1), /WINDOW_CONFLICT/u);
});

test("growth before either initial log is pinned reacquires one clean pair without merging old and new", async context => {
    const id = "before-first-page";
    const file = await fixture(id, turn(0) + turn(1), turn(0) + turn(1));
    const second = path.join(path.dirname(file), "transcript.jsonl");
    const earlier = await candidate(id);
    await fs.appendFile(file, turn(2));
    await fs.appendFile(second, turn(2));
    const renewed = await readAntigravityRecent(earlier, target(id), 2);
    assert.equal(renewed.sourceComplete, false);
    assert.equal(renewed.timings?.recaptures, 1);
    assert.deepEqual(renewed.rounds.map(round => round.userMessage), ["问1", "问2"]);
    assert.ok(renewed.warnings?.some(warning => warning.includes("RECAPTURED")));
    assert.equal(earlier.files[0]!.size < (await fs.stat(file)).size, true);
    const witness = RecentLog.prototype.witness;
    let once = true;
    context.mock.method(RecentLog.prototype, "witness", async function (this: InstanceType<typeof RecentLog>, required: boolean) {
        if (this.file.path === second && once) {
            once = false;
            await fs.appendFile(file, turn(3));
            await fs.appendFile(second, turn(3));
        }
        return witness.call(this, required);
    });
    const next = await readAntigravityRecent(await candidate(id), target(id), 2);
    assert.equal(next.timings?.recaptures, 1);
    assert.deepEqual(next.rounds.map(round => round.userMessage), ["问2", "问3"]);
    assert.ok(next.logWindow?.paired);
});

test("a changed prefix during its first hash is not a valid append, even with a matching length", async context => {
    const lstat = fs.lstat;
    for (const rewrite of [true, false]) {
        const id = rewrite ? "during-hash-altered" : "during-hash-clean";
        const file = await fixture(id, turn(0) + turn(1));
        const origin = await candidate(id);
        let checks = 0;
        const intercept = context.mock.method(fs, "lstat", async (...args: Parameters<typeof lstat>) => {
            if (args[0] === file && ++checks === 2) {
                if (rewrite) await fs.writeFile(file, turn(0).replace("问0", "错0") + turn(1) + turn(2));
                else await fs.appendFile(file, turn(2));
            }
            return lstat(...args);
        });
        try {
            const result = readAntigravityRecent(origin, target(id), 1);
            if (rewrite) await assert.rejects(result, /ANTIGRAVITY_WINDOW_CHANGED/u);
            else {
                const first = await result;
                assert.equal(first.rounds[0]!.userMessage, "问1");
                assert.equal(first.logWindow?.appended, true);
            }
            assert.ok(checks >= 2);
        } finally { intercept.mock.restore(); }
    }
});

test("unbounded growth before a snapshot is elected does not cause an unbounded retry", async context => {
    const id = "bounded-reacquire";
    const file = await fixture(id, turn(0));
    const witness = RecentLog.prototype.witness;
    let attempts = 0;
    context.mock.method(RecentLog.prototype, "witness", async function (this: InstanceType<typeof RecentLog>, required: boolean) {
        assert.ok(++attempts <= 3);
        await fs.appendFile(file, turn(attempts));
        return witness.call(this, required);
    });
    await assert.rejects(readAntigravityRecent(await candidate(id), target(id), 1), /ANTIGRAVITY_WINDOW_CHANGED/u);
    assert.equal(attempts, 3);
});

test("a second log advancing cannot discard the first log's established evidence of a rewrite", async context => {
    const id = "paired-rewrite";
    const original = turn(0) + turn(1);
    const file = await fixture(id, original, original);
    const other = path.join(path.dirname(file), "transcript.jsonl");
    const witness = RecentLog.prototype.witness;
    let switched = false;
    context.mock.method(RecentLog.prototype, "witness", async function (this: InstanceType<typeof RecentLog>, required: boolean) {
        if (!switched && this.file.path === other) {
            switched = true;
            const changed = original.replace("问0", "错0") + turn(2);
            await fs.writeFile(file, changed);
            await fs.writeFile(other, changed);
        }
        return witness.call(this, required);
    });
    await assert.rejects(readAntigravityRecent(await candidate(id), target(id), 3), /ANTIGRAVITY_WINDOW_CHANGED/u);
    assert.equal(switched, true);
});

test("growth midway through the first digest only certifies the range observed after revalidation", async context => {
    const id = "new-anchor";
    const body = turn(0, "x".repeat(600 * 1024)) + turn(1);
    const first = await fixture(id, body, body);
    const second = path.join(path.dirname(first), "transcript.jsonl");
    const original = await candidate(id);
    const open = fs.open;
    let changes = 0;
    context.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        const name = String(args[0]);
        if ((name === first || name === second) && args[1] === "r") {
            const read = handle.read;
            let firstPage = true;
            context.mock.method(handle, "read", async (...params: Parameters<typeof read>) => {
                const result = await Reflect.apply(read, handle, params);
                if (firstPage) {
                    firstPage = false;
                    const changed = body.replace("问1", "新1") + turn(2);
                    await fs.writeFile(name, changed);
                    changes++;
                }
                return result;
            });
        }
        return handle;
    });
    const result = await readAntigravityRecent(original, target(id), 1, {}, async () => {
        throw new Error("Antigravity JSONL grew during projection");
    });
    assert.equal(changes, 2);
    assert.equal(result.sourceComplete, false);
    assert.equal(result.partial, true);
    assert.ok(result.warnings!.some(note => note.includes("ANTIGRAVITY_WINDOW_REVALIDATED")));
    assert.ok(!result.warnings!.some(note => note.includes("原有前缀校验一致")));
    assert.equal(result.rounds.at(-1)!.userMessage, "新1");
});

test("an old unwitnessed log can be rediscovered when both logs begin growing", async context => {
    const id = "quiet-first";
    const body = turn(0, "s".repeat(540 * 1024)) + turn(1);
    const first = await fixture(id, body, body);
    const second = path.join(path.dirname(first), "transcript.jsonl");
    const old = new Date(Date.now() - 600_000);
    await fs.utimes(first, old, old);
    const witness = RecentLog.prototype.witness;
    let once = true;
    context.mock.method(RecentLog.prototype, "witness", async function (this: InstanceType<typeof RecentLog>, required: boolean) {
        if (this.file.path === second && once) {
            once = false;
            await fs.appendFile(first, turn(2));
            await fs.appendFile(second, turn(2));
        }
        return witness.call(this, required);
    });
    const result = await readAntigravityRecent(await candidate(id), target(id), 1);
    assert.equal(result.rounds[0]!.userMessage, "问2");
    assert.equal(result.timings?.recaptures, 1);
});

test("a mixed snapshot cannot skip the captured transcript witness", async () => {
    const id = "mixed-modified";
    const content = turn(0) + turn(1);
    const first = await fixture(id, content);
    await fs.mkdir(path.join(gui, "conversations"), { recursive: true });
    await fs.writeFile(path.join(gui, "conversations", id + ".db"), "placeholder");
    await assert.rejects(readAntigravityRecent(await candidate(id), target(id), 1, {}, async () => {
        await fs.writeFile(first, content.replace("问1", "错1") + turn(2));
        return { revision: "new-projection", rounds: [], sourceComplete: true };
    }), /ANTIGRAVITY_WINDOW_CHANGED/u);
});

test("a held handle cannot adopt a replacement prefix before its witness is established", async () => {
    const id = "early-write";
    const file = await fixture(id, turn(0) + turn(1));
    const before = await candidate(id);
    const log = await RecentLog.open(before.files[0]!, {});
    try {
        await fs.writeFile(file, turn(0).replace("问0", "换0") + turn(1) + turn(2));
        await assert.rejects(log.witness(true), /WINDOW_CHANGED/u);
    } finally { await log.close(); }
});

test("leading blank lines, clipped anchors and original step IDs keep useful ranges without overstating coverage", async () => {
    const id = "blank";
    const filename = await fixture(id, "\ufeff\n\n" + turn(0) + turn(1));
    const read = async (amount: number) => readAntigravityRecent(await candidate(id), target(id), amount);
    assert.equal((await read(3)).rounds.length, 2);
    const latest = async () => projectHostCorpus(target(id), await read(1), { lastRounds: 1 }, {}).messages[0]!;
    const first = await latest();
    await fs.appendFile(filename, turn(2));
    const second = await latest();
    assert.notEqual(first.id, second.id);
    assert.equal(first.position.ordinal, 2);
    assert.equal(second.position.ordinal, 4);
    const clippedUser = row(0, "USER_INPUT", "brief", { truncated_fields: ["content"] }) + row(1, "PLANNER_RESPONSE", "done");
    await fixture("both-clipped", clippedUser, clippedUser);
    const both = await readAntigravityRecent(await candidate("both-clipped"), target("both-clipped"), 1);
    assert.equal(both.partial, true);
    assert.equal(both.logWindow?.paired, false);
    await fixture("out-of-window", clippedUser + turn(1));
    const unaffected = await readAntigravityRecent(await candidate("out-of-window"), target("out-of-window"), 1);
    assert.equal(unaffected.partial, false);
});

test("a stable database can supply the latest complete round beyond a large log", async () => {
    const id = "stable-mixed";
    await fixture(id, turn(0, "w".repeat(1152 * 1024)) + turn(1));
    const { DatabaseSync } = await import("node:sqlite");
    await fs.mkdir(path.join(gui, "conversations"), { recursive: true });
    const database = new DatabaseSync(path.join(gui, "conversations", id + ".db"));
    try {
        database.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB); CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT)");
        database.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run("source", id);
        const put = database.prepare("INSERT INTO steps VALUES(?,?,0,?)");
        for (const [index, content] of ["old0", "old1", "old2", "old3", "db-user", "db-reply"].entries()) {
            const bytes = Buffer.from(content);
            const body = Buffer.concat([Buffer.from([index % 2 ? 0xa2 : 0x9a, 1, bytes.length + 2, 10, bytes.length]), bytes]);
            put.run(index, index % 2 ? 1 : 14, body);
        }
    } finally { database.close(); }
    const snapshot = await createBinaryHostReader("antigravity", {}).read(target(id), { lastRounds: 1 }, {});
    assert.equal(snapshot.rounds.at(-1)!.userMessage, "db-user");
    assert.equal(snapshot.rounds.at(-1)!.aiResponses[0]!.response, "db-reply");
    assert.equal(snapshot.sourceComplete, true);
    assert.equal(snapshot.roundNumbering, "absolute");
});

test("a real SQLite checkpoint between discovery and WAL open refreshes the entire latest snapshot once", async context => {
    const id = "recent-checkpoint";
    await fixture(id, turn(0) + turn(1));
    const { DatabaseSync } = await import("node:sqlite");
    await fs.mkdir(path.join(gui, "conversations"), { recursive: true });
    const filename = path.join(gui, "conversations", id + ".db");
    const database = new DatabaseSync(filename);
    let checkpoints = 0;
    try {
        database.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB); CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT)");
        database.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run("source", id);
        const put = database.prepare("INSERT INTO steps VALUES(?,?,0,?)");
        for (const [index, content] of ["old0", "old1", "old2", "old3", "db-question", "db-answer"].entries()) {
            const bytes = Buffer.from(content);
            const body = Buffer.concat([Buffer.from([index % 2 ? 0xa2 : 0x9a, 1, bytes.length + 2, 10, bytes.length]), bytes]);
            put.run(index, index % 2 ? 1 : 14, body);
        }
        assert.ok((await fs.stat(filename + "-wal")).size > 0);
        const open = streams.createReadStream;
        context.mock.method(streams, "createReadStream", (...args: Parameters<typeof open>) => {
            if (args[0] === filename + "-wal" && checkpoints === 0) {
                database.close();
                checkpoints++;
                assert.equal(streams.existsSync(filename + "-wal"), false);
            }
            return open(...args);
        });
        const result = await createBinaryHostReader("antigravity", {}).read(target(id), { lastRounds: 3, retryAntigravityWal: true }, {});
        assert.equal(checkpoints, 1);
        assert.equal(result.rounds.length, 3);
        assert.equal(result.rounds.at(-1)!.userMessage, "db-question");
        assert.equal(result.rounds.at(-1)!.aiResponses[0]!.response, "db-answer");
        assert.equal(result.sourceComplete, true);
        assert.equal(result.timings?.walRefreshes, 1);
        assert.equal(streams.existsSync(filename + "-wal"), false);
    } finally {
        if (!checkpoints) database.close();
    }
});

test("a disappearing WAL never retries another file, full reads, permission failures or cancelled reads", async context => {
    const id = "wal-boundary";
    await fixture(id, turn(0));
    const filename = path.join(gui, "conversations", id + ".db");
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, "metadata");
    const wal = filename + "-wal";
    await fs.writeFile(wal, "not empty");
    const open = streams.createReadStream;
    let attempts = 0;
    let failure = Object.assign(new Error("missing"), { code: "ENOENT", syscall: "open", path: wal });
    context.mock.method(streams, "createReadStream", (...args: Parameters<typeof open>) => {
        if (args[0] === wal) {
            attempts++;
            throw failure;
        }
        return open(...args);
    });
    const reader = createBinaryHostReader("antigravity", {});
    const latest = { lastRounds: 1, retryAntigravityWal: true } as const;
    const recent = () => reader.read(target(id), latest, {});
    await assert.rejects(recent(), /ANTIGRAVITY_WINDOW_CHANGED/u);
    assert.equal(attempts, 2);
    attempts = 0;
    await assert.rejects(reader.read(target(id), undefined, {}), error => error === failure);
    assert.equal(attempts, 1);
    attempts = 0;
    await assert.rejects(reader.read(target(id), { lastRounds: 1 }, {}), error => error === failure);
    assert.equal(attempts, 1);
    attempts = 0;
    const { createHostCorpusProvider } = await import("../src/conversation-corpus-reader-hosts.js");
    const provider = createHostCorpusProvider("antigravity", { cacheRoot: path.join(root, "empty-fixed"),
        backend: { list: async () => [target(id)], read: reader.read } });
    await assert.rejects(provider.readRounds(target(id), { lastRounds: 1, revision: "not-in-cache" }), error => error === failure);
    assert.equal(attempts, 1);
    attempts = 0;
    await assert.rejects(reader.read(target(id), latest, { isCancelled: () => attempts > 0 }), { name: "AbortError" });
    assert.equal(attempts, 1);
    attempts = 0;
    const now = Date.now;
    const deadlineAt = now() + 60_000;
    const clock = context.mock.method(Date, "now", () => attempts > 0 ? deadlineAt : now());
    try {
        await assert.rejects(reader.read(target(id), latest, { deadlineAt }), /ANTIGRAVITY_LOCAL_DEADLINE/u);
        assert.equal(attempts, 1);
    } finally { clock.mock.restore(); }
    for (const change of [{ path: wal + ".other.db-wal" }, { code: "EACCES" }, { syscall: "stat" }]) {
        attempts = 0;
        failure = Object.assign(new Error("expected"), { code: "ENOENT", syscall: "open", path: wal }, change);
        await assert.rejects(recent(), error => error === failure);
        assert.equal(attempts, 1);
    }
});

test("WAL rotation cannot hide a lost database or replace the database or transcript", async context => {
    const open = streams.createReadStream;
    const reader = createBinaryHostReader("antigravity", {});
    for (const scenario of ["db-missing", "db-replaced", "log-replaced"]) {
        const log = await fixture(scenario, turn(0));
        const database = path.join(gui, "conversations", scenario + ".db");
        await fs.mkdir(path.dirname(database), { recursive: true });
        await fs.writeFile(database, "metadata");
        const wal = database + "-wal";
        await fs.writeFile(wal, "pending");
        let switches = 0;
        const interception = context.mock.method(streams, "createReadStream", (...args: Parameters<typeof open>) => {
            if (args[0] === wal && switches++ === 0) {
                streams.renameSync(wal, wal + ".old");
                const file = scenario === "log-replaced" ? log : database;
                streams.renameSync(file, file + ".old");
                if (scenario !== "db-missing") streams.copyFileSync(file + ".old", file);
            }
            return open(...args);
        });
        try {
            await assert.rejects(reader.read(target(scenario), { lastRounds: 1, retryAntigravityWal: true }, {}),
                /ANTIGRAVITY_WINDOW_CHANGED/u, scenario);
            assert.equal(switches, 1);
        } finally { interception.mock.restore(); }
    }
});

test("a split UTF-8 ending is recoverable but a concatenated JSON line is not", async () => {
    const id = "split-codepoint";
    const raw = row(4, "USER_INPUT", "待写入");
    const bytes = Buffer.from(raw);
    const end = bytes.indexOf(Buffer.from("待")) + 1;
    const file = await fixture(id, turn(0) + turn(1));
    await fs.appendFile(file, bytes.subarray(0, end));
    const pending = await createBinaryHostReader("antigravity", {}).read(target(id), { lastRounds: 1 }, {});
    assert.equal(pending.rounds.at(-1)!.userMessage, "问1");
    assert.equal(pending.logWindow?.openTailExcluded, true);
    assert.equal(pending.partial, true);

    for (const delimiter of ["", "\n", "\r\n"]) {
        const withoutDelimiter = "unterminated-" + delimiter.length;
        const log = await fixture(withoutDelimiter, (turn(0) + turn(1)).trimEnd());
        const active = readAntigravityRecent(await candidate(withoutDelimiter), target(withoutDelimiter), 1, {}, async () => {
            await fs.appendFile(log, delimiter + turn(2));
            throw new Error("Antigravity JSONL grew during projection");
        });
        if (delimiter) assert.equal((await active).rounds.at(-1)!.userMessage, "问1");
        else await assert.rejects(active, /WINDOW_CHANGED/u);
    }
});

test("failure to certify a latest window does not replace or preclude a strict fetch", async () => {
    const conversation = target("no-tail-anchor");
    const payload: ProgressiveTaskPayload = { taskId: "progressive-22222222-2222-4222-8222-222222222222", version: 1,
        request: { ownerId: "synthetic-caller", dataChain: "antigravity", conversationId: conversation.id,
            direction: "latest", initialRounds: 3, fullFetchCache: true, buildFull: true, messageRoles: ["user", "assistant"] },
        directory: path.join(root, "no-window") };
    const result = JSON.parse(await executeHostProgressivePreparation(payload, { isCancelled: () => false, onActive: () => {},
        onProgress: async () => {}, provider: { list: async () => [conversation], readFast: async () => { throw new Error("ANTIGRAVITY_WINDOW_PENDING: no finished round"); },
            readRounds: async () => { throw new Error("unexpected readRounds"); }, read: async () => { throw new Error("unexpected full read"); } } }));
    assert.equal(result.continueFull, true);
    assert.equal(result.ready.phase, "full-cache");
    assert.equal(result.ready.requestedRangeComplete, false);
    assert.equal(result.ready.current, undefined);
});

test("a replaced WAL handle is re-resolved once, a persistent failure is not treated as absence", async context => {
    const relative = "swap.db-wal";
    const filename = path.join(gui, relative);
    await fs.mkdir(gui, { recursive: true });
    await fs.writeFile(filename, "nonempty");
    const original = fs.realpath;
    let failures = 0;
    context.mock.method(fs, "realpath", async (requested: string) => {
        if (path.resolve(requested) === filename && ++failures !== 2) throw Object.assign(new Error("stale handle"), { code: "EBADF" });
        return original(requested);
    });
    const resolved = await antigravitySourceFile(gui, relative, "db");
    assert.equal(resolved?.size, 8);
    assert.equal(failures, 2);
    await assert.rejects(antigravitySourceFile(gui, relative, "db"), { code: "EBADF" });
    assert.equal(failures, 4);
});

test("paired logs use the full version, never an abridgment, and keep roles and annotations", async () => {
    const id = "paired";
    const user = row(0, "USER_INPUT", "原文", { annotations: [{ selected_text: "原", comment: "注" }] });
    const end = row(2, "MODEL_RESPONSE", "final");
    await fixture(id, user + row(1, "GENERIC", "long ".repeat(20_000)) + end,
        user + row(1, "GENERIC", "long", { truncated_fields: ["content"] }) + end);
    const result = await readAntigravityRecent(await candidate(id), target(id), 1);
    assert.ok(result.rounds[0]!.toolCalls[0]!.resultFull!.length > 65536);
    const projection = projectHostCorpus(target(id), result, { lastRounds: 1 }, { messageRoles: ["user"] });
    assert.equal(projection.messages.length, 1);
    assert.equal(projection.messages[0]!.role, "user");
    assert.ok(projection.rounds![0]!.userMessages![0]!.annotations!.length);
    await assert.rejects(readAntigravityRecent(await candidate(id), target(id), 1, { maxBytes: 100 }), /WINDOW_BUDGET/u);
    await assert.rejects(readAntigravityRecent(await candidate(id), target(id), 1, { maxLineBytes: 40 }), /LINE_BUDGET/u);
});
