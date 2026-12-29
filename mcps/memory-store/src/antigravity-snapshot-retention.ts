import { execFile, type ChildProcess } from "node:child_process";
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
const CREATED_GRACE_MS = 5 * 60 * 1000;
const PID_REUSE_TOLERANCE_MS = 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const PROCESS_QUERY_TIMEOUT_MS = 8000;
const MAX_PROBE_PIDS_PER_SWEEP = 32;
const CLEANUP_RETRY_ERRORS = new Set(["EACCES", "EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);
const WORKER_ARGV_MARKERS = new Set(["--memory-store-isolated-source-job", "--memory-store-isolated-source"]);

type Directory = { pathname: string; identity: string };
type Sweep = { nextAt: number; completed: Promise<void> };
type ProcessStartProbe = (pids: number[]) => Promise<Map<number, number | null>>;

interface SnapshotOwnerRecord {
    format: string;
    snapshot: string;
    directory: string;
    host: string;
    pid: number;
    createdAtMs: number;
    processStartedAtMs?: number;
}

interface CandidateSnapshot {
    directory: Directory;
    ownerStat: BigIntStats;
    owner: SnapshotOwnerRecord;
}

const sweeps = new Map<string, Sweep>();
const activeProbeChildren = new Set<ChildProcess>();
const SNAPSHOT_ABORT_SYMBOL = Symbol.for("memory-store.abort-antigravity-snapshot-probes");
let exitProbeCleanupBound = false;
let probesAborted = false;
const currentProcessStartedAtMs = Math.max(1, Math.round(Date.now() - process.uptime() * 1000));

function killActiveProbes(): void {
    for (const child of activeProbeChildren) {
        try { child.kill("SIGKILL"); } catch {}
    }
    activeProbeChildren.clear();
}

export function abortAntigravitySnapshotProbes(): void {
    probesAborted = true;
    killActiveProbes();
}

export function resetAntigravitySnapshotProbesForTest(): void {
    probesAborted = false;
}

(globalThis as Record<symbol, unknown>)[SNAPSHOT_ABORT_SYMBOL] = abortAntigravitySnapshotProbes;

function trackProbeChild(child: ChildProcess): () => void {
    activeProbeChildren.add(child);
    if (!exitProbeCleanupBound) {
        exitProbeCleanupBound = true;
        process.on("exit", killActiveProbes);
    }
    return () => {
        activeProbeChildren.delete(child);
        if (exitProbeCleanupBound && activeProbeChildren.size === 0) {
            exitProbeCleanupBound = false;
            process.off("exit", killActiveProbes);
        }
    };
}

export function isShortLivedWorkerProcess(argv: readonly string[] = process.argv, hasIpc = typeof process.send === "function"): boolean {
    return hasIpc || argv.some(arg => WORKER_ARGV_MARKERS.has(arg));
}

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

type PidLiveness = "gone" | "alive" | "unknown";

function checkPidLiveness(pid: number): PidLiveness {
    if (pid === process.pid) return "alive";
    try {
        process.kill(pid, 0);
        return "alive";
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ESRCH" ? "gone" : "unknown";
    }
}

export async function resolveWindowsSystemPowerShellPath(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
    if (process.platform !== "win32") return undefined;
    const lookupEnv = (targetName: string): string | undefined => {
        for (const [entryKey, entryValue] of Object.entries(env)) {
            if (entryKey.toLowerCase() === targetName && typeof entryValue === "string" && entryValue.trim()) {
                return entryValue;
            }
        }
        return undefined;
    };
    const rawRoot = lookupEnv("systemroot") || lookupEnv("windir");
    if (!rawRoot || !/^[a-zA-Z]:[\\/]/u.test(rawRoot) || !path.win32.isAbsolute(rawRoot)) return undefined;
    try {
        const realRoot = await fs.realpath(rawRoot);
        const candidate = path.win32.join(realRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const stat = await fs.lstat(candidate, { bigint: true });
        if (!stat.isFile()) return undefined;
        const realExe = await fs.realpath(candidate);
        const relative = path.win32.relative(realRoot, realExe);
        if (!relative || relative.startsWith("..") || path.win32.isAbsolute(relative)) return undefined;
        return realExe;
    } catch {
        return undefined;
    }
}

export async function queryWindowsProcessStartTimesMs(pids: number[], env: NodeJS.ProcessEnv = process.env): Promise<Map<number, number | null>> {
    const result = new Map<number, number | null>();
    if (process.platform !== "win32" || probesAborted || !pids.length) return result;
    const unique = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff))]
        .slice(0, MAX_PROBE_PIDS_PER_SWEEP);
    if (!unique.length) return result;
    const psExe = await resolveWindowsSystemPowerShellPath(env);
    if (!psExe || probesAborted) return result;
    const script = [
        "$epoch = [datetime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)",
        "$out = @{}",
        `foreach ($id in @(${unique.join(",")})) {`,
        "  try {",
        "    $proc = [System.Diagnostics.Process]::GetProcessById($id)",
        "    try { $out[[string]$id] = [int64][Math]::Round(($proc.StartTime.ToUniversalTime() - $epoch).TotalMilliseconds) }",
        "    catch { $out[[string]$id] = $null }",
        "    finally { $proc.Dispose() }",
        "  } catch [System.ArgumentException] {",
        "    $out[[string]$id] = -1",
        "  } catch {",
        "    $out[[string]$id] = $null",
        "  }",
        "}",
        "$out | ConvertTo-Json -Compress",
    ].join("\n");
    const stdout = await new Promise<string | undefined>(resolve => {
        let settled = false;
        let untrack: (() => void) | undefined;
        const finish = (value: string | undefined) => {
            if (settled) return;
            settled = true;
            untrack?.();
            resolve(value);
        };
        try {
            const child = execFile(
                psExe,
                ["-NoProfile", "-NonInteractive", "-Command", script],
                {
                    env,
                    windowsHide: true,
                    timeout: PROCESS_QUERY_TIMEOUT_MS,
                    killSignal: "SIGKILL",
                    maxBuffer: 256 * 1024,
                },
                (error, out) => finish(error ? undefined : out),
            );
            untrack = trackProbeChild(child);
            child.once("exit", () => untrack?.());
        } catch {
            finish(undefined);
        }
    });
    if (!stdout?.trim()) return result;
    try {
        const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
        for (const pid of unique) {
            const raw = parsed[String(pid)];
            if (raw === -1) result.set(pid, -1);
            else if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) result.set(pid, raw);
            else result.set(pid, null);
        }
    } catch {
        return result;
    }
    return result;
}

let activeProcessStartProbe: ProcessStartProbe = pids => queryWindowsProcessStartTimesMs(pids);

export function isReusedPid(owner: SnapshotOwnerRecord, actualStartMs: number | null | undefined): boolean {
    if (actualStartMs === -1) return true;
    if (typeof actualStartMs !== "number" || !Number.isSafeInteger(actualStartMs) || actualStartMs <= 0) return false;
    if (!Number.isSafeInteger(owner.processStartedAtMs) || (owner.processStartedAtMs ?? 0) <= 0) return false;
    return actualStartMs > owner.processStartedAtMs! + PID_REUSE_TOLERANCE_MS
        && actualStartMs > owner.createdAtMs + PID_REUSE_TOLERANCE_MS;
}

async function readValidOwner(directory: Directory, now: number, graceMs: number): Promise<CandidateSnapshot | undefined> {
    const filename = path.join(directory.pathname, OWNER_FILE);
    const stat = await fs.lstat(filename, { bigint: true });
    if (!isPrivateFile(stat) || stat.size < 1n || stat.size > BigInt(OWNER_LIMIT)) return;
    const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        if (!sameFile(stat, await handle.stat({ bigint: true }))) return;
        const bytes = Buffer.alloc(Number(stat.size));
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== bytes.length || !sameFile(stat, await handle.stat({ bigint: true }))) return;
        if (bytes.every(byte => byte === 0)) return;
        const owner = JSON.parse(bytes.toString("utf8")) as Partial<SnapshotOwnerRecord> | null;
        if (!owner || typeof owner !== "object" || Array.isArray(owner)) return;
        if (owner.format !== ROOT_NAME || owner.snapshot !== path.basename(directory.pathname)
            || owner.directory !== directory.identity || owner.host !== os.hostname()
            || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0 || owner.pid! > 0x7fffffff
            || !Number.isSafeInteger(owner.createdAtMs) || owner.createdAtMs! <= 0
            || now - owner.createdAtMs! < graceMs) return;
        if (owner.processStartedAtMs !== undefined
            && (!Number.isSafeInteger(owner.processStartedAtMs) || owner.processStartedAtMs <= 0)) return;
        return { directory, ownerStat: stat, owner: owner as SnapshotOwnerRecord };
    } finally {
        await handle.close();
    }
}

async function sweepExpired(
    root: Directory,
    now: number,
    graceMs = CREATED_GRACE_MS,
    probe: ProcessStartProbe = activeProcessStartProbe,
    allowExternalProbe = !isShortLivedWorkerProcess(),
): Promise<void> {
    await assertSameDirectory(root);
    const checkReuse: CandidateSnapshot[] = [];
    for await (const entry of await fs.opendir(root.pathname)) {
        if (!entry.isDirectory() || !SNAPSHOT_NAME.test(entry.name)) continue;
        try {
            const directory = await physicalDirectory(path.join(root.pathname, entry.name));
            const candidate = await readValidOwner(directory, now, graceMs);
            if (!candidate) continue;
            const liveness = checkPidLiveness(candidate.owner.pid);
            if (liveness === "gone") {
                await removeSnapshot(root, candidate.directory, candidate.ownerStat);
            } else if (allowExternalProbe && liveness === "alive" && candidate.owner.pid !== process.pid && candidate.owner.processStartedAtMs !== undefined) {
                checkReuse.push(candidate);
            }
        } catch {
            continue;
        }
    }
    if (!checkReuse.length || probesAborted) return;
    const startTimes = await probe(checkReuse.map(item => item.owner.pid)).catch(() => new Map<number, number | null>());
    if (probesAborted) return;
    for (const candidate of checkReuse) {
        if (!isReusedPid(candidate.owner, startTimes.get(candidate.owner.pid))) continue;
        try {
            await removeSnapshot(root, candidate.directory, candidate.ownerStat);
        } catch {
            continue;
        }
    }
}

function isSnapshotSweepDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.MEMORY_STORE_DISABLE_SNAPSHOT_SWEEP === "1" || env.MEMORY_STORE_TEST_DISABLE_SNAPSHOT_SWEEP === "1";
}

function requestSweep(root: Directory, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (isSnapshotSweepDisabled(env)) return Promise.resolve();
    const existing = sweeps.get(root.pathname);
    if (existing && performance.now() < existing.nextAt) return existing.completed;
    const sweep: Sweep = { nextAt: Infinity, completed: Promise.resolve() };
    sweep.completed = sweepExpired(root, Date.now()).catch(() => {}).finally(() => {
        sweep.nextAt = performance.now() + SWEEP_INTERVAL_MS;
    });
    sweeps.set(root.pathname, sweep);
    return sweep.completed;
}

export async function scheduleAntigravitySnapshotSweep(env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (isSnapshotSweepDisabled(env)) return;
    let root: Directory;
    try {
        const base = await fs.realpath(os.tmpdir());
        root = await physicalDirectory(path.join(base, ROOT_NAME));
    } catch {
        return;
    }
    await requestSweep(root, env);
}

export async function sweepAntigravitySnapshotsNow(options: {
    now?: number;
    graceMs?: number;
    probe?: ProcessStartProbe;
    allowExternalProbe?: boolean;
} = {}): Promise<void> {
    const base = await fs.realpath(os.tmpdir());
    const pathname = path.join(base, ROOT_NAME);
    const root = await physicalDirectory(pathname);
    await sweepExpired(
        root,
        options.now ?? Date.now(),
        options.graceMs ?? CREATED_GRACE_MS,
        options.probe ?? activeProcessStartProbe,
        options.allowExternalProbe ?? !isShortLivedWorkerProcess(),
    );
}

export function setAntigravitySnapshotProbeForTest(probe?: ProcessStartProbe): void {
    activeProcessStartProbe = probe ?? (pids => queryWindowsProcessStartTimesMs(pids));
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
        const owner: SnapshotOwnerRecord = {
            format: ROOT_NAME,
            snapshot,
            directory: directory.identity,
            host: os.hostname(),
            pid: process.pid,
            createdAtMs: Date.now(),
            processStartedAtMs: currentProcessStartedAtMs,
        };
        await fs.writeFile(path.join(snapshotPath, OWNER_FILE), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    } catch (error) {
        await removeSnapshot(root, directory).catch(() => {});
        throw error;
    }
    return { directory: snapshotPath, cleanup: () => cleanupCurrentSnapshot(root, directory), sweepCompleted };
}
