import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createAntigravitySnapshotDirectory } from "../src/antigravity-snapshot-retention.js";
import { withAntigravitySqliteSnapshot } from "../src/antigravity-sqlite-snapshot.js";

const rootName = "memory-store-agy-snapshots-v1";
const ownerName = "owner.json";
const staleAt = () => Date.now() - 25 * 60 * 60 * 1000;

async function fixtureDirectory(context: TestContext): Promise<string> {
    const temporaryBase = await fs.realpath(os.tmpdir());
    const fixture = await fs.mkdtemp(path.join(temporaryBase, "agy-snapshot-retention-1330-"));
    assert.equal(path.dirname(fixture), temporaryBase);
    context.mock.method(os, "tmpdir", () => fixture);
    context.after(async () => {
        assert.equal(await fs.realpath(fixture), fixture);
        await fs.rm(fixture, { recursive: true, force: true });
    });
    return fixture;
}

function snapshotOwner(temporaryBase: string, count: number) {
    const moduleUrl = new URL("../src/antigravity-snapshot-retention.ts", import.meta.url).href;
    const program = `
        import fs from "node:fs/promises";
        import os from "node:os";
        import path from "node:path";
        import { createAntigravitySnapshotDirectory } from ${JSON.stringify(moduleUrl)};
        if (path.relative(os.tmpdir(), ${JSON.stringify(temporaryBase)}) !== "") throw new Error("Fixture owner has the wrong Temp root");
        const directories = [];
        for (let index = 0; index < ${count}; index++) {
            const snapshot = await createAntigravitySnapshotDirectory();
            await fs.writeFile(path.join(snapshot.directory, "conversation.db"), "fixture SQLite bytes");
            directories.push(snapshot.directory);
        }
        process.stdin.resume();
        process.stdout.write(JSON.stringify(directories) + "\\n");
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", program], {
        env: { ...process.env, TMPDIR: temporaryBase, TMP: temporaryBase, TEMP: temporaryBase },
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
    });
    const exited = once(child, "exit");
    const ready = Promise.race([
        new Promise<string[]>((resolve, reject) => {
            let line = "";
            child.stdout.setEncoding("utf8").on("data", chunk => {
                line += chunk;
                if (!line.includes("\n")) return;
                try { resolve(JSON.parse(line.slice(0, line.indexOf("\n")))); }
                catch (error) { reject(error); }
            });
        }),
        exited.then(() => { throw new Error("Fixture SQLite owner exited before publishing its directories"); }),
    ]);
    return {
        ready,
        async stop() {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            return exited;
        },
    };
}

async function alterOwner(directory: string, fields: Record<string, unknown>): Promise<void> {
    const filename = path.join(directory, ownerName);
    const marker = JSON.parse(await fs.readFile(filename, "utf8"));
    await fs.writeFile(filename, JSON.stringify({ ...marker, ...fields }));
}

test("the lazy private-root sweep reaps only an expired dead owner and never waits on Temp enumeration", { timeout: 12000 }, async context => {
    const temporaryBase = await fixtureDirectory(context);
    const privateRoot = path.join(temporaryBase, rootName);
    const stopped = snapshotOwner(temporaryBase, 9);
    const running = snapshotOwner(temporaryBase, 1);
    try {
        const [expired, young, noMarker, wrongIdentity, unknownFile, linkedFile, linkedMarker, hardLinkedFile, inaccessible] = await stopped.ready;
        const [live] = await running.ready;
        for (const directory of [expired, young, noMarker, wrongIdentity, unknownFile, linkedFile, linkedMarker, hardLinkedFile, inaccessible, live]) {
            assert.equal(path.dirname(directory), privateRoot);
        }
        assert.equal((await stopped.stop())[1], "SIGKILL");
        for (const directory of [expired, noMarker, wrongIdentity, unknownFile, linkedFile, linkedMarker, hardLinkedFile, inaccessible, live]) {
            await alterOwner(directory, { createdAtMs: staleAt() });
        }
        await fs.unlink(path.join(noMarker, ownerName));
        await alterOwner(wrongIdentity, { directory: "not-the-allocated-directory" });
        await fs.writeFile(path.join(unknownFile, "evidence.txt"), "retain me");
        const legacy = path.join(temporaryBase, "memory-store-agy-sqlite-ABC123");
        await fs.mkdir(legacy);
        const sentinel = path.join(legacy, "conversation.db");
        await fs.writeFile(sentinel, "legacy fixture");
        await fs.writeFile(path.join(legacy, ownerName), await fs.readFile(path.join(linkedMarker, ownerName)));
        await fs.unlink(path.join(linkedMarker, ownerName));
        await fs.symlink(path.join(legacy, ownerName), path.join(linkedMarker, ownerName), "file");
        const linkedDatabase = path.join(linkedFile, "conversation.db");
        await fs.unlink(linkedDatabase);
        await fs.symlink(sentinel, linkedDatabase, "file");
        const hardLinkedDatabase = path.join(hardLinkedFile, "conversation.db");
        await fs.unlink(hardLinkedDatabase);
        await fs.link(sentinel, hardLinkedDatabase);
        const linkedDirectory = path.join(privateRoot, `snapshot-${randomUUID()}`);
        await fs.symlink(legacy, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
        const unknownPid = 0x7ffffffe;
        await alterOwner(inaccessible, { pid: unknownPid });
        const realKill = process.kill.bind(process);
        context.mock.method(process, "kill", (pid: number, signal?: number | NodeJS.Signals) => {
            if (pid === unknownPid && signal === 0) throw Object.assign(new Error("fixture access denied"), { code: "EPERM" });
            return realKill(pid, signal);
        });
        const opendir = fs.opendir.bind(fs);
        let releaseScan!: () => void;
        const scanGate = new Promise<void>(resolve => { releaseScan = resolve; });
        const scanned: string[] = [];
        context.mock.method(fs, "opendir", async (...args: Parameters<typeof fs.opendir>) => {
            const directory = String(args[0]);
            scanned.push(directory);
            if (directory === privateRoot) await scanGate;
            return opendir(...args);
        });
        let allocated: Awaited<ReturnType<typeof createAntigravitySnapshotDirectory>>[] = [];
        try {
            allocated = await Promise.all([createAntigravitySnapshotDirectory(), createAntigravitySnapshotDirectory()]);
            assert.notEqual(allocated[0].directory, allocated[1].directory);
            assert.equal(allocated[0].sweepCompleted, allocated[1].sweepCompleted);
            await fs.access(expired);
        } finally {
            releaseScan();
        }
        await allocated[0].sweepCompleted;
        assert.equal(scanned.filter(directory => directory === privateRoot).length, 1);
        assert.ok(scanned.every(directory => directory === privateRoot || path.dirname(directory) === privateRoot));
        await assert.rejects(fs.access(expired), { code: "ENOENT" });
        for (const directory of [young, noMarker, wrongIdentity, unknownFile, linkedFile, linkedMarker, hardLinkedFile, inaccessible, live, ...allocated.map(item => item.directory)]) {
            assert.ok((await fs.lstat(directory)).isDirectory());
        }
        assert.ok((await fs.lstat(linkedDirectory)).isSymbolicLink());
        assert.ok((await fs.lstat(linkedDatabase)).isSymbolicLink());
        assert.ok((await fs.lstat(path.join(linkedMarker, ownerName))).isSymbolicLink());
        assert.equal(await fs.readFile(sentinel, "utf8"), "legacy fixture");
        assert.equal(await fs.readFile(path.join(unknownFile, "conversation.db"), "utf8"), "fixture SQLite bytes");
        await Promise.all(allocated.map(item => item.cleanup()));
    } finally {
        await Promise.all([stopped.stop(), running.stop()]);
    }
});

test("a private-root junction is rejected without following it", async context => {
    const temporaryBase = await fixtureDirectory(context);
    const target = path.join(temporaryBase, "separate-fixture");
    await fs.mkdir(target);
    await fs.symlink(target, path.join(temporaryBase, rootName), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(createAntigravitySnapshotDirectory(), /not a physical directory/);
    assert.deepEqual(await fs.readdir(target), []);
});

test("SQLite snapshot cleanup still runs on success and when the reader throws", async context => {
    const temporaryBase = await fixtureDirectory(context);
    const source = path.join(temporaryBase, "original.db");
    const writer = new DatabaseSync(source);
    try { writer.exec("CREATE TABLE steps (idx INTEGER); INSERT INTO steps VALUES (42)"); }
    finally { writer.close(); }
    const original = await fs.readFile(source);
    const stat = await fs.stat(source);
    const metadata = { files: [{ path: source, kind: "db" as const, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino }] };
    let sawTransientBusy = false;
    const unlink = fs.unlink.bind(fs);
    context.mock.method(fs, "unlink", async (target: Parameters<typeof fs.unlink>[0]) => {
        if (!sawTransientBusy && path.basename(String(target)) === "conversation.db") {
            sawTransientBusy = true;
            throw Object.assign(new Error("fixture temporary file lock"), { code: "EBUSY" });
        }
        return unlink(target);
    });
    let directory = "";
    function read(database: DatabaseSync) {
        directory = path.dirname(String(database.prepare("PRAGMA database_list").get()?.file));
        return Number(database.prepare("SELECT idx FROM steps").get()?.idx);
    }
    assert.equal(await withAntigravitySqliteSnapshot(metadata, {}, read), 42);
    assert.equal(sawTransientBusy, true);
    assert.equal(path.dirname(directory), path.join(temporaryBase, rootName));
    await assert.rejects(fs.access(directory), { code: "ENOENT" });
    await assert.rejects(withAntigravitySqliteSnapshot(metadata, {}, database => {
        read(database);
        throw new Error("fixture reader failure");
    }), /fixture reader failure/);
    await assert.rejects(fs.access(directory), { code: "ENOENT" });
    const statfs = fs.statfs.bind(fs);
    context.mock.method(fs, "statfs", async (target: Parameters<typeof fs.statfs>[0]) => ({
        ...await statfs(target), bavail: 0,
    }));
    await assert.rejects(withAntigravitySqliteSnapshot(metadata, {}, read), /ANTIGRAVITY_SQLITE_SNAPSHOT_SPACE/);
    assert.deepEqual(await fs.readdir(path.join(temporaryBase, rootName)), []);
    assert.deepEqual(await fs.readFile(source), original);
});
