import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { activity, agentHeader, answer, quote, rollout, serialize, thread, turn, unknown } from "./read-1350-fixtures.js";
import type { CodexHistoryWindowRange } from "../src/codex-history-window.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "personal-page-"));
const home = path.join(root, "home");
await fs.mkdir(home);
Object.assign(process.env, { MEMORY_STORE_DATA_ROOT: path.join(root, "data"), CODEX_HOME: home, HOME: home, USERPROFILE: home,
    MEMORY_STORE_LIFECYCLE_ENABLED: "false", MEMORY_STORE_AUTO_RECORD: "0", MEMORY_STORE_ENABLE_DUPLICATE_RETIREMENT: "0" });
test.after(() => fs.rm(root, { recursive: true, force: true }));
const { readCodexHistoryWindow } = await import("../src/codex-history-window.js");
const users = (page: CodexHistoryWindowRange) => page.messages.filter(item => item.role === "user")
    .map(item => [item.text, item.interactionOrigin?.kind]);
const collab = agentHeader + "\n\n收到测试请求\n\n消息 ID：fixture";
const history = [...turn("old-A", "one"), ...turn("same", "two", false, true), unknown("legacy"), answer("unverified"),
    ...turn(collab, "bridge", true, true), ...turn("same", "three"), ...turn(quote, "four")];

test("personal pages preserve distinct inputs, unknown origins, mirrors and explicit quotes", async () => {
    const { options } = await rollout(path.join(root, "main"), history);
    const last = await readCodexHistoryWindow(options);
    assert.deepEqual(users(last), [["same", "personal"], [quote, "personal"]]);
    assert.ok(last.earlierAnchor);
    const prior = await readCodexHistoryWindow({ ...options, earlierAnchor: last.earlierAnchor });
    assert.deepEqual(users(prior), [["old-A", "personal"], ["same", "personal"], ["legacy", "unknown"]]);
    assert.equal(prior.earlierAnchor, undefined);
    assert.equal(prior.interactionCoverage?.earlierPage, true);
    assert.equal(prior.interactionCoverage?.verificationBytes, 0);
    assert.deepEqual(users(await readCodexHistoryWindow({ ...options, earlierAnchor: last.earlierAnchor })), users(prior));
});

for (const parts of [2, 3]) {
    test(`a personal page resumes by segment identity across ${parts} adopted files`, async () => {
        const folder = path.join(root, "adopted-" + parts);
        const parent = await rollout(folder, [...turn("root-one", "r1"), ...turn("root-two", "r2")]);
        let previousFile = parent.file;
        let previousId = thread;
        let ordinal = parent.data.trimEnd().split("\n").length;
        const expected = ["root-one", "root-two"];
        const replies = ["answer/r1", "answer/r2"];
        for (let level = 1; level < parts; level++) {
            const id = level === 1 ? "40000000-0000-4000-8000-000000001350" : "50000000-0000-4000-8000-000000001350";
            const file = path.join(folder, "rollout-2026-12-29T01-00-00-" + thread + "_" + id + ".jsonl");
            const meta = { type: "session_meta", payload: { id: thread, source: "vscode", cwd: folder,
                history_base: { thread_id: previousId, end_ordinal_exclusive: ordinal, end_byte_offset: (await fs.stat(previousFile)).size } } };
            const rows = [meta, ...turn("older-" + level, "prior-" + level, false, true),
                ...turn("newer-" + level, "last-" + level)];
            await fs.writeFile(file, serialize(rows, ordinal));
            ordinal += rows.length;
            previousFile = file;
            previousId = id;
            expected.push("older-" + level, "newer-" + level);
            replies.push("answer/prior-" + level, "answer/last-" + level);
        }
        const options = { ...parent.options, sourcePath: previousFile, maxRounds: 1 };
        const newest = await readCodexHistoryWindow(options);
        const anchor = newest.earlierAnchor;
        assert.ok(anchor?.deferred);
        const original = JSON.stringify(anchor);
        let page = newest;
        const retrieved: string[] = [];
        const observations: number[] = [];
        const actualReplies: string[] = [];
        for (let counter = 0; counter <= expected.length && page; counter++) {
            assert.equal(page.interactionCoverage?.matched, 1);
            retrieved.unshift(...users(page).map(([text]) => text!));
            observations.push(page.source.snapshot.segments.length);
            actualReplies.unshift(...page.messages.filter(message => message.role === "assistant").map(message => message.text));
            if (!page.earlierAnchor) break;
            page = await readCodexHistoryWindow({ ...options, earlierAnchor: page.earlierAnchor });
        }
        assert.deepEqual(retrieved, expected);
        assert.deepEqual(actualReplies, replies);
        assert.equal(page.earlierAnchor, undefined);
        assert.ok(observations.includes(parts));
        assert.equal(JSON.stringify(anchor), original);
        assert.deepEqual(users(await readCodexHistoryWindow({ ...options, earlierAnchor: anchor })), [[expected.at(-2), "personal"]]);
    });
}

test("every record cut keeps one verified copy of each input and reply, even through multiple empty pages", async () => {
    const { options } = await rollout(path.join(root, "bounded"), [...history, ...Array.from({ length: 34 }, () => activity())]);
    const expected = await readCodexHistoryWindow({ ...options, maxRounds: 12 });
    const messages = (page: CodexHistoryWindowRange) => page.messages.map(message => [message.position.ordinal, message.role, message.text, message.interactionOrigin?.kind]);
    for (const budget of [3, 4, 5, 7, 8, 9, 10, 12, 16]) {
        const seen = [];
        let emptyPages = 0;
        let page = await readCodexHistoryWindow({ ...options, interactionRecordBudget: budget });
        for (let pass = 0; ; pass++) {
            assert.ok(pass < 60, "page sequence must make progress");
            if (!page.rounds.length) emptyPages++;
            seen.unshift(...messages(page));
            assert.ok(page.progress.recordsRead <= budget);
            if (!page.earlierAnchor) break;
            const prior = await readCodexHistoryWindow({ ...options, interactionRecordBudget: budget, earlierAnchor: page.earlierAnchor });
            if (prior.earlierAnchor) assert.ok(prior.earlierAnchor.endByte < page.earlierAnchor.endByte);
            page = prior;
        }
        assert.ok(emptyPages >= 2);
        assert.deepEqual(seen, messages(expected), "record budget " + budget);
    }
});

test("a physical scan above 48 MiB advances through tool and compaction records without copying their bodies", async () => {
    const initial = turn("past the tool stream", "origin");
    const { options, file } = await rollout(path.join(root, "large"), initial);
    const unit = 1024 * 1024;
    const block = activity("x".repeat(3 * unit));
    for (let index = 0; index < 17; index++) {
        await fs.appendFile(file, serialize([block], initial.length + 1 + index));
    }
    await fs.appendFile(file, serialize([{ type: "compacted", payload: { guardian_history: ["y".repeat(5 * unit)] } }], initial.length + 18));
    const size = (await fs.stat(file)).size;
    const latest = await readCodexHistoryWindow(options);
    assert.ok(size > 48 * unit);
    assert.equal(latest.interactionCoverage?.limit, "bytes");
    assert.equal(latest.interactionCoverage?.matched, 0);
    assert.ok(latest.earlierAnchor);
    assert.ok(JSON.stringify(latest.earlierAnchor).length < 2048);
    const previous = await readCodexHistoryWindow({ ...options, earlierAnchor: latest.earlierAnchor });
    assert.deepEqual(users(previous), [["past the tool stream", "personal"]]);
    assert.equal(previous.earlierAnchor, undefined);
    assert.equal(previous.interactionCoverage?.verificationBytes, 0);
    assert.ok(latest.progress.bytesRead <= 48 * unit);
    assert.ok(previous.progress.bytesRead < size - latest.progress.bytesRead + 4 * unit);
});

test("append keeps the old boundary, prefix rewrite plus growth, replacement, truncation and cancellation stop", async () => {
    for (const mode of ["append", "rewrite", "replace", "truncate", "cancel", "wrong-source"]) {
        const { file, data, options } = await rollout(path.join(root, mode), history);
        const { earlierAnchor } = await readCodexHistoryWindow(options);
        assert.ok(earlierAnchor);
        const before = { ...options, earlierAnchor };
        const next = serialize(turn("new-only", "fifth"), history.length + 1);
        if (mode === "append") {
            await fs.appendFile(file, next);
            const page = await readCodexHistoryWindow(before);
            assert.deepEqual(users(page).map(entry => entry[0]), ["old-A", "same", "legacy"]);
            assert.ok(page.interactionCoverage!.verificationBytes! >= Buffer.byteLength(data));
            assert.equal(users(await readCodexHistoryWindow(options)).at(-1)?.[0], "new-only");
        } else if (mode === "cancel") {
            await assert.rejects(readCodexHistoryWindow({ ...before, isCancelled: () => true }), /cancel/i);
        } else {
            if (mode === "rewrite") await fs.writeFile(file, data.replace("old-A", "old-B") + next);
            if (mode === "replace") { await fs.rename(file, file + ".saved"); await fs.writeFile(file, data + next); }
            if (mode === "truncate") await fs.truncate(file, Math.floor(data.length / 2));
            if (mode === "wrong-source") earlierAnchor.layout = "0".repeat(64);
            await assert.rejects(readCodexHistoryWindow(before), /CODEX_PAGE_CHANGED/);
        }
    }
});
