import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { after, test } from "node:test";
import { BoundedLru } from "../src/cache.js";

const base = path.resolve(os.tmpdir());
const root = await fs.mkdtemp(path.join(base, "memory-query-cache-1290-"));
process.env.MEMORY_STORE_DATA_ROOT = root;
const { ensureDataDirs, ensureWorkspace, getEntryPath, readWorkspaceIndexAsync, syncGlobalIndexForWorkspace } = await import("../src/store.js");
const { readMemoryQueryBodyPrefix } = await import("../src/memory-query-prefix.js");
ensureDataDirs();

after(async () => {
    assert.equal(path.dirname(path.resolve(root)), base);
    assert.ok(path.basename(root).startsWith("memory-query-cache-1290-"));
    await fs.rm(root, { recursive: true, force: true });
});

test("entry and byte bounds evict least recently used values", () => {
    const cache = new BoundedLru<string, string>(3, 12);
    cache.set("first", "a", 4);
    cache.set("second", "b", 4);
    cache.set("third", "c", 4);
    assert.equal(cache.get("first"), "a");
    cache.set("fourth", "d", 4);
    assert.deepEqual([...cache.keys()], ["third", "first", "fourth"]);
    cache.set("large", "large", 10);
    assert.deepEqual([...cache.keys()], ["large"]);
    assert.equal(cache.bytes, 10);
    cache.set("too-large", "no", 13);
    assert.equal(cache.has("too-large"), false);
});

test("cached index and prefix see same-length changes with restored mtime on the next read", async () => {
    const indexPath = path.join(root, "general", "_index.json");
    const entryPath = getEntryPath("general", "stamp-fixture");
    const time = new Date("2024-01-02T00:00:00.000Z");
    const makeIndex = (title: string) => JSON.stringify({ version: 1, entries: [{ id: "stamp-fixture", title, tags: [] }] });
    const makeEntry = (body: string) => "---\ntitle: stamp fixture\n---\n" + body;
    await fs.mkdir(path.dirname(entryPath), { recursive: true });
    await fs.writeFile(indexPath, makeIndex("before"));
    await fs.writeFile(entryPath, makeEntry("before"));
    await fs.utimes(indexPath, time, time);
    await fs.utimes(entryPath, time, time);
    const measures = await Promise.all([fs.stat(indexPath), fs.stat(entryPath)]);
    assert.equal((await readWorkspaceIndexAsync("general")).entries[0]?.title, "before");
    assert.equal(await readMemoryQueryBodyPrefix(entryPath, 30), "before");

    execFileSync(process.execPath, ["-e", [
        "const fs = require('node:fs');",
        "for (let index = 1; index < process.argv.length; index += 2) {",
        "  const filename = process.argv[index];",
        "  const times = fs.statSync(filename);",
        "  fs.writeFileSync(filename, process.argv[index + 1]);",
        "  fs.utimesSync(filename, times.atime, times.mtime);",
        "}",
    ].join("\n"), indexPath, makeIndex("after!"), entryPath, makeEntry("after!")], { windowsHide: true, timeout: 5000 });
    for (const [position, filename] of [indexPath, entryPath].entries()) {
        const changed = await fs.stat(filename);
        assert.equal(changed.size, measures[position].size);
        assert.equal(changed.mtimeMs, measures[position].mtimeMs);
    }
    assert.equal((await readWorkspaceIndexAsync("general")).entries[0]?.title, "after!");
    assert.equal(await readMemoryQueryBodyPrefix(entryPath, 30), "after!");
});

test("archive, restore and import never read the previous cached memory body", async () => {
    const { createStatsToolHandler } = await import("../src/tools/stats.js");
    const stats = createStatsToolHandler();
    const workspace = path.join(root, "fixture-workspace");
    await fs.mkdir(workspace);
    const { hash } = ensureWorkspace(workspace);
    const id = "archive-cache-fixture";
    const filename = getEntryPath(hash, id);
    const bundle = path.join(root, "archive-import-fixture.gz");
    const importVersion = async (title: string, body: string, updated: string) => {
        const entry = ["---", "id: " + id, "title: " + title, "updated: " + updated, "---", body].join("\n");
        await fs.writeFile(bundle, gzipSync(JSON.stringify({ workspaces: { [hash]: { entries: { [id + ".md"]: entry } } } })));
        const result = await stats({ action: "import", zipPath: bundle }, {} as never);
        assert.match(result.content[0].text, /导入/u);
        assert.equal((await readWorkspaceIndexAsync(hash)).entries[0]?.title, title);
        assert.equal(await readMemoryQueryBodyPrefix(filename, 64), body);
    };
    await importVersion("first", "first body", "2026-01-01T00:00:00.000Z");
    const archived = await stats({ action: "archive", workspace }, {} as never);
    assert.match(archived.content[0].text, /归档完成/u);
    assert.ok(!(await readMemoryQueryBodyPrefix(filename, 64)));
    const restored = await stats({ action: "unarchive", workspace }, {} as never);
    assert.match(restored.content[0].text, /恢复|解归档/u);
    assert.equal(await readMemoryQueryBodyPrefix(filename, 64), "first body");
    await importVersion("later", "later body", "2026-01-02T00:00:00.000Z");
    await syncGlobalIndexForWorkspace(hash);
    assert.equal(await readMemoryQueryBodyPrefix(filename, 64), "later body");
    const open = fs.open;
    let bodyOpens = 0;
    fs.open = ((target: Parameters<typeof open>[0], ...args: [Parameters<typeof open>[1], Parameters<typeof open>[2]]) => {
        if (String(target) === filename) bodyOpens++;
        return open(target, ...args);
    }) as typeof open;
    try {
        assert.equal(await readMemoryQueryBodyPrefix(filename, 64), "later body");
        assert.equal(bodyOpens, 0, "unchanged warmed prefix must not reopen its source");
        const cleared = await stats({ action: "gc" }, {} as never);
        assert.match(cleared.content[0].text, /GC 完成/u);
        assert.equal(await readMemoryQueryBodyPrefix(filename, 64), "later body");
        assert.equal(bodyOpens, 1, "GC must release the prefix cache without deleting memory");
    } finally {
        fs.open = open;
    }
});
