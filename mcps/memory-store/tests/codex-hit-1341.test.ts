import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { zstdCompressSync } from "node:zlib";
import type { CodexCorpusCacheEntry } from "../src/conversation-corpus-reader-cache.ts";
import type { CodexCorpusRoundRequest } from "../src/conversation-corpus-reader-codex.ts";
import type { CorpusConversation, CorpusMessageRole, CorpusProjection } from "../src/conversation-corpus-types.ts";

const runNode = promisify(execFile);
const timestamp = "2026-01-01T00:00:00.000Z";
const searchRoles: CorpusMessageRole[] = ["tool", "assistant"];
const assistantRoles: CorpusMessageRole[] = ["assistant"];
const hitRound = 2;
const originalHit = "ORIGINAL_HIT";
const encode = (events: object[]) => events.map(event => JSON.stringify({ timestamp, ...event })).join("\n") + "\n";

type ProviderModule = typeof import("../src/conversation-corpus-reader-codex.ts");
type ProviderRoots = { codexHome: string; cacheRoot: string };
type Hit = { conversation: CorpusConversation; revision: string };

function turn(label: string) {
    return [
        { type: "event_msg", payload: { type: "user_message", message: label + "_USER_PROMPT" } },
        { type: "response_item", payload: { type: "function_call", call_id: label, name: "fixture_tool", arguments: "{}" } },
        { type: "response_item", payload: { type: "function_call_output", call_id: label, output: label + "_TOOL_RESULT" } },
        { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: label + "_ASSISTANT_REPLY" }] } },
    ];
}

function makeProvider(module: ProviderModule, roots: ProviderRoots) {
    return module.createCodexCorpusProvider({ ...roots, listThreads: async () => [] });
}

function fixture(suiteRoot: string, context: TestContext) {
    const directory = fs.mkdtempSync(path.join(suiteRoot, "case-"));
    const codexHome = path.join(directory, "codex");
    const cacheRoot = path.join(directory, "cache");
    const sessions = path.join(codexHome, "sessions");
    const workspace = path.join(directory, "workspace");
    fs.mkdirSync(sessions, { recursive: true });
    const mainId = randomUUID();
    const branchId = randomUUID();
    const rollout = (id: string) => path.join(sessions, "rollout-2026-01-01T00-00-00-" + id + ".jsonl");
    const rolloutPath = rollout(mainId);
    const firstTwoRounds = encode([
        { type: "session_meta", payload: { id: mainId, cwd: workspace, source: "cli" } },
        ...turn("FIRST"),
        ...turn(originalHit),
        { type: "event_msg", payload: { type: "user_message", message: '<subagent_notification>{"agent_nickname":"Fixture","status":{"completed":"BRANCH_NOTIFICATION"}}</subagent_notification>' } },
    ]);
    const original = firstTwoRounds + encode(turn("THIRD"));
    fs.writeFileSync(rolloutPath, original);
    fs.utimesSync(rolloutPath, new Date(timestamp), new Date(timestamp));
    fs.writeFileSync(rollout(branchId), encode([
        { type: "session_meta", payload: { id: branchId, cwd: workspace, source: { subagent: { thread_spawn: { parent_thread_id: mainId } } } } },
        ...turn("BRANCH"),
    ]));
    context.diagnostic("synthetic main rollout: " + Buffer.byteLength(original) + " bytes");
    return { roots: { codexHome, cacheRoot }, directory, mainId, branchId, rolloutPath, firstTwoRounds, original };
}

type Fixture = ReturnType<typeof fixture>;

function readFixtureCache(root: string, conversationId: string) {
    const directory = path.join(root, createHash("sha256").update(conversationId).digest("hex"));
    const manifestPath = path.join(directory, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        file: string;
        bytes: number;
        sha256: string;
    };
    assert.equal(manifest.file, manifest.sha256 + ".json");
    const entryPath = path.join(directory, manifest.file);
    const bytes = fs.readFileSync(entryPath);
    assert.equal(bytes.length, manifest.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.sha256);
    return { manifestPath, manifest, entryPath, entry: JSON.parse(bytes.toString("utf8")) as CodexCorpusCacheEntry };
}

function requestFor(hit: Hit, messageRoles = searchRoles): CodexCorpusRoundRequest {
    return { revision: hit.revision, startRound: hitRound, endRound: hitRound, messageRoles };
}

function visibleMessages(projection: CorpusProjection) {
    return projection.messages.map(({ round, role, text }) => ({ round, role, text }));
}

async function coldSearch(module: ProviderModule, sample: Fixture) {
    assert.equal(fs.existsSync(sample.roots.cacheRoot), false);
    const provider = makeProvider(module, sample.roots);
    const conversations = await provider.list({ conversationIds: [sample.mainId, sample.branchId] });
    const conversation = conversations.find(candidate => candidate.id === sample.mainId);
    const branch = conversations.find(candidate => candidate.id === sample.branchId);
    assert.ok(conversation);
    assert.ok(branch);
    assert.equal(branch.parentConversationId, conversation.id);
    const found = await provider.read(conversation, { messageRoles: searchRoles });
    assert.equal(found.complete, true);
    assert.ok(found.revision);
    assert.deepEqual(found.messages.map(({ round, role }) => [round, role]), [
        [1, "tool"], [1, "assistant"], [2, "tool"], [2, "assistant"], [3, "tool"], [3, "assistant"],
    ]);
    assert.doesNotMatch(found.messages.map(message => message.text).join("\n"), /_USER_PROMPT|BRANCH_/u);
    const matching = visibleMessages(found).filter(message => message.round === hitRound);
    assert.equal(matching.find(message => message.role === "assistant")?.text, originalHit + "_ASSISTANT_REPLY");
    assert.ok(matching.find(message => message.role === "tool")?.text.includes(originalHit + "_TOOL_RESULT"));
    return { hit: { conversation, revision: found.revision }, branch, matching, provider };
}

async function expandHit(module: ProviderModule, roots: ProviderRoots, hit: Hit) {
    const projections = [];
    for (const messageRoles of [searchRoles, assistantRoles]) {
        projections.push(await makeProvider(module, roots).readRounds(hit.conversation, requestFor(hit, messageRoles)));
    }
    return projections;
}

function assertRoundExpansion(
    projections: CorpusProjection[],
    hit: Hit,
    matching: ReturnType<typeof visibleMessages>,
) {
    assert.equal(projections.length, 2);
    for (const projection of projections) {
        assert.equal(projection.revision, hit.revision);
        assert.equal(projection.conversation.id, hit.conversation.id);
        assert.equal(projection.complete, true);
    }
    assert.deepEqual(visibleMessages(projections[0]!), matching);
    assert.deepEqual(visibleMessages(projections[1]!), matching.filter(message => message.role === "assistant"));
}

const sourceMismatch = { name: "CodexHistorySourceMismatchError" };

if (process.argv[2] === "--expand-fixture-hit") {
    const { roots, hit } = JSON.parse(process.argv[3]!) as { roots: ProviderRoots; hit: Hit };
    const module = await import("../src/conversation-corpus-reader-codex.ts");
    const projections = await expandHit(module, roots, hit);
    process.stdout.write(JSON.stringify({ pid: process.pid, projections }));
} else {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const suiteRoot = fs.mkdtempSync(path.join(tempRoot, "memory-store-codex-hit-1341-"));
    after(() => {
        const resolved = fs.realpathSync(suiteRoot);
        assert.equal(resolved, suiteRoot);
        assert.equal(path.dirname(resolved), tempRoot);
        assert.ok(fs.readdirSync(resolved, { recursive: true, withFileTypes: true }).every(entry => !entry.isSymbolicLink()));
        fs.rmSync(resolved, { recursive: true, maxRetries: 2 });
    });
    const isolatedHome = path.join(suiteRoot, "home");
    fs.mkdirSync(isolatedHome);
    Object.assign(process.env, {
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        CODEX_HOME: path.join(isolatedHome, ".codex"),
        MEMORY_STORE_DATA_ROOT: path.join(suiteRoot, "data"),
        TEMP: suiteRoot,
        TMP: suiteRoot,
        TMPDIR: suiteRoot,
        TSX_DISABLE_CACHE: "1",
    });
    const module = await import("../src/conversation-corpus-reader-codex.ts");

    test("a cold tool/assistant search revision expands with both filters in fresh providers", async context => {
        const sample = fixture(suiteRoot, context);
        const { hit, matching } = await coldSearch(module, sample);
        const projections = await expandHit(module, sample.roots, hit);
        assertRoundExpansion(projections, hit, matching);
    });

    test("a cold search hit survives a pure append and expands in another Node process", async context => {
        const sample = fixture(suiteRoot, context);
        const { hit, matching } = await coldSearch(module, sample);
        const before = fs.statSync(sample.rolloutPath, { bigint: true });
        const suffix = encode(turn("APPENDED"));
        fs.appendFileSync(sample.rolloutPath, suffix);
        const appended = fs.statSync(sample.rolloutPath, { bigint: true });
        assert.equal(appended.ino, before.ino);
        assert.ok(appended.size > before.size);
        assert.equal(fs.readFileSync(sample.rolloutPath, "utf8"), sample.original + suffix);
        const { stdout } = await runNode(process.execPath, [
            "--import", "tsx", fileURLToPath(import.meta.url), "--expand-fixture-hit", JSON.stringify({ roots: sample.roots, hit }),
        ], { windowsHide: true, timeout: 15_000 });
        const reopened = JSON.parse(stdout) as { pid: number; projections: CorpusProjection[] };
        assert.notEqual(reopened.pid, process.pid);
        assertRoundExpansion(reopened.projections, hit, matching);
    });

    for (const change of ["rewrite then grow", "truncate after the hit", "replace with identical bytes"] as const) {
        test("a cold search revision rejects source change: " + change, async context => {
            const sample = fixture(suiteRoot, context);
            const { hit } = await coldSearch(module, sample);
            const before = fs.statSync(sample.rolloutPath, { bigint: true });
            if (change === "rewrite then grow") {
                const rewritten = sample.original.replace(originalHit + "_TOOL_RESULT", "MODIFIED_HIT_TOOL_RESULT");
                assert.notEqual(rewritten, sample.original);
                assert.equal(Buffer.byteLength(rewritten), Number(before.size));
                fs.writeFileSync(sample.rolloutPath, rewritten);
                fs.appendFileSync(sample.rolloutPath, encode(turn("APPENDED")));
                const changed = fs.statSync(sample.rolloutPath, { bigint: true });
                assert.equal(changed.ino, before.ino);
                assert.ok(changed.size > before.size);
            } else if (change === "truncate after the hit") {
                fs.truncateSync(sample.rolloutPath, Buffer.byteLength(sample.firstTwoRounds));
                assert.equal(fs.readFileSync(sample.rolloutPath, "utf8"), sample.firstTwoRounds);
            } else {
                const replacement = path.join(sample.directory, "replacement.jsonl");
                fs.copyFileSync(sample.rolloutPath, replacement);
                fs.utimesSync(replacement, new Date(timestamp), new Date(timestamp));
                fs.renameSync(sample.rolloutPath, path.join(sample.directory, "original.jsonl"));
                fs.renameSync(replacement, sample.rolloutPath);
                const changed = fs.statSync(sample.rolloutPath, { bigint: true });
                assert.notEqual(changed.ino, before.ino);
                assert.equal(changed.mtimeNs, before.mtimeNs);
                assert.equal(fs.readFileSync(sample.rolloutPath, "utf8"), sample.original);
            }
            for (const messageRoles of [searchRoles, assistantRoles]) {
                const provider = makeProvider(module, sample.roots);
                await assert.rejects(provider.readRounds(hit.conversation, requestFor(hit, messageRoles)), sourceMismatch);
            }
        });
    }

    test("cannot expand an unknown revision or apply a real hit revision to another conversation", async context => {
        const sample = fixture(suiteRoot, context);
        const { hit, branch } = await coldSearch(module, sample);
        const provider = makeProvider(module, sample.roots);
        await assert.rejects(provider.readRounds(hit.conversation, { ...requestFor(hit), revision: randomUUID() }), sourceMismatch);
        await assert.rejects(provider.readRounds(branch, requestFor(hit)), sourceMismatch);
    });

    test("an assistant-only child window preserves its answer details without the original task", async context => {
        const sample = fixture(suiteRoot, context);
        const { branch, provider } = await coldSearch(module, sample);
        const window = await provider.readFast!(branch, { lastRounds: 1, messageRoles: assistantRoles });
        assert.match(window.revision, /^window:/u);
        const replayed = await provider.readRounds(branch, { revision: window.revision, lastRounds: 1, messageRoles: assistantRoles });
        assert.match(JSON.stringify(replayed.rounds?.[0]?.aiResponses), /BRANCH_ASSISTANT_REPLY/u);
        assert.doesNotMatch(JSON.stringify(replayed.rounds), /BRANCH_USER_PROMPT|BRANCH_TOOL_RESULT/u);
    });

    test("a warm provider rejects a conflicting archived rollout added after its search", async context => {
        const sample = fixture(suiteRoot, context);
        const archive = path.join(sample.roots.codexHome, "archived_sessions");
        fs.mkdirSync(archive);
        const { hit, matching, provider } = await coldSearch(module, sample);
        const request = requestFor(hit);
        assert.deepEqual(visibleMessages(await provider.readRounds(hit.conversation, request)), matching);

        const conflict = sample.original.replace(originalHit + "_ASSISTANT_REPLY", "ARCHIVED_HIT_ASSISTANT_REPLY");
        assert.notEqual(conflict, sample.original);
        fs.writeFileSync(path.join(archive, path.basename(sample.rolloutPath)), conflict, { flag: "wx" });
        assert.equal(fs.readFileSync(sample.rolloutPath, "utf8"), sample.original);
        await assert.rejects(provider.readRounds(hit.conversation, request), sourceMismatch);
    });

    for (const target of ["history", "proof"]) {
        test("a linked " + target + " directory cannot reuse the original file identity after a hit", async context => {
            const sample = fixture(suiteRoot, context);
            const { hit, matching, provider } = await coldSearch(module, sample);
            const request = requestFor(hit);
            assert.deepEqual(visibleMessages(await provider.readRounds(hit.conversation, request)), matching);
            const original = target === "history" ? path.dirname(sample.rolloutPath) : path.join(sample.roots.cacheRoot, "hit-proofs");
            const relocated = path.join(sample.directory, "relocated");
            const root = fs.realpathSync(sample.directory) + path.sep;
            assert.ok(fs.realpathSync(original).startsWith(root));
            assert.equal(fs.lstatSync(original).isSymbolicLink(), false);
            fs.renameSync(original, relocated);
            try {
                fs.symlinkSync(relocated, original, process.platform === "win32" ? "junction" : "dir");
                assert.ok(fs.lstatSync(original).isSymbolicLink());
                for (const reader of [provider, makeProvider(module, sample.roots)]) {
                    await assert.rejects(reader.readRounds(hit.conversation, request), sourceMismatch);
                }
            } finally {
                if (fs.lstatSync(original, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(original);
                assert.ok(fs.realpathSync(relocated).startsWith(root));
                fs.renameSync(relocated, original);
            }
            assert.deepEqual(visibleMessages(await provider.readRounds(hit.conversation, request)), matching);
        });
    }

    test("an unfinished last line does not invalidate a complete hit or adopt the later continuation", async context => {
        const sample = fixture(suiteRoot, context);
        const suffix = encode([turn("LATE")[3]!]);
        fs.appendFileSync(sample.rolloutPath, suffix.slice(0, 17));
        const { hit } = await coldSearch(module, sample);
        const request = { ...requestFor(hit), startRound: 3, endRound: 3 };
        for (const more of ["", suffix.slice(17)]) {
            fs.appendFileSync(sample.rolloutPath, more);
            const read = await makeProvider(module, sample.roots).readRounds(hit.conversation, request);
            assert.deepEqual(read.messages.map(message => message.role), ["tool", "assistant"]);
            assert.equal(read.messages[1]?.text, "THIRD_ASSISTANT_REPLY");
        }
    });

    test("an assistant body cache with an unfinished last line expands tool and assistant without adopting its continuation", async context => {
        const sample = fixture(suiteRoot, context);
        const suffix = encode([turn("LATE")[3]!]);
        const partial = suffix.slice(0, 17);
        fs.appendFileSync(sample.rolloutPath, partial);
        const provider = makeProvider(module, sample.roots);
        const [conversation] = await provider.list({ conversationIds: [sample.mainId] });
        assert.ok(conversation);
        const found = await provider.read(conversation, { messageRoles: assistantRoles });
        assert.equal(found.complete, true);
        assert.deepEqual(visibleMessages(found).filter(message => message.round === 3),
            [{ round: 3, role: "assistant", text: "THIRD_ASSISTANT_REPLY" }]);

        const { entry } = readFixtureCache(sample.roots.cacheRoot, sample.mainId);
        assert.equal(entry.format, "codex-corpus-body/v4");
        assert.equal(entry.projection.revision, found.revision);
        const segment = entry.verification?.segments[0];
        assert.equal(segment?.endByte, Buffer.byteLength(sample.original));
        assert.equal(segment?.physical.size, Buffer.byteLength(sample.original + partial));

        const request = { ...requestFor({ conversation, revision: found.revision }), startRound: 3, endRound: 3 };
        const reader = makeProvider(module, sample.roots);
        for (const continuation of ["", suffix.slice(partial.length)]) {
            if (continuation) fs.appendFileSync(sample.rolloutPath, continuation);
            const read = await reader.readRounds(conversation, request);
            assert.equal(read.revision, found.revision);
            assert.equal(read.complete, true);
            assert.deepEqual(read.messages.map(({ round, role }) => [round, role]), [[3, "tool"], [3, "assistant"]]);
            assert.match(read.messages[0]!.text, /THIRD_TOOL_RESULT/u);
            assert.equal(read.messages[1]?.text, "THIRD_ASSISTANT_REPLY");
        }
    });

    test("a compressed hit ending in a complete JSON record without LF replays the final reply", async context => {
        const sample = fixture(suiteRoot, context);
        fs.writeFileSync(sample.rolloutPath + ".zst", zstdCompressSync(Buffer.from(sample.original.trimEnd())));
        fs.unlinkSync(sample.rolloutPath);
        const { hit } = await coldSearch(module, sample);
        const read = await makeProvider(module, sample.roots).readRounds(hit.conversation, {
            ...requestFor(hit), startRound: 3, endRound: 3,
        });
        assert.equal(read.messages.at(-1)?.text, "THIRD_ASSISTANT_REPLY");
    });

    test("repeating the newer search retains the previous distinct hit", async context => {
        const sample = fixture(suiteRoot, context);
        const { hit, matching } = await coldSearch(module, sample);
        fs.appendFileSync(sample.rolloutPath, encode(turn("NEW")));
        for (let repeat = 0; repeat < 2; repeat++) {
            const newer = await makeProvider(module, sample.roots).read(hit.conversation, { messageRoles: searchRoles });
            assert.notEqual(newer.revision, hit.revision);
        }
        assertRoundExpansion(await expandHit(module, sample.roots, hit), hit, matching);
    });

    test("changing filters on a newer indexed revision does not evict the previous hit", async context => {
        const sample = fixture(suiteRoot, context);
        const firstLine = sample.original.indexOf("\n") + 1;
        const padding = encode([{ type: "token_usage_record", payload: { pad: "b".repeat(256 * 1024) } }]).repeat(33);
        fs.writeFileSync(sample.rolloutPath, sample.original.slice(0, firstLine) + padding + sample.original.slice(firstLine));
        const { hit, matching } = await coldSearch(module, sample);
        fs.appendFileSync(sample.rolloutPath, encode(turn("NEWER")));
        const second = await makeProvider(module, sample.roots).read(hit.conversation, { messageRoles: searchRoles });
        const otherFilter = await makeProvider(module, sample.roots).read(hit.conversation, { messageRoles: ["tool", "user"] });
        assert.notEqual(hit.revision, second.revision);
        assert.equal(otherFilter.revision, second.revision);
        const old = await makeProvider(module, sample.roots).readRounds(hit.conversation, requestFor(hit));
        assert.equal(old.timings?.indexedReplay, 1);
        assert.deepEqual(visibleMessages(old), matching);
        const current = await makeProvider(module, sample.roots).readRounds(hit.conversation,
            requestFor({ conversation: hit.conversation, revision: second.revision }, assistantRoles));
        assert.equal(current.timings?.indexedReplay, 1);
        assert.deepEqual(visibleMessages(current), visibleMessages(second).filter(message => message.round === hitRound && message.role === "assistant"));
        const names = fs.readdirSync(sample.roots.cacheRoot, { recursive: true, withFileTypes: true });
        assert.equal(names.filter(item => item.isFile() && /^[a-f0-9]{64}\.json$/u.test(item.name)).length, 2);
    });

    test("large logs use verified indexed ranges, including sparse ordinals and cross-round reads", async context => {
        const sample = fixture(suiteRoot, context);
        const events = sample.original.trimEnd().split("\n").map(line => JSON.parse(line));
        events.splice(2, 0, ...Array.from({ length: 33 }, () => ({ type: "token_usage_record", payload: { pad: "Z".repeat(256 * 1024) } })));
        fs.writeFileSync(sample.rolloutPath, encode(events.map((event, index) => ({ ...event, ordinal: index * 3 }))));
        const { hit } = await coldSearch(module, sample);
        const files = fs.readdirSync(sample.roots.cacheRoot, { recursive: true, withFileTypes: true }).filter(item => item.isFile());
        const bodies = files.map(item => fs.readFileSync(path.join(item.parentPath, item.name)));
        assert.ok(bodies.every(bytes => bytes.length < 512 * 1024 && !bytes.includes(originalHit)));
        fs.appendFileSync(sample.rolloutPath, encode([turn("LATE")[3]!]));
        const request = { ...requestFor(hit), endRound: 3 };
        const read = await makeProvider(module, sample.roots).readRounds(hit.conversation, request);
        assert.equal(read.timings?.indexedReplay, 1);
        assert.deepEqual(read.messages.map(item => item.position.ordinal),
            events.map((entry, index) => ({ entry, ordinal: index * 3 })).filter(({ entry }) =>
                ["function_call", "message"].includes(entry.payload?.type)).slice(-4).map(item => item.ordinal));
        assert.equal(read.messages.at(-1)?.text, "THIRD_ASSISTANT_REPLY");
        let checks = 0;
        await assert.rejects(makeProvider(module, sample.roots).readRounds(hit.conversation, request, {
            isCancelled: () => ++checks > 15,
        }), { name: "AbortError" });
        const broken = fs.readFileSync(sample.rolloutPath, "utf8").replace("FIRST_USER_PROMPT", "OTHER_USER_PROMPT");
        fs.writeFileSync(sample.rolloutPath, broken + encode(turn("LATER")));
        await assert.rejects(makeProvider(module, sample.roots).readRounds(hit.conversation, request), sourceMismatch);
    });

    for (const damage of ["non-tuple", "mid-line offset", "missing following boundary"] as const) {
        test("a malformed indexed hit rejects instead of replaying a fallback range: " + damage, async context => {
            const sample = fixture(suiteRoot, context);
            const firstLine = sample.original.indexOf("\n") + 1;
            const padding = encode([{ type: "token_usage_record", payload: { pad: "i".repeat(256 * 1024) } }]).repeat(33);
            fs.writeFileSync(sample.rolloutPath, sample.original.slice(0, firstLine) + padding + sample.original.slice(firstLine));
            assert.ok(fs.statSync(sample.rolloutPath).size > 8 * 1024 * 1024);
            const { hit, matching } = await coldSearch(module, sample);
            const request = requestFor(hit);
            const baseline = await makeProvider(module, sample.roots).readRounds(hit.conversation, request);
            assert.equal(baseline.timings?.indexedReplay, 1);
            assert.deepEqual(visibleMessages(baseline), matching);

            const cached = readFixtureCache(path.join(sample.roots.cacheRoot, "hit-proofs"), sample.mainId);
            assert.equal(cached.entry.format, "codex-hit-proof/v1");
            assert.equal(cached.entry.projection.revision, hit.revision);
            const index = cached.entry.hitIndex;
            assert.ok(index);
            assert.equal(index.rounds.length, 3);
            const [offset, ordinal, projectionHash] = index.rounds[hitRound - 1]!;
            const rounds: unknown[] = index.rounds;
            if (damage === "non-tuple") {
                rounds[hitRound - 1] = { offset, ordinal, projectionHash };
            } else if (damage === "mid-line offset") {
                assert.ok(offset + 1 < index.rounds[hitRound]![0]);
                rounds[hitRound - 1] = [offset + 1, ordinal, projectionHash];
            } else {
                rounds[hitRound] = null;
            }

            const bytes = Buffer.from(JSON.stringify(cached.entry));
            const sha256 = createHash("sha256").update(bytes).digest("hex");
            assert.notEqual(sha256, cached.manifest.sha256);
            const file = sha256 + ".json";
            fs.writeFileSync(path.join(path.dirname(cached.entryPath), file), bytes, { flag: "wx" });
            fs.writeFileSync(cached.manifestPath, JSON.stringify({ ...cached.manifest, file, bytes: bytes.length, sha256 }));
            fs.unlinkSync(cached.entryPath);

            await assert.rejects(makeProvider(module, sample.roots).readRounds(hit.conversation, request), sourceMismatch);
        });
    }

    test("a large plain answer over the body cache limit still has a bounded proof", async context => {
        const sample = fixture(suiteRoot, context);
        const conversation = { source: "codex" as const, id: sample.mainId, title: "", workspace: sample.directory, rolloutPath: sample.rolloutPath };
        fs.writeFileSync(sample.rolloutPath, sample.original.replace("FIRST_ASSISTANT_REPLY", "A".repeat(64 * 1024)));
        const bounded = () => module.createCodexCorpusProvider({ ...sample.roots, listThreads: async () => [], cacheMaxBytes: 4096 });
        const found = await bounded().read(conversation, { messageRoles: assistantRoles });
        assert.ok(found.warnings.includes("persistent_body_cache_limit_streamed_projection_returned"));
        fs.appendFileSync(sample.rolloutPath, encode(turn("LATE")));
        const read = await bounded().readRounds(conversation, requestFor({ conversation, revision: found.revision }, assistantRoles));
        assert.equal(read.messages[0]?.text, originalHit + "_ASSISTANT_REPLY");
    });

    test("a cancelled round expansion does not return a hit", async context => {
        const sample = fixture(suiteRoot, context);
        const { hit } = await coldSearch(module, sample);
        await assert.rejects(
            makeProvider(module, sample.roots).readRounds(hit.conversation, requestFor(hit), { deadlineAt: Date.now() - 1 }),
            { name: "AbortError" },
        );
        await assert.rejects(
            makeProvider(module, sample.roots).readRounds(hit.conversation, requestFor(hit), { isCancelled: () => true }),
            /cancel/iu,
        );
    });
}
