import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const release = process.env.SANDBOX_AGENT_RECOVERY_TEST_RELEASE;
const source = process.env.SANDBOX_AGENT_RECOVERY_TEST_SOURCE === '1';
const load = name => import(release ? pathToFileURL(join(release, 'dist', name + '.js')).href
    : new URL('../../../' + (source ? 'src/' + name + '.ts' : 'dist/' + name + '.js'), import.meta.url).href);
const { createAgentRuntime } = await load('agent-server/runtime');
const { AgentFault } = await load('agent-server/protocol');
const { AgentStore } = await load('agent-server/storage/index');
const { startAgentServer } = await load('agent-server/main');
const { readServerDescriptor } = await load('agent-server/discovery');

async function isolated(context) {
    const parent = await realpath(tmpdir());
    const root = await mkdtemp(join(parent, 'agent-shutdown-fixture-'));
    context.after(async () => {
        assert.equal(dirname(root), parent);
        assert.equal(await realpath(root), root);
        assert.ok(basename(root).startsWith('agent-shutdown-fixture-'));
        await rm(root, { recursive: true, maxRetries: 3 });
    });
    return root;
}

async function until(read, predicate) {
    for (let attempt = 0; attempt < 150; attempt++) {
        const result = await read();
        if (predicate(result)) return result;
        await delay(20);
    }
    assert.fail('isolated Agent did not reach the expected state');
}

function success(result) {
    assert.ok(result.ok, result.error?.code);
    return result.data;
}

const lease = data => ({ controlLeaseId: data.controlLeaseId, controlEpoch: data.controlEpoch });
const { MemoryStore } = await load('agent-server/storage/memory');
const { reconcileRunCleanup } = await load('agent-server/cleanup-reconciliation');

async function fixture(options = {}) {
    const store = new MemoryStore();
    const runtime = createAgentRuntime({ store, cleanupGraceMs: 250, ...options });
    const owner = { principalId: randomUUID(), clientId: randomUUID() };
    const rpc = (method, params = {}) => runtime.dispatch(method, params, owner);
    const server = lease(success(await rpc('server.claimControl', { scope: 'server', clientCommandId: randomUUID() })));
    const clientCommandId = success(await rpc('conversations.prepareTemporaryCreate')).clientCommandId;
    const conversation = success(await rpc('conversations.create', { retention: { mode: 'temporary' }, clientCommandId }));
    const cid = conversation.conversationId;
    const control = { conversationId: cid, ...lease(conversation) };
    const start = async () => success(await rpc('runs.start', { ...control, input: { text: 'isolated' }, clientCommandId: randomUUID(),
        budget: { wallMs: 60000, maxModelCalls: 2, maxOutputTokens: 128, costMode: 'estimated' } }));
    const shutdown = mode => rpc('server.shutdown', { ...server, mode, graceMs: 1000, clientCommandId: randomUUID() });
    return { runtime, rpc, store, cid, control, start, shutdown };
}

test('failed cancel receipt does not cancel a live task; a committed cancel cannot become a drain', async context => {
    const { promise, resolve } = Promise.withResolvers();
    const { runtime, store, rpc, control, start, shutdown } = await fixture({ executor: { async execute({ signal }) {
        resolve(signal);
        if (!signal.aborted) await once(signal, 'abort');
        return { status: 'cancelled', cleanupState: 'released' };
    } } });
    try {
        const running = await start();
        const signal = await promise;
        const commit = store.commitTransition;
        let held = false;
        context.mock.method(store, 'commitTransition', function (entry) {
            if (!held && entry.receipt?.result?.data?.shutdown) {
                held = true;
                throw new Error('fixture unavailable');
            }
            return commit.call(this, entry);
        });
        assert.equal((await shutdown('cancel')).ok, false);
        assert.ok(held);
        assert.equal(signal.aborted, false);
        assert.equal(success(await rpc('server.info')).accepting, true);
        const [accepted, overlapping] = await Promise.all([shutdown('cancel'), shutdown('drain')]);
        assert.equal(success(accepted).mode, 'cancel');
        assert.equal(overlapping.error?.details?.reason, 'shutdown_in_progress');
        const base = { ...control, runId: running.runId, expectedRunEpoch: running.runEpoch };
        assert.equal((await rpc('runs.resume', { ...base, expectedHistoryEpoch: 1, clientCommandId: randomUUID() })).error?.code, 'INVALID_STATE');
        assert.equal((await rpc('interactions.respond', { ...base, clientCommandId: randomUUID(), interactionId: randomUUID(),
            expectedRevision: 1, actionHash: 'test', scopeHash: 'test', policyRevision: 1, decision: 'deny' })).error?.code, 'INVALID_STATE');
        await runtime.close();
        assert.equal(signal.aborted, true);
        assert.equal(signal.reason, 'SERVER_SHUTDOWN');
    } finally { await runtime.close(); }
});

test('an idle server retains released temporary waits until acknowledgement', async () => {
    const started = Promise.withResolvers();
    const { runtime, store, rpc, control, cid, start, shutdown } = await fixture({
        executor: { async execute({ signal }) {
            started.resolve();
            if (!signal.aborted) await once(signal, 'abort');
            return { status: 'outcome_unknown', cleanupState: 'released', effectState: 'unknown' };
        } },
        reconcileRunCleanup: async () => 'resources_released',
    });
    try {
        const running = await start();
        await started.promise;
        const cancel = (expectedRunEpoch, acknowledgeUnknown) => rpc('runs.cancel', { ...control, runId: running.runId,
            expectedRunEpoch, clientCommandId: randomUUID(), ...(acknowledgeUnknown ? { acknowledgeUnknown: true } : {}) });
        success(await cancel(running.runEpoch, false));
        const run = await until(async () => success(await rpc('runs.get', { conversationId: cid, runId: running.runId })),
            value => value.state === 'cancelled' && value.cleanupState === 'released');
        assert.equal(run.effectState, 'unknown');
        await new Promise(resolve => setImmediate(resolve));
        const retained = await runtime.hasActiveWork();
        assert.equal((await shutdown('drain')).error?.code, 'CLEANUP_UNCONFIRMED');
        assert.equal(success(await rpc('server.info')).accepting, true);
        assert.equal(success(await cancel(run.runEpoch, true)).accountingUnchanged, true);
        assert.equal(retained, true, 'idle timeout must preserve the unresolved temporary task');
        assert.equal(await runtime.hasActiveWork(), false);
        assert.equal(success(await shutdown('drain')).shutdown, true);
    } finally {
        try { await runtime.close(); }
        catch (error) { if (error.code !== 'CLEANUP_UNCONFIRMED') throw error; }
        finally { await store.close(); }
    }
});

test('a second shutdown cannot override a drain while the executor is finishing', async () => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { runtime, start, shutdown } = await fixture({ executor: { async execute({ signal }) {
        started.resolve(signal);
        await release.promise;
        return { status: 'succeeded', result: 'complete', cleanupState: 'not_needed' };
    } } });
    try {
        await start();
        const signal = await started.promise;
        assert.equal(success(await shutdown('drain')).mode, 'drain');
        assert.equal(runtime.consumeShutdownRequest(), true);
        const closing = runtime.close();
        assert.equal((await shutdown('cancel')).error?.details?.reason, 'shutdown_in_progress');
        assert.equal(signal.aborted, false);
        release.resolve();
        await closing;
        assert.equal(runtime.consumeShutdownRequest(), false);
    } finally { release.resolve(); await runtime.close(); }
});

test('failed maintenance preparation can be retried without consuming an old acknowledgement', async () => {
    let attempts = 0;
    const { runtime, shutdown } = await fixture({ prepareClose: async () => {
        if (++attempts === 1) throw new AgentFault('CLEANUP_UNCONFIRMED', 'fixture maintenance pending');
    } });
    try {
        success(await shutdown('drain'));
        assert.ok(runtime.consumeShutdownRequest());
        await assert.rejects(runtime.close(), /fixture maintenance pending/);
        assert.equal(runtime.isClosed(), false);
        success(await shutdown('drain'));
        await runtime.close();
        assert.equal(attempts, 2);
    } finally { await runtime.close(); }
});

test('irrecoverable close failures still release the store', async () => {
    const { runtime } = await fixture({ prepareClose: async () => { throw new Error('fixture irrecoverable'); } });
    await assert.rejects(runtime.close(), /fixture irrecoverable/);
    assert.equal(runtime.isClosed(), true);
});

test('a failed store close after runtime shutdown still removes listeners and the endpoint', async context => {
    const root = await isolated(context);
    const dataDir = join(root, 'core');
    const before = ['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name));
    const close = AgentStore.prototype.close;
    context.mock.method(AgentStore.prototype, 'close', async function () {
        await close.call(this);
        throw new Error('fixture post-close failure');
    });
    const server = await startAgentServer({ dataDir, sharedServices: [], configurationSourceRoots: [] });
    const closing = server.close();
    await assert.rejects(closing, /fixture post-close failure/);
    assert.equal(server.close(), closing);
    assert.equal(await readServerDescriptor(dataDir), null);
    assert.deepEqual(['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name)), before);
});

for (const [reason, cleanupState] of [['SERVER_SHUTDOWN', 'unconfirmed'], ['SERVER_CLOSED', 'released'],
    ['CONVERSATION_CLOSED', 'unconfirmed'], ['caller-specified stop', 'released']]) {
    test('a stopped temporary task keeps its unknown result until explicit release: ' + reason, async () => {
        let originalEpoch;
        let allowRelease = false;
        const { runtime, store, rpc, start, control, cid, shutdown } = await fixture({
            executor: { async execute() { return { status: 'succeeded', result: 'sample', cleanupState: 'not_needed' }; } },
            reconcileRunCleanup: input => reconcileRunCleanup(input, {
                readBudget: async runId => ({ budget: { rootBudgetId: runId, amountUnknown: true },
                    reservations: [{ attemptId: 'attempt', rootBudgetId: runId, callHeld: false, dispatched: true, state: 'unknown' }] }),
                readAttempt: async () => ({ state: 'unknown', attempt: { rootBudgetId: input.snapshot.runId, snapshot: {
                    conversationId: allowRelease ? cid : 'different', runId: input.snapshot.runId, runEpoch: originalEpoch } },
                    failure: { acceptance: 'accepted' } }),
                releaseTools: async () => 'released', releaseContext: async () => true,
            }),
        });
        try {
            const { runId } = await start();
            const query = { conversationId: cid, runId };
            await until(async () => success(await rpc('runs.get', query)), run => run.state === 'succeeded');
            const record = await store.getRecord({ conversationId: cid, kind: 'run', id: runId });
            const conversation = await store.getRecord({ conversationId: cid, kind: 'conversation', id: cid });
            originalEpoch = record.value.runEpoch;
            const epoch = originalEpoch + 1;
            await store.commitTransition({ expected: [record, conversation].map(({ key, revision }) => ({ key, revision })),
                records: [{ ...conversation, revision: conversation.revision + 1, value: { ...conversation.value, runEpoch: epoch,
                    activeRunId: cleanupState === 'released' ? null : runId } },
                { ...record, revision: record.revision + 1, value: { ...record.value, state: 'cancelled', runEpoch: epoch, stopTarget: 'cancelled',
                    stopReason: reason, cleanupState, internalOwnCleanupState: cleanupState, resultStatus: 'unknown', effectState: 'unknown' } }] });
            assert.equal((await shutdown('drain')).error?.details?.blockingTemporaryCount, 1);
            success(await rpc('conversations.close', { ...control, clientCommandId: randomUUID() }));
            assert.equal(success(await rpc('conversations.get', { conversationId: cid })).state, 'closing');
            const end = () => rpc('runs.cancel', { ...control, runId, clientCommandId: randomUUID(), acknowledgeUnknown: true, expectedRunEpoch: epoch });
            assert.equal((await end()).error?.code, 'CLEANUP_UNCONFIRMED');
            assert.equal(success(await rpc('runs.get', query)).stopReason, reason);
            allowRelease = true;
            const ended = success(await end());
            assert.equal(ended.accountingUnchanged, true);
            assert.equal(ended.resultStatus, 'unknown');
            assert.equal((await rpc('conversations.get', { conversationId: cid })).error?.code, 'TEMPORARY_GONE');
            assert.equal(success(await shutdown('drain')).shutdown, true);
        } finally {
            try { await runtime.close(); }
            catch (error) { await store.close(); if (error.code !== 'CLEANUP_UNCONFIRMED') throw error; }
        }
    });
}
