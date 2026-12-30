import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { CorpusConversation, CorpusMessageRole, CorpusReadControl } from "../src/conversation-corpus-types.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-search-growth-"));
const previousRoot = process.env.MEMORY_STORE_DATA_ROOT;
process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "data");
after(() => {
    if (previousRoot === undefined) delete process.env.MEMORY_STORE_DATA_ROOT;
    else process.env.MEMORY_STORE_DATA_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
});
const { createCodexCorpusProvider } = await import("../src/conversation-corpus-reader-codex.ts");
const line = (event: object) => JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", ...event }) + "\n";
const child = { subagent: { thread_spawn: { parent_thread_id: randomUUID() } } };
function turn(label: string) {
    return line({ type: "event_msg", payload: { type: "user_message", message: label } })
        + line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: label + "-reply" }] } });
}

function fixture(inherit = false, source: unknown = "cli") {
    const directory = fs.mkdtempSync(path.join(root, "case-"));
    const codexHome = path.join(directory, "codex");
    const sessions = path.join(codexHome, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const id = randomUUID();
    const baseId = randomUUID();
    const rollout = (rolloutId: string) => path.join(sessions, "rollout-2026-01-01T00-00-00-" + id + "_" + rolloutId + ".jsonl");
    const base = rollout(baseId);
    const leaf = rollout(randomUUID());
    const head = (origin: unknown, parent?: object) => line({ type: "session_meta", payload: { id, source: origin, history_base: parent } });
    const prefix = head("cli") + turn("parent");
    if (inherit) fs.writeFileSync(base, prefix + turn("not-adopted"));
    const parent = inherit ? { thread_id: baseId, end_ordinal_exclusive: 3, end_byte_offset: Buffer.byteLength(prefix) } : undefined;
    const original = head(source, parent) + turn("alpha");
    fs.writeFileSync(leaf, original);
    const conversation: CorpusConversation = { source: "codex", id, workspace: directory, title: "synthetic", rolloutPath: leaf };
    const provider = createCodexCorpusProvider({ codexHome, cacheRoot: path.join(directory, "cache"), listThreads: async () => [] });
    const read = (control: CorpusReadControl) => provider.read(conversation, control);
    return { conversation, provider, read, original, head, leaf, base, codexHome };
}

function duringHeaders(mutate: () => void): CorpusReadControl {
    let changed = false;
    return { onProgress(progress) {
        if (progress.phase !== "role-proof-headers" || changed) return;
        changed = true;
        mutate();
    } };
}

for (const inherit of [false, true]) {
    for (const messageRoles of [["user"], ["assistant"], ["user", "assistant"]] as CorpusMessageRole[][]) {
        test("growth before body scan keeps requested roles: " + (inherit ? "inherited " : "single ") + messageRoles, async () => {
            const sample = fixture(inherit);
            const result = await sample.read({
                ...duringHeaders(() => fs.appendFileSync(sample.leaf, turn("beta"))),
                messageRoles,
            });
            const expected = [...(inherit ? ["parent"] : []), "alpha", "beta"]
                .flatMap(label => messageRoles.map(role => role === "user" ? label : label + "-reply"));
            assert.deepEqual(result.messages.map(message => message.text), expected);
            assert.ok(result.warnings.includes("codex_body_rescanned_after_source_growth"));
            assert.equal(result.complete, true);
            assert.ok(!result.revision.startsWith("role-excluded:"));
            const cached = await sample.read({ messageRoles });
            assert.equal(cached.revision, result.revision);
            assert.deepEqual(cached.messages, result.messages);
        });
    }
}

test("growth discards old body and provisional chunks, even after a same-length edit", async () => {
    const sample = fixture();
    const old = await sample.read({});
    fs.appendFileSync(sample.leaf, turn("bravo"));
    const chunks: string[] = [];
    const current = await sample.read({
        ...duringHeaders(() => fs.writeFileSync(sample.leaf, sample.original.replaceAll("alpha", "gamma") + turn("bravo") + turn("delta"))),
        onChunk: chunk => { chunks.push(...chunk.messages.map(message => message.text)); },
    });
    const expected = ["gamma", "gamma-reply", "bravo", "bravo-reply", "delta", "delta-reply"];
    assert.notEqual(old.revision, current.revision);
    assert.equal(current.timings?.incrementalReplay, 0);
    assert.deepEqual(chunks, expected);
    assert.deepEqual(current.messages.map(message => message.text), expected);
});

test("an incomplete appended record is not a message and the next read can finish it", async () => {
    const sample = fixture();
    const next = turn("bravo");
    const first = await sample.read(duringHeaders(() => fs.appendFileSync(sample.leaf, next.slice(0, 26))));
    assert.deepEqual(first.messages.map(message => message.text), ["alpha", "alpha-reply"]);
    fs.appendFileSync(sample.leaf, next.slice(26));
    const second = await sample.read({});
    assert.deepEqual(second.messages.map(message => message.text), ["alpha", "alpha-reply", "bravo", "bravo-reply"]);
    assert.notEqual(first.revision, second.revision);
});

test("a mixed chain keeps adopted main turns and excludes child prompts", async () => {
    const sample = fixture(true, child);
    const result = await sample.read(duringHeaders(() => fs.appendFileSync(sample.leaf, turn("child-only"))));
    assert.deepEqual(result.messages.map(message => message.text), ["parent", "parent-reply"]);
});

for (const change of ["truncate", "replace", "role", "ancestor", "replica", "pure-child", "same-size"]) {
    test("never publish a stale role decision: " + change, async () => {
        const sample = fixture(change === "ancestor", change === "pure-child" ? child : "cli");
        let chunks = 0;
        await assert.rejects(sample.read({
            ...duringHeaders(() => {
                if (change === "truncate") return fs.writeFileSync(sample.leaf, sample.head("cli"));
                if (change === "replace") {
                    fs.renameSync(sample.leaf, sample.leaf + ".old");
                    return fs.writeFileSync(sample.leaf, sample.original + turn("replaced"));
                }
                if (change === "role") return fs.writeFileSync(sample.leaf, sample.head(child) + turn("secret") + turn("other"));
                if (change === "same-size") {
                    fs.writeFileSync(sample.leaf, sample.original.replaceAll("alpha", "omega"));
                    fs.utimesSync(sample.leaf, 1000, 1000);
                    return;
                }
                if (change === "ancestor") fs.appendFileSync(sample.base, turn("outside"));
                if (change === "replica") fs.writeFileSync(sample.leaf + ".zst", "invalid");
                fs.appendFileSync(sample.leaf, turn("changed"));
            }),
            onChunk: () => { chunks++; },
        }), /changed|replica/iu);
        assert.equal(chunks, 0);
        assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
    });
}

for (const source of ["cli", child]) {
    test("a pending " + (source === child ? "child proof" : "body") + " is not cached before inventory validation", async () => {
        const sample = fixture(false, source);
        const checks: import("../src/conversation-corpus-types.ts").CorpusInventoryCheck[] = [];
        await sample.read({ queueInventoryCheck: check => { checks.push(check); } });
        assert.equal(checks.length, 1);
        const check = checks[0]!;
        assert.ok(check.publish);
        assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
        const inventory = await check.load(() => false);
        assert.equal(await check.matches(inventory), true);
        fs.renameSync(sample.leaf, sample.leaf + ".old");
        fs.writeFileSync(sample.leaf, sample.original);
        assert.equal(await check.matches(inventory), false);
        assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
    });
}

test("an interrupted inventory lookup cannot cancel another caller or create a cached result", async () => {
    const sample = fixture();
    let checks = 0;
    const aborted = sample.read({ inventorySession: {}, isCancelled: () => ++checks > 2 });
    const active = sample.read({ inventorySession: {} });
    const results = await Promise.allSettled([aborted, active]);
    assert.equal(results[0].status, "rejected");
    assert.equal(results[0].reason.name, "AbortError");
    assert.equal(results[1].status, "fulfilled");
    assert.deepEqual(results[1].value.messages.map(message => message.text), ["alpha", "alpha-reply"]);
});

test("cancel after first header stops without starting a body scan", async () => {
    const sample = fixture(true);
    let cancelled = false;
    await assert.rejects(sample.read({
        ...duringHeaders(() => { fs.appendFileSync(sample.leaf, turn("after")); cancelled = true; }),
        isCancelled: () => cancelled,
        onChunk: () => assert.fail("no body before cancellation"),
    }), { name: "AbortError" });
});

for (const phase of ["role-proof-headers", "codex_body_projection"]) {
    test("cross-directory replica during " + phase + " is rejected on this call and the next", async () => {
        const sample = fixture();
        const archive = path.join(sample.codexHome, "archived_sessions");
        fs.mkdirSync(archive);
        const { zstdCompressSync } = await import("node:zlib");
        let changed = false;
        await assert.rejects(sample.read({ onProgress(progress) {
            if (changed) return;
            if (phase === "codex_body_projection" && progress.phase === "role-proof-headers") fs.appendFileSync(sample.leaf, turn("bravo"));
            if (progress.phase !== phase) return;
            changed = true;
            fs.appendFileSync(sample.leaf, turn("delta"));
            fs.writeFileSync(path.join(archive, path.basename(sample.leaf) + ".zst"), zstdCompressSync(Buffer.from(sample.head(child) + turn("other"))));
        } }), /replica|changed/iu);
        assert.ok(changed);
        assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
        await assert.rejects(sample.read({}), /replica|changed/iu);
    });
}

test("body boundary stays fixed through an additional append, then the next search sees it", async () => {
    const sample = fixture();
    const first = await sample.read({ onProgress(progress) {
        if (progress.phase === "role-proof-headers") fs.appendFileSync(sample.leaf, turn("bravo"));
        if (progress.phase === "codex_body_projection") fs.appendFileSync(sample.leaf, turn("delta"));
    } });
    const initial = ["alpha", "alpha-reply", "bravo", "bravo-reply"];
    assert.deepEqual(first.messages.map(message => message.text), initial);
    const second = await sample.read({});
    assert.deepEqual(second.messages.map(message => message.text), [...initial, "delta", "delta-reply"]);
});

test("an introduced replica is not ignored when the body size stays fixed after the header retry", async () => {
    const sample = fixture();
    const archive = path.join(sample.codexHome, "archived_sessions");
    fs.mkdirSync(archive);
    const { zstdCompressSync } = await import("node:zlib");
    await assert.rejects(sample.read({ onProgress(progress) {
        if (progress.phase === "role-proof-headers") fs.appendFileSync(sample.leaf, turn("bravo"));
        if (progress.phase === "codex_projection_publish") {
            fs.writeFileSync(path.join(archive, path.basename(sample.leaf) + ".zst"), zstdCompressSync(Buffer.from(sample.head(child))));
        }
    } }), /replica inventory changed during body scan/u);
    assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
});

test("a changed inherited segment cannot be published with a recaptured main log", async () => {
    const sample = fixture(true);
    await assert.rejects(sample.read({ onProgress(progress) {
        if (progress.phase === "role-proof-headers") fs.appendFileSync(sample.leaf, turn("delta"));
        if (progress.phase === "codex_projection_publish") fs.appendFileSync(sample.base, turn("outside"));
    } }), /ancestor changed/u);
    assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
});

test("an expired caller deadline does not grant time for another header check", async () => {
    const sample = fixture();
    await assert.rejects(sample.read({ deadlineAt: Date.now() - 1, onProgress: () => assert.fail("unexpected progress") }),
        { name: "AbortError" });
});

test("a conflict appearing only at publication cannot be trusted on a quiet source", async () => {
    const sample = fixture();
    const archive = path.join(sample.codexHome, "archived_sessions");
    const { zstdCompressSync } = await import("node:zlib");
    await assert.rejects(sample.read({ onProgress(progress) {
        if (progress.phase !== "codex_projection_publish") return;
        fs.mkdirSync(archive);
        fs.writeFileSync(path.join(archive, path.basename(sample.leaf) + ".zst"), zstdCompressSync(Buffer.from(sample.head(child))));
    } }), /replica|changed/iu);
    assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
    await assert.rejects(sample.read({}), /replica|changed/iu);
});

for (const warmed of [false, true]) {
    test("pure child exclusion checks archived copies with " + (warmed ? "a warm" : "a cold") + " catalog", async () => {
        const sample = fixture(false, child);
        const archive = path.join(sample.codexHome, "archived_sessions");
        const { zstdCompressSync } = await import("node:zlib");
        const introduce = () => {
            fs.mkdirSync(archive);
            fs.writeFileSync(path.join(archive, path.basename(sample.leaf) + ".zst"), zstdCompressSync(Buffer.from(sample.head("cli"))));
        };
        if (warmed) {
            assert.deepEqual((await sample.read({})).messages, []);
            introduce();
            assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
        }
        await assert.rejects(sample.read(warmed ? {} : duringHeaders(introduce)), /replica|changed/iu);
        assert.equal(await sample.provider.readCached!(sample.conversation, {}), null);
    });
}
