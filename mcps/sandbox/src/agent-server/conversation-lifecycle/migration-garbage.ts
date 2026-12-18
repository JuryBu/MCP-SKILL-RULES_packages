import { lstatSync, unlinkSync } from 'node:fs';
import { AgentFault, canonicalJson } from '../protocol.js';
import type { SqlDatabase } from '../storage/internal.js';
import { storagePath } from '../storage/objects.js';
import { readVerifiedObjectFile } from '../storage/object-slices.js';
import { verifyTail } from '../storage/segments.js';
import { collectObjectReferences, collectReferencedSegmentIds, GC_MICRO_BATCH_SIZE, managedObjectPath, managedSegmentPath } from '../storage/object-references.js';

interface MigrationGarbage {
    operationId: string;
    conversationId: string;
    kind: 'object' | 'segment';
    targetId: string;
    path: string;
    lastError?: string;
    beforeCleanup?: { state: string; generation: number; bytes: number };
}

export function queueLifecycleMigrationGarbage(database: SqlDatabase, conversationId: string, operationId: string, rootId = conversationId): void {
    const hashes = new Set(database.prepare("SELECT target_id FROM refs WHERE cid=? AND target_kind='object' UNION SELECT object_hash FROM content_items WHERE cid=? UNION SELECT content_hash FROM workspace_changes WHERE cid=? UNION SELECT content_hash FROM restore_plans WHERE cid=?")
        .all(conversationId, conversationId, conversationId, conversationId).map(row => String(row.target_id)));
    for (const row of database.prepare("SELECT value_json FROM server_state WHERE kind='workspacePendingTool' AND json_extract(value_json,'$.conversationId')=?").all(conversationId)) {
        const value = JSON.parse(String(row.value_json));
        if (typeof value.stateHash === 'string') hashes.add(value.stateHash);
        if (typeof value.frozenHash === 'string') hashes.add(value.frozenHash);
    }
    const dependencies = database.prepare('SELECT payload_hash FROM object_dependencies WHERE source_hash=?');
    for (const hash of hashes) {
        for (const row of dependencies.all(hash)) hashes.add(String(row.payload_hash));
    }
    const insert = database.prepare("INSERT OR IGNORE INTO server_state (kind,id,revision,value_json) VALUES ('policyTransitionGc',?,1,?)");
    const write = (value: MigrationGarbage) => insert.run(canonicalJson([operationId, rootId, value.kind, value.targetId]), canonicalJson(value));
    const objectPath = database.prepare('SELECT path FROM objects WHERE hash=?');
    for (const hash of hashes) {
        const row = objectPath.get(hash);
        if (row) write({ operationId, conversationId, kind: 'object', targetId: hash, path: String(row.path) });
    }
    for (const row of database.prepare('SELECT segment_id,path FROM segments WHERE cid=?').all(conversationId)) {
        write({ operationId, conversationId, kind: 'segment', targetId: String(row.segment_id), path: String(row.path) });
    }
}

interface Candidate {
    entries: { id: string; value: MigrationGarbage }[];
    value: MigrationGarbage;
    path: string;
    bytes: number;
    state: string;
    generation: number;
    storedHash: string;
    frameCount: number;
    committedOffset: number;
}

function checkPath(item: Candidate): void {
    const valid = item.value.kind === 'object' ? managedObjectPath(item.path)
        : item.value.kind === 'segment' && managedSegmentPath(item.path);
    if (!valid || item.entries.some(entry => entry.value.path !== item.path)) {
        throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '迁移清理位置与原托管对象不同');
    }
}

export function collectLifecycleMigrationGarbage(database: SqlDatabase, dataDir: string, operationId: string, conversationIds?: readonly string[]): {
    removed: number; bytesRemoved: number; retained: number; failures: { targetId: string; code: string }[];
} {
    const result = { removed: 0, bytesRemoved: 0, retained: 0, failures: [] as { targetId: string; code: string }[] };
    const version = database.prepare('PRAGMA data_version');
    const snapshot = version.get()?.data_version;
    const scope = conversationIds && new Set(conversationIds);
    const entries = database.prepare("SELECT id,value_json FROM server_state WHERE kind='policyTransitionGc' AND json_extract(value_json,'$.operationId')=? ORDER BY id")
        .all(operationId).map(row => ({ id: String(row.id), value: JSON.parse(String(row.value_json)) as MigrationGarbage }))
        .filter(entry => !scope || scope.has(entry.value.conversationId));
    if (!entries.length) return result;

    const references = entries.some(entry => entry.value.kind === 'object') ? collectObjectReferences(database) : undefined;
    const segments = entries.some(entry => entry.value.kind === 'segment') ? collectReferencedSegmentIds(database) : undefined;
    const getObject = database.prepare('SELECT path,stored_bytes,state,generation,stored_hash FROM objects WHERE hash=?');
    const getSegment = database.prepare('SELECT path,stored_bytes,state,generation,stored_hash,frame_count,committed_offset FROM segments WHERE segment_id=?');
    const ready: Candidate[] = [];
    const blocked = new Map<string, Candidate>();
    const retainedSegments: Candidate[] = [];
    const missing: string[] = [];
    const groups = new Map<string, typeof entries>();
    for (const entry of entries) {
        const key = entry.value.kind + ':' + entry.value.targetId;
        const group = groups.get(key);
        if (group) group.push(entry);
        else groups.set(key, [entry]);
    }
    for (const group of groups.values()) {
        const { value } = group[0];
        const object = value.kind === 'object';
        const row = (object ? getObject : getSegment).get(value.targetId);
        if (!row) {
            for (const entry of group) missing.push(entry.id);
            continue;
        }
        const item = { entries: group, value, path: String(row.path), bytes: Number(row.stored_bytes),
            state: String(row.state), generation: Number(row.generation), storedHash: String(row.stored_hash),
            frameCount: Number(row.frame_count ?? 0), committedOffset: Number(row.committed_offset ?? 0) };
        if (object && references?.has(value.targetId)) blocked.set(value.targetId, item);
        else if (object || !segments?.has(value.targetId)) ready.push(item);
        else retainedSegments.push(item);
    }

    const removeEntry = database.prepare("DELETE FROM server_state WHERE kind='policyTransitionGc' AND id=?");
    const rememberState = database.prepare("UPDATE server_state SET value_json=? WHERE kind='policyTransitionGc' AND id=?");
    const markFailure = database.prepare("UPDATE server_state SET revision=revision+1,value_json=? WHERE kind='policyTransitionGc' AND id=?");
    const markObject = database.prepare("UPDATE objects SET state='gcPending' WHERE hash=? AND path=?");
    const markSegment = database.prepare("UPDATE segments SET state='gcPending' WHERE segment_id=? AND path=?");
    const deleteObject = database.prepare("DELETE FROM objects WHERE hash=? AND path=? AND state='gcPending'");
    const deleteSegment = database.prepare("DELETE FROM segments WHERE segment_id=? AND path=? AND state='gcPending'");

    const restoreObject = database.prepare("UPDATE objects SET state=? WHERE hash=? AND path=? AND generation=? AND stored_bytes=? AND state='gcPending'");
    const restoreSegment = database.prepare("UPDATE segments SET state=? WHERE segment_id=? AND path=? AND generation=? AND stored_bytes=? AND state='gcPending'");

    function restorePinned(item: Candidate): void {
        checkPath(item);
        const original = item.value.beforeCleanup;
        const object = item.value.kind === 'object';
        if (!original || original.generation !== item.generation || original.bytes !== item.bytes
            || !(object ? original.state === 'ready' : ['sealed', 'tail'].includes(original.state))) {
            throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '待清理内容已有引用，但原状态或代次无法核实');
        }
        const path = storagePath(dataDir, item.path);
        const file = lstatSync(path);
        if (!file.isFile() || file.size !== item.bytes) throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '重新引用的原件大小不符');
        if (object) readVerifiedObjectFile({ path, storedHash: item.storedHash, storedBytes: item.bytes });
        else verifyTail(dataDir, { path: item.path, committedOffset: item.committedOffset }, item.frameCount);
        const restore = object ? restoreObject : restoreSegment;
        if (!restore.run(original.state, item.value.targetId, item.path, item.generation, item.bytes).changes) {
            throw new AgentFault('RETENTION_TRANSITION_BUSY', '重新引用的原件在恢复前发生变化');
        }
    }

    function transaction(action: () => void, beforeUnlink?: Candidate[]): void {
        database.exec('BEGIN IMMEDIATE');
        let changed: boolean;
        try {
            changed = version.get()?.data_version !== snapshot;
            if (!changed) action();
            else if (beforeUnlink) {
                for (const item of beforeUnlink) {
                    if (item.state === 'gcPending') continue;
                    const file = lstatSync(storagePath(dataDir, item.path), { throwIfNoEntry: false });
                    if (!file?.isFile() || file.size !== item.bytes) continue;
                    restorePinned(item);
                }
            }
            database.exec('COMMIT');
        } catch (error) {
            database.exec('ROLLBACK');
            throw error;
        }
        if (changed) throw new AgentFault('RETENTION_TRANSITION_BUSY', '迁移清理期间有其他连接写入，需要重新核对引用');
    }

    function applyBatch(batch: Candidate[], phase: 'mark' | 'unlink' | 'restore', action: (item: Candidate) => void): Candidate[] {
        const completed: Candidate[] = [];
        transaction(() => {
            for (const item of batch) {
                database.exec('SAVEPOINT migration_gc');
                try {
                    action(item);
                    database.exec('RELEASE migration_gc');
                    completed.push(item);
                } catch (error) {
                    database.exec('ROLLBACK TO migration_gc');
                    database.exec('RELEASE migration_gc');
                    const code = error instanceof AgentFault ? error.code : (error as NodeJS.ErrnoException).code ?? 'STORAGE_DURABILITY_FAILED';
                    const failedAt = new Date().toISOString();
                    for (const entry of item.entries) {
                        markFailure.run(canonicalJson({ ...entry.value, lastError: code, failedAt }), entry.id);
                    }
                    result.failures.push({ targetId: item.value.targetId, code });
                }
            }
        }, phase === 'unlink' ? batch : undefined);
        return completed;
    }

    if (missing.length) transaction(() => { for (const id of missing) removeEntry.run(id); });
    let cursor = 0;
    while (cursor < ready.length) {
        const batch = ready.slice(cursor, cursor + GC_MICRO_BATCH_SIZE);
        cursor += batch.length;
        const marked = applyBatch(batch, 'mark', item => {
            checkPath(item);
            if (item.state !== 'gcPending') {
                const beforeCleanup = { state: item.state, generation: item.generation, bytes: item.bytes };
                for (const entry of item.entries) {
                    entry.value.beforeCleanup = beforeCleanup;
                    rememberState.run(canonicalJson(entry.value), entry.id);
                }
            }
            const mark = item.value.kind === 'object' ? markObject : markSegment;
            if (Number(mark.run(item.value.targetId, item.path).changes) !== 1) throw new AgentFault('STORAGE_SEGMENT_CORRUPT', '迁移清理对象未标记');
        });
        if (!marked.length) continue;
        const removed = applyBatch(marked, 'unlink', item => {
            try { unlinkSync(storagePath(dataDir, item.path)); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            const remove = item.value.kind === 'object' ? deleteObject : deleteSegment;
            if (Number(remove.run(item.value.targetId, item.path).changes) !== 1) throw new AgentFault('STORAGE_DURABILITY_FAILED', '迁移清理对象未删除');
            for (const entry of item.entries) removeEntry.run(entry.id);
        });
        for (const item of removed) {
            result.removed++;
            result.bytesRemoved += item.bytes;
            if (item.value.kind !== 'object') continue;
            for (const payload of references!.releaseCommittedSource(item.value.targetId)) {
                const dependent = blocked.get(payload);
                if (dependent) {
                    blocked.delete(payload);
                    ready.push(dependent);
                }
            }
        }
    }
    const repinned = [...blocked.values(), ...retainedSegments].filter(item => item.state === 'gcPending');
    for (let offset = 0; offset < repinned.length; offset += GC_MICRO_BATCH_SIZE) {
        applyBatch(repinned.slice(offset, offset + GC_MICRO_BATCH_SIZE), 'restore', restorePinned);
    }
    if (!result.failures.length && (blocked.size || retainedSegments.length)) {
        transaction(() => {
            for (const item of blocked.values()) {
                for (const entry of item.entries) removeEntry.run(entry.id);
            }
            for (const item of retainedSegments) {
                for (const entry of item.entries) removeEntry.run(entry.id);
            }
        });
        result.retained = blocked.size + retainedSegments.length;
    }
    return result;
}
