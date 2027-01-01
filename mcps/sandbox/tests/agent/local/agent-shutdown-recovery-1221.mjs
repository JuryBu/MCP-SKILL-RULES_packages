import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
const { AgentStore, openAgentStore } = await load('agent-server/storage/index');
const { startAgentServer } = await load('agent-server/main');
const { readServerDescriptor } = await load('agent-server/discovery');
const { AgentClient } = await load('agent-client/client');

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
for (const mode of ['drain', 'cancel']) {
    test('shutdown ' + mode + ' protects unknown temporary work without blocking archived work', async context => {
        const root = await isolated(context);
        const store = await openAgentStore({ dataDir: join(root, 'store') });
        let calls = 0;
        const runtime = createAgentRuntime({ store, cleanupGraceMs: 100,
            reconcileRunCleanup: async input => input.preserveUnknownOutcome ? 'resources_released' : 'unconfirmed',
            executor: { async execute() {
                calls++;
                return { status: 'outcome_unknown', stopReason: 'E_COMMIT_UNKNOWN', effectState: 'unknown', cleanupState: 'not_needed',
                    failure: { error: { code: 'E_COMMIT_UNKNOWN', message: 'fixture', retryable: false, mayHaveStarted: true },
                        acceptance: 'accepted', cleanupEvidence: 'no_resources_created', actionId: randomUUID(), attemptId: randomUUID() } };
            } } });
        const owner = { principalId: randomUUID(), clientId: randomUUID() };
        const rpc = (method, params = {}) => runtime.dispatch(method, params, owner);
        const create = async retention => {
            const id = retention === 'temporary' ? success(await rpc('conversations.prepareTemporaryCreate')).clientCommandId : randomUUID();
            const result = success(await rpc('conversations.create', { clientCommandId: id, retention: { mode: retention } }));
            return { conversationId: result.conversationId, ...lease(result) };
        };
        const start = async retention => {
            const control = await create(retention);
            const run = success(await rpc('runs.start', { ...control, clientCommandId: randomUUID(), input: { text: 'isolated' },
                budget: { wallMs: 60_000, maxModelCalls: 2, maxOutputTokens: 64, costMode: 'estimated' } }));
            const query = { conversationId: control.conversationId, runId: run.runId };
            const current = await until(async () => success(await rpc('runs.get', query)), value => value.state === 'outcome_unknown');
            return { control, query, epoch: current.runEpoch };
        };
        const end = async run => success(await rpc('runs.cancel', { ...run.control, ...run.query, clientCommandId: randomUUID(),
            expectedRunEpoch: run.epoch, acknowledgeUnknown: true }));
        try {
            const server = lease(success(await rpc('server.claimControl', { scope: 'server', clientCommandId: randomUUID() })));
            const archived = await start('archive');
            const first = await start('temporary');
            const second = await start('temporary');
            success(await rpc('conversations.close', { ...first.control, clientCommandId: randomUUID() }));
            const request = { ...server, mode, clientCommandId: randomUUID() };
            const blocked = await rpc('server.shutdown', request);
            assert.equal(blocked.error?.code, 'CLEANUP_UNCONFIRMED');
            assert.equal(blocked.error.mayHaveStarted, false);
            assert.equal(blocked.error.details.blockingTemporaryCount, 2);
            assert.equal(success(await rpc('server.info')).accepting, true);
            assert.equal(success(await rpc('runs.get', first.query)).state, 'outcome_unknown');
            assert.equal(success(await rpc('conversations.get', { conversationId: second.control.conversationId })).state, 'open');
            await create('archive');
            assert.equal((await end(first)).accountingUnchanged, true);
            assert.equal((await rpc('conversations.get', { conversationId: first.control.conversationId })).error.code, 'TEMPORARY_GONE');
            assert.equal((await rpc('server.shutdown', { ...request, clientCommandId: randomUUID() })).error.details.blockingTemporaryCount, 1);
            assert.equal((await end(second)).resultStatus, 'unknown');
            assert.deepEqual(await rpc('server.shutdown', request), blocked);
            assert.equal(success(await rpc('server.info')).accepting, true);
            assert.equal(success(await rpc('runs.get', archived.query)).state, 'outcome_unknown');
            assert.equal(success(await rpc('server.shutdown', { ...request, clientCommandId: randomUUID() })).shutdown, true);
            assert.equal(success(await rpc('server.info')).accepting, false);
            assert.equal(calls, 3);
        } finally {
            try { await runtime.close(); }
            catch (error) { await store.close(); if (error.code !== 'CLEANUP_UNCONFIRMED') throw error; }
        }
    });
}

test('two IPC shutdown requests can finish after a late temporary cleanup failure', { timeout: 16_000 }, async context => {
    const root = await isolated(context);
    const dataDir = join(root, 'core');
    const interruptListeners = process.listenerCount('SIGINT');
    const terminateListeners = process.listenerCount('SIGTERM');
    const startingExitCode = process.exitCode;
    const commit = AgentStore.prototype.commitTransition;
    let capturedStore;
    let hold = true;
    let releases = 0;
    let failures = 0;
    let signal;
    const atCleanup = new Promise(resolve => { signal = resolve; });
    let proceed;
    const gate = new Promise(resolve => { proceed = resolve; });
    context.mock.method(AgentStore.prototype, 'commitTransition', async function (transition) {
        if (transition.purgeConversationId) {
            capturedStore = this;
            if (hold) {
                failures++;
                signal();
                await gate;
                throw new Error('temporary storage is not ready');
            }
            releases++;
        }
        return commit.call(this, transition);
    });
    const server = await startAgentServer({ dataDir, sharedServices: [], configurationSourceRoots: [] });
    const client = new AgentClient({ dataDir, descriptor: server.descriptor });
    const rpc = async (method, params = {}) => success(await client.request(method, params));
    const issue = () => rpc('server.shutdown', { mode: 'drain', graceMs: 100, clientCommandId: randomUUID() });
    try {
        const { conversationId } = await rpc('conversations.create', { retention: { mode: 'temporary' } });
        assert.equal((await issue()).shutdown, true);
        await atCleanup;
        const first = server.close();
        assert.equal(server.close(), first);
        proceed();
        await assert.rejects(first, { code: 'CLEANUP_UNCONFIRMED' });
        const saved = await rpc('conversations.get', { conversationId });
        assert.equal(saved.state, 'closing');
        assert.equal(saved.cleanupState, 'unconfirmed');
        assert.equal((await rpc('server.info')).accepting, false);
        assert.equal((await readServerDescriptor(dataDir)).serverInstanceId, server.descriptor.serverInstanceId);
        assert.ok(failures >= 1);
        hold = false;
        assert.equal((await issue()).shutdown, true);
        await client.close();
        await until(() => readServerDescriptor(dataDir), value => value === null);
        await server.close();
        assert.equal(releases, 1);
        assert.equal(process.listenerCount('SIGINT'), interruptListeners);
        assert.equal(process.listenerCount('SIGTERM'), terminateListeners);
        assert.equal(process.exitCode, startingExitCode);
    } finally {
        hold = false;
        proceed();
        await client.close();
        try { await server.close(); }
        catch (error) {
            await capturedStore?.close();
            throw error;
        }
    }
});

test('reading the receipt for an earlier shutdown does not close a restarted server', { timeout: 20_000 }, async context => {
    const root = await isolated(context);
    const dataDir = join(root, 'restart');
    const clientId = randomUUID();
    const command = { mode: 'drain', graceMs: 100, clientCommandId: randomUUID() };
    const start = async () => {
        const server = await startAgentServer({ dataDir, sharedServices: [], configurationSourceRoots: [] });
        const client = new AgentClient({ dataDir, clientId, descriptor: server.descriptor });
        return { client, server };
    };
    const first = await start();
    let receipt;
    try {
        receipt = await first.client.request('server.shutdown', command);
        assert.equal(success(receipt).shutdown, true);
        await first.client.close();
        await until(() => readServerDescriptor(dataDir), value => value === null);
    } finally {
        await first.client.close();
        await first.server.close();
    }
    const second = await start();
    try {
        assert.notEqual(second.server.descriptor.serverInstanceId, first.server.descriptor.serverInstanceId);
        const replay = await second.client.request('server.shutdown', command);
        assert.equal(success(replay).shutdown, true);
        assert.ok(receipt.receiptId);
        assert.equal(replay.receiptId, receipt.receiptId);
        await delay(150);
        assert.equal((await readServerDescriptor(dataDir))?.serverInstanceId, second.server.descriptor.serverInstanceId);
        assert.equal(success(await second.client.request('server.info', {})).accepting, true);
    } finally {
        await second.client.close();
        await second.server.close();
    }
});

test('a failed drain receipt does not disable new work or arm the shutdown hook', async context => {
    const root = await isolated(context);
    const store = await openAgentStore({ dataDir: join(root, 'store') });
    const runtime = createAgentRuntime({ store });
    const owner = { principalId: randomUUID(), clientId: randomUUID() };
    const rpc = (method, params = {}) => runtime.dispatch(method, params, owner);
    try {
        const control = lease(success(await rpc('server.claimControl', { scope: 'server', clientCommandId: randomUUID() })));
        const commit = store.commitTransition;
        let held = false;
        context.mock.method(store, 'commitTransition', async function (transition) {
            if (!held && transition.receipt?.result?.data?.shutdown) {
                held = true;
                throw new Error('fixture receipt unavailable');
            }
            return commit.call(this, transition);
        });
        const command = { ...control, mode: 'drain', clientCommandId: randomUUID() };
        assert.equal((await rpc('server.shutdown', command)).ok, false);
        assert.equal(held, true);
        assert.equal(success(await rpc('server.info')).accepting, true);
        assert.equal(runtime.consumeShutdownRequest(), false);
        assert.equal(success(await rpc('server.shutdown', { ...command, clientCommandId: randomUUID() })).shutdown, true);
        assert.equal(runtime.consumeShutdownRequest(), true);
        assert.equal(runtime.consumeShutdownRequest(), false);
    } finally { await runtime.close(); }
});
