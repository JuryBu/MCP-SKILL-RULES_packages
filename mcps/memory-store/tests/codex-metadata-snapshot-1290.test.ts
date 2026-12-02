import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const temp = path.resolve(os.tmpdir());
const root = await fs.mkdtemp(path.join(temp, "codex-metadata-snapshot-1290-"));
const fixtureHome = path.join(root, "资料 # Codex");
const codex = path.join(fixtureHome, ".codex");
await fs.mkdir(codex, { recursive: true });
process.env.USERPROFILE = fixtureHome;
process.env.HOME = fixtureHome;
process.env.MEMORY_STORE_DATA_ROOT = path.join(root, "memory");
assert.equal(os.homedir(), fixtureHome);
const { getCodexThread, getCodexThreadAsync, listCodexThreadsForMetadata, listCodexThreadsForMetadataAsync } = await import("../src/codex-client.js");
const { listConversationCandidates } = await import("../src/conversation-filter.js");

after(async () => {
    assert.equal(path.dirname(path.resolve(root)), temp);
    assert.ok(path.basename(root).startsWith("codex-metadata-snapshot-1290-"));
    await fs.rm(root, { recursive: true, force: true });
});

test("recent threads and their ancestry agree with one live WAL snapshot", async () => {
    const filename = path.join(codex, "state_5.sqlite");
    const database = new DatabaseSync(filename);
    const protectedNames = [filename, filename + "-wal"];
    const fingerprints = () => Promise.all(protectedNames.map(async file => createHash("sha256").update(await fs.readFile(file)).digest("hex")));
    try {
        database.exec(`
            PRAGMA journal_mode=WAL;
            PRAGMA wal_autocheckpoint=0;
            CREATE TABLE threads (
                id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, source TEXT, model TEXT,
                reasoning_effort TEXT, agent_nickname TEXT, agent_role TEXT, updated_at_ms INTEGER, archived INTEGER
            );
            CREATE TABLE thread_spawn_edges (child_thread_id TEXT, parent_thread_id TEXT);
        `);
        const insert = database.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, '', '', '', '', '', ?, ?)");
        const edges = database.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?)");
        const parent = "019a0000-0000-7000-8000-000000000001";
        const child = "019a0000-0000-7000-8000-000000000002";
        const leaf = "019a0000-0000-7000-8000-000000000003";
        insert.run(parent, path.join(codex, "parent.jsonl"), codex, "旧主对话", 1000, 1);
        insert.run(child, path.join(codex, "child.jsonl"), codex, "子对话", 2000, 0);
        insert.run(leaf, path.join(codex, "leaf.jsonl"), codex, "末级对话", 3000, 0);
        edges.run(child, parent);
        edges.run(leaf, child);
        await fs.writeFile(path.join(codex, "session_index.jsonl"), JSON.stringify({ id: leaf, thread_name: "真实侧栏标题" }) + "\n");
        const before = await fingerprints();
        const filesBefore = (await fs.readdir(codex)).sort();
        const threads = await listCodexThreadsForMetadataAsync(2);
        assert.deepEqual(threads.map(thread => thread.id), [leaf, child]);
        assert.equal(threads[0].title, "真实侧栏标题");
        assert.equal(threads[0].parentConversationId, child);
        assert.equal(threads[0].rootConversationId, parent);
        assert.deepEqual(listCodexThreadsForMetadata(2), threads);
        assert.equal((await listCodexThreadsForMetadataAsync(3, true))[2]?.id, parent);
        assert.equal(getCodexThread(leaf)?.title, "真实侧栏标题");
        assert.equal((await getCodexThreadAsync(leaf))?.title, "真实侧栏标题");
        const all = await listConversationCandidates({ dataChains: ["codex"], threadMode: "all", limit: 2 });
        const candidate = all.candidates.find(item => item.id === leaf);
        assert.equal(candidate?.parentConversationId, child);
        assert.equal(candidate?.rootConversationId, parent);
        assert.deepEqual(await fingerprints(), before);
        assert.deepEqual((await fs.readdir(codex)).sort(), filesBefore);
    } finally {
        database.close();
    }
});
