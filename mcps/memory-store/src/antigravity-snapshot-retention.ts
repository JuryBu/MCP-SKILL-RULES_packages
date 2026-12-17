import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ROOT_NAME = "memory-store-agy-snapshots-v1";
const SNAPSHOT_NAME = /^snapshot-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OWNER_FILE = "owner.json";
const OWNER_LIMIT = 512;
const SNAPSHOT_FILES = new Set(["conversation.db-shm", "conversation.db-wal", "conversation.db-journal", "conversation.db", OWNER_FILE]);
const RETENTION_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const CLEANUP_RETRY_ERRORS = new Set(["EACCES", "EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

type Directory = { pathname: string; identity: string };
type Sweep = { nextAt: number; completed: Promise<void> };
const sweeps = new Map<string, Sweep>();

function identity(stat: BigIntStats): string {
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

async function physicalDirectory(pathname: string): Promise<Directory> {
    const stat = await fs.lstat(pathname, { bigint: true });
    if (!stat.isDirectory() || path.relative(pathname, await fs.realpath(pathname)) !== "") {
        throw new Error("Antigravity SQLite snapshot directory is not a physical directory at its expected path");
    }
    return { pathname, identity: identity(stat) };
}

async function assertSameDirectory(directory: Directory): Promise<void> {
    if ((await physicalDirectory(directory.pathname)).identity !== directory.identity) {
        throw new Error("Antigravity SQLite snapshot directory identity changed");
    }
}

function isPrivateFile(stat: BigIntStats): boolean {
    return stat.isFile() && stat.nlink === 1n;
}

function sameFile(expected: BigIntStats, actual: BigIntStats): boolean {
    return isPrivateFile(actual) && identity(expected) === identity(actual)
        && expected.size === actual.size && expected.mtimeNs === actual.mtimeNs && expected.ctimeNs === actual.ctimeNs;
}

async function removeSnapshot(root: Directory, directory: Directory, ownerStat?: BigIntStats): Promise<void> {
    if (path.dirname(directory.pathname) !== root.pathname || !SNAPSHOT_NAME.test(path.basename(directory.pathname))) {
        throw new Error("Antigravity SQLite snapshot cleanup target is outside its owned temporary directory");
    }
    await assertSameDirectory(root);
    await assertSameDirectory(directory);
    const files = new Map<string, BigIntStats>();
    for await (const entry of await fs.opendir(directory.pathname)) {
        if (!SNAPSHOT_FILES.has(entry.name) || files.has(entry.name)) {
            throw new Error("Antigravity SQLite snapshot cleanup found an unexpected entry");
        }
        const stat = await fs.lstat(path.join(directory.pathname, entry.name), { bigint: true });
        if (!isPrivateFile(stat)) throw new Error("Antigravity SQLite snapshot cleanup found a link or non-file");
        files.set(entry.name, stat);
    }
    const currentOwner = files.get(OWNER_FILE);
    if (ownerStat && (!currentOwner || !sameFile(ownerStat, currentOwner))) return;
    for (const name of SNAPSHOT_FILES) {
        const expected = files.get(name);
        if (!expected) continue;
        await assertSameDirectory(root);
        await assertSameDirectory(directory);
        const filename = path.join(directory.pathname, name);
        if (!sameFile(expected, await fs.lstat(filename, { bigint: true }))) {
            throw new Error("Antigravity SQLite snapshot cleanup file identity changed");
        }
        await fs.unlink(filename);
    }
    await assertSameDirectory(root);
    await assertSameDirectory(directory);
    await fs.rmdir(directory.pathname);
}

async function cleanupCurrentSnapshot(root: Directory, directory: Directory): Promise<void> {
    for (let attempt = 0; ; attempt++) {
        try { return await removeSnapshot(root, directory); }
        catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (attempt >= 5 || !code || !CLEANUP_RETRY_ERRORS.has(code)) throw error;
            await delay(50 * (attempt + 1));
        }
    }
}

function processIsGone(pid: number): boolean {
    if (pid === process.pid) return false;
    try { process.kill(pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    return false;
}

async function expiredOwner(directory: Directory, now: number): Promise<BigIntStats | undefined> {
    const filename = path.join(directory.pathname, OWNER_FILE);
    const stat = await fs.lstat(filename, { bigint: true });
    if (!isPrivateFile(stat) || stat.size < 1n || stat.size > BigInt(OWNER_LIMIT)) return;
    const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        if (!sameFile(stat, await handle.stat({ bigint: true }))) return;
        const bytes = Buffer.alloc(Number(stat.size));
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== bytes.length || !sameFile(stat, await handle.stat({ bigint: true }))) return;
        const owner = JSON.parse(bytes.toString("utf8"));
        if (owner?.format !== ROOT_NAME || owner.snapshot !== path.basename(directory.pathname)
            || owner.directory !== directory.identity || owner.host !== os.hostname()
            || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff
            || !Number.isSafeInteger(owner.createdAtMs) || owner.createdAtMs <= 0
            || now - owner.createdAtMs < RETENTION_MS || !processIsGone(owner.pid)) return;
        return stat;
    } finally {
        await handle.close();
    }
}

async function sweepExpired(root: Directory, now: number): Promise<void> {
    await assertSameDirectory(root);
    for await (const entry of await fs.opendir(root.pathname)) {
        if (!entry.isDirectory() || !SNAPSHOT_NAME.test(entry.name)) continue;
        try {
            const directory = await physicalDirectory(path.join(root.pathname, entry.name));
            const ownerStat = await expiredOwner(directory, now);
            if (ownerStat) await removeSnapshot(root, directory, ownerStat);
        } catch {
            continue;
        }
    }
}

function requestSweep(root: Directory): Promise<void> {
    const existing = sweeps.get(root.pathname);
    if (existing && performance.now() < existing.nextAt) return existing.completed;
    const sweep: Sweep = { nextAt: Infinity, completed: Promise.resolve() };
    sweep.completed = sweepExpired(root, Date.now()).catch(() => {}).finally(() => {
        sweep.nextAt = performance.now() + SWEEP_INTERVAL_MS;
    });
    sweeps.set(root.pathname, sweep);
    return sweep.completed;
}

export async function createAntigravitySnapshotDirectory(): Promise<{
    directory: string;
    cleanup: () => Promise<void>;
    sweepCompleted: Promise<void>;
}> {
    const base = await fs.realpath(os.tmpdir());
    const pathname = path.join(base, ROOT_NAME);
    try { await fs.mkdir(pathname, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const root = await physicalDirectory(pathname);
    const sweepCompleted = requestSweep(root);
    const snapshot = `snapshot-${randomUUID()}`;
    const snapshotPath = path.join(root.pathname, snapshot);
    await fs.mkdir(snapshotPath, { mode: 0o700 });
    const directory = await physicalDirectory(snapshotPath);
    try {
        const owner = { format: ROOT_NAME, snapshot, directory: directory.identity, host: os.hostname(), pid: process.pid, createdAtMs: Date.now() };
        await fs.writeFile(path.join(snapshotPath, OWNER_FILE), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    } catch (error) {
        await removeSnapshot(root, directory).catch(() => {});
        throw error;
    }
    return { directory: snapshotPath, cleanup: () => cleanupCurrentSnapshot(root, directory), sweepCompleted };
}
