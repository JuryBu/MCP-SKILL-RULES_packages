import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { AgentFault, canonicalJson } from '../../../src/agent-server/protocol.ts';
import { createAgentRuntime } from '../../../src/agent-server/runtime.ts';
import { openAgentStore } from '../../../src/agent-server/storage/index.ts';
import { MemoryStore } from '../../../src/agent-server/storage/memory.ts';
import { acquireStorageLock } from '../../../src/agent-server/storage/recovery.ts';

const client = { principalId: 'fixture-principal', clientId: 'fixture-client', callerHost: 'standalone-cli' };
const args = { fixture: true };
const hash = createHash('sha256').update(canonicalJson({ name: 'fixture_tool', args })).digest('hex');
const time = Date.now();
const timestamp = value => new Date(value).toISOString();
const key = (conversationId, kind, id) => ({ conversationId, kind, id });

class FixtureStore extends MemoryStore {
    runPages = 0;
    pagesAtRecovery = [];

    async listRecords(query) {
        if (query.kind === 'run' && query.conversationId === undefined) this.runPages++;
        return super.listRecords(query);
    }

    async commitTransition(transition) {
        if (transition.events?.some(event => event.type === 'run.recovered')) this.pagesAtRecovery.push(this.runPages);
        return super.commitTransition(transition);
    }
}

function fixtureRun(conversationId, runId, state, interactionIds = []) {
    return { conversationId, runId, rootRunId: runId, parentRunId: null, kind: 'task',
        state, runEpoch: 1, phase: null, effectState: 'none', resultStatus: null, cleanupState: 'not_needed',
        pendingInteractionIds: interactionIds, continuationInteractionId: interactionIds[0] ?? null,
        nextCheckpointAt: null, deadlineAt: timestamp(time + 60_000), queueRevision: 1, inputOrder: 1,
        activeInputId: null, activeRoundId: null, activeStepId: null, budget: {}, stopTarget: null, failure: null };
}

async function seed(store, name, { state = 'paused', expires = Date.now() + 60_000, interaction = true } = {}) {
    const conversationId = `fixture-${name}`;
    const runId = `run-${name}`;
    const interactionId = `approval-${name}`;
    const run = fixtureRun(conversationId, runId, state, interaction ? [interactionId] : []);
    const conversation = { conversationId, principalId: client.principalId, state: 'open',
        retention: { mode: 'archive', activeRuns: 1 }, activeRunId: runId, runEpoch: 1, options: {},
        historyEpoch: 1, viewRevision: 0, eventGeneration: randomUUID(), eventSeq: '0' };
    const actionId = `action-${name}`;
    const attemptId = `attempt-${name}`;
    const callId = `call-${name}`;
    const pendingToolId = `pending-${name}`;
    const item = { conversationId, runId, runEpoch: 1, sourceRunEpoch: 1, interactionId, approvalId: interactionId,
        pendingToolId, actionId, attemptId, callId, toolName: 'fixture_tool', argsHash: hash, state: 'pending',
        principalId: client.principalId, targetClientId: client.clientId, expiresAt: timestamp(expires),
        continuationContentId: `continuation-${name}`, modelContentId: `model-${name}` };
    const contents = interaction ? [
        { conversationId, contentId: item.continuationContentId, kind: 'tool_approval_continuation', value: { protocol: 'openai', state: {},
            toolContext: { principalId: client.principalId, conversationId, runId, rootRunId: runId, runEpoch: 1, actionId } } },
        { conversationId, contentId: item.modelContentId, kind: 'fixture_model_response', value: {
            response: { attemptId, complete: true, canExecuteTools: true, toolCalls: [{ callId, name: item.toolName, arguments: args }] } } },
    ] : [];
    const runKey = key(conversationId, 'run', runId);
    const interactionKey = key(conversationId, 'interaction', interactionId);
    const records = [{ key: key(conversationId, 'conversation', conversationId), revision: 1, value: conversation },
        { key: runKey, revision: 1, value: run }];
    if (interaction) records.push({ key: interactionKey, revision: 1, value: item });
    await store.commitTransition({ expected: records.map(record => ({ key: record.key, revision: null })), records, contents });
    return { conversationId, runId, runKey, interactionId, interactionKey, pendingToolId };
}

async function request(runtime, method, params = {}) {
    const result = await runtime.dispatch(method, params, client);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
}

async function until(read, expected, duration = 1700) {
    const deadline = Date.now() + duration;
    let actual;
    do {
        actual = await read();
        if (actual === expected) return actual;
        await delay(20);
    } while (Date.now() < deadline);
    assert.equal(actual, expected);
}

function cancelledPending(reason) {
    return { ready: true, pending: { state: reason } };
}

test('15: cancellation cannot claim release after persisted approval cleanup failed', async context => {
    const store = new FixtureStore();
    const fixture = await seed(store, 'cancel');
    let calls = 0;
    const runtime = createAgentRuntime({ store, pendingTools: { async cancel(pendingToolId) {
        calls++;
        assert.equal(pendingToolId, fixture.pendingToolId);
        throw new AgentFault('WORKSPACE_CAS_CONFLICT', 'fixture cleanup failure');
    } } });
    context.after(() => runtime.close());
    const control = await request(runtime, 'server.claimControl', { scope: 'conversation', conversationId: fixture.conversationId, clientCommandId: randomUUID() });
    await request(runtime, 'runs.cancel', { conversationId: fixture.conversationId, runId: fixture.runId, expectedRunEpoch: 1,
        controlLeaseId: control.controlLeaseId, controlEpoch: control.controlEpoch, clientCommandId: randomUUID() });
    await until(async () => (await store.getRecord(fixture.runKey)).value.state, 'cancelled', 500);
    const run = (await store.getRecord(fixture.runKey)).value;
    assert.equal(calls, 1);
    assert.equal(run.cleanupState, 'unconfirmed');
    assert.deepEqual(run.pendingToolCleanupIds, [fixture.interactionId]);
});

test('15: a partially closed approval is rechecked from its original ID after restart', async context => {
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-agent-recovery-1214-'));
    const dataDir = join(directory, 'store');
    let store;
    let first;
    let reopened;
    context.after(async () => {
        try { await reopened?.close(); await first?.close(); }
        finally {
            await store?.close();
            assert.equal(directory.startsWith(join(tmpdir(), 'sandbox-agent-recovery-1214-')), true);
            rmSync(directory, { recursive: true });
        }
    });
    store = await openAgentStore({ dataDir });
    const fixture = await seed(store, 'restart-cleanup');
    assert.equal((await store.persistent.diagnostics()).schemaVersion, 11);
    let toolStopReason;
    let checkedApproval;
    const coordinator = { async cancel(pendingToolId, reason) {
        assert.equal(pendingToolId, fixture.pendingToolId);
        toolStopReason ??= reason;
        return cancelledPending(toolStopReason);
    } };
    first = createAgentRuntime({ store, pendingTools: coordinator, approvalLedger: {
        async respond() { assert.fail('recovery must not respond to an approval'); },
        async closePending() { throw new AgentFault('WORKSPACE_CAS_CONFLICT', 'fixture approval close failed after the tool stopped'); },
    } });
    const control = await request(first, 'server.claimControl', { scope: 'conversation', conversationId: fixture.conversationId, clientCommandId: randomUUID() });
    await request(first, 'runs.cancel', { conversationId: fixture.conversationId, runId: fixture.runId, expectedRunEpoch: 1,
        controlLeaseId: control.controlLeaseId, controlEpoch: control.controlEpoch, clientCommandId: randomUUID() });
    await until(async () => (await store.getRecord(fixture.runKey)).value.state, 'cancelled', 500);
    assert.equal((await store.getRecord(fixture.runKey)).value.cleanupState, 'unconfirmed');
    await first.close();
    store = await openAgentStore({ dataDir });
    assert.equal((await store.persistent.diagnostics()).schemaVersion, 11);
    reopened = createAgentRuntime({ store });
    await reopened.setApprovalLedger({
        async respond() { assert.fail('recovery must not respond to an approval'); },
        async closePending(approvalId, pendingToolId, scope, reason) {
            checkedApproval = { approvalId, pendingToolId, scope, reason };
        },
    }, coordinator);
    assert.deepEqual(checkedApproval, { approvalId: fixture.interactionId, pendingToolId: fixture.pendingToolId, reason: 'cancelled',
        scope: { principalId: client.principalId, conversationId: fixture.conversationId, runId: fixture.runId } });
    const run = (await store.getRecord(fixture.runKey)).value;
    assert.equal(run.cleanupState, 'released');
    assert.equal(run.pendingToolCleanupIds, undefined);
});

test('16: one transiently broken expiry does not block other items or extinguish the timer', async context => {
    const store = new FixtureStore();
    const expires = Date.now() + 100;
    const broken = await seed(store, 'a-broken', { expires });
    const healthy = await seed(store, 'b-healthy', { expires });
    const later = await seed(store, 'c-later', { expires: expires + 110 });
    let badAttempts = 0;
    const runtime = createAgentRuntime({ store, pendingTools: { async cancel(pendingToolId, reason) {
        assert.equal(reason, 'timed_out');
        if (pendingToolId === broken.pendingToolId && ++badAttempts === 1) throw new Error('transient fixture failure');
        return cancelledPending(reason);
    } } });
    context.after(() => runtime.close());
    await request(runtime, 'server.info');
    const state = fixture => async () => (await store.getRecord(fixture.interactionKey)).value.state;
    await until(state(healthy), 'expired', 600);
    await until(state(later), 'expired', 600);
    await until(state(broken), 'expired');
    assert.equal(badAttempts, 2);
});

test('17: first cold expiry closes the original pending action after coordinator injection', async context => {
    const store = new FixtureStore();
    const fixture = await seed(store, 'cold', { expires: Date.now() - 1000 });
    const closed = [];
    const runtime = createAgentRuntime({ store });
    context.after(() => runtime.close());
    await delay(35);
    await runtime.setApprovalLedger(undefined, { async cancel(pendingToolId, reason, toolContext) {
        closed.push({ pendingToolId, reason, runId: toolContext.runId });
        return cancelledPending(reason);
    } });
    assert.deepEqual(closed, [{ pendingToolId: fixture.pendingToolId, reason: 'timed_out', runId: fixture.runId }]);
    assert.equal((await store.getRecord(fixture.interactionKey)).value.state, 'expired');
});

test('17: a read before injection does not falsely mark the original pending tool expired', async context => {
    const store = new FixtureStore();
    const fixture = await seed(store, 'early-read', { expires: Date.now() - 1000 });
    const runtime = createAgentRuntime({ store });
    context.after(() => runtime.close());
    await request(runtime, 'server.info');
    assert.equal((await store.getRecord(fixture.interactionKey)).value.state, 'pending');
    let stopped = 0;
    await runtime.setApprovalLedger(undefined, { async cancel(pendingToolId, reason) {
        assert.equal(pendingToolId, fixture.pendingToolId);
        stopped++;
        return cancelledPending(reason);
    } });
    assert.equal(stopped, 1);
    assert.equal((await store.getRecord(fixture.interactionKey)).value.state, 'expired');
});

test('18: recovery commits an unfinished first page before reading completed run history', async context => {
    const store = new FixtureStore();
    const first = await seed(store, 'a-unfinished', { state: 'queued', interaction: false });
    const historyCount = 407;
    const historicalRuns = Array.from({ length: historyCount }, (unused, index) => {
        const conversationId = `fixture-z-history-${String(index).padStart(4, '0')}`;
        const runId = `history-${index}`;
        return { key: key(conversationId, 'run', runId), revision: 1, value: fixtureRun(conversationId, runId, 'succeeded') };
    });
    await store.commitTransition({ expected: historicalRuns.map(record => ({ key: record.key, revision: null })), records: historicalRuns });
    const runtime = createAgentRuntime({ store });
    context.after(() => runtime.close());
    await request(runtime, 'server.info');
    assert.ok(store.runPages > 1);
    assert.deepEqual(store.pagesAtRecovery, [1]);
    assert.equal((await store.getRecord(first.runKey)).value.state, 'paused');
});

test('19: same PID with a different creation identity is stale but a live owner remains untouched', {
    skip: !['win32', 'linux'].includes(process.platform),
}, context => {
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-agent-recovery-1214-'));
    context.after(() => {
        assert.equal(directory.startsWith(join(tmpdir(), 'sandbox-agent-recovery-1214-')), true);
        rmSync(directory, { recursive: true });
    });
    const lockPath = join(directory, 'storage.lock');
    const activeRelease = acquireStorageLock(directory, 'fixture-active');
    const activeBytes = readFileSync(lockPath, 'utf8');
    try {
        assert.throws(() => acquireStorageLock(directory, 'fixture-second'), { code: 'STORAGE_BUSY' });
        assert.equal(readFileSync(lockPath, 'utf8'), activeBytes);
    } finally { activeRelease(); }
    const active = JSON.parse(activeBytes);
    const reusedIdentity = process.platform === 'win32' ? 'win32:1' : 'linux:00000000-0000-0000-0000-000000000000:1';
    const stale = { ...active, token: 'fixture-stale', processIdentity: reusedIdentity };
    writeFileSync(lockPath, JSON.stringify(stale));
    const release = acquireStorageLock(directory, 'fixture-recovered');
    try {
        assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, 'fixture-recovered');
        const entries = readdirSync(join(directory, 'quarantine')).filter(name => name.startsWith('stale-lock-') && name.endsWith('.json'));
        assert.equal(entries.length, 1);
        assert.deepEqual(JSON.parse(readFileSync(join(directory, 'quarantine', entries[0]), 'utf8')), stale);
        assert.match(active.processIdentity, /^(win32|linux):/u);
    } finally { release(); }
});

for (const blocker of ['tool', 'child']) {
    test('15: late executor release cannot settle outstanding ' + blocker + ' cleanup', async context => {
        const store = new FixtureStore();
        let release;
        let executing = false;
        const gate = new Promise(resolve => { release = resolve; });
        const runtime = createAgentRuntime({ store, cleanupGraceMs: 5, reconcileRunCleanup: async () => 'no_resources_created',
            executor: { async execute() {
                executing = true;
                await gate;
                return { status: 'succeeded', result: 'late', cleanupState: 'released' };
            } } });
        context.after(async () => { release(); await runtime.close(); });
        const command = await request(runtime, 'conversations.prepareTemporaryCreate');
        const created = await request(runtime, 'conversations.create', { clientCommandId: command.clientCommandId, retention: { mode: 'temporary' } });
        const control = { conversationId: created.conversationId, controlLeaseId: created.controlLeaseId, controlEpoch: created.controlEpoch };
        const run = await request(runtime, 'runs.start', { ...control, clientCommandId: randomUUID(), input: { text: 'late cleanup' },
            budget: { wallMs: 60000, maxModelCalls: 4, costMode: 'estimated', maxOutputTokens: 100 } });
        await until(() => executing, true);
        const runKey = key(control.conversationId, 'run', run.runId);
        const record = () => store.getRecord(runKey);
        await request(runtime, 'runs.cancel', { ...control, runId: run.runId, expectedRunEpoch: run.runEpoch, clientCommandId: randomUUID() });
        await until(async () => (await record()).value.state, 'cancelled');
        const cancelled = await record();
        if (blocker === 'tool') {
            await store.commitTransition({ expected: [{ key: runKey, revision: cancelled.revision }],
                records: [{ ...cancelled, revision: cancelled.revision + 1,
                    value: { ...cancelled.value, pendingToolCleanupIds: ['still-pending'] } }] });
        } else {
            runtime.internalChildren.released = async () => false;
        }
        const before = await record();
        release();
        await until(async () => (await record()).revision > before.revision, true);
        const final = (await record()).value;
        assert.equal(final.cleanupState, 'unconfirmed');
        assert.equal(final.internalOwnCleanupState, 'released');
        assert.equal(final.state, 'cancelled');
        if (blocker === 'tool') assert.deepEqual(final.pendingToolCleanupIds, ['still-pending']);
        await assert.rejects(runtime.close(), { code: 'CLEANUP_UNCONFIRMED' });
        runtime.internalChildren.released = async () => true;
        const held = await record();
        await store.commitTransition({ expected: [{ key: runKey, revision: held.revision }],
            records: [{ ...held, revision: held.revision + 1,
                value: { ...held.value, pendingToolCleanupIds: [] } }] });
    });
}

test('19: a new empty lock belongs to a starting writer, not a broken database', context => {
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-agent-recovery-1214-'));
    context.after(() => {
        assert.equal(directory.startsWith(join(tmpdir(), 'sandbox-agent-recovery-1214-')), true);
        rmSync(directory, { recursive: true });
    });
    const lockPath = join(directory, 'storage.lock');
    writeFileSync(lockPath, '');
    assert.throws(() => acquireStorageLock(directory, 'contender'), error => error.code === 'STORAGE_BUSY' && error.retryable);
    assert.equal(readFileSync(lockPath, 'utf8'), '');
});

test('19: a legacy live PID lock without creation identity is preserved verbatim', context => {
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-agent-recovery-1214-'));
    context.after(() => {
        assert.equal(directory.startsWith(join(tmpdir(), 'sandbox-agent-recovery-1214-')), true);
        rmSync(directory, { recursive: true });
    });
    const lockPath = join(directory, 'storage.lock');
    const legacy = JSON.stringify({ schemaVersion: 1, pid: process.pid, token: 'legacy-live', createdAt: timestamp(time) });
    writeFileSync(lockPath, legacy);
    assert.throws(() => acquireStorageLock(directory, 'fixture-contender'), { code: 'STORAGE_BUSY' });
    assert.equal(readFileSync(lockPath, 'utf8'), legacy);
});

test('19: competing recoveries cannot replace the new live owner', {
    skip: !['win32', 'linux'].includes(process.platform), timeout: 10_000,
}, async context => {
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-agent-recovery-1214-'));
    const workers = [];
    context.after(async () => {
        await Promise.all(workers.map(worker => worker.terminate()));
        assert.equal(directory.startsWith(join(tmpdir(), 'sandbox-agent-recovery-1214-')), true);
        rmSync(directory, { recursive: true });
    });
    const lockPath = join(directory, 'storage.lock');
    const processIdentity = process.platform === 'win32' ? 'win32:1' : 'linux:00000000-0000-0000-0000-000000000000:1';
    writeFileSync(lockPath, JSON.stringify({ schemaVersion: 1, pid: process.pid, token: 'stale', processIdentity }));
    const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const source = `
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.register).then(() => import(workerData.module)).then(({ acquireStorageLock }) => {
            parentPort.postMessage({ state: 'ready' });
            Atomics.wait(workerData.barrier, 0, 0);
            try {
                const release = acquireStorageLock(workerData.directory, workerData.token);
                parentPort.postMessage({ state: 'owned', token: workerData.token });
                parentPort.once('message', () => { release(); parentPort.postMessage({ state: 'released' }); });
            } catch (error) {
                parentPort.postMessage({ state: 'blocked', code: error.code });
            }
        }).catch(error => { throw error; });
    `;
    const start = token => {
        const worker = new Worker(source, { eval: true, workerData: { token, directory, barrier,
            register: new URL('./server-aerodesk-1213-register.mjs', import.meta.url).href,
            module: new URL('../../../src/agent-server/storage/recovery.ts', import.meta.url).href } });
        workers.push(worker);
        const messages = [];
        const waiters = [];
        let failure;
        worker.on('message', message => {
            const waiter = waiters.shift();
            if (waiter) waiter.resolve(message);
            else messages.push(message);
        });
        worker.on('error', error => {
            failure = error;
            for (const waiter of waiters.splice(0)) waiter.reject(error);
        });
        const next = () => failure ? Promise.reject(failure) : messages.length
            ? Promise.resolve(messages.shift()) : new Promise((resolve, reject) => waiters.push({ resolve, reject }));
        return { worker, next };
    };
    const runners = [start('contender-first'), start('contender-second')];
    const ready = await Promise.all(runners.map(runner => runner.next()));
    assert.deepEqual(ready.map(message => message.state), ['ready', 'ready']);
    Atomics.store(barrier, 0, 1);
    Atomics.notify(barrier, 0);
    const results = await Promise.all(runners.map(runner => runner.next()));
    const owner = results.findIndex(result => result.state === 'owned');
    assert.notEqual(owner, -1);
    assert.deepEqual(results[1 - owner], { state: 'blocked', code: 'STORAGE_BUSY' });
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, results[owner].token);
    assert.equal(readdirSync(join(directory, 'quarantine')).length, 1);
    runners[owner].worker.postMessage('release');
    assert.deepEqual(await runners[owner].next(), { state: 'released' });
});
