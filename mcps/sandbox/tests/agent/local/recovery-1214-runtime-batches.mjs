import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { createAgentRuntime } from '../../../src/agent-server/runtime.ts';
import { openAgentStore } from '../../../src/agent-server/storage/index.ts';

const client = { principalId: 'fixture-batches', clientId: 'fixture-client', callerHost: 'standalone-cli' };
const conversationId = 'fixture-batches';
const timestamp = new Date().toISOString();
const deadlineAt = new Date(Date.now() + 3_600_000).toISOString();
const record = (kind, id, value) => ({ key: { conversationId, kind, id }, revision: 1, value });
const run = (runId, state) => record('run', runId, { conversationId, runId, rootRunId: runId, kind: 'task', state,
    runEpoch: 1, phase: null, effectState: 'none', cleanupState: 'not_needed', resultStatus: null, pendingInteractionIds: [],
    nextCheckpointAt: null, deadlineAt, createdAt: timestamp, updatedAt: timestamp, budget: {} });
const expected = records => records.map(entry => ({ key: entry.key, revision: null }));
const mebibytes = bytes => Math.round(bytes / 1_048_576 * 10) / 10;

for (const size of [100, 1000, 4000]) test(`18: SQLite v11 recovery with ${size} settled runs and ${size} completed approvals`, async context => {
    const directory = await mkdtemp(join(tmpdir(), 'sandbox-agent-recovery-1214-batches-'));
    const dataDir = join(directory, 'store');
    let store;
    let runtime;
    try {
        store = await openAgentStore({ dataDir });
        const activeRunId = 'active-run';
        const initial = [record('conversation', conversationId, { conversationId, principalId: client.principalId,
            state: 'open', retention: { mode: 'archive', activeRuns: 1 }, activeRunId, options: {}, runEpoch: 1,
            historyEpoch: 1, viewRevision: 0, eventGeneration: randomUUID(), eventSeq: '0' }),
        run(activeRunId, 'queued')];
        await store.commitTransition({ expected: expected(initial), records: initial });
        const runsPerWrite = 45;
        for (let start = 0; start < size; start += runsPerWrite) {
            const records = [];
            for (let index = start; index < Math.min(start + runsPerWrite, size); index++) {
                const suffix = String(index).padStart(5, '0');
                const runId = `history-${suffix}`;
                const interactionId = `history-approval-${suffix}`;
                records.push(run(runId, 'succeeded'), record('interaction', interactionId, {
                    conversationId, runId, interactionId, state: 'completed', principalId: client.principalId,
                }));
            }
            await store.commitTransition({ expected: expected(records), records });
        }
        await store.close();
        store = await openAgentStore({ dataDir });
        assert.equal((await store.persistent.diagnostics()).schemaVersion, 11);
        const initialHeap = process.memoryUsage();
        let peakHeap = initialHeap.heapUsed;
        let peakRss = initialHeap.rss;
        let readRuns = 0;
        let runPages = 0;
        let readApprovals = 0;
        let deliveredRecordBytes = 0;
        let firstRecoveryRunPage;
        const sample = () => {
            const snapshot = process.memoryUsage();
            peakHeap = Math.max(peakHeap, snapshot.heapUsed);
            peakRss = Math.max(peakRss, snapshot.rss);
        };
        const listRecords = store.persistent.listRecords.bind(store.persistent);
        store.persistent.listRecords = async query => {
            const page = await listRecords(query);
            if (query.kind === 'run') {
                runPages++;
                readRuns += page.items.length;
            }
            if (query.kind === 'interaction') readApprovals += page.items.length;
            deliveredRecordBytes += page.items.reduce((total, entry) => total + Buffer.byteLength(JSON.stringify(entry)), 0);
            sample();
            return page;
        };
        const commitTransition = store.commitTransition.bind(store);
        store.commitTransition = async transition => {
            if (transition.events?.some(event => event.type === 'run.recovered')) firstRecoveryRunPage ??= runPages;
            return commitTransition(transition);
        };
        const started = performance.now();
        runtime = createAgentRuntime({ store });
        const outcome = await runtime.dispatch('server.info', {}, client);
        const elapsedMs = Math.round(performance.now() - started);
        sample();
        context.diagnostic(JSON.stringify({ size, elapsedMs, readRuns, readApprovals, deliveredRecordBytes, runPages, firstRecoveryRunPage,
            sampledHeapGrowthMiB: mebibytes(peakHeap - initialHeap.heapUsed), sampledRssGrowthMiB: mebibytes(peakRss - initialHeap.rss) }));
        assert.equal(outcome.ok, true, JSON.stringify(outcome.error));
        assert.equal(firstRecoveryRunPage, 1);
        assert.equal(readRuns, 1, 'completed run history must not cross the worker boundary');
        assert.equal(readApprovals, 0, 'completed approvals must not cross the worker boundary');
        assert.equal((await store.getRecord(record('run', activeRunId, {}).key)).value.state, 'paused');
        assert.equal((await listRecords({ kind: 'run', limit: 20 })).items.some(entry => entry.value.state === 'succeeded'), true);
        assert.equal((await listRecords({ kind: 'interaction', limit: 20 })).items.length, 20);
    } finally {
        try { await runtime?.close(); }
        finally {
            await store?.close();
            assert.equal(directory.startsWith(join(tmpdir(), 'sandbox-agent-recovery-1214-batches-')), true);
            await rm(directory, { recursive: true });
        }
    }
});

function recoveryFixture(scope, mode) {
    const make = (kind, id, value) => ({ key: { conversationId: scope, kind, id }, revision: 1, value: { ...value, conversationId: scope } });
    const conversation = make('conversation', scope, { principalId: client.principalId, state: 'open', retention: { mode } });
    const ordinary = ['succeeded', 'failed', 'cancelled'].map(state => run(`history-${state}`, state));
    const unfinished = ['accepted', 'queued', 'running', 'waiting', 'stopping', 'paused', 'recovering', 'outcome_unknown']
        .map(state => run(`still-${state}`, state));
    const special = [
        ['cleanup-pending', { cleanupState: 'pending' }],
        ['cleanup-running', { cleanupState: 'running' }],
        ['cleanup-unconfirmed', { cleanupState: 'unconfirmed' }],
        ['cleanup-stale-own', { cleanupState: 'released', internalOwnCleanupState: 'unconfirmed' }],
        ['effects-unknown', { effectState: 'unknown' }],
        ['result-unknown', { resultStatus: 'unknown' }],
        ['parent-links', { internalChildren: [{ childRunId: 'child-link', childConversationId: scope }] }],
        ['child-link', { internalDelegation: { parentRunId: 'parent-links', parentConversationId: scope } }],
        ['child-parent', { parentRunId: 'parent-links' }],
        ['child-root', { rootRunId: 'parent-links' }],
        ['allocated', { budgetReservationId: 'fixture-reservation' }],
        ['budget-root', { rootBudgetId: 'fixture-foreign-root' }],
        ['budget-held', { budget: { heldModelCalls: 1 } }],
        ['budget-unsettled', { budget: { amountUnknown: true } }],
        ['delegation-plan', { delegationPlan: { childRunId: 'fixture-plan' } }],
        ['original-pending', { pendingInteractionIds: ['fixture-pending'] }],
        ['recheck-cleanup', { pendingToolCleanupIds: ['fixture-closed'] }],
        ['resume-approval', { continuationInteractionId: 'fixture-approval' }],
        ['resume-flag', { resumeRequired: true }],
        ['active-step', { activeStepId: 'fixture-step' }],
        ['maintenance', { kind: 'maintenance' }],
        ['attached-pending', {}],
        ['attached-approved', {}],
        ['attached-denied', {}],
        ['attached-executing', {}],
        ['attached-outcome_unknown', {}],
    ].map(([id, change]) => {
        const entry = run(id, 'cancelled');
        return { ...entry, value: { ...entry.value, cleanupState: 'released', ...change } };
    });
    const interactions = ['completed', 'expired', 'cancelled', 'pending', 'approved', 'denied', 'executing', 'outcome_unknown']
        .map(state => make('interaction', `approval-${state}`, {
            interactionId: `approval-${state}`, runId: `attached-${state}`, state, principalId: client.principalId,
        }));
    const allowInteractions = interactions.filter(entry => !['completed', 'expired', 'cancelled'].includes(entry.value.state));
    const records = [...ordinary, ...unfinished, ...special].map(entry => make(entry.key.kind, entry.key.id, entry.value));
    return { records: [conversation, ...records, ...interactions],
        runIds: [...unfinished, ...special].map(entry => `${scope}/${entry.key.id}`).sort(),
        interactionIds: allowInteractions.map(entry => `${scope}/${entry.key.id}`).sort() };
}

async function collectRecoveryIds(store, kind, recoveryOnly) {
    const ids = [];
    let cursor;
    for (let pageCount = 0; pageCount < 100; pageCount++) {
        const page = await store.listRecords({ kind, limit: 3, cursor, ...(recoveryOnly ? { recoveryOnly: true } : {}) });
        ids.push(...page.items.map(entry => `${entry.key.conversationId}/${entry.key.id}`));
        if (!page.hasMore) return ids.sort();
        assert.ok(page.nextCursor && page.nextCursor !== cursor);
        cursor = page.nextCursor;
    }
    assert.fail('the recovery cursor did not finish');
}

test('18: v11 and temporary store keep all exceptions across pages without changing normal lists', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sandbox-agent-recovery-1214-batches-'));
    let store;
    try {
        store = await openAgentStore({ dataDir: join(directory, 'store') });
        const archive = recoveryFixture('fixture-archive', 'archive');
        const temporary = recoveryFixture('fixture-temporary', 'temporary');
        for (const fixture of [archive, temporary]) {
            await store.commitTransition({ expected: expected(fixture.records), records: fixture.records });
        }
        const runIds = [...archive.runIds, ...temporary.runIds].sort();
        const interactionIds = [...archive.interactionIds, ...temporary.interactionIds].sort();
        assert.deepEqual(await collectRecoveryIds(store, 'run', true), runIds);
        assert.deepEqual(await collectRecoveryIds(store, 'interaction', true), interactionIds);
        assert.deepEqual(await collectRecoveryIds(store.persistent, 'run', true), archive.runIds);
        assert.deepEqual(await collectRecoveryIds(store.temporary, 'run', true), temporary.runIds);
        assert.equal((await collectRecoveryIds(store, 'run', false)).length, runIds.length + 6);
        assert.equal((await collectRecoveryIds(store, 'interaction', false)).length, interactionIds.length + 6);
        const normal = await store.listRecords({ kind: 'run', limit: 1 });
        const recovery = await store.listRecords({ kind: 'run', limit: 1, recoveryOnly: true });
        await assert.rejects(store.listRecords({ kind: 'run', limit: 1, cursor: normal.nextCursor, recoveryOnly: true }), { code: 'STORAGE_CURSOR_STALE' });
        await assert.rejects(store.listRecords({ kind: 'run', limit: 1, cursor: recovery.nextCursor }), { code: 'STORAGE_CURSOR_STALE' });
    } finally {
        await store?.close();
        assert.equal(directory.startsWith(join(tmpdir(), 'sandbox-agent-recovery-1214-batches-')), true);
        await rm(directory, { recursive: true });
    }
});

test('18: a settled-looking run still recovers its executing approval as unknown', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sandbox-agent-recovery-1214-batches-'));
    const dataDir = join(directory, 'store');
    let store;
    let runtime;
    try {
        store = await openAgentStore({ dataDir });
        const executingRun = run('previous-run', 'cancelled');
        executingRun.value.cleanupState = 'released';
        const approval = record('interaction', 'approval-executing', { conversationId, runId: executingRun.value.runId,
            interactionId: 'approval-executing', state: 'executing', principalId: client.principalId });
        const records = [record('conversation', conversationId, { conversationId, principalId: client.principalId,
            state: 'open', retention: { mode: 'archive', activeRuns: 0 }, activeRunId: null, options: {}, runEpoch: 1,
            historyEpoch: 1, viewRevision: 0, eventGeneration: randomUUID(), eventSeq: '0' }), executingRun, approval];
        await store.commitTransition({ expected: expected(records), records });
        await store.close();
        store = await openAgentStore({ dataDir });
        runtime = createAgentRuntime({ store });
        const outcome = await runtime.dispatch('server.info', {}, client);
        assert.equal(outcome.ok, true, JSON.stringify(outcome.error));
        const observedRun = await store.getRecord(executingRun.key);
        assert.equal(observedRun.value.state, 'outcome_unknown');
        assert.equal(observedRun.value.cleanupState, 'unconfirmed');
        assert.equal(observedRun.value.stopReason, 'APPROVED_ACTION_RECONCILIATION_REQUIRED');
        const observedApproval = await store.getRecord(approval.key);
        assert.equal(observedApproval.value.state, 'outcome_unknown');
        assert.equal(observedApproval.revision, approval.revision + 1);
    } finally {
        try { await runtime?.close(); }
        finally {
            await store?.close();
            assert.equal(directory.startsWith(join(tmpdir(), 'sandbox-agent-recovery-1214-batches-')), true);
            await rm(directory, { recursive: true });
        }
    }
});
