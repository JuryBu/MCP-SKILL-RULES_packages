import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { evaluateProfileDispatchPolicy } from '../../../src/agent-server/profiles/dispatch-policy.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { freezeRequest, prepareAttempt } from '../../../src/agent-server/providers/assemble.ts';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.ts';
import { ProviderDispatcher } from '../../../src/agent-server/providers/dispatch.ts';
import { ProviderFault } from '../../../src/agent-server/providers/types.ts';
import { createAgentProviderPorts, openAgentStore } from '../../../src/agent-server/storage/index.ts';

const quotaScopeId = 'synthetic-bound-profile-scope';
const upper = { currency: 'USD', amountMicros: 100, reliable: true, source: 'account_cap', sourceRef: 'synthetic-bound-only' };
const lost = { acceptance: 'unknown', error: { code: 'E_RESULT_UNKNOWN', message: 'synthetic pre-header drop', retryable: true,
    mayHaveStarted: true, details: { transportPhase: 'fetch_invoked', transportCause: { subPhase: 'awaiting_headers' } } } };

async function withStore(operation) {
    const root = await mkdtemp(join(tmpdir(), 'recovery-1214-bound-'));
    try {
        const store = await openAgentStore({ dataDir: join(root, 'store') });
        try { await operation(store); }
        finally { await store.close(); }
    } finally {
        assert.equal(dirname(resolve(root)), resolve(tmpdir()));
        assert.ok(basename(root).startsWith('recovery-1214-bound-'));
        await rm(root, { recursive: true, force: true });
    }
}

async function seed(store, { retention = 'archive', mode = 'hard', profileId = randomUUID(), currency = 'USD',
    rootLimit = 10000, globalLimit = 10000 } = {}) {
    const conversationId = randomUUID(), runId = randomUUID(), quotaLimitId = randomUUID();
    const deadlineAt = new Date(Date.now() + 60_000).toISOString(), now = new Date().toISOString();
    const ports = createAgentProviderPorts(store);
    await ports.accountingPort.execute({ type: 'create_quota_limit', definition: { quotaLimitId, currency, maxCostMicros: globalLimit,
        quotaScopeIds: [quotaScopeId], sourceRef: 'synthetic-bound-only', ...(mode === 'estimated' ? { amountMode: 'estimated' } : {}) } });
    await ports.accountingPort.createBudget({ rootBudgetId: runId, mode, currency, maxCostMicros: rootLimit, maxModelCalls: 10,
        maxOutputTokens: 32, deadlineAt, quotaLimitId, sourceRef: 'synthetic-bound-only' });
    const conversation = { key: { conversationId, kind: 'conversation', id: conversationId }, revision: 1,
        value: { conversationId, principalId: 'synthetic-bound-owner', state: 'open', retention: { mode: retention,
            lastRunEnd: null, lastClose: null, expiresAt: null, activeRuns: 1 }, createdAt: now, updatedAt: now, historyEpoch: 1,
        appendSeq: 0, viewRevision: 0, workspaceRevision: 0, runEpoch: 1, eventGeneration: randomUUID(), eventSeq: '0',
        policyRevision: 1, activeRunId: runId, options: {} } };
    const run = { key: { conversationId, kind: 'run', id: runId }, revision: 1,
        value: { conversationId, runId, rootRunId: runId, parentRunId: null, kind: 'task', runEpoch: 1,
            state: 'running', phase: 'awaiting_response', effectState: 'none', cleanupState: 'pending', activeRoundId: randomUUID(),
            activeStepId: randomUUID(), pendingInteractionIds: [], budget: { rootBudgetId: runId },
            resultStatus: null, stopReason: null, deadlineAt, createdAt: now, updatedAt: now } };
    await store.commitTransition({ expected: [{ key: conversation.key, revision: null }, { key: run.key, revision: null }],
        records: [conversation, run] });
    const adapter = new CompatibleChatAdapter(), modelId = 'bound-fixture-model';
    const base = { ...newProfile({ profileId, label: 'synthetic bound', protocol: 'compatible_chat',
        baseUrl: 'https://fixture.invalid/v1', modelId }), quotaScopeId };
    const profile = amountMicros => ({ ...base, dispatchPolicy: { enabled: true, maxCumulativeCost: { currency, amountMicros } } });
    const snapshot = (actionId = randomUUID(), amountMicros = 1000) => freezeRequest({ adapter, profile: profile(amountMicros),
        rootBudgetId: runId, modelId, versions: { conversationId, runId, roundId: run.value.activeRoundId, stepId: run.value.activeStepId,
            actionId, runEpoch: 1, historyEpoch: 1, appendSeq: 0, viewRevision: 0, workspaceRevision: 0, catalogVersion: 'fixture',
            capabilityVersion: 'fixture', priceVersion: null, toolSchemaHash: 'fixture', skillVersions: {},
            attachmentManifestHash: 'fixture', nativeReplayHash: 'fixture' },
        view: { protocol: 'compatible_chat', messages: [{ role: 'user', content: 'synthetic input' }], tools: [] },
        parameters: { max_tokens: 32 }, deadlineAt });
    const prepare = async (actionId, bound = { ...upper, currency }) => {
        const attempt = prepareAttempt(snapshot(actionId), runId);
        assert.equal((await ports.journal.prepareAttempt(attempt, bound)).status, 'send');
        return attempt;
    };
    const read = excludeAttemptId => store.persistent.readProfileSpend(profileId, currency, excludeAttemptId);
    return { adapter, profile, snapshot, prepare, read, runId, ports };
}

test('pack review: two ordinary concurrent calls share the bounded ceiling without blocking each other', () => withStore(async store => {
    const entry = await seed(store, { retention: 'archive' });
    const first = await entry.prepare();
    const second = await entry.prepare();
    for (const attempt of [first, second]) {
        const spend = await entry.read(attempt.attemptId);
        assert.equal(evaluateProfileDispatchPolicy(entry.profile(1000), spend).reason, 'allowed');
        assert.equal(evaluateProfileDispatchPolicy(entry.profile(199), spend).reason, 'cost_limit');
    }
}));

for (const retention of ['archive', 'temporary']) {
    for (const limit of [200, 199]) {
        test(`${retention}: unknown held at 100 plus independent A2 at 100 against ${limit}`, () => withStore(async store => {
            const entry = await seed(store, { retention });
            const first = await entry.prepare();
            await entry.ports.journal.recordFailure(first, lost);
            const before = await entry.read();
            assert.equal(before.status, 'unknown');
            assert.equal(before.amountMicros, null);
            assert.equal(before.pendingAttempts, 1);
            assert.deepEqual(before.heldCosts, [{ currency: 'USD', amountMicros: 100 }]);
            const second = await entry.prepare(first.snapshot.actionId);
            const after = await entry.read(second.attemptId);
            assert.equal(after.status, 'unknown');
            assert.equal(after.amountMicros, null);
            assert.equal(after.dispatchHeldMicros, 100);
            assert.deepEqual(after.heldCosts, before.heldCosts);
            assert.equal((await entry.ports.accountingPort.read(entry.runId)).budget.heldMicros, 200);
            assert.equal(evaluateProfileDispatchPolicy(entry.profile(limit), before).reason, 'allowed', 'pre-reservation check');
            assert.equal(evaluateProfileDispatchPolicy(entry.profile(limit), after).reason, limit === 200 ? 'allowed' : 'cost_limit',
                'send check includes the new reservation');
            assert.equal((await entry.ports.journal.readAttempt(first.attemptId)).state, 'unknown');
        }));
    }
}

test('settled spend still counts against the bound, without turning partial into known', () => withStore(async store => {
    const entry = await seed(store);
    const settled = await entry.prepare();
    await entry.ports.accountingPort.execute({ type: 'settle', attemptId: settled.attemptId, usageRevision: 1,
        providerExecutionId: 'synthetic-settled', complete: true,
        charges: [{ component: 'model_usage', amountMicros: 13, currency: 'USD', usage: {}, kind: 'provider_reported' }] });
    const first = await entry.prepare();
    await entry.ports.journal.recordFailure(first, lost);
    const second = await entry.prepare(first.snapshot.actionId);
    const report = await entry.read(second.attemptId);
    assert.equal(report.status, 'partial');
    assert.equal(report.amountMicros, 13);
    assert.equal(evaluateProfileDispatchPolicy(entry.profile(213), report).reason, 'allowed');
    assert.equal(evaluateProfileDispatchPolicy(entry.profile(212), report).reason, 'cost_limit');
}));

test('an estimated unknown alongside a reliable reservation still fails closed', () => withStore(async store => {
    const entry = await seed(store);
    const first = await entry.prepare();
    await entry.ports.journal.recordFailure(first, lost);
    const other = await seed(store, { mode: 'estimated', profileId: entry.profile(1000).profileId });
    const estimated = await other.prepare(undefined, { ...upper, reliable: false, source: 'estimated' });
    await other.ports.journal.recordFailure(estimated, lost);
    const second = await entry.prepare(first.snapshot.actionId);
    const report = await entry.read(second.attemptId);
    assert.equal(report.pendingAttempts, 2);
    assert.equal(evaluateProfileDispatchPolicy(entry.profile(1000), report).reason, 'cost_unresolved');
}));

test('an unknown with a merged execution identity still fails closed', () => withStore(async store => {
    const entry = await seed(store);
    const first = await entry.prepare();
    await entry.ports.journal.recordFailure(first, lost);
    await entry.ports.accountingPort.execute({ type: 'reconcile', attemptId: first.attemptId,
        providerExecutionId: 'synthetic-shared-execution', evidenceRef: 'synthetic-lookup-only' });
    const second = await entry.prepare(first.snapshot.actionId);
    assert.equal(evaluateProfileDispatchPolicy(entry.profile(1000), await entry.read(second.attemptId)).reason, 'cost_unresolved');
}));

test('proof cannot cross Profile or currency and an unverified exclusion does not grant sending', () => withStore(async store => {
    const entry = await seed(store);
    const profile = entry.profile(300);
    const first = await entry.prepare();
    await entry.ports.journal.recordFailure(first, lost);
    const second = await entry.prepare(first.snapshot.actionId);
    const report = await entry.read(second.attemptId);
    assert.equal(evaluateProfileDispatchPolicy(profile, report).reason, 'allowed');
    assert.equal(evaluateProfileDispatchPolicy({ ...profile, profileId: randomUUID() }, report).reason, 'cost_unresolved');
    assert.equal(evaluateProfileDispatchPolicy(profile, await entry.read(randomUUID())).reason, 'cost_unresolved');
    const other = await seed(store, { profileId: profile.profileId, currency: 'EUR' });
    const foreign = await other.prepare();
    await other.ports.journal.recordFailure(foreign, lost);
    assert.equal(evaluateProfileDispatchPolicy(profile, await entry.read(second.attemptId)).reason, 'cost_unresolved');
}));

test('the third attempt adds its own hold without releasing either previous hold', () => withStore(async store => {
    const entry = await seed(store);
    const first = await entry.prepare();
    await entry.ports.journal.recordFailure(first, lost);
    const second = await entry.prepare(first.snapshot.actionId);
    await entry.ports.journal.recordFailure(second, lost);
    const third = await entry.prepare(first.snapshot.actionId);
    const report = await entry.read(third.attemptId);
    assert.deepEqual(report.heldCosts, [{ currency: 'USD', amountMicros: 200 }]);
    assert.equal(report.pendingAttempts, 2);
    assert.equal(evaluateProfileDispatchPolicy(entry.profile(300), report).reason, 'allowed');
    assert.equal(evaluateProfileDispatchPolicy(entry.profile(299), report).reason, 'cost_limit');
    const accounting = await entry.ports.accountingPort.read(entry.runId);
    assert.equal(accounting.budget.heldMicros, 300);
    assert.deepEqual(accounting.reservations.map(reservation => reservation.state).sort(), ['dispatched', 'unknown', 'unknown']);
}));

test('a zero Profile stop still blocks a new attempt when an old hold is zero', () => withStore(async store => {
    const entry = await seed(store);
    const first = await entry.prepare(undefined, { ...upper, amountMicros: 0 });
    await entry.ports.journal.recordFailure(first, lost);
    assert.equal(evaluateProfileDispatchPolicy(entry.profile(0), await entry.read()).reason, 'cost_limit');
}));

for (const [limits, expected] of [[{ rootLimit: 199 }, 'E_BUDGET_EXCEEDED'],
    [{ globalLimit: 199 }, 'E_GLOBAL_BUDGET_EXCEEDED']]) {
    test(`bounded Profile does not override ${expected}`, () => withStore(async store => {
        const entry = await seed(store, limits);
        const first = await entry.prepare();
        await entry.ports.journal.recordFailure(first, lost);
        assert.equal(evaluateProfileDispatchPolicy(entry.profile(200), await entry.read()).reason, 'allowed');
        await assert.rejects(entry.prepare(first.snapshot.actionId), { code: expected });
        assert.equal((await entry.ports.accountingPort.read(entry.runId)).budget.heldMicros, 100);
    }));
}

for (const limit of [200, 199]) {
    test(`dispatcher sends A2 only when both holds fit the Profile limit of ${limit}`, () => withStore(async store => {
        const entry = await seed(store);
        await store.persistent.executeProfile({ type: 'put', profile: { ...entry.profile(limit), revision: 0 }, expectedRevision: 0,
            principalId: 'synthetic-bound-owner', clientId: 'synthetic-bound-client', clientCommandId: randomUUID() });
        const reserved = [];
        let sends = 0;
        const dispatcher = new ProviderDispatcher({ journal: entry.ports.journal,
            readProfileSpend: (profileId, excludeAttemptId) => {
                assert.equal(profileId, entry.profile(limit).profileId);
                return store.persistent.readProfileSpend(profileId, undefined, excludeAttemptId);
            },
            sleep: async () => {}, random: () => 0.5,
            transport: { async request() {
                if (++sends === 1) throw new ProviderFault('E_RESULT_UNKNOWN', 'synthetic pre-header drop',
                    { acceptance: 'unknown', retryable: true, transportPhase: 'fetch_invoked',
                        transportCause: { name: 'TypeError', causeCode: 'UND_ERR_SOCKET', bytesWritten: 12, subPhase: 'awaiting_headers' } });
                return { status: 200, headers: {}, body: JSON.stringify({ id: 'synthetic-reply', model: 'bound-fixture-model',
                    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'synthetic reply' } }] }) };
            } } });
        const pending = dispatcher.execute(entry.adapter, entry.snapshot(undefined, limit), entry.runId, upper,
            { onAttemptReserved: attempt => { reserved.push(attempt.attemptId); } });
        if (limit === 200) {
            const reply = await pending;
            assert.equal(reply.attemptId, reserved[1]);
            assert.deepEqual(reply.toolCalls, []);
        } else {
            await assert.rejects(pending, error => {
                assert.equal(error.code, 'E_RESULT_UNKNOWN');
                assert.equal(error.details.recoveryStopped, 'E_PROFILE_COST_LIMIT');
                return true;
            });
        }
        assert.equal(sends, limit === 200 ? 2 : 1);
        assert.equal(new Set(reserved).size, 2);
        assert.equal((await entry.ports.journal.readAttempt(reserved[0])).state, 'unknown');
        assert.equal((await entry.ports.journal.readAttempt(reserved[1])).state, limit === 200 ? 'committed' : 'rejected');
        if (limit === 199) assert.equal((await entry.ports.accountingPort.read(entry.runId)).budget.heldMicros, 100);
    }));
}
