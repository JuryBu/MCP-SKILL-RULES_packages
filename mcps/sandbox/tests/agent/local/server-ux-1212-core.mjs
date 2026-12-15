import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentRuntime } from '../../../src/agent-server/runtime.ts';
import { runCounts } from '../../../src/agent-server/runtime-ux.ts';
import { openAgentStore } from '../../../src/agent-server/storage/index.ts';
import { claimControl, CONTROL_LEASE_MS } from '../../../src/agent-server/controller.ts';
import { requireRunEpoch } from '../../../src/agent-server/state-machine.ts';
import { ensureAgentServer, readServerDescriptor } from '../../../src/agent-server/discovery.ts';
import { startAgentServer } from '../../../src/agent-server/main.ts';
import { AgentClient } from '../../../src/agent-client/client.ts';

const owner = { principalId: 'test-owner', clientId: 'local-control' };
const stranger = { principalId: 'other-principal', clientId: 'other-control' };

async function isolated(work) {
    const top = await realpath(tmpdir());
    const root = await mkdtemp(join(top, 'sandbox-agent-ux-'));
    try {
        return await work(join(root, '独立目录'));
    } finally {
        assert.equal(dirname(await realpath(root)), top);
        await rm(root, { force: true, recursive: true });
    }
}

async function call(runtime, method, params, client = owner) {
    const result = await runtime.dispatch(method, params, client);
    assert.equal(result.ok, true, method + ': ' + JSON.stringify(result.error));
    return result.data;
}

async function create(runtime, mode, client = owner, options = {}) {
    const clientCommandId = mode === 'temporary'
        ? (await call(runtime, 'conversations.prepareTemporaryCreate', {}, client)).clientCommandId : randomUUID();
    return call(runtime, 'conversations.create', { retention: { mode }, clientCommandId, options }, client);
}

function control(data) {
    const { conversationId, controlLeaseId, controlEpoch } = data;
    return { conversationId, controlLeaseId, controlEpoch, clientCommandId: randomUUID() };
}

test('visible conversations are filtered before taking a page in both stores', async () => isolated(async dataDir => {
    const store = await openAgentStore({ dataDir });
    const runtime = createAgentRuntime({ store });
    try {
        const archived = new Set();
        for (let index = 0; index < 52; index++) archived.add((await create(runtime, 'archive')).conversationId);
        await create(runtime, 'archive', stranger);
        await create(runtime, 'temporary', stranger);
        const hidden = await create(runtime, 'temporary');
        await call(runtime, 'conversations.close', control(hidden));
        const first = await create(runtime, 'temporary');
        const second = await create(runtime, 'temporary');
        const page1 = await call(runtime, 'conversations.list', { limit: 1, mode: 'temporary' });
        assert.equal(page1.items.length, 1);
        assert.ok(page1.hasMore && page1.nextCursor);
        const page2 = await call(runtime, 'conversations.list', { limit: 1, mode: 'temporary', cursor: page1.nextCursor });
        assert.equal(page2.items.length, 1);
        assert.equal(page2.nextCursor, null);
        assert.equal(page2.hasMore, false);
        assert.deepEqual(new Set([page1.items[0].conversationId, page2.items[0].conversationId]),
            new Set([first.conversationId, second.conversationId]));
        const listed = await call(runtime, 'conversations.list', { mode: 'archive', state: 'open', limit: 100 });
        assert.deepEqual(new Set(listed.items.map(item => item.conversationId)), archived);
        const mixed = await call(runtime, 'conversations.list', { limit: 53 });
        assert.equal(mixed.items.length, 53);
        const last = await call(runtime, 'conversations.list', { limit: 53, cursor: mixed.nextCursor });
        assert.equal(last.items.length, 1);
        assert.equal(new Set([...mixed.items, ...last.items].map(item => item.conversationId)).size, 54);
    } finally {
        await runtime.close();
        await store.close();
    }
}));

test('editing one model setting preserves peers and replay remains idempotent', async () => {
    const runtime = createAgentRuntime();
    try {
        const conversation = await create(runtime, 'temporary', owner, {
            parameters: { reasoningEffort: 'high', maxOutputTokens: 8192 },
            contextPolicy: { keepCompleteRounds: 2, localContextWindowTokens: 64000 },
        });
        const change = { ...control(conversation), expectedRevision: 1, options: {
            parameters: { maxOutputTokens: 4096 }, contextPolicy: { localContextWindowTokens: null },
        } };
        const updated = await call(runtime, 'conversations.update', change);
        assert.equal(updated.revision, 2);
        assert.deepEqual(updated.options.parameters, { reasoningEffort: 'high', maxOutputTokens: 4096 });
        assert.deepEqual(updated.options.contextPolicy, { keepCompleteRounds: 2 });
        assert.deepEqual(await call(runtime, 'conversations.update', change), updated);
        const stale = await runtime.dispatch('conversations.update', { ...change, clientCommandId: randomUUID() }, owner);
        assert.equal(stale.error.code, 'REVISION_CONFLICT');
        const reset = await call(runtime, 'conversations.update', { ...control(conversation), expectedRevision: 2,
            options: { parameters: { reasoningEffort: null }, contextPolicy: null } });
        assert.deepEqual(reset.options.parameters, { maxOutputTokens: 4096 });
        assert.equal(Object.hasOwn(reset.options, 'contextPolicy'), false);
    } finally { await runtime.close(); }
});

test('counts describe work separately without modifying held or paused runs', () => {
    const states = ['accepted','queued','running','waiting','stopping','recovering','outcome_unknown','paused','failed'];
    const runs = new Map(states.map((state, index) => [String(index), { state, cleanupState: 'unconfirmed' }]));
    const approvals = new Map(['pending','approved','denied'].map(state => [state, { kind: 'approval', state }]));
    assert.deepEqual(runCounts(runs, approvals), { activeRunCount: 6, pendingApprovalCount: 1, unknownRunCount: 1,
        pausedRunCount: 1, trackedRunCount: 9 });
    assert.deepEqual([...runs.values()].map(item => item.state), states);
});

test('draining a paused run reports the same counters as info without cancelling it', async () => {
    const runtime = createAgentRuntime();
    try {
        const conversation = await create(runtime, 'temporary');
        const start = await call(runtime, 'runs.start', { ...control(conversation), input: { text: 'offline' },
            budget: { costMode: 'estimated', maxOutputTokens: 128, maxModelCalls: 1, wallMs: 60000 } });
        const id = { conversationId: conversation.conversationId, runId: start.runId };
        await call(runtime, 'runs.interrupt', { ...control(conversation), ...id, expectedRunEpoch: start.runEpoch });
        for (let attempt = 0; attempt < 50 && (await call(runtime, 'runs.get', id)).state !== 'paused'; attempt++) await delay(10);
        const info = await call(runtime, 'server.info', {});
        assert.equal(info.pausedRunCount, 1);
        assert.equal(info.activeRunCount, 0);
        const lease = await call(runtime, 'server.claimControl', { scope: 'server', clientCommandId: randomUUID() });
        const result = await call(runtime, 'server.shutdown', { mode: 'drain', clientCommandId: randomUUID(),
            controlEpoch: lease.controlEpoch, controlLeaseId: lease.controlLeaseId });
        assert.equal(result.activeRuns, 0);
        for (const field of ['activeRunCount','pendingApprovalCount','unknownRunCount','pausedRunCount','trackedRunCount']) {
            assert.equal(result[field], info[field]);
        }
    } finally { await runtime.close(); }
});

test('a conflict explains the remaining lease; no implicit takeover or cross-owner disclosure', () => {
    const clock = Date.now();
    const old = claimControl(undefined, null, owner, false, clock);
    const caller = { ...owner, clientId: 'second' };
    assert.throws(() => claimControl(old, null, caller, false, clock + CONTROL_LEASE_MS - 1100), error =>
        error.code === 'CONTROL_CONFLICT' && error.details.remainingSeconds === 2 && error.details.holderClientId === owner.clientId
        && error.details.canTakeover === true && !JSON.stringify(error.details).includes(old.value.controlLeaseId));
    assert.throws(() => claimControl(old, null, stranger, true, clock), error => error.code === 'CONTROL_CONFLICT'
        && !error.details.holderClientId && !error.details.canTakeover);
    assert.equal(claimControl(old, null, caller, true, clock).value.controlEpoch, 2);
    assert.equal(claimControl(old, null, caller, false, clock + CONTROL_LEASE_MS).value.controlEpoch, 2);
});

test('missing and outdated run versions are rejected and never silently replaced', () => {
    const run = { runEpoch: 4 };
    for (const [value, reason] of [[undefined, 'missing'], [3, 'mismatch']]) {
        assert.throws(() => requireRunEpoch(run, value), error => error.code === 'STALE_RUN_EPOCH'
            && error.details.currentRunEpoch === 4 && error.details.reason === reason && !error.mayHaveStarted);
    }
    requireRunEpoch(run, 4);
});

test('managed calls can attach but never silently start a shared service', { timeout: 20000 }, async () => isolated(async dataDir => {
    const keys = ['SANDBOX_EPHEMERAL_JOB','SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER'];
    const old = keys.map(key => process.env[key]);
    let owned;
    try {
        process.env.SANDBOX_EPHEMERAL_JOB = '1';
        delete process.env.SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER;
        const options = { dataDir, serverEntry: join(dataDir, 'no-server-here.js') };
        await assert.rejects(ensureAgentServer(options), error => error.code === 'AGENT_SERVER_REQUIRES_PERSISTENT_HOST'
            && error.details.commandStarted === false && !error.mayHaveStarted);
        await assert.rejects(stat(dataDir), { code: 'ENOENT' });
        process.env.SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER = '1';
        await assert.rejects(ensureAgentServer(options), { code: 'AGENT_BUILD_REQUIRED' });
        delete process.env.SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER;
        owned = await startAgentServer({ dataDir });
        const found = await ensureAgentServer(options);
        assert.equal(found.serverInstanceId, owned.descriptor.serverInstanceId);
        const client = new AgentClient({ dataDir, clientId: 'attach' });
        try {
            const info = await client.request('server.info', {});
            assert.equal(info.ok, true);
            assert.equal(info.data.serverInstanceId, found.serverInstanceId);
            assert.equal(info.data.pid, found.pid);
            assert.equal(info.data.startedAt, found.processStartedAt);
        } finally { await client.close(); }
    } finally {
        keys.forEach((key, index) => { if (old[index] === undefined) delete process.env[key]; else process.env[key] = old[index]; });
        await owned?.close();
    }
}));

test('ephemeral opt-in excludes the configured home, descendants and directory aliases', async () => isolated(async dataDir => {
    const keys = ['SANDBOX_EPHEMERAL_JOB','SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER','SANDBOX_AGENT_HOME'];
    const old = keys.map(key => process.env[key]);
    const protectedRoot = join(dataDir, 'home');
    const scratch = join(dataDir, 'scratch');
    const alias = join(dataDir, 'alias');
    const probe = target => ensureAgentServer({dataDir:target,serverEntry:join(dataDir,'missing.mjs')});
    try {
        process.env.SANDBOX_EPHEMERAL_JOB = '1';
        process.env.SANDBOX_ALLOW_EPHEMERAL_AGENT_SERVER = '1';
        process.env.SANDBOX_AGENT_HOME = protectedRoot;
        await mkdir(protectedRoot, {recursive:true});
        await mkdir(scratch);
        const link = process.platform === 'win32' ? 'junction' : 'dir';
        await symlink(protectedRoot,alias,link);
        for (const target of [dataDir,protectedRoot,join(protectedRoot,'new'),alias,join(alias,'new','nested')]) {
            await assert.rejects(probe(target), {code:'AGENT_SERVER_REQUIRES_PERSISTENT_HOST'});
        }
        await assert.rejects(probe(join(scratch,'new')), {code:'AGENT_BUILD_REQUIRED'});
        await symlink(protectedRoot,join(scratch,'runtime'),link);
        await assert.rejects(probe(scratch), {code:'AGENT_SERVER_REQUIRES_PERSISTENT_HOST'});
        await assert.rejects(stat(join(protectedRoot,'new')), {code:'ENOENT'});
    } finally {
        keys.forEach((key,index) => { if (old[index] === undefined) delete process.env[key]; else process.env[key] = old[index]; });
    }
}));

test('only a connected participant keeps an open temporary chat alive across the idle limit', { timeout: 20000 }, async () => isolated(async dataDir => {
    const owned = await startAgentServer({ dataDir, idleTimeoutMs: 620 });
    const clients = ['first','second','unrelated'].map(clientId => new AgentClient({ dataDir, descriptor: owned.descriptor, clientId }));
    try {
        const [first, second, unrelated] = clients;
        const created = await first.request('conversations.create', { retention: { mode: 'temporary' }, options: { title: '明天再聊' } });
        assert.equal(created.ok, true, JSON.stringify(created.error));
        const conversationId = created.data.conversationId;
        assert.equal((await second.request('conversations.get', { conversationId })).ok, true);
        assert.equal((await unrelated.request('server.info', {})).ok, true);
        await first.close();
        await delay(1700);
        assert.equal((await readServerDescriptor(dataDir))?.serverInstanceId, owned.descriptor.serverInstanceId);
        const resume = await second.request('conversations.get', { conversationId });
        assert.equal(resume.data.options.title, '明天再聊');
        await second.close();
        for (let attempt = 0; attempt < 30 && await readServerDescriptor(dataDir); attempt++) await delay(100);
        assert.equal(await readServerDescriptor(dataDir), null);
    } finally {
        for (const client of clients) await client.close();
        await owned.close();
    }
}));
