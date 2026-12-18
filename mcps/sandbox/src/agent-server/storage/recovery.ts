import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync,
    readSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFault } from '../protocol.js';
import type { SqlDatabase } from './internal.js';
import { sha256, storagePath } from './objects.js';
import { verifyTail } from './segments.js';
import { collectReferencedSegmentIds, managedSegmentPath, rowsOf } from './object-references.js';

interface StorageLockOwner {
    pid: number;
    token: string;
    processIdentity?: string;
}

function processIdentity(pid: number): string | undefined {
    try {
        if (process.platform === 'win32') {
            const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToFileTimeUtc()`;
            const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command],
                { encoding: 'utf8', windowsHide: true, timeout: 2000, maxBuffer: 8192 });
            const ticks = result.stdout?.trim();
            if (!result.error && result.status === 0 && ticks && /^\d{1,20}$/u.test(ticks)) return `win32:${ticks}`;
        } else if (process.platform === 'linux') {
            const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
            const commandEnd = stat.lastIndexOf(')');
            const ticks = commandEnd >= 0 ? stat.slice(commandEnd + 1).trim().split(/\s+/u)[19] : undefined;
            if (/^[a-f\d-]{36}$/u.test(boot) && ticks && /^\d+$/u.test(ticks)) return `linux:${boot}:${ticks}`;
        }
    } catch { return undefined; }
    return undefined;
}

function storageBusy(message: string): AgentFault {
    return new AgentFault('STORAGE_BUSY', message, { retryAfterMs: 2500 }, false, true);
}

function readStorageLock(lockPath: string): { owner: StorageLockOwner; contents: string } | undefined {
    try {
        const stats = statSync(lockPath);
        if (stats.size > 4096) throw new Error('size');
        const contents = readFileSync(lockPath, 'utf8');
        if (!contents && Date.now() - stats.mtimeMs < 10_000) {
            throw storageBusy('另一个进程正在建立存储锁，请稍后再试');
        }
        const owner = JSON.parse(contents) as StorageLockOwner;
        if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || typeof owner.token !== 'string') throw new Error('format');
        return { owner, contents };
    } catch (error) {
        if (error instanceof AgentFault) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw new AgentFault('STORAGE_RECOVERY_REQUIRED', '存储所有权锁无法核验，保留原文件等待恢复');
    }
}

function isStaleOwner(owner: StorageLockOwner): boolean {
    try { process.kill(owner.pid, 0); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    }
    const expected = owner.processIdentity;
    if (typeof expected !== 'string' || !expected.startsWith(`${process.platform}:`)) return false;
    if (!/^(?:win32:\d{1,20}|linux:[a-f\d-]{36}:\d+)$/u.test(expected)) return false;
    const current = processIdentity(owner.pid);
    return current !== undefined && current !== expected;
}

function quarantineStaleLock(root: string, lockPath: string, contents: string): void {
    const quarantine = join(root, 'quarantine');
    mkdirSync(quarantine, { recursive: true });
    const claim = join(quarantine, `stale-lock-${sha256(Buffer.from(contents))}.claim`);
    try { mkdirSync(claim); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        throw storageBusy('原存储锁已有恢复声明；如持续未清理，请核对隔离目录和原持有者');
    }
    try {
        if (readStorageLock(lockPath)?.contents !== contents) {
            throw storageBusy('存储所有权已经变化，保留当前锁');
        }
        renameSync(lockPath, join(quarantine, `stale-lock-${randomUUID()}.json`));
    } finally {
        try { rmdirSync(claim); } catch {}
    }
}

export function acquireStorageLock(root: string, token: string): () => void {
    const lockPath = join(root, 'storage.lock');
    const previous = readStorageLock(lockPath);
    if (previous) {
        if (!isStaleOwner(previous.owner)) throw storageBusy('存储目录已经由另一执行单元持有，或原持有者身份暂不能核验');
        quarantineStaleLock(root, lockPath, previous.contents);
    }
    const identity = processIdentity(process.pid);
    let descriptor: number;
    try { descriptor = openSync(lockPath, 'wx', 0o600); } catch {
        throw storageBusy('存储目录正在被另一执行单元打开');
    }
    try {
        writeFileSync(descriptor, JSON.stringify({ schemaVersion: 1, pid: process.pid, token, createdAt: new Date().toISOString(),
            ...(identity ? { processIdentity: identity } : {}) }));
        fsyncSync(descriptor);
    } finally { closeSync(descriptor); }
    return () => releaseOwnedStorageLock(root, token);
}

export function releaseOwnedStorageLock(root: string, token: string): void {
    const lockPath = join(root, 'storage.lock');
    try {
        if (statSync(lockPath).size > 4096) return;
        const current = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string; pid?: number };
        if (current.token === token && current.pid === process.pid) unlinkSync(lockPath);
    } catch { return; }
}

function pendingSegmentPaths(database: SqlDatabase): Map<string, string | null> {
    const live = collectReferencedSegmentIds(database);
    const pending = new Map<string, string | null>();
    for (const entry of rowsOf(database, `SELECT id AS segment_id,json_extract(value_json,'$.path') AS path FROM server_state WHERE kind='retentionGcSegment'
        UNION ALL SELECT json_extract(value_json,'$.targetId'),json_extract(value_json,'$.path') FROM server_state
        WHERE kind='policyTransitionGc' AND json_extract(value_json,'$.kind')='segment'`)) {
        if (typeof entry.segment_id !== 'string' || live.has(entry.segment_id)) continue;
        const previous = pending.get(entry.segment_id);
        const valid = typeof entry.path === 'string' && managedSegmentPath(entry.path);
        pending.set(entry.segment_id, valid && (previous === undefined || previous === entry.path) ? entry.path as string : null);
    }
    return pending;
}

export function recoverSegments(database: SqlDatabase, root: string): { repaired: number; corrupt: number } {
    let pending: Map<string, string | null> | undefined;
    let cursor = '';
    let repaired = 0;
    let corrupt = 0;
    for (;;) {
        const rows = database.prepare("SELECT segment_id,path,state,committed_offset FROM segments WHERE segment_id > ? AND codec = 'identity' ORDER BY segment_id LIMIT 50").all(cursor);
        if (!rows.length) break;
        for (const row of rows) {
            cursor = String(row.segment_id);
            try {
                const storedPath = String(row.path);
                const fullPath = storagePath(root, storedPath);
                const committedOffset = Number(row.committed_offset);
                const size = statSync(fullPath).size;
                if (size > committedOffset) {
                    quarantineSuffix(root, fullPath, cursor, committedOffset, size);
                    repaired += 1;
                }
                verifyTail(root, { path: storedPath, committedOffset });
            } catch (error) {
                if (row.state === 'gcPending' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
                    pending ??= pendingSegmentPaths(database);
                    if (pending.get(cursor) === row.path) continue;
                }
                database.prepare('UPDATE segments SET state = ? WHERE segment_id = ?').run('corrupt', cursor);
                corrupt += 1;
            }
        }
    }
    return { repaired, corrupt };
}

function quarantineSuffix(root: string, fullPath: string, segmentId: string, committedOffset: number, size: number): void {
    if (!Number.isSafeInteger(committedOffset) || committedOffset < 8 || size - committedOffset > 32 * 1024 * 1024) {
        throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '未提交历史后缀大小无效');
    }
    const quarantineId = randomUUID();
    const quarantineDir = join(root, 'quarantine');
    mkdirSync(quarantineDir, { recursive: true });
    const suffixPath = join(quarantineDir, `${quarantineId}.suffix`);
    const source = openSync(fullPath, 'r+');
    const destination = openSync(suffixPath, 'wx', 0o600);
    const bytes = Buffer.alloc(64 * 1024);
    const hashes: string[] = [];
    const digest = createHash('sha256');
    try {
        let offset = committedOffset;
        while (offset < size) {
            const count = readSync(source, bytes, 0, Math.min(bytes.length, size - offset), offset);
            if (!count) throw new Error('short read');
            let written = 0;
            while (written < count) written += writeSync(destination, bytes, written, count - written);
            hashes.push(sha256(bytes.subarray(0, count)));
            digest.update(bytes.subarray(0, count));
            offset += count;
        }
        fsyncSync(destination);
        const manifest = openSync(join(quarantineDir, `${quarantineId}.json`), 'wx', 0o600);
        try {
            writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, segmentId, committedOffset,
                bytes: size - committedOffset, sha256: digest.digest('hex'), chunkSha256: hashes, createdAt: new Date().toISOString() }));
            fsyncSync(manifest);
        } finally { closeSync(manifest); }
        ftruncateSync(source, committedOffset);
        fsyncSync(source);
    } finally { closeSync(destination); closeSync(source); }
}
