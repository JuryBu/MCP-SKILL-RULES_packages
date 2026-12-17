import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import {
    assertCodexHistoryManifest,
    assertCodexHistorySource,
    assertCodexHistorySourceAsync,
    codexHistorySegmentReadPath,
    createCodexLocateWindow,
    resolveCodexHistorySource,
    resolveCodexHistorySourceAsync,
    type CodexHistorySource,
} from "../src/codex-history-source.ts";

const threadId = "13301330-1330-4330-8330-133013301330";
const userMessage = "first message from a saved Codex history reference";
const sourceText = [
    { type: "session_meta", payload: { id: threadId } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: userMessage }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "recorded answer" }] } },
].map(event => JSON.stringify(event)).join("\n") + "\n";

function saved(source: CodexHistorySource): CodexHistorySource {
    return JSON.parse(JSON.stringify(source)) as CodexHistorySource;
}

test("old Codex history views can be removed without moving sources or losing references", async context => {
    const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ms1330-")));
    const originalHome = os.homedir;
    const restore = ["TEMP", "TMP", "TMPDIR", "MEMORY_STORE_DATA_ROOT", "MEMORY_STORE_CODEX_HISTORY_MAX_DECOMPRESSED_BYTES", "MEMORY_STORE_CODEX_HISTORY_MIN_FREE_BYTES"];
    const previousEnv = restore.map(name => [name, process.env[name]] as const);
    try {
        const runtimeTemp = path.join(temp, "temp");
        const dataRoot = path.join(temp, "data");
        const oldRoot = path.join(dataRoot, "codex-history-views");
        const explicitRoot = path.join(temp, "explicit");
        for (const name of ["TEMP", "TMP", "TMPDIR"]) process.env[name] = runtimeTemp;
        process.env.MEMORY_STORE_DATA_ROOT = dataRoot;
        process.env.MEMORY_STORE_CODEX_HISTORY_MAX_DECOMPRESSED_BYTES = "65536";
        process.env.MEMORY_STORE_CODEX_HISTORY_MIN_FREE_BYTES = "0";
        fs.mkdirSync(runtimeTemp);
        os.homedir = () => temp;
        const client = await import("../src/codex-client.ts");

        const plain = path.join(temp, `rollout-2026-12-17T23-00-00-${threadId}.jsonl`);
        const compressed = `${plain}.zst`;
        const original = zstdCompressSync(Buffer.from(sourceText));
        fs.writeFileSync(plain, sourceText);
        fs.writeFileSync(compressed, original);
        const capture = { roots: [temp], archive: { cacheRoot: oldRoot, ownerId: "legacy-view-1330" } };
        const old = saved(resolveCodexHistorySource(compressed, capture));
        const oldSegment = old.segments[0]!;
        const expectedVersion = { sourcePath: old.leafPath, sourceSize: oldSegment.endByte, sourceMtimeMs: Math.trunc(oldSegment.mtimeMs),
            anchorStartByte: oldSegment.anchorStartByte, anchorSha256: oldSegment.anchorSha256, historySource: old };
        const oldPath = old.segments[0]!.readPath!;
        const revision = old.revision;
        const movedRoot = path.join(temp, "moved");
        fs.renameSync(oldRoot, movedRoot);
        assertCodexHistoryManifest(old);
        assert.equal(fs.existsSync(oldRoot), false, "manifest checks must not materialize a view");

        const asyncOpen = context.mock.method(fs.promises, "open");
        await client.assertCodexSourceVersion(compressed, expectedVersion, "legacy view async");
        const newPath = codexHistorySegmentReadPath(old.segments[0]!);
        assert.equal(asyncOpen.mock.calls.at(-1)?.arguments[0], newPath, "the last checkpoint read must open the rebuilt view");
        assert.ok(!asyncOpen.mock.calls.some(call => call.arguments[0] === oldPath));
        asyncOpen.mock.restore();
        const defaultRoot = path.join(runtimeTemp, "memory-store-codex-history-views-v1");
        assert.ok(newPath.startsWith(defaultRoot + path.sep), newPath);
        assert.equal(fs.existsSync(oldRoot), false, "async validation must not recreate the legacy root");
        await assert.rejects(() => client.assertCodexSourceVersion(compressed, { ...expectedVersion, anchorSha256: "0".repeat(64) }, "bad checkpoint"), /source changed bad checkpoint/u);
        assert.equal(fs.readFileSync(newPath, "utf8"), sourceText);
        assert.equal(old.segments[0]!.readPath, oldPath, "resolving a view must not rewrite the captured reference");
        assert.equal(old.revision, revision);
        const window = createCodexLocateWindow(compressed, { maxBytes: 16, verifiedSource: old });
        const chunks = [...window.chunks];
        assert.equal(window.summary.scope, "logical_history");
        assert.equal(window.summary.sourceRevision, revision);
        assert.equal(window.summary.readPath, newPath);
        assert.ok(window.summary.viewReadBytes > 0 && window.summary.viewReadBytes <= 16);
        assert.equal(Buffer.concat(chunks.map(chunk => chunk.bytes)).toString(), sourceText.slice(0, 16));

        fs.unlinkSync(newPath);
        const bounded = createCodexLocateWindow(compressed, { maxBytes: 16 });
        assert.deepEqual([...bounded.chunks], [], "locate cannot decompress a source beyond its window budget");
        assert.equal(bounded.summary.physicalReadBytes, 0);
        assert.equal(fs.existsSync(newPath), false);
        const syncOpen = context.mock.method(fs, "openSync");
        client.assertCodexSourceVersionSync(compressed, expectedVersion, "legacy view sync");
        const syncPath = codexHistorySegmentReadPath(old.segments[0]!);
        assert.equal(syncOpen.mock.calls.at(-1)?.arguments[0], syncPath, "the synchronous checkpoint must open the rebuilt view");
        assert.ok(!syncOpen.mock.calls.some(call => call.arguments[0] === oldPath));
        syncOpen.mock.restore();
        assert.notEqual(syncPath, newPath);
        assert.equal(fs.readFileSync(syncPath, "utf8"), sourceText);

        fs.unlinkSync(syncPath);
        const oldTail = saved(old).segments[0]!;
        const tail = await client.readCodexRoundTail(compressed, "reference", { historySegment: oldTail });
        assert.equal(tail.status, "ok");
        assert.equal(tail.rounds[0]?.userMessage, userMessage);
        const direct = codexHistorySegmentReadPath(oldTail);
        assert.notEqual(direct, syncPath);
        assert.equal(fs.readFileSync(direct, "utf8"), sourceText);

        const withCompressedReplica = saved(resolveCodexHistorySource(plain, capture));
        fs.renameSync(oldRoot, path.join(temp, "moved-replica"));
        fs.unlinkSync(direct);
        await assertCodexHistorySourceAsync(withCompressedReplica);
        assertCodexHistorySource(withCompressedReplica);
        assert.equal(fs.existsSync(oldRoot), false, "replica validation must not recreate the legacy root");

        fs.writeFileSync(compressed, zstdCompressSync(Buffer.from(sourceText.replace("first", "other"))));
        assert.throws(() => assertCodexHistorySource(old), /physical archive changed/u);
        await assert.rejects(() => assertCodexHistorySourceAsync(old), /physical archive changed/u);
        await assert.rejects(() => assertCodexHistorySourceAsync(withCompressedReplica), /physical archive changed/u);
        assert.throws(() => codexHistorySegmentReadPath(oldTail), /physical archive changed/u);
        assert.equal(fs.existsSync(oldRoot), false);
        fs.writeFileSync(compressed, original);

        const beforeSwitch = await client.captureCodexSourceVersionAsync(compressed);
        const savedBeforeSwitch = { ...beforeSwitch, historySource: saved(beforeSwitch.historySource!) };
        const shiftedTemp = path.join(temp, "shifted-temp");
        fs.mkdirSync(shiftedTemp);
        for (const name of ["TEMP", "TMP", "TMPDIR"]) process.env[name] = shiftedTemp;
        fs.renameSync(defaultRoot, path.join(temp, "moved-temp-views"));
        await client.assertCodexSourceVersion(compressed, savedBeforeSwitch, "Temp root changed");
        const shiftedPath = codexHistorySegmentReadPath(savedBeforeSwitch.historySource.segments[0]!);
        assert.ok(shiftedPath.startsWith(path.join(shiftedTemp, "memory-store-codex-history-views-v1") + path.sep), shiftedPath);
        assert.equal(fs.existsSync(defaultRoot), false);
        assert.equal(fs.readFileSync(shiftedPath, "utf8"), sourceText);

        const explicit = await resolveCodexHistorySourceAsync(compressed, { roots: [temp], archive: {
            cacheRoot: explicitRoot, ownerId: "legacy-view-1330", maxDecompressedBytes: 65536,
        } });
        const explicitFirst = codexHistorySegmentReadPath(explicit.segments[0]!);
        fs.unlinkSync(explicitFirst);
        process.env.MEMORY_STORE_CODEX_HISTORY_MAX_DECOMPRESSED_BYTES = "1";
        await assertCodexHistorySourceAsync(explicit);
        const explicitSecond = codexHistorySegmentReadPath(explicit.segments[0]!);
        assert.ok(explicitSecond.startsWith(explicitRoot + path.sep), explicitSecond);
        assert.notEqual(explicitSecond, explicitFirst);
        fs.unlinkSync(explicitSecond);
        assertCodexHistorySource(explicit);
        assert.ok(codexHistorySegmentReadPath(explicit.segments[0]!).startsWith(explicitRoot + path.sep));
        assert.equal(explicit.revision, beforeSwitch.historySource!.revision, "cache location must not alter the source revision");
        assert.deepEqual(fs.readFileSync(compressed), original);
        assert.equal(fs.readFileSync(plain, "utf8"), sourceText);
        assert.equal(fs.existsSync(oldRoot), false);
    } finally {
        os.homedir = originalHome;
        for (const [name, value] of previousEnv) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        fs.rmSync(temp, { recursive: true, force: true });
    }
});
