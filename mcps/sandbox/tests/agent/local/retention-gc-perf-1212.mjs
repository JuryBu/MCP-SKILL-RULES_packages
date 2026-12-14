import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadMigrations, migrateDatabase } from '../../../dist/agent-server/storage/migrations.js';
import { collectRetentionGarbage } from '../../../dist/agent-server/storage/retention.js';

function sha(seed) {
    return createHash('sha256').update(seed).digest('hex');
}

test('collectRetentionGarbage handles thousands of pending GC objects and unindexed references in O(N+M) without starving SQLite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sandbox-gc-perf-1212-'));
    try {
        const db = new DatabaseSync(join(root, 'catalog.sqlite'), { enableForeignKeyConstraints: true });
        try {
            db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
            migrateDatabase(db, loadMigrations(), true);
            const nowIso = new Date().toISOString();

            // Create 1 active archive conversation to hold live references across multiple tables
            db.prepare(`INSERT INTO conversations (cid,mode,ttl_ms,state,version,policy_rev,active_runs)
                VALUES ('conv-live','archive',NULL,'open',1,1,0)`).run();

            db.exec('BEGIN IMMEDIATE');
            const insObj = db.prepare(`INSERT INTO objects (hash,kind,mime,raw_bytes,stored_bytes,codec,stored_hash,path,state,generation)
                VALUES (?,'content','application/json',16,16,'identity',?,?,'ready',1)`);
            const insGc = db.prepare(`INSERT INTO server_state (kind,id,revision,value_json) VALUES ('retentionGcObject',?,1,?)`);
            const insEvent = db.prepare(`INSERT INTO events (cid,event_seq,event_id,type,payload_hash)
                VALUES ('conv-live',?,?,'run.progress',?)`);
            const insReceipt = db.prepare(`INSERT INTO receipts (cid,principal_id,client_id,command_id,operation_hash,result_hash,state)
                VALUES ('conv-live','p1','c1',?,?,?,'committed')`);

            // Seed 2,500 events and 1,000 receipts with distinct hashes (unindexed payload_hash / result_hash)
            const makeObjPath = h => `objects/${h.slice(0, 2)}/${h}`;
            const writeObjFile = h => {
                const rel = makeObjPath(h);
                const full = join(root, rel);
                mkdirSync(join(root, 'objects', h.slice(0, 2)), { recursive: true });
                writeFileSync(full, '{"ok":true}', 'utf8');
                return rel;
            };

            let protectedEventHash = '';
            let protectedEventRel = '';
            let protectedReceiptHash = '';
            let protectedReceiptRel = '';
            for (let i = 0; i < 2500; i++) {
                const h = sha(`live-event-${i}`);
                const rel = i === 0 ? writeObjFile(h) : makeObjPath(h);
                insObj.run(h, h, rel);
                insEvent.run(i + 1, `ev-${i + 1}`, h);
                if (i === 0) {
                    protectedEventHash = h;
                    protectedEventRel = rel;
                    insGc.run(h, JSON.stringify({ sourceConversationId: 'expired-1', path: rel }));
                }
            }
            for (let i = 0; i < 1000; i++) {
                const h = sha(`live-receipt-${i}`);
                const rel = i === 0 ? writeObjFile(h) : makeObjPath(h);
                insObj.run(h, h, rel);
                insReceipt.run(`cmd-${i}`, `op-${i}`, h);
                if (i === 0) {
                    protectedReceiptHash = h;
                    protectedReceiptRel = rel;
                    insGc.run(h, JSON.stringify({ sourceConversationId: 'expired-1', path: rel }));
                }
            }

            // Invalid path object (put early lexicographically by hashing until prefix '00')
            let invalidHash = sha('invalid-path-gc');
            for (let k = 0; !invalidHash.startsWith('00'); k++) invalidHash = sha(`invalid-path-gc-${k}`);
            insObj.run(invalidHash, invalidHash, '../escape.txt');
            insGc.run(invalidHash, JSON.stringify({ sourceConversationId: 'expired-1', path: '../escape.txt' }));

            // Orphan GC entry (not in objects)
            const orphanHash = sha('orphan-no-object');
            insGc.run(orphanHash, JSON.stringify({ sourceConversationId: 'expired-1', path: makeObjPath(orphanHash) }));

            // 1,997 unreferenced garbage objects (write actual files for first 120 so unlinkSync runs on real files too)
            const garbageHashes = [];
            for (let i = 0; i < 1997; i++) {
                const h = sha(`garbage-obj-${i}`);
                garbageHashes.push(h);
                const rel = i < 120 ? writeObjFile(h) : makeObjPath(h);
                insObj.run(h, h, rel);
                insGc.run(h, JSON.stringify({ sourceConversationId: 'expired-1', path: rel }));
            }

            // 2 segments: 1 unreferenced (removable) + 1 referenced by refs (retained)
            const segRemoved = '00000000-0000-4000-8000-000000000001';
            const segRetained = '00000000-0000-4000-8000-000000000002';
            const segHashDir = sha('seg-dir');
            const segRelRemoved = `segments/${segHashDir}/${segRemoved}.sah`;
            const segRelRetained = `segments/${segHashDir}/${segRetained}.sah`;
            mkdirSync(join(root, 'segments', segHashDir), { recursive: true });
            writeFileSync(join(root, segRelRemoved), 'seg1', 'utf8');
            writeFileSync(join(root, segRelRetained), 'seg2', 'utf8');
            db.prepare(`INSERT INTO segments (segment_id,cid,first_seq,last_seq,raw_bytes,stored_bytes,codec,path,committed_offset,state,generation) VALUES (?,'conv-live',1,1,4,4,'identity',?,4,'ready',1)`).run(segRemoved, segRelRemoved);
            db.prepare(`INSERT INTO segments (segment_id,cid,first_seq,last_seq,raw_bytes,stored_bytes,codec,path,committed_offset,state,generation) VALUES (?,'conv-live',2,2,4,4,'identity',?,4,'ready',1)`).run(segRetained, segRelRetained);
            db.prepare(`INSERT INTO server_state (kind,id,revision,value_json) VALUES ('retentionGcSegment',?,1,?)`).run(segRemoved, JSON.stringify({ sourceConversationId: 'expired-1', path: segRelRemoved }));
            db.prepare(`INSERT INTO server_state (kind,id,revision,value_json) VALUES ('retentionGcSegment',?,1,?)`).run(segRetained, JSON.stringify({ sourceConversationId: 'expired-1', path: segRelRetained }));
            db.prepare(`INSERT INTO refs (cid,owner_kind,owner_id,slot,target_kind,target_id) VALUES ('conv-live','test','o1','s1','segment',?)`).run(segRetained);
            db.exec('COMMIT');

            // Run batch 1 (maxFiles = 100): must finish well under 500ms (old correlated SQL took tens of seconds!)
            const t0 = performance.now();
            const r1 = collectRetentionGarbage(db, root, 100);
            const elapsedMs = performance.now() - t0;

            assert.ok(elapsedMs < 800, `Expected O(N+M) GC < 800ms, took ${elapsedMs.toFixed(1)}ms`);
            // 100 candidates picked: 1 invalid path failed + 99 unreferenced objects removed
            assert.equal(r1.objectsRemoved, 99, JSON.stringify(r1));
            assert.equal(r1.segmentsRemoved, 0, JSON.stringify(r1));
            assert.equal(r1.failures.length, 1, JSON.stringify(r1));
            assert.equal(r1.failures[0].id, invalidHash);
            assert.equal(r1.failures[0].code, 'STORAGE_SEGMENT_CORRUPT');
            // Remaining pending: (2 protected + 1 failed invalid + 1898 remaining unref objects) + 2 segments = 1903
            assert.equal(r1.pending, 1903, JSON.stringify(r1));
            // Retained: 2 protected objects + 1 referenced segment = 3
            assert.equal(r1.retained, 3, JSON.stringify(r1));

            // Protected files & DB rows MUST NOT be deleted
            assert.equal(existsSync(join(root, protectedEventRel)), true);
            assert.equal(existsSync(join(root, protectedReceiptRel)), true);
            assert.ok(db.prepare('SELECT 1 FROM objects WHERE hash = ?').get(protectedEventHash));
            assert.ok(db.prepare('SELECT 1 FROM objects WHERE hash = ?').get(protectedReceiptHash));
            // Orphan GC entry MUST be pruned
            assert.equal(db.prepare("SELECT 1 FROM server_state WHERE kind='retentionGcObject' AND id=?").get(orphanHash), undefined);
            // Invalid entry MUST have retryAfter set so batch 2 skips it immediately
            const retryRow = db.prepare("SELECT json_extract(value_json,'$.retryAfter') AS ra FROM server_state WHERE kind='retentionGcObject' AND id=?").get(invalidHash);
            assert.ok(typeof retryRow?.ra === 'string' && retryRow.ra > nowIso);

            // Batch 2 skips retryAfter invalid entry and removes 100 clean objects with 0 failures
            const r2 = collectRetentionGarbage(db, root, 100);
            assert.equal(r2.objectsRemoved, 100);
            assert.equal(r2.failures.length, 0);
            assert.equal(r2.pending, 1803);
            assert.equal(r2.retained, 3);

            // Drain remaining 1798 unreferenced objects + 1 unreferenced segment in a single large batch (maxFiles=2000)
            const r3 = collectRetentionGarbage(db, root, 2000);
            assert.equal(r3.objectsRemoved, 1798);
            assert.equal(r3.segmentsRemoved, 1);
            assert.equal(r3.failures.length, 0);
            assert.equal(existsSync(join(root, segRelRemoved)), false);
            assert.equal(existsSync(join(root, segRelRetained)), true);
            // Remaining: 2 protected objects + 1 invalid object (deferred by retryAfter) + 1 protected segment = 4 pending, 3 retained
            assert.equal(r3.pending, 4);
            assert.equal(r3.retained, 3);
        } finally {
            db.close();
        }
    } finally {
        await rm(root, { recursive: true, force: true }).catch(() => {});
    }
});

test('collectRetentionGarbage handles releaseResolvedRecovery, object_dependencies cascade, per-item savepoint isolation, and maxFiles=0', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sandbox-gc-edge-1212-'));
    try {
        const db = new DatabaseSync(join(root, 'catalog.sqlite'), { enableForeignKeyConstraints: true });
        try {
            db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
            migrateDatabase(db, loadMigrations(), true);
            const nowIso = new Date().toISOString();
            const makeObjPath = (h, suffix = '') => `objects/${h.slice(0, 2)}/${h}${suffix}`;
            const writeObj = (h, suffix = '') => {
                const rel = makeObjPath(h, suffix);
                mkdirSync(join(root, 'objects', h.slice(0, 2)), { recursive: true });
                writeFileSync(join(root, rel), 'data', 'utf8');
                return rel;
            };
            const insObj = db.prepare(`INSERT INTO objects (hash,kind,mime,raw_bytes,stored_bytes,codec,stored_hash,path,state,generation)
                VALUES (?,'content','application/octet-stream',4,4,'identity',?,?,'ready',1)`);
            const insGc = db.prepare(`INSERT INTO server_state (kind,id,revision,value_json) VALUES ('retentionGcObject',?,1,?)`);

            // 1. releaseResolvedRecovery: deleted conversation + retentionRecovery + settled provider_attempt_journal + tool_intents
            db.prepare(`INSERT INTO conversations (cid,mode,ttl_ms,state,version,policy_rev,active_runs)
                VALUES ('conv-del-rec','ttl',60000,'deleted',1,1,0)`).run();
            db.prepare(`INSERT INTO runs (run_id,cid,root_run_id,run_epoch,kind,state,effect_state,cleanup_state,version,updated_at,snapshot_json)
                VALUES ('run-del-1','conv-del-rec','run-del-1',1,'task','succeeded','confirmed','released',1,?,'{}')`).run(nowIso);
            db.prepare(`INSERT INTO budgets (root_budget_id,mode,currency,limit_micros,max_model_calls,deadline_at,version)
                VALUES ('run-del-1','hard','USD',1000000,10,?,1)`).run(nowIso);
            db.prepare(`INSERT INTO attempts (attempt_id,action_id,cid,run_id,run_epoch,state,body_hash,snapshot_hash,updated_at)
                VALUES ('att-del-1','act-del-1','conv-del-rec','run-del-1',1,'committed','bh','sh',?)`).run(nowIso);
            const recObjHash = sha('rec-journal-obj');
            const recObjRel = writeObj(recObjHash);
            insObj.run(recObjHash, recObjHash, recObjRel);
            db.prepare(`INSERT INTO provider_attempt_journal (attempt_id,root_budget_id,intent_hash,attempt_object_hash,snapshot_object_hash,upper_bound_json,state,dispatch_granted,updated_at)
                VALUES ('att-del-1','run-del-1','ih',?,?,'{}','committed',1,?)`).run(recObjHash, recObjHash, nowIso);
            db.prepare(`INSERT INTO provider_tool_intents (attempt_id,tool_index,call_id,run_id,run_epoch,state,object_hash)
                VALUES ('att-del-1',0,'call-1','run-del-1',1,'authorized',?)`).run(recObjHash);
            db.prepare(`INSERT INTO server_state (kind,id,revision,value_json) VALUES ('retentionRecovery','conv-del-rec',1,'{}')`).run();

            // maxFiles=0: runs releaseResolvedRecovery (must NOT throw column index out of range!) without deleting files
            const r0 = collectRetentionGarbage(db, root, 0);
            assert.equal(r0.objectsRemoved, 0);
            assert.equal(r0.failures.length, 0);
            assert.equal(db.prepare("SELECT COUNT(*) AS n FROM provider_attempt_journal WHERE attempt_id='att-del-1'").get().n, 0);
            assert.equal(db.prepare("SELECT COUNT(*) AS n FROM provider_tool_intents WHERE attempt_id='att-del-1'").get().n, 0);

            // 2. object_dependencies cascade: S (.media-json) -> P (binary payload), both in retentionGcObject
            const srcHash = sha('cascade-source-media-json');
            const payHash = sha('cascade-payload-bin');
            const srcRel = writeObj(srcHash, '.media-json');
            const payRel = writeObj(payHash);
            insObj.run(srcHash, srcHash, srcRel);
            insObj.run(payHash, payHash, payRel);
            db.prepare(`INSERT INTO object_dependencies (source_hash,payload_hash) VALUES (?,?)`).run(srcHash, payHash);
            insGc.run(srcHash, JSON.stringify({ sourceConversationId: 'conv-del-rec', path: srcRel }));
            insGc.run(payHash, JSON.stringify({ sourceConversationId: 'conv-del-rec', path: payRel }));

            // Case 2a: maxFiles=1 deletes S and MUST unlock P so retained===0 (NOT falsely retained===1!)
            const rCascade1 = collectRetentionGarbage(db, root, 1);
            assert.equal(rCascade1.objectsRemoved, 1, JSON.stringify(rCascade1));
            assert.equal(rCascade1.pending, 1, JSON.stringify(rCascade1));
            assert.equal(rCascade1.retained, 0, `Cascade-unlocked payload MUST NOT be falsely reported as retained: ${JSON.stringify(rCascade1)}`);
            assert.equal(existsSync(join(root, srcRel)), false);
            assert.equal(existsSync(join(root, payRel)), true);
            // Drain P
            const rCascade2 = collectRetentionGarbage(db, root, 10);
            assert.equal(rCascade2.objectsRemoved, 1);
            assert.equal(rCascade2.pending, 0);
            assert.equal(rCascade2.retained, 0);
            assert.equal(existsSync(join(root, payRel)), false);

            // Case 2b: maxFiles=200 deletes BOTH S2 and P2 in ONE single call!
            const src2 = sha('cascade-source-2');
            const pay2 = sha('cascade-payload-2');
            const src2Rel = writeObj(src2, '.media-json');
            const pay2Rel = writeObj(pay2);
            insObj.run(src2, src2, src2Rel);
            insObj.run(pay2, pay2, pay2Rel);
            db.prepare(`INSERT INTO object_dependencies (source_hash,payload_hash) VALUES (?,?)`).run(src2, pay2);
            insGc.run(src2, JSON.stringify({ sourceConversationId: 'conv-del-rec', path: src2Rel }));
            insGc.run(pay2, JSON.stringify({ sourceConversationId: 'conv-del-rec', path: pay2Rel }));

            const rCascadeAll = collectRetentionGarbage(db, root, 200);
            assert.equal(rCascadeAll.objectsRemoved, 2, JSON.stringify(rCascadeAll));
            assert.equal(rCascadeAll.pending, 0, JSON.stringify(rCascadeAll));
            assert.equal(rCascadeAll.retained, 0, JSON.stringify(rCascadeAll));
            assert.equal(existsSync(join(root, src2Rel)), false);
            assert.equal(existsSync(join(root, pay2Rel)), false);

            // 3. Per-item SAVEPOINT isolation: if 1 DELETE throws inside the micro-batch, healthy siblings MUST still commit and failing row gets retryAfter
            const goodHash = sha('savepoint-good-obj');
            const badHash = sha('savepoint-bad-obj');
            const goodRel = writeObj(goodHash);
            const badRel = writeObj(badHash);
            insObj.run(goodHash, goodHash, goodRel);
            insObj.run(badHash, badHash, badRel);
            insGc.run(goodHash, JSON.stringify({ sourceConversationId: 'conv-del-rec', path: goodRel }));
            insGc.run(badHash, JSON.stringify({ sourceConversationId: 'conv-del-rec', path: badRel }));
            db.exec(`CREATE TRIGGER block_bad_delete BEFORE DELETE ON objects WHEN OLD.hash = '${badHash}' BEGIN SELECT RAISE(ABORT, 'simulated_delete_fault'); END;`);

            const rSavepoint = collectRetentionGarbage(db, root, 10);
            assert.equal(rSavepoint.objectsRemoved, 1, JSON.stringify(rSavepoint));
            assert.equal(rSavepoint.failures.length, 1, JSON.stringify(rSavepoint));
            assert.equal(rSavepoint.failures[0].id, badHash);
            assert.equal(db.prepare('SELECT 1 FROM objects WHERE hash = ?').get(goodHash), undefined);
            assert.ok(db.prepare('SELECT 1 FROM objects WHERE hash = ?').get(badHash));
            const badRetry = db.prepare("SELECT json_extract(value_json,'$.retryAfter') AS ra FROM server_state WHERE kind='retentionGcObject' AND id=?").get(badHash);
            assert.ok(typeof badRetry?.ra === 'string' && badRetry.ra > nowIso);
        } finally {
            db.close();
        }
    } finally {
        await rm(root, { recursive: true, force: true }).catch(() => {});
    }
});
