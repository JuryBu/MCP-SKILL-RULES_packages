import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canonicalJson } from '../../../src/agent-server/protocol.ts';
import { AgentStore, SqliteStore } from '../../../src/agent-server/storage/index.ts';
import { MemoryStore } from '../../../src/agent-server/storage/memory.ts';
import { ObjectFiles, sha256 } from '../../../src/agent-server/storage/objects.ts';
import { StoreCompactionPort } from '../../../src/agent-server/storage/context-port.ts';
import { initialContextState, contextCandidateKey, contextConversationKey, contextRunKey, contextStateKey, nextContextRecord } from '../../../src/agent-server/storage/context-transactions.ts';

const fixturePrefix = 'sandbox-pagination-1215-';
const timestamp = '2026-12-15T00:00:00.000Z';
const wireBytes = items => Buffer.byteLength(JSON.stringify(items));

async function temporaryDirectory() {
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, fixturePrefix));
    const cleanup = async () => {
        const absolute = await realpath(root);
        assert.equal(absolute, root);
        assert.equal(dirname(absolute), temp);
        assert.ok(basename(absolute).startsWith(fixturePrefix));
        await rm(absolute, { recursive: true });
        assert.equal(existsSync(root), false);
    };
    return { dataDir: join(root, 'store'), cleanup };
}

async function fixtureStore(context, backend) {
    const fixture = backend === 'sqlite' ? await temporaryDirectory() : undefined;
    const store = fixture ? new SqliteStore({ dataDir: fixture.dataDir }) : new MemoryStore();
    context.after(async () => {
        try { await store.close(); }
        finally { await fixture?.cleanup(); }
    });
    return store;
}

async function seed(store, mode, values = [], eventCount = 0) {
    const conversationId = randomUUID();
    const key = { conversationId, id: conversationId, kind: 'conversation' };
    const contentIds = values.map((_value, index) => `合成内容-${index}`);
    const events = Array.from({ length: eventCount }, (_value, index) => ({
        schemaVersion: 1, eventId: randomUUID(), eventSeq: String(index + 1), conversationId, runId: null,
        runEpoch: null, occurredAt: timestamp, type: 'fixture.event', payload: { text: '字节🧪\n"' },
    }));
    await store.commitTransition({
        expected: [{ key, revision: null }],
        records: [{ key, revision: 1, value: { conversationId, principalId: 'pagination-fixture', state: 'open',
            retention: { mode }, historyEpoch: 1, viewRevision: 0, appendSeq: 0,
            createdAt: timestamp, updatedAt: timestamp, eventGeneration: randomUUID(), eventSeq: String(eventCount),
            policyRevision: 1, workspaceRevision: 0, activeRunId: null,
        } }],
        contents: values.map((value, index) => ({ conversationId, contentId: contentIds[index], kind: 'user_input',
            value, indexHistory: true, history: { view: 'raw', effective: true, role: 'user',
                roundId: null, stepId: null, runId: null, runEpoch: null },
        })),
        events,
    });
    return { conversationId, contentIds, events };
}

for (const backend of ['memory', 'sqlite']) test(backend + ': recovery checks detached pending candidates on every page and guards the exact old checkpoint', async context => {
    const store = await fixtureStore(context, backend);
    const { conversationId } = await seed(store, backend === 'memory' ? 'temporary' : 'archive');
    const port = new StoreCompactionPort(store);
    const conversation = await store.getRecord(contextConversationKey(conversationId));
    const runId = randomUUID();
    const candidateId = randomUUID();
    const execution = { conversationId, runId, kind: 'task', runEpoch: 2, rootBudgetId: runId, deadlineAt: new Date(Date.now() + 60000).toISOString() };
    const state = { ...initialContextState(), execution, candidateId };
    const capture = { conversationId, historyEpoch: 1, appendSeq: 0, workspaceRevision: 0, viewRevision: 1, candidateId, execution,
        compressionGeneration: state.compressionGeneration, effectiveModelFingerprint: state.effectiveModelFingerprint };
    const records = [
        nextContextRecord(conversation.key, conversation, { ...conversation.value, activeRunId: runId, viewRevision: 1 }),
        nextContextRecord(contextRunKey(conversationId, runId), undefined, { ...execution, rootRunId: runId, state: 'running' }),
        nextContextRecord(contextStateKey(conversationId), undefined, state),
        nextContextRecord(contextCandidateKey(conversationId, candidateId), undefined, { kind: 'context_candidate', candidateId,
            state: 'published', publishedViewRevision: 1, pendingAttemptId: null }),
    ];
    await store.commitTransition({ records, expected: records.map(record => ({ key: record.key, revision: record.revision - 1 || null })) });
    const previous = { state: 'hardPaused', lastPublishRevision: 1,
        lastFailure: { code: 'CONTEXT_SUMMARY_BUDGET', mayHaveStarted: false, message: 'retained input too large' } };
    const next = { ...previous, state: 'idle', lastFailure: null };
    await port.saveScheduler(conversationId, previous);
    for (const offset of [0, 50]) {
        const padding = Array.from({ length: 50 }, (_, index) => nextContextRecord({ kind: 'step', conversationId, id: 'aaa-' + (offset + index) },
            undefined, { kind: 'unrelated' }));
        await store.commitTransition({ records: padding, expected: padding.map(record => ({ key: record.key, revision: null })) });
    }
    const detached = nextContextRecord(contextCandidateKey(conversationId, 'revoked'), undefined,
        { kind: 'context_candidate', state: 'unknown', pendingAttemptId: 'outstanding' });
    await store.commitTransition({ records: [detached], expected: [{ key: detached.key, revision: null }] });
    await assert.rejects(port.resumeAfterPublishedLimit(capture, previous, next), { code: 'CONTEXT_ATTEMPT_UNKNOWN' });
    assert.deepEqual(await port.loadScheduler(conversationId), previous);
    const resolved = nextContextRecord(detached.key, detached, { ...detached.value, state: 'discarded', pendingAttemptId: null });
    await store.commitTransition({ records: [resolved], expected: [{ key: detached.key, revision: 1 }] });
    await assert.rejects(port.resumeAfterPublishedLimit({ ...capture, appendSeq: 1 }, previous, next), { code: 'CONTEXT_HISTORY_STALE' });
    await port.resumeAfterPublishedLimit(capture, previous, next);
    assert.deepEqual(await port.loadScheduler(conversationId), next);
    await assert.rejects(port.resumeAfterPublishedLimit(capture, previous, next), { code: 'CONTEXT_HISTORY_STALE' });
});

async function collectHistory(store, query, first) {
    const items = [];
    const cursors = new Set();
    let current = first;
    for (;;) {
        assert.ok(wireBytes(current.items) <= query.maxBytes);
        items.push(...current.items);
        if (!current.hasMore) {
            assert.equal(current.nextCursor, null);
            return items;
        }
        assert.ok(current.nextCursor && !cursors.has(current.nextCursor));
        cursors.add(current.nextCursor);
        current = await store.readHistory({ ...query, cursor: current.nextCursor });
    }
}

function writeSyntheticAttempts(dataDir, conversationId, rootBudgetId) {
    const database = new DatabaseSync(join(dataDir, 'catalog.sqlite'), { enableForeignKeyConstraints: true });
    try {
        const files = new ObjectFiles(dataDir, 1024 * 1024);
        const insertAttempt = database.prepare('INSERT INTO attempts (attempt_id,action_id,cid,run_id,run_epoch,state,body_hash,snapshot_hash,updated_at) VALUES (?,?,?,?,?,?,?,?,?)');
        const insertJournal = database.prepare('INSERT INTO provider_attempt_journal (attempt_id,root_budget_id,intent_hash,attempt_object_hash,snapshot_object_hash,upper_bound_json,state,dispatch_granted,tools_authorized,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
        return ['committed', 'unknown'].map((state, index) => {
            const attemptId = randomUUID();
            const fixed = { conversationId, runId: 'fixture-run', runEpoch: 1, actionId: randomUUID(), bodyHash: sha256('{}'),
                modelId: `synthetic-model-${index}`, endpoint: `https://fixture.invalid/model/${index}` };
            const snapshot = { ...fixed, snapshotHash: sha256(canonicalJson(fixed)) };
            const snapshotObject = files.prepare(snapshot, 'provider_snapshot');
            const attemptObject = files.prepare({ attemptId, rootBudgetId, snapshot }, 'provider_attempt');
            files.insert(database, snapshotObject);
            files.insert(database, attemptObject);
            insertAttempt.run(attemptId, fixed.actionId, conversationId, fixed.runId, fixed.runEpoch,
                state, fixed.bodyHash, snapshot.snapshotHash, timestamp);
            const toolsAuthorized = state === 'committed';
            insertJournal.run(attemptId, rootBudgetId, sha256(attemptId), attemptObject.hash, snapshotObject.hash,
                '{"amountMicros":1,"currency":"USD","reliable":true}', state, 1, Number(toolsAuthorized), timestamp);
            return { attemptId, modelId: fixed.modelId, endpoint: fixed.endpoint, toolsAuthorized, state };
        });
    } finally {
        database.close();
    }
}

for (const backend of ['memory', 'sqlite']) {
    const mode = backend === 'memory' ? 'temporary' : 'archive';

    test(`${backend}: history counts all array bytes and resumes at the exact reference boundary`, async context => {
        const store = await fixtureStore(context, backend);
        const values = [{ text: '长'.repeat(24000) }, { text: '短🧪\n"' }, null, { text: '末尾' }];
        const { conversationId, contentIds } = await seed(store, mode, values);
        const query = { conversationId, includeValues: false };
        const firstReference = (await store.readHistory({ ...query, limit: 1 })).items[0];
        const secondReference = (await store.readHistory({ ...query, direction: 'backward', throughSeq: 2, limit: 1 })).items[0];
        const oneItemBytes = wireBytes([firstReference]);
        const twoItemBytes = wireBytes([firstReference, secondReference]);
        assert.equal(twoItemBytes, wireBytes([firstReference]) + wireBytes([secondReference]) - 1);
        assert.ok(firstReference.objectRef.rawBytes > 64 * 1024);
        assert.equal(Object.hasOwn(secondReference, 'value'), false);
        for (const includeValues of [false, true]) {
            await assert.rejects(store.readHistory({ conversationId, includeValues, maxBytes: oneItemBytes - 1 }), { code: 'FRAME_TOO_LARGE' });
            const oversizedValue = await store.readHistory({ conversationId, includeValues, maxBytes: oneItemBytes });
            assert.deepEqual(oversizedValue.items, [firstReference]);
            assert.equal(oversizedValue.hasMore, true);
            assert.ok(oversizedValue.nextCursor);
        }
        const exact = await store.readHistory({ ...query, maxBytes: twoItemBytes, limit: 2 });
        assert.deepEqual(exact.items, [firstReference, secondReference]);
        assert.equal(wireBytes(exact.items), twoItemBytes);
        const strictQuery = { ...query, maxBytes: twoItemBytes - 1, limit: 2 };
        const short = await store.readHistory(strictQuery);
        assert.deepEqual(short.items, [firstReference]);
        const all = await collectHistory(store, strictQuery, short);
        assert.deepEqual(all.map(item => item.contentId), contentIds);
        assert.ok(all.every(item => !Object.hasOwn(item, 'value')));

        const reversed = { ...query, direction: 'backward', maxBytes: twoItemBytes - 1, limit: 1 };
        const reverseItems = await collectHistory(store, reversed, await store.readHistory(reversed));
        assert.deepEqual(reverseItems.map(item => item.contentId), [...contentIds].reverse());
        const chunk = await store.readArtifact({ conversationId, artifactId: contentIds[0] });
        assert.equal(chunk.complete, true);
        assert.equal(chunk.sha256, firstReference.objectRef.hash);
        assert.equal(Buffer.from(chunk.dataBase64, 'base64').toString('utf8'), canonicalJson(values[0]));
        const empty = { ...query, throughSeq: 0, maxBytes: 2 };
        assert.equal(wireBytes((await store.readHistory(empty)).items), 2);
        await assert.rejects(store.readHistory({ ...empty, maxBytes: 1 }), { code: 'FRAME_TOO_LARGE', details: { requiredBytes: 2 } });
    });

    test(`${backend}: inline history values fit exactly or fall back to the same reference`, async context => {
        const store = await fixtureStore(context, backend);
        const values = [{ text: '正文🧪\n"' }, null];
        const { conversationId } = await seed(store, mode, values);
        for (const [index, value] of values.entries()) {
            const query = { conversationId, direction: 'backward', throughSeq: index + 1, limit: 1 };
            const reference = (await store.readHistory({ ...query, includeValues: false })).items[0];
            const inline = { ...reference, value };
            const maxBytes = wireBytes([inline]);
            const exact = await store.readHistory({ ...query, maxBytes });
            assert.deepEqual(exact.items, [inline]);
            assert.equal(wireBytes(exact.items), maxBytes);
            const short = await store.readHistory({ ...query, maxBytes: maxBytes - 1 });
            assert.deepEqual(short.items, [reference]);
            const referenceOnly = await store.readHistory({ ...query, maxBytes, includeValues: false });
            assert.deepEqual(referenceOnly.items, [reference]);
        }
    });

    test(`${backend}: event bounds, array bytes, continuation and conversation isolation`, async context => {
        const store = await fixtureStore(context, backend);
        const { conversationId, events } = await seed(store, mode, [], 12);
        const other = await seed(store, mode, [], 2);
        const range = { conversationId, afterSeq: '8', beforeSeq: '12', direction: 'backward', limit: 2 };
        const latest = await store.readEvents({ ...range, beforeSeq: undefined, maxBytes: 4096 });
        assert.deepEqual(latest.items, [events[11], events[10]]);
        const exactBytes = wireBytes([events[10], events[9]]);
        const exact = await store.readEvents({ ...range, maxBytes: exactBytes });
        assert.deepEqual(exact.items, [events[10], events[9]]);
        assert.equal(wireBytes(exact.items), exactBytes);
        assert.equal(exact.nextCursor, '10');
        assert.equal(exact.hasMore, true);
        const strict = { ...range, maxBytes: exactBytes - 1 };
        const short = await store.readEvents(strict);
        assert.deepEqual(short.items, [events[10]]);
        assert.equal(short.nextCursor, '11');
        assert.equal(short.hasMore, true);
        const tail = await store.readEvents({ ...strict, beforeSeq: short.nextCursor });
        assert.ok(wireBytes(tail.items) <= strict.maxBytes);
        assert.deepEqual([...short.items, ...tail.items], [events[10], events[9], events[8]]);
        assert.equal(tail.nextCursor, '9');
        assert.equal(tail.hasMore, false);
        const requiredBytes = wireBytes([events[10]]);
        await assert.rejects(store.readEvents({ ...range, maxBytes: requiredBytes - 1 }), { code: 'FRAME_TOO_LARGE', details: { requiredBytes } });
        assert.deepEqual((await store.readEvents({ ...range, maxBytes: requiredBytes })).items, [events[10]]);

        const forward = { conversationId, afterSeq: '8', maxBytes: 4096, limit: 2 };
        const ascending = await store.readEvents(forward);
        assert.deepEqual(ascending.items, events.slice(8, 10));
        assert.equal(ascending.nextCursor, '10');
        assert.equal(ascending.hasMore, true);
        const resumed = await store.readEvents({ ...forward, afterSeq: ascending.nextCursor });
        assert.deepEqual(resumed.items, events.slice(10));
        assert.equal(resumed.hasMore, false);
        assert.deepEqual(await store.readEvents({ ...forward, afterSeq: '12' }), { items: [], hasMore: false, nextCursor: '12' });
        const shortForward = await store.readEvents({ ...forward, maxBytes: wireBytes(events.slice(8, 10)) - 1 });
        assert.deepEqual(shortForward.items, [events[8]]);
        assert.equal(shortForward.nextCursor, '9');
        assert.deepEqual((await store.readEvents({ ...forward, beforeSeq: '10' })).items, [events[8]]);
        assert.deepEqual(await store.readEvents({ ...range, afterSeq: '11', maxBytes: 2 }), { items: [], hasMore: false, nextCursor: '12' });
        await assert.rejects(store.readEvents({ ...range, afterSeq: '11', maxBytes: 1 }), { code: 'FRAME_TOO_LARGE', details: { requiredBytes: 2 } });
        assert.deepEqual((await store.readEvents({ ...range, conversationId: other.conversationId, afterSeq: '0', maxBytes: 4096 })).items,
            [...other.events].reverse());
        for (const invalid of [{ afterSeq: undefined }, { beforeSeq: '1.5' }, { direction: 'invalid' }, { beforeSeq: '9223372036854775808' }]) {
            await assert.rejects(store.readEvents({ ...range, maxBytes: 4096, ...invalid }), { code: 'INVALID_PARAMS' });
        }
    });
}

test('SQLite worker returns only matching stored attempt identities after cold reopen', async context => {
    const { dataDir, cleanup } = await temporaryDirectory();
    let store = new AgentStore({ dataDir });
    context.after(async () => {
        try { await store.close(); }
        finally { await cleanup(); }
    });
    const { conversationId } = await seed(store, 'archive');
    const other = await seed(store, 'archive');
    const rootBudgetId = randomUUID();
    await store.persistent.executeAccounting({ type: 'create_budget', definition: { rootBudgetId,
        mode: 'hard', currency: 'USD', maxCostMicros: 10, maxModelCalls: 2, maxOutputTokens: 128,
        deadlineAt: new Date(Date.now() + 60000).toISOString(), sourceRef: 'synthetic-no-external-execution',
    } });
    await store.close();
    const [committed, unknown] = writeSyntheticAttempts(dataDir, conversationId, rootBudgetId);
    store = new AgentStore({ dataDir });
    const ids = [unknown.attemptId, 'missing-fixture-attempt', committed.attemptId, unknown.attemptId];
    assert.deepEqual(await store.readAttemptIdentities(conversationId, ids), [unknown, committed]);
    assert.deepEqual(await store.readAttemptIdentities(other.conversationId, ids), []);
});

test('temporary conversations do not use the durable identity query or open SQLite', async context => {
    const { dataDir, cleanup } = await temporaryDirectory();
    const store = new AgentStore({ dataDir });
    context.after(async () => {
        try { await store.close(); }
        finally { await cleanup(); }
    });
    const { conversationId } = await seed(store, 'temporary');
    assert.equal(store.temporary.readAttemptIdentities, undefined);
    await assert.rejects(store.readAttemptIdentities(conversationId, ['fixture-attempt']), { code: 'TEMPORARY_BACKEND_UNSUPPORTED' });
    assert.equal(existsSync(dataDir), false);
});
