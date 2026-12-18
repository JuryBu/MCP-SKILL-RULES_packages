import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { LifecycleMigrationTransactions } from '../../../src/agent-server/conversation-lifecycle/migration-storage.ts';
import { ObjectFiles } from '../../../src/agent-server/storage/objects.ts';
import { SqliteStore } from '../../../src/agent-server/storage/sqlite.ts';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { recoverSegments } from '../../../src/agent-server/storage/recovery.ts';
import { commitSegments, prepareSegments } from '../../../src/agent-server/storage/segments.ts';
import { collectRetentionGarbage } from '../../../src/agent-server/storage/retention.ts';
import { collectLifecycleMigrationGarbage, queueLifecycleMigrationGarbage } from '../../../src/agent-server/conversation-lifecycle/migration-garbage.ts';
import { loadMigrations, migrateDatabase, validateDatabaseVersion } from '../../../src/agent-server/storage/migrations.ts';

function fixture(context, initialize = true, onDisk = false) {
    const root = mkdtempSync(join(tmpdir(), 'sandbox-policy-gc-'));
    const database = new DatabaseSync(onDisk ? join(root, 'catalog.sqlite') : ':memory:', { enableForeignKeyConstraints: true });
    context.after(() => {
        if (database.isOpen) database.close();
        rmSync(root, { recursive: true });
    });
    if (!initialize) return { database };
    migrateDatabase(database, loadMigrations(), true);
    database.exec("INSERT INTO conversations(cid,mode,state,version,policy_rev,active_runs) VALUES ('old','archive','open',1,1,0),('other','archive','open',1,1,0)");
    const insertObject = database.prepare("INSERT INTO objects(hash,kind,raw_bytes,stored_bytes,codec,stored_hash,path,state,generation) VALUES (?,'content',3,3,'identity',?,?,'ready',1)");
    const insertEntry = database.prepare("INSERT INTO server_state VALUES ('policyTransitionGc',?,1,?)");
    const insertDependency = database.prepare('INSERT INTO object_dependencies VALUES (?,?)');
    function file(path) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), 'abc');
    }
    function object(number, write = true) {
        const hash = number.toString(16).padStart(64, '0');
        const path = 'objects/' + hash.slice(0, 2) + '/' + hash;
        insertObject.run(hash, hash, path);
        if (write) file(path);
        return { targetId: hash, kind: 'object', path };
    }
    function segment(targetId) {
        const path = 'segments/' + 'a'.repeat(64) + '/' + targetId + '.sah';
        database.prepare("INSERT INTO segments(segment_id,cid,first_seq,last_seq,raw_bytes,stored_bytes,codec,path,committed_offset,state,generation) VALUES (?,'old',1,1,3,3,'identity',?,3,'sealed',1)").run(targetId, path);
        file(path);
        return { kind: 'segment', targetId, path };
    }
    const add = (entry, operationId = 'op') => insertEntry.run([operationId, entry.kind, entry.targetId].join(':'), JSON.stringify({ conversationId: 'old', operationId, ...entry }));
    const link = (source, payload) => insertDependency.run(source.targetId, payload.targetId);
    const collect = (connection = database) => collectLifecycleMigrationGarbage(connection, root, 'op');
    const queued = () => database.prepare("SELECT revision,value_json FROM server_state WHERE kind='policyTransitionGc' ORDER BY id").all().map(row => ({ ...JSON.parse(row.value_json), revision: row.revision }));
    return { root, database, object, segment, add, link, collect, queued, exists: item => existsSync(join(root, item.path)) };
}

test('v11 indexes cover child lookups on delete, including previously migrated databases and repeated opens', context => {
    const { database } = fixture(context, false);
    const migrations = loadMigrations();
    const scans = () => ['DELETE FROM objects WHERE hash=?', 'DELETE FROM segments WHERE segment_id=?'].flatMap(sql =>
        database.prepare('EXPLAIN QUERY PLAN ' + sql).all('unused').map(row => row.detail).filter(detail => /\bSCAN\b/.test(detail)));
    migrateDatabase(database, migrations.slice(0, 5), true);
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 5);
    const indexes = () => database.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name GLOB 'gc_*'").all();
    assert.deepEqual(indexes(), []);
    migrateDatabase(database, migrations);
    assert.deepEqual(scans(), []);
    const history = database.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    const added = indexes();
    assert.equal(added.length, 16);
    for (const index of added) database.exec('DROP INDEX "' + index.name + '"');
    database.exec("INSERT INTO conversations(cid,mode,state,version,policy_rev,active_runs) VALUES ('kept','archive','open',1,1,0)");
    assert.ok(scans().length > 0);
    migrateDatabase(database, migrations);
    assert.deepEqual(scans(), []);
    const version = database.prepare('PRAGMA schema_version').get().schema_version;
    migrateDatabase(database, migrations);
    assert.equal(database.prepare('PRAGMA schema_version').get().schema_version, version);
    assert.equal(validateDatabaseVersion(database, migrations, false), 11);
    assert.deepEqual(database.prepare('SELECT * FROM schema_migrations ORDER BY version').all(), history);
    assert.equal(database.prepare("SELECT state FROM conversations WHERE cid='kept'").get().state, 'open');
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});

test('migration queue expands transitive payloads, retains shared descendants, separates operations and guards segments', context => {
    const { database, object, segment, add, link, collect, queued, exists } = fixture(context);
    const [leaf, mid, head, shared, external, independent] = [1, 2, 3, 4, 5, 6].map(number => object(number));
    link(head, mid);
    link(mid, leaf);
    link(mid, shared);
    link(external, shared);
    const free = segment('a1');
    const kept = segment('a2');
    database.prepare("INSERT INTO refs VALUES('other','pin','pin','slot','segment',?)").run(kept.targetId);
    database.prepare("INSERT INTO server_state VALUES ('workspacePendingTool','tool',1,?)").run(JSON.stringify({ conversationId: 'old', stateHash: head.targetId }));
    queueLifecycleMigrationGarbage(database, 'old', 'op');
    queueLifecycleMigrationGarbage(database, 'old', 'op');
    assert.equal(queued().length, 6);
    add(independent, 'other');
    assert.deepEqual(collect(), { removed: 4, bytesRemoved: 12, retained: 2, failures: [] });
    for (const entry of [head, mid, leaf, free]) assert.equal(exists(entry), false);
    for (const entry of [external, shared, independent, kept]) assert.equal(exists(entry), true);
    assert.deepEqual(queued().map(item => item.operationId), ['other']);
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});

test('failure after unlink preserves a retryable parent and does not release its dependent until commit', context => {
    const { database, object, add, link, collect, queued, exists } = fixture(context);
    const [head, leaf, good, pinned] = [1, 2, 3, 4].map(number => object(number));
    link(head, leaf);
    database.prepare("INSERT INTO server_refs VALUES ('test','owner','slot','object',?)").run(pinned.targetId);
    for (const item of [head, leaf, good, pinned]) add(item);
    database.exec("CREATE TRIGGER deny_delete BEFORE DELETE ON objects WHEN OLD.hash='" + head.targetId + "' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    const first = collect();
    assert.deepEqual([first.removed, first.bytesRemoved, first.retained, first.failures.length], [1, 3, 0, 1]);
    assert.equal(first.failures[0].targetId, head.targetId);
    assert.equal(exists(head), false);
    assert.equal(exists(good), false);
    assert.ok(exists(leaf) && exists(pinned));
    assert.equal(database.prepare('SELECT state FROM objects WHERE hash=?').get(head.targetId).state, 'gcPending');
    const pending = queued();
    assert.deepEqual(pending.map(row => row.revision), [2, 1, 1]);
    assert.equal(pending[0].lastError, first.failures[0].code);
    assert.ok(Number.isFinite(Date.parse(pending[0].failedAt)));
    database.exec('DROP TRIGGER deny_delete');
    assert.deepEqual(collect(), { removed: 2, bytesRemoved: 6, retained: 1, failures: [] });
    assert.ok(!exists(leaf) && exists(pinned));
    assert.deepEqual(queued(), []);
    assert.deepEqual(collect(), { removed: 0, bytesRemoved: 0, retained: 0, failures: [] });
});

test('mismatched or unmanaged paths never unlink, even with missing metadata in the same batch', context => {
    const { database, object, segment, add, collect, queued, exists } = fixture(context);
    const kept = object(1);
    const other = object(2);
    const invalid = segment('b1');
    add({ ...kept, path: other.path });
    add({ ...invalid, path: '../forbidden' });
    database.prepare("UPDATE segments SET path='../forbidden' WHERE segment_id=?").run(invalid.targetId);
    add({ ...other, targetId: 'missing' });
    const result = collect();
    assert.deepEqual(result.failures.map(item => item.code), ['STORAGE_SEGMENT_CORRUPT', 'STORAGE_SEGMENT_CORRUPT']);
    assert.ok(exists(kept) && exists(other) && exists(invalid));
    assert.deepEqual(queued().map(item => item.revision), [2, 2]);
    assert.equal(database.prepare("SELECT count(*) AS total FROM objects WHERE state='ready'").get().total, 2);
});

function stageOperation(database, conversationId, hash) {
    const key = { principalId: 'p', clientId: 'c', conversationId, clientCommandId: 'op' };
    const createdAt = new Date().toISOString();
    const receipt = { key, operationHash: 'test:' + conversationId, result: { ok: true, receiptId: 'receipt:' + conversationId }, createdAt };
    const operation = { schemaVersion: 1, conversationId, conversationIds: [conversationId], operationId: 'op',
        principalId: key.principalId, clientId: key.clientId, status: 'awaiting_memory', receipt, updatedAt: createdAt };
    database.prepare("INSERT INTO server_state VALUES ('policyTransition',?,1,?)").run(conversationId, JSON.stringify(operation));
    database.prepare("INSERT INTO server_state VALUES ('workspacePendingTool',?,1,?)").run(conversationId, JSON.stringify({ conversationId, stateHash: hash }));
    queueLifecycleMigrationGarbage(database, conversationId, 'op');
    database.prepare("DELETE FROM server_state WHERE kind='workspacePendingTool' AND id=?").run(conversationId);
    return { type: 'complete_temporary', key, operationHash: receipt.operationHash };
}

function migrationsFor(database, root) {
    return new LifecycleMigrationTransactions({ database, dataDir: root, files: new ObjectFiles(root, 1024 * 1024) });
}

test('reusing a command ID in another conversation never mixes pending migrations', context => {
    const { database, root, object, queued, exists } = fixture(context);
    const first = object(1);
    const other = object(2);
    const primary = stageOperation(database, 'old', first.targetId);
    const secondary = stageOperation(database, 'other', other.targetId);
    const worker = migrationsFor(database, root);
    assert.equal(worker.execute(primary).kind, 'committed');
    assert.ok(!exists(first) && exists(other));
    assert.deepEqual(queued().map(item => item.conversationId), ['other']);
    assert.equal(worker.execute(secondary).kind, 'committed');
    assert.ok(!exists(other));
    assert.deepEqual(queued(), []);
});

test('legacy and scoped queue keys for one shared target clear together without consuming a different operation', context => {
    const { database, root, object, add, exists, queued } = fixture(context);
    const shared = object(1);
    database.prepare("INSERT INTO refs VALUES ('other','pin','pin','other','object',?)").run(shared.targetId);
    const primary = stageOperation(database, 'old', shared.targetId);
    add(shared);
    add(shared, 'second');
    assert.equal(queued().length, 3);
    assert.equal(migrationsFor(database, root).execute(primary).kind, 'committed');
    assert.ok(exists(shared));
    assert.deepEqual(queued().map(row => row.operationId), ['second']);
});

test('worker restart distinguishes a pending unlinked segment from a missing live segment', async context => {
    const { root, database, object, segment, exists } = fixture(context, true, true);
    const pending = segment('a1');
    const command = stageOperation(database, 'old', object(1).targetId);
    database.exec("CREATE TRIGGER deny_segment BEFORE DELETE ON segments BEGIN SELECT RAISE(ABORT, 'disk fault'); END");
    assert.throws(() => migrationsFor(database, root).execute(command), { code: 'RETENTION_TRANSITION_BUSY' });
    assert.ok(!exists(pending));
    database.exec('DROP TRIGGER deny_segment');
    const live = segment('b2');
    unlinkSync(join(root, live.path));
    database.close();
    const store = await SqliteStore.open({ dataDir: root });
    try {
        const health = await store.diagnostics();
        assert.equal(health.recovery.corrupt, 1);
        assert.equal((await store.executeConversationLifecycleMigration({ type: 'recover' })).operations.length, 1);
    } finally {
        await store.close();
    }
    const check = new DatabaseSync(join(root, 'catalog.sqlite'), { readOnly: true });
    try {
        assert.deepEqual(check.prepare('SELECT segment_id,state FROM segments').all().map(row => [row.segment_id, row.state]), [['b2', 'corrupt']]);
        assert.equal(check.prepare("SELECT count(*) AS total FROM server_state WHERE kind='policyTransitionGc'").get().total, 0);
    } finally { check.close(); }
});

test('cold recovery retries only outstanding cleanup and never rewrites the lost temporary receipt', context => {
    const { root, database, object, link, exists } = fixture(context, true, true);
    const head = object(1);
    const dependent = object(2);
    link(head, dependent);
    const command = stageOperation(database, 'old', head.targetId);
    database.exec("CREATE TRIGGER fail_cold BEFORE DELETE ON objects WHEN OLD.hash='" + head.targetId + "' BEGIN SELECT RAISE(ABORT, 'retry'); END");
    database.close();

    function reopen(inspect) {
        const connection = new DatabaseSync(join(root, 'catalog.sqlite'), { enableForeignKeyConstraints: true });
        try {
            migrateDatabase(connection, loadMigrations());
            const worker = migrationsFor(connection, root);
            const result = worker.execute({ type: 'recover' });
            const original = worker.execute({ ...command, type: 'read' }).operation;
            assert.equal(original.status, 'temporary_lost');
            assert.equal(original.receipt.result.error.code, 'TEMPORARY_CONTENT_LOST');
            const queued = connection.prepare("SELECT count(*) AS total FROM server_state WHERE kind='policyTransitionGc'").get().total;
            inspect(connection, result, queued);
            assert.deepEqual(connection.prepare('PRAGMA foreign_key_check').all(), []);
            return original;
        } finally { connection.close(); }
    }

    const receipt = reopen((connection, result, queued) => {
        assert.equal(result.operations.length, 1);
        assert.equal(queued, 2);
        assert.ok(!exists(head) && exists(dependent));
        connection.exec('DROP TRIGGER fail_cold');
    });
    const replay = reopen((_connection, result, queued) => {
        assert.equal(queued, 0);
        assert.equal(result.operations.length, 0);
        assert.ok(!exists(dependent));
    });
    assert.deepEqual(replay, receipt);
});

test('a new pin committed by another connection invalidates the snapshot before a file is touched', context => {
    const { database, root, object, add, collect, exists, queued } = fixture(context, true, true);
    const item = object(1);
    add(item);
    const writer = new DatabaseSync(join(root, 'catalog.sqlite'));
    let inserted = false;
    try {
        const intercepted = {
            prepare: sql => database.prepare(sql),
            exec(sql) {
                if (!inserted && sql === 'BEGIN IMMEDIATE') {
                    writer.prepare("INSERT INTO refs VALUES ('other','hold','owner','live','object',?)").run(item.targetId);
                    inserted = true;
                }
                database.exec(sql);
            },
        };
        assert.throws(() => collect(intercepted), { code: 'RETENTION_TRANSITION_BUSY' });
        assert.equal(queued().length, 1);
        assert.deepEqual(collect(), { removed: 0, bytesRemoved: 0, retained: 1, failures: [] });
        assert.ok(exists(item));
        assert.equal(database.prepare('SELECT state FROM objects WHERE hash=?').get(item.targetId).state, 'ready');
    } finally { writer.close(); }
});

test('conflicting pending paths and missing unmanaged segments remain visible as corrupt in either order', context => {
    const { root, database, segment, add } = fixture(context);
    const managed = segment('aa');
    const first = segment('bb');
    const last = segment('cc');
    const invalid = segment('dd');
    for (const entry of [managed, first, last, invalid]) unlinkSync(join(root, entry.path));
    database.exec("UPDATE segments SET state='gcPending'");
    const compromised = { ...invalid, path: 'private/not-a-segment' };
    database.prepare('UPDATE segments SET path=? WHERE segment_id=?').run(compromised.path, compromised.targetId);
    const ttl = database.prepare("INSERT INTO server_state VALUES ('retentionGcSegment',?,1,?)");
    for (const entry of [managed, first, last, compromised]) {
        ttl.run(entry.targetId, JSON.stringify({ path: entry === first ? 'bad' : entry.path }));
        add(entry === last ? { ...entry, path: first.path } : entry);
    }
    assert.equal(recoverSegments(database, root).corrupt, 3);
    assert.deepEqual(database.prepare("SELECT segment_id FROM segments WHERE state='gcPending'").all().map(row => row.segment_id), ['aa']);
});

test('a pinned segment with two queue keys is one retained target', context => {
    const { database, segment, add, collect, queued, exists } = fixture(context);
    const shared = segment('ab');
    database.prepare("INSERT INTO refs VALUES ('other','pin','owner','slot','segment',?)").run(shared.targetId);
    queueLifecycleMigrationGarbage(database, 'old', 'op');
    add(shared);
    assert.equal(queued().length, 2);
    assert.deepEqual(collect(), { removed: 0, retained: 1, bytesRemoved: 0, failures: [] });
    assert.ok(exists(shared));
    assert.deepEqual(queued(), []);
});

test('a pin between mark and unlink restores the original readable content and segment state', context => {
    const { database, root, segment, add, collect, queued, exists } = fixture(context, true, true);
    const files = new ObjectFiles(root, 1024 * 1024);
    const content = { text: 'read after conflict' };
    const saved = files.prepare(content, 'content');
    files.insert(database, saved);
    const body = { kind: 'object', targetId: saved.hash, path: saved.path };
    const part = segment('ad');
    writeFileSync(join(root, part.path), Buffer.from([83, 65, 72, 49, 0, 0, 0, 1]));
    database.prepare('UPDATE segments SET raw_bytes=8,stored_bytes=8,committed_offset=8 WHERE segment_id=?').run(part.targetId);
    add(body);
    add(part);
    const writer = new DatabaseSync(join(root, 'catalog.sqlite'));
    let marked = false;
    try {
        const intercepted = {
            prepare: sql => database.prepare(sql),
            exec(sql) {
                database.exec(sql);
                if (!marked && sql === 'COMMIT') {
                    marked = true;
                    assert.equal(writer.prepare('SELECT state FROM objects WHERE hash=?').get(saved.hash).state, 'gcPending');
                    const pin = writer.prepare("INSERT INTO refs VALUES ('other','live','id','slot',?,?)");
                    for (const item of [body, part]) pin.run(item.kind, item.targetId);
                }
            },
        };
        assert.throws(() => collect(intercepted), { code: 'RETENTION_TRANSITION_BUSY' });
        assert.equal(queued().length, 2);
        assert.deepEqual(collect(), { removed: 0, bytesRemoved: 0, retained: 2, failures: [] });
        assert.deepEqual(files.read(database, saved.hash), content);
        assert.equal(database.prepare('SELECT state FROM segments WHERE segment_id=?').get(part.targetId).state, 'sealed');
        assert.ok(exists(part));
    } finally { writer.close(); }
});

test('a retry conflict for an old lost conversation cannot suppress another recovery receipt', context => {
    const { database, root, object, add, queued } = fixture(context);
    const first = stageOperation(database, 'old', object(1).targetId);
    const worker = migrationsFor(database, root);
    worker.execute({ type: 'recover' });
    const original = worker.execute({ ...first, type: 'read' }).operation;
    const failed = object(2);
    add(failed);
    const next = stageOperation(database, 'other', object(3).targetId);
    let busy = false;
    const intercepted = {
        exec: sql => database.exec(sql),
        prepare(sql) {
            if (sql.startsWith('SELECT path,') && sql.includes('FROM objects WHERE hash=?')) {
                const stmt = database.prepare(sql);
                return { get(id) {
                    if (id !== failed.targetId) return stmt.get(id);
                    busy = true;
                    throw new AgentFault('RETENTION_TRANSITION_BUSY', 'retry');
                } };
            }
            return database.prepare(sql);
        },
    };
    const recovered = migrationsFor(intercepted, root).execute({ type: 'recover' });
    assert.equal(busy, true);
    assert.equal(recovered.operations.length, 1);
    assert.equal(worker.execute({ ...next, type: 'read' }).operation.receipt.result.error.code, 'TEMPORARY_CONTENT_LOST');
    assert.deepEqual(worker.execute({ ...first, type: 'read' }).operation, original);
    assert.deepEqual(queued().map(row => row.targetId), [failed.targetId]);
    assert.equal(worker.execute({ type: 'recover' }).operations.length, 0);
    assert.deepEqual(queued(), []);
});

test('a missing index is installed under an immediate writer lock and recovers after contention', context => {
    const { root, database } = fixture(context, true, true);
    database.exec('DROP INDEX IF EXISTS gc_items_segment_id; PRAGMA busy_timeout=35');
    const other = new DatabaseSync(join(root, 'catalog.sqlite'));
    const starts = [];
    const intercepted = {
        prepare: sql => database.prepare(sql),
        exec(sql) {
            if (sql.startsWith('BEGIN')) starts.push(sql);
            database.exec(sql);
        },
    };
    try {
        other.exec('BEGIN IMMEDIATE');
        assert.throws(() => migrateDatabase(intercepted, loadMigrations()), error => error.errcode === 5 || error.code === 'STORAGE_BUSY');
        assert.equal(database.isTransaction, false);
        assert.deepEqual(starts, ['BEGIN IMMEDIATE']);
    } finally { other.close(); }
    migrateDatabase(database, loadMigrations());
    assert.ok(database.prepare("SELECT 1 FROM sqlite_master WHERE name='gc_items_segment_id'").get());
});

test('both cleanup paths accept isolated compressed objects without broadening other suffixes', context => {
    const { database, root, add, collect, exists } = fixture(context);
    const files = new ObjectFiles(root, 1024 * 1024, { isolatedColdProviderRawCodec: 'zstd-v1' });
    const stage = text => {
        const saved = files.prepare({ text: text.repeat(48000) }, 'provider_raw_response');
        assert.equal(saved.codec, 'zstd-v1');
        files.insert(database, saved);
        return { kind: 'object', targetId: saved.hash, path: saved.path };
    };
    const migration = stage('first');
    const ttl = stage('second');
    add(migration);
    assert.equal(collect().removed, 1);
    database.prepare("INSERT INTO server_state VALUES ('retentionGcObject',?,1,?)").run(ttl.targetId, JSON.stringify({ path: ttl.path }));
    assert.equal(collectRetentionGarbage(database, root, 1).objectsRemoved, 1);
    assert.ok(!exists(migration) && !exists(ttl));
    const suspicious = { ...stage('third'), path: ttl.path + '.tmp' };
    database.prepare('UPDATE objects SET path=? WHERE hash=?').run(suspicious.path, suspicious.targetId);
    add(suspicious);
    assert.equal(collect().failures[0]?.code, 'STORAGE_SEGMENT_CORRUPT');
});

test('a writer holding the second lock leaves enough evidence to recover a pinned file on retry', context => {
    const { database, root, add, collect, queued } = fixture(context, true, true);
    const files = new ObjectFiles(root, 1024 * 1024);
    const content = { text: 'retained until a busy writer releases' };
    const saved = files.prepare(content, 'content');
    files.insert(database, saved);
    add({ kind: 'object', targetId: saved.hash, path: saved.path });
    database.exec('PRAGMA busy_timeout=20');
    const writer = new DatabaseSync(join(root, 'catalog.sqlite'));
    let locked = false;
    try {
        const intercepted = {
            prepare: sql => database.prepare(sql),
            exec(sql) {
                database.exec(sql);
                if (!locked && sql === 'COMMIT') {
                    writer.exec('BEGIN IMMEDIATE');
                    writer.prepare("INSERT INTO refs VALUES ('other','pin','owner','slot','object',?)").run(saved.hash);
                    locked = true;
                }
            },
        };
        assert.throws(() => collect(intercepted), error => error.errcode === 5);
        writer.exec('COMMIT');
        assert.equal(queued().length, 1);
        assert.equal(collect().retained, 1);
        assert.deepEqual(files.read(database, saved.hash), content);
        assert.deepEqual(queued(), []);
    } finally { writer.close(); }
});

test('a busy first cleanup leaves all new lost receipts durable for the next cold start', context => {
    const { database, root, object, queued } = fixture(context);
    const first = stageOperation(database, 'old', object(1).targetId);
    const second = stageOperation(database, 'other', object(2).targetId);
    let attempted = false;
    const intercepted = {
        exec: sql => database.exec(sql),
        prepare(sql) {
            if (!attempted && sql === 'PRAGMA data_version') {
                attempted = true;
                throw new AgentFault('STORAGE_BUSY', 'retry');
            }
            return database.prepare(sql);
        },
    };
    const outcome = migrationsFor(intercepted, root).execute({ type: 'recover' });
    assert.ok(attempted);
    assert.equal(outcome.operations.length, 2);
    const worker = migrationsFor(database, root);
    for (const entry of [first, second]) {
        assert.equal(worker.execute({ ...entry, type: 'read' }).operation.receipt.result.error.code, 'TEMPORARY_CONTENT_LOST');
    }
    assert.equal(queued().length, 1);
    assert.deepEqual(worker.execute({ type: 'recover' }).operations, []);
    assert.deepEqual(queued(), []);
});

test('a re-pinned segment with a same-length damaged frame stays pending and unreadable', context => {
    const { root, database, object, add, collect, queued } = fixture(context);
    const value = object(12);
    const segments = prepareSegments(database, root, [{
        objectHash: value.targetId,
        content: { conversationId: 'old', contentId: 'original', kind: 'input',
            history: { role: 'user', roundId: 'round', stepId: null, view: 'raw', effective: true } },
    }]);
    commitSegments(database, segments);
    const [part] = segments;
    database.exec("DELETE FROM items; DELETE FROM refs; UPDATE segments SET state='gcPending'");
    const path = join(root, part.path);
    const bytes = readFileSync(path);
    const pending = { kind: 'segment', targetId: part.segmentId, path: part.path,
        beforeCleanup: { state: 'sealed', generation: 1, bytes: bytes.length } };
    add(pending);
    database.prepare("INSERT INTO refs VALUES ('other','pin','owner','slot','segment',?)").run(part.segmentId);
    const damaged = Buffer.from(bytes);
    damaged[damaged.length - 1] ^= 1;
    writeFileSync(path, damaged);
    assert.equal(collect().failures[0]?.code, 'STORAGE_SEGMENT_CORRUPT');
    assert.equal(queued().length, 1);
    assert.equal(database.prepare('SELECT state FROM segments').get().state, 'gcPending');
    writeFileSync(path, bytes);
    assert.equal(collect().retained, 1);
    assert.equal(database.prepare('SELECT state FROM segments').get().state, 'sealed');
    assert.deepEqual(queued(), []);
});

test('interrupted index installation rolls back as a unit and opens normally on the next attempt', context => {
    const { database } = fixture(context, false);
    const migrations = loadMigrations();
    let creations = 0;
    const intercepted = {
        prepare: sql => database.prepare(sql),
        exec(sql) {
            if (sql.startsWith('CREATE INDEX IF NOT EXISTS') && ++creations === 5) throw new Error('index fault');
            database.exec(sql);
        },
    };
    assert.throws(() => migrateDatabase(intercepted, migrations, true), /index fault/);
    const count = () => database.prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='index' AND name GLOB 'gc_*'").get().total;
    assert.equal(count(), 0);
    assert.equal(validateDatabaseVersion(database, migrations, false), 11);
    migrateDatabase(database, migrations);
    assert.equal(count(), 16);
});

test('a large reverse-ordered chain and unrelated history require one queue scan and bounded statement preparation', context => {
    const { database, object, add, link, collect } = fixture(context);
    const pinned = object(0, false);
    const insert = database.prepare("INSERT INTO events(cid,event_seq,event_id,type,payload_hash) VALUES ('other',?,?,'progress',?)");
    for (let seq = 1; seq <= 10000; seq++) insert.run(seq, 'event:' + seq, pinned.targetId);
    add(pinned);
    let previous;
    for (let number = 1; number <= 96; number++) {
        const item = object(number, false);
        add(item);
        if (previous && number <= 24) link(item, previous);
        previous = item;
    }
    const prepared = [];
    const observed = { exec: sql => database.exec(sql), prepare(sql) { prepared.push(sql); return database.prepare(sql); } };
    assert.deepEqual(collect(observed), { removed: 96, bytesRemoved: 288, retained: 1, failures: [] });
    assert.ok(prepared.length < 48, 'prepared statements: ' + prepared.length);
    assert.equal(prepared.filter(sql => /SELECT .*value_json FROM server_state WHERE kind\s*=\s*'policyTransitionGc'/i.test(sql)).length, 1);
    assert.ok(!prepared.some(sql => /NOT EXISTS\s*\(SELECT/i.test(sql)));
});
