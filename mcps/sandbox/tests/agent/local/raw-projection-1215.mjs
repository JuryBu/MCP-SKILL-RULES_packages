import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canonicalJson } from '../../../src/agent-server/protocol.ts';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.ts';
import { freezeRequest, prepareAttempt } from '../../../src/agent-server/providers/assemble.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { MEDIA_PAYLOAD_CODEC } from '../../../src/agent-server/media/payload-codec.ts';
import { readAttemptArtifact } from '../../../src/agent-server/rpc-failure-artifact.ts';
import { ObjectFiles } from '../../../src/agent-server/storage/objects.ts';
import { ProviderTransactions } from '../../../src/agent-server/storage/provider-transactions.ts';
import { hotProviderResponse } from '../../../src/agent-server/storage/raw-projection.ts';
import { SqliteStore } from '../../../src/agent-server/storage/sqlite.ts';
import { captureDurableLifecycle } from '../../../src/agent-server/conversation-lifecycle/migration-capture.ts';

const hash = value => createHash('sha256').update(value).digest('hex');
const fixturePrefix = 'sandbox-raw-projection-1215-';
const maxObjectBytes = 16 * 1024;
const upperBound = { amountMicros: 100, currency: 'USD', reliable: true, source: 'fixture', sourceRef: 'synthetic-local-only' };
const deadline = () => new Date(Date.now() + 60_000).toISOString();

async function seed(store, name) {
    const conversationId = randomUUID(), runId = randomUUID(), quotaLimitId = randomUUID(), roundId = randomUUID(), stepId = randomUUID();
    const now = new Date().toISOString(), deadlineAt = deadline();
    const conversation = { key: { conversationId, kind: 'conversation', id: conversationId }, revision: 1,
        value: { conversationId, principalId: 'projection-fixture', state: 'open', retention: { mode: 'archive',
            lastRunEnd: null, lastClose: null, expiresAt: null, activeRuns: 1 }, createdAt: now, updatedAt: now,
            historyEpoch: 1, appendSeq: 0, viewRevision: 0, workspaceRevision: 0, runEpoch: 1,
            eventGeneration: randomUUID(), eventSeq: '0', policyRevision: 1, activeRunId: runId, options: {} } };
    const run = { key: { conversationId, kind: 'run', id: runId }, revision: 1,
        value: { conversationId, runId, rootRunId: runId, parentRunId: null, kind: 'task', runEpoch: 1, state: 'running',
            phase: 'awaiting_response', effectState: 'none', cleanupState: 'pending', activeRoundId: roundId,
            activeStepId: stepId, pendingInteractionIds: [], budget: { rootBudgetId: runId }, resultStatus: null,
            stopReason: null, deadlineAt, createdAt: now, updatedAt: now } };
    await store.commitTransition({ expected: [{ key: conversation.key, revision: null }, { key: run.key, revision: null }],
        records: [conversation, run] });
    const profile = { ...newProfile({ profileId: `profile-${name}`, label: name, protocol: 'compatible_chat',
        baseUrl: `http://127.0.0.1:39999/${name}/v1`, modelId: `model-${name}` }), quotaScopeId: `scope-${name}` };
    await store.executeAccounting({ type: 'create_quota_limit', definition: { quotaLimitId, currency: 'USD', maxCostMicros: 1000,
        quotaScopeIds: [profile.quotaScopeId], sourceRef: 'synthetic-local-only' } });
    await store.executeAccounting({ type: 'create_budget', definition: { rootBudgetId: runId, mode: 'hard', currency: 'USD',
        maxCostMicros: 1000, maxModelCalls: 8, maxOutputTokens: 128, deadlineAt, sourceRef: 'synthetic-local-only', quotaLimitId } });
    const adapter = new CompatibleChatAdapter();
    const snapshot = freezeRequest({ adapter, profile, modelId: profile.defaultModel, rootBudgetId: runId,
        versions: { conversationId, runId, roundId, stepId, actionId: randomUUID(), runEpoch: 1, historyEpoch: 1,
            appendSeq: 0, viewRevision: 0, workspaceRevision: 0, catalogVersion: 'fixture', capabilityVersion: 'fixture',
            priceVersion: null, toolSchemaHash: 'fixture-tools', skillVersions: {}, attachmentManifestHash: 'none', nativeReplayHash: 'none' },
        view: { protocol: 'compatible_chat', messages: [{ role: 'user', content: 'Synthetic request' }],
            tools: [{ name: 'fixture_tool', parameters: { type: 'object', properties: {} } }] },
        parameters: { max_tokens: 32 }, deadlineAt });
    return prepareAttempt(snapshot, runId);
}

async function fixture(run) {
    const root = await mkdtemp(join(tmpdir(), fixturePrefix));
    let store;
    let database;
    try {
        store = await SqliteStore.open({ dataDir: root, maxObjectBytes });
        const attempt = await seed(store, 'primary');
        const other = await seed(store, 'other');
        await store.close();
        store = undefined;
        const reopen = () => {
            database?.close();
            database = new DatabaseSync(join(root, 'catalog.sqlite'), { enableForeignKeyConstraints: true });
            const files = new ObjectFiles(root, maxObjectBytes);
            return { database, files, transactions: new ProviderTransactions(database, files) };
        };
        await run({ ...reopen(), reopen, attempt, other, root });
    } finally {
        try { database?.close(); await store?.close(); }
        finally {
            assert.equal(dirname(resolve(root)), resolve(tmpdir()));
            assert.ok(basename(root).startsWith(fixturePrefix));
            await rm(root, { recursive: true, force: true });
        }
    }
}

function responseFor(attempt, content = 'Visible reply', cold = '') {
    const json = { id: `response-${attempt.attemptId}`, model: attempt.snapshot.modelId,
        private_provider_extension: cold, choices: [{ index: 0, message: { role: 'assistant', content,
            tool_calls: [{ id: 'fixture-call', type: 'function', function: { name: 'fixture_tool', arguments: '{}' } }] },
        finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
    const raw = { httpStatus: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-request' },
        body: `data: ${JSON.stringify(json)}\r\n\r\ndata: [DONE]\r\n\r\n`, json,
        stream: { protocol: 'compatible_chat', complete: true, eventCount: 2, displayThought: 'Trace' } };
    const response = normalizeChatResponse(attempt.attemptId, raw);
    return { ...response, usage: { ...response.usage, providerCostMicros: 12, providerCostCurrency: 'USD' } };
}

function readJournal(database, attemptId) {
    return database.prepare('SELECT * FROM provider_attempt_journal WHERE attempt_id = ?').get(attemptId);
}

test('projection is pure, hashes canonical original and UTF-8 body, and preserves stream and native replay', () => {
    const body = '汉字🐾"\r\n\uD800'.repeat(8192);
    const raw = Object.freeze({ body, json: Object.freeze({ zebra: 1, alpha: 'quoted " value' }),
        httpStatus: 200, headers: Object.freeze({ 'content-type': 'text/event-stream' }),
        stream: Object.freeze({ protocol: 'gemini', complete: true, eventCount: 4, displayThought: 'thought' }) });
    const response = Object.freeze({ attemptId: 'pure-attempt', raw, displayThought: 'thought',
        blocks: Object.freeze([{ thoughtSignature: 'signature' }]), toolCalls: Object.freeze([]),
        replayMessages: Object.freeze([{ role: 'model' }]) });
    const projected = hotProviderResponse(response);
    const bytes = canonicalJson(raw);
    assert.equal('body' in projected.raw, false);
    assert.equal('json' in projected.raw, false);
    assert.deepEqual(projected.raw.rawRef, { artifactId: 'provider-raw:pure-attempt', objectHash: hash(bytes),
        totalRawBytes: Buffer.byteLength(bytes), bodySha256: hash(body), bodyBytes: Buffer.byteLength(body) });
    assert.equal(projected.raw.stream, response.raw.stream);
    assert.equal(projected.raw.headers, response.raw.headers);
    assert.equal(projected.displayThought, response.displayThought);
    assert.equal(projected.blocks, response.blocks);
    assert.equal(projected.replayMessages, response.replayMessages);
    assert.equal(response.raw.body, body);
    assert.equal(response.raw.rawRef, undefined);
    assert.equal(hotProviderResponse(projected), projected);
    const same = hotProviderResponse({ ...response, raw: { ...raw, json: { alpha: 'quoted " value', zebra: 1 } } });
    assert.deepEqual(same.raw.rawRef, projected.raw.rawRef);
});

test('legacy missing raw and metadata-only responses do not acquire readable-artifact references', () => {
    const absent = { attemptId: 'legacy-missing' };
    const metadata = { attemptId: 'legacy-metadata', raw: { httpStatus: 204, parseError: 'invalid_json_or_non_object' } };
    const noIdentity = { raw: { httpStatus: 200, body: 'temporary bytes' } };
    for (const response of [absent, metadata, noIdentity]) assert.equal(hotProviderResponse(response), response);
    const jsonOnly = { attemptId: 'json-only', raw: { httpStatus: 200, json: { native: 'evidence' } } };
    const projected = hotProviderResponse(jsonOnly);
    assert.equal(projected.raw.rawRef.bodyBytes, 0);
    assert.equal(projected.raw.rawRef.bodySha256, hash(''));
    assert.equal(projected.raw.rawRef.objectHash, hash(canonicalJson(jsonOnly.raw)));
});

test('raw is durable once, slim normalized response fits, and original recovery, tools and billing survive a cold reopen', async context => {
    await fixture(async ({ transactions, files, database, attempt, other, reopen, root }) => {
        assert.equal(transactions.prepareAttempt(attempt, upperBound).status, 'send');
        const response = responseFor(attempt, 'Visible答'.repeat(148), '保险冷数据'.repeat(370));
        assert.ok(Buffer.byteLength(canonicalJson(response.raw)) <= maxObjectBytes);
        assert.ok(Buffer.byteLength(canonicalJson(response)) > maxObjectBytes);
        assert.equal(transactions.commitResponse(attempt, response).canExecuteTools, true);
        const row = readJournal(database, attempt.attemptId);
        const hot = files.readProviderResponse(database, row.response_object_hash);
        context.diagnostic(`canonical JSON bytes: full=${Buffer.byteLength(canonicalJson(response))}, raw=${Buffer.byteLength(canonicalJson(response.raw))}, hot=${Buffer.byteLength(canonicalJson(hot))}, limit=${maxObjectBytes}`);
        assert.deepEqual(hot, JSON.parse(canonicalJson(hotProviderResponse(response))));
        assert.deepEqual(files.read(database, row.raw_object_hash), response.raw);
        const migrated = captureDurableLifecycle(database, files, root, attempt.snapshot.conversationId);
        assert.deepEqual(migrated.provider.durableAttempts.find(saved => saved.attempt.attemptId === attempt.attemptId).response.raw, response.raw);
        assert.deepEqual(files.read(database, row.attempt_object_hash), attempt);
        assert.deepEqual(files.read(database, row.snapshot_object_hash), attempt.snapshot);
        assert.equal(database.prepare("SELECT COUNT(*) AS count FROM objects WHERE kind = 'provider_raw_response'").get().count, 1);
        assert.deepEqual(transactions.commitResponse(attempt, response), { canExecuteTools: false });
        assert.deepEqual(transactions.commitResponse(attempt, hot), { canExecuteTools: false });
        assert.throws(() => transactions.commitResponse(attempt, { ...response, raw: { ...response.raw, body: response.raw.body + '!' } }),
            { code: 'E_RESPONSE_CONFLICT' });
        assert.throws(() => transactions.commitResponse(attempt, { ...response, raw: { ...response.raw, json: { altered: true } } }),
            { code: 'E_RESPONSE_CONFLICT' });
        const cold = reopen().transactions;
        const saved = cold.readAttempt(attempt.attemptId);
        assert.equal(saved.toolsAuthorized, true);
        assert.deepEqual(saved.response, JSON.parse(canonicalJson({ ...response, canExecuteTools: false })));
        assert.deepEqual(cold.prepareAttempt(attempt, upperBound), { status: 'committed', response: saved.response });
        const finance = cold.readAccounting(attempt.rootBudgetId);
        assert.equal(finance.budget.spentMicros, 12);
        assert.equal(finance.charges.length, 1);
        const first = readAttemptArtifact(saved, { conversationId: attempt.snapshot.conversationId, attemptId: attempt.attemptId,
            offset: 0, maxBytes: maxObjectBytes * 2 });
        assert.deepEqual(JSON.parse(Buffer.from(first.dataBase64, 'base64')).original, response.raw);
        const store = await SqliteStore.open({ dataDir: root, maxObjectBytes });
        try {
            const artifact = await store.readArtifact({ conversationId: attempt.snapshot.conversationId,
                artifactId: saved.rawResponseArtifact.artifactId });
            assert.equal(artifact.sha256, hot.raw.rawRef.objectHash);
            assert.deepEqual(JSON.parse(Buffer.from(artifact.dataBase64, 'base64')), response.raw);
            assert.deepEqual(await store.readAttemptIdentities(attempt.snapshot.conversationId, [other.attemptId, attempt.attemptId]),
                [{ attemptId: attempt.attemptId, modelId: attempt.snapshot.modelId, endpoint: attempt.snapshot.endpoint,
                    state: 'committed', toolsAuthorized: true }]);
        } finally { await store.close(); }
    });
});

test('uncommitted references cannot replace originals and raw-first failure preserves cold evidence and unknown accounting', async () => {
    await fixture(({ transactions, files, database, attempt }) => {
        const response = responseFor(attempt);
        transactions.prepareAttempt(attempt, upperBound);
        assert.throws(() => transactions.commitResponse(attempt, hotProviderResponse(response)), { code: 'E_RESPONSE_IDENTITY' });
        assert.equal(readJournal(database, attempt.attemptId).raw_object_hash, null);
        const huge = { ...response, blocks: [{ type: 'text', text: 'x'.repeat(maxObjectBytes * 2) }] };
        assert.throws(() => transactions.commitResponse(attempt, huge),
            error => ['MEDIA_CODEC_LIMIT', 'STORAGE_CONTENT_LIMIT'].includes(error.code));
        const dispatching = transactions.readAttempt(attempt.attemptId);
        assert.equal(dispatching.response, undefined);
        assert.equal(dispatching.state, 'dispatching');
        assert.deepEqual(files.read(database, dispatching.rawResponseArtifact.sha256), response.raw);
        assert.deepEqual(transactions.prepareAttempt(attempt, upperBound), { status: 'already_dispatching' });
        transactions.recordFailure(attempt, { acceptance: 'unknown',
            error: { code: 'E_FIXTURE_UNKNOWN', message: 'Synthetic unknown result', retryable: false, mayHaveStarted: true } });
        assert.deepEqual(transactions.prepareAttempt(attempt, upperBound), { status: 'unknown' });
        assert.equal(transactions.readAccounting(attempt.rootBudgetId).budget.heldMicros, 100);
        assert.throws(() => transactions.commitResponse(attempt, { ...response, raw: { ...response.raw, body: 'different' } }),
            { code: 'E_RESPONSE_CONFLICT' });
    });
});

test('legacy inlined provider response is readable with no fake artifact and unchanged duplicate protection', async () => {
    await fixture(({ transactions, files, database, attempt }) => {
        const response = responseFor(attempt);
        transactions.prepareAttempt(attempt, upperBound);
        transactions.commitResponse(attempt, response);
        database.prepare('DELETE FROM content_items WHERE cid = ? AND content_id = ?')
            .run(attempt.snapshot.conversationId, `provider-raw:${attempt.attemptId}`);
        assert.throws(() => transactions.readAttempt(attempt.attemptId), { code: 'STORAGE_SEGMENT_CORRUPT' });
        const legacy = files.prepare(response, 'provider_response');
        files.insert(database, legacy);
        database.prepare('UPDATE provider_attempt_journal SET response_object_hash = ? WHERE attempt_id = ?').run(legacy.hash, attempt.attemptId);
        const saved = transactions.readAttempt(attempt.attemptId);
        assert.deepEqual(saved.response.raw, response.raw);
        assert.equal(saved.rawResponseArtifact, undefined);
        assert.deepEqual(transactions.commitResponse(attempt, response), { canExecuteTools: false });
        assert.equal(transactions.readAccounting(attempt.rootBudgetId).charges.length, 1);
    });
});

test('large media-coded originals stay fully readable with or without a wide raw reader', async () => {
    await fixture(({ transactions, database, files, attempt, other, root }) => {
        const media = 'data:application/octet-stream;base64,' + Buffer.alloc(8 * 1024, 65).toString('base64');
        const response = responseFor(attempt, 'First media reply', media);
        const legacyFiles = new Proxy(files, {
            get(target, property) {
                if (property === 'readProviderRawResponse') return undefined;
                const value = Reflect.get(target, property);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        const legacyTransactions = new ProviderTransactions(database, legacyFiles);
        legacyTransactions.prepareAttempt(attempt, upperBound);
        legacyTransactions.commitResponse(attempt, response);
        const row = readJournal(database, attempt.attemptId);
        const rawObject = database.prepare('SELECT codec,raw_bytes FROM objects WHERE hash = ?').get(row.raw_object_hash);
        assert.equal(rawObject.codec, MEDIA_PAYLOAD_CODEC);
        assert.ok(rawObject.raw_bytes > maxObjectBytes);
        assert.throws(() => files.read(database, row.raw_object_hash), { code: 'STORAGE_DECOMPRESS_LIMIT' });
        assert.deepEqual(legacyTransactions.readAttempt(attempt.attemptId).response.raw, response.raw);
        assert.deepEqual(files.readProviderResponse(database, row.response_object_hash).raw, response.raw);

        const expandedReads = [];
        const expandedFiles = new Proxy(files, {
            get(target, property) {
                if (property === 'readProviderRawResponse') return (database, objectHash) => {
                    expandedReads.push(objectHash);
                    if (typeof target.readProviderRawResponse === 'function') return target.readProviderRawResponse(database, objectHash);
                    const page = target.readSlice(database, objectHash, 0, maxObjectBytes * 8);
                    assert.equal(page.complete, true);
                    return JSON.parse(Buffer.from(page.dataBase64, 'base64'));
                };
                const value = Reflect.get(target, property);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        const expandedTransactions = new ProviderTransactions(database, expandedFiles);
        const expanded = responseFor(other, 'Second media reply', media);
        assert.equal(typeof files.readProviderRawResponse, 'function');
        expandedTransactions.prepareAttempt(other, upperBound);
        expandedTransactions.commitResponse(other, expanded);
        const expandedRow = readJournal(database, other.attemptId);
        const projected = files.readProviderResponse(database, expandedRow.response_object_hash);
        assert.equal(projected.raw.rawRef.objectHash, expandedRow.raw_object_hash);
        assert.equal(projected.raw.body, undefined);
        assert.deepEqual(expandedTransactions.readAttempt(other.attemptId).response.raw, expanded.raw);
        assert.deepEqual(expandedReads, [expandedRow.raw_object_hash]);
        assert.deepEqual(transactions.readAttempt(other.attemptId).response.raw, expanded.raw);
        assert.throws(() => files.readProviderRawResponse(database, expandedRow.response_object_hash), { code: 'INVALID_PARAMS' });
        const restored = captureDurableLifecycle(database, files, root, other.snapshot.conversationId);
        assert.deepEqual(restored.provider.durableAttempts.find(saved => saved.attempt.attemptId === other.attemptId).response.raw, expanded.raw);
        assert.equal(transactions.readAttempt(attempt.attemptId).response.raw.body, response.raw.body);
    });
});

test('attempt identities use verified frozen metadata once per cache, refresh mutable state and never read another conversation', async () => {
    await fixture(({ transactions, attempt, other, reopen }) => {
        transactions.prepareAttempt(attempt, upperBound);
        transactions.prepareAttempt(other, upperBound);
        const { transactions: cold, database, files } = reopen();
        const reads = [];
        const read = files.read.bind(files);
        files.read = (database, objectHash) => { reads.push(objectHash); return read(database, objectHash); };
        const cid = attempt.snapshot.conversationId;
        const ids = [other.attemptId, ...Array.from({ length: 128 }, (_, index) => `missing-${index}`), attempt.attemptId, attempt.attemptId];
        const expected = { attemptId: attempt.attemptId, modelId: attempt.snapshot.modelId, endpoint: attempt.snapshot.endpoint,
            state: 'dispatching', toolsAuthorized: false };
        assert.deepEqual(cold.readAttemptIdentities(cid, ids), [expected]);
        assert.deepEqual(cold.readAttemptIdentities(cid, ids), [expected]);
        assert.deepEqual(cold.readAttemptIdentities(other.snapshot.conversationId, [attempt.attemptId]), []);
        assert.deepEqual(cold.readAttemptIdentities(cid, []), []);
        assert.deepEqual(reads, [readJournal(database, attempt.attemptId).snapshot_object_hash]);
        cold.commitResponse(attempt, responseFor(attempt));
        assert.deepEqual(cold.readAttemptIdentities(cid, ids), [{ ...expected, state: 'committed', toolsAuthorized: true }]);
        assert.equal(reads.length, 1);
        database.prepare('UPDATE provider_attempt_journal SET snapshot_object_hash = ? WHERE attempt_id = ?')
            .run(readJournal(database, other.attemptId).snapshot_object_hash, attempt.attemptId);
        assert.throws(() => cold.readAttemptIdentities(cid, [attempt.attemptId]), { code: 'STORAGE_SEGMENT_CORRUPT' });
    });
});
