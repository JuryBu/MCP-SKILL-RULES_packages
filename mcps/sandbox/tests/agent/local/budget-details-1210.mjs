import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BudgetLedger, MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.ts';
import { assertProfileCanSend } from '../../../src/agent-server/profiles/dispatch-policy.ts';
import { ProviderFault } from '../../../src/agent-server/providers/types.ts';

const now = Date.parse('2026-12-13T08:00:00Z');
const deadlineAt = new Date(now + 60_000).toISOString();
const quotaLimitId = 'fixture-quota';
const quotaScopeId = 'fixture-scope';
const sourceRef = 'fixture:approved-quota';

async function ledgerFixture(amountMode = 'hard') {
    const ledger = new BudgetLedger(new MemoryAccountingPort(() => now));
    const createBudget = (rootBudgetId, mode = amountMode) => ledger.create({
        rootBudgetId, mode, quotaLimitId, currency: 'USD', maxCostMicros: 1_000, maxModelCalls: 10, maxOutputTokens: 128,
        deadlineAt, sourceRef: 'fixture:root-budget',
    });
    await ledger.createQuotaLimit({ quotaLimitId, amountMode, currency: 'USD', maxCostMicros: 100, quotaScopeIds: [quotaScopeId], sourceRef });
    await createBudget('first');
    await createBudget('second');
    return { ledger, createBudget };
}

function reservation(rootBudgetId, attemptId, amountMicros, overrides = {}) {
    return { rootBudgetId, attemptId, actionId: 'action-' + attemptId, quotaScopeId, snapshotHash: 'snapshot-' + attemptId,
        upperBound: { currency: 'USD', amountMicros, reliable: true, source: 'price_table', sourceRef: 'fixture:price' }, ...overrides };
}

function quotaDetails(spentMicros = 0, heldMicros = 0, unsettledCalls = null) {
    return { quotaLimitId, currency: 'USD', maxCostMicros: 100, spentMicros, heldMicros, unsettledCalls, sourceRef };
}

function quotaError(code, details) {
    return error => {
        assert.equal(error.code, code);
        assert.equal(error.retryable, false);
        assert.equal(error.mayHaveStarted, false);
        assert.deepEqual(error.toJSON().details, details);
        return true;
    };
}

async function settle(ledger, attemptId, amountMicros) {
    await ledger.settle({ attemptId, usageRevision: 1, providerExecutionId: null, complete: true,
        charges: [{ component: 'model_usage', amountMicros, currency: 'USD', kind: 'calculated', usage: {} }] });
}

test('global quota exhaustion reports spent and held across roots and preserves reserve deferral details', async () => {
    const { ledger } = await ledgerFixture();
    await ledger.reserve(reservation('first', 'spent', 25));
    await ledger.dispatched('spent');
    await settle(ledger, 'spent', 24);
    await ledger.reserve(reservation('first', 'held', 70));
    const request = reservation('second', 'over-limit', 7);
    const details = { ...quotaDetails(24, 70), budgetReservationRejected: true, acceptance: 'not_sent', phase: 'reserve',
        originalCode: 'E_GLOBAL_BUDGET_EXCEEDED', rootBudgetId: 'second', attemptId: 'over-limit' };
    await assert.rejects(ledger.reserve(request), quotaError('E_GLOBAL_BUDGET_EXCEEDED', details));
    await assert.rejects(ledger.reserve({ ...request, foregroundCallFloor: 1 }), quotaError('E_BACKGROUND_BUDGET_DEFERRED', details));
    await ledger.reserve(reservation('second', 'exact-limit', 6));
    assert.equal((await ledger.read('second')).quotaLimit.heldMicros, 76);
});

test('global quota scope and halt refusals disclose only quota details at prepare, reserve and dispatch', async () => {
    const { ledger, createBudget } = await ledgerFixture();
    await ledger.reserve(reservation('first', 'ready', 20));
    const refused = quotaError('E_GLOBAL_BUDGET_HALTED', quotaDetails(0, 20));
    await assert.rejects(ledger.reserve(reservation('second', 'wrong-scope', 1, { quotaScopeId: 'other-scope' })), refused);
    await ledger.haltQuotaLimit(quotaLimitId, 'fixture:halt-reason', 'fixture:halt-evidence');
    await assert.rejects(createBudget('third'), refused);
    await assert.rejects(ledger.reserve(reservation('second', 'halted', 1)), refused);
    await assert.rejects(ledger.dispatched('ready'), refused);
    assert.equal((await ledger.read('first')).reservations[0].state, 'reserved');
});

test('global estimated quota keeps both reservations while one amount is unknown', async () => {
    const { ledger } = await ledgerFixture('estimated');
    await ledger.reserve(reservation('first', 'sent', 10));
    await ledger.dispatched('sent');
    await ledger.reserve(reservation('second', 'waiting', 9));
    await ledger.unknown('sent');
    const refused = quotaError('E_GLOBAL_BUDGET_HALTED', quotaDetails(0, 19, 1));
    await assert.rejects(ledger.reserve(reservation('second', 'extra', 1)), refused);
    await assert.rejects(ledger.dispatched('waiting'), refused);
    await settle(ledger, 'sent', 5);
    await ledger.dispatched('waiting');
});

test('root estimated mode does not remove the reliable upper bound required by a hard global quota', async () => {
    const { ledger, createBudget } = await ledgerFixture();
    await createBudget('estimated-root', 'estimated');
    const request = reservation('estimated-root', 'estimate-only', 5);
    await assert.rejects(ledger.reserve({ ...request, upperBound: { ...request.upperBound, reliable: false, source: 'estimated' } }),
        quotaError('BUDGET_UNBOUNDED', quotaDetails()));
});

test('profile refusals retain acceptance and report only the dispatch policy and spend fields', () => {
    const profileId = 'fixture-profile';
    const privateValue = 'fixture-private-value-must-not-appear';
    const cost = { currency: 'USD', amountMicros: 25 };
    const spend = { currency: 'USD', amountMicros: 25, status: 'known', sourceRef: 'fixture:profile-spend', observedAt: new Date(now).toISOString() };
    const maxCumulativeCost = { ...cost, credential: privateValue };
    const belowLimit = { ...spend, amountMicros: 24 };
    const partialSpend = { ...belowLimit, status: 'partial' };
    const cases = [
        { code: 'E_PROFILE_DISABLED', dispatchPolicy: { enabled: false }, spend: undefined, maxCost: null, expiresAt: null },
        { code: 'E_PROFILE_EXPIRED', dispatchPolicy: { expiresAt: spend.observedAt, maxCumulativeCost }, spend: belowLimit, maxCost: cost, expiresAt: spend.observedAt },
        { code: 'E_PROFILE_COST_LIMIT', dispatchPolicy: { expiresAt: deadlineAt, maxCumulativeCost }, spend, maxCost: cost, expiresAt: deadlineAt },
        { code: 'E_PROFILE_COST_UNRESOLVED', dispatchPolicy: { maxCumulativeCost }, spend: partialSpend, maxCost: cost, expiresAt: null },
        { code: 'E_PROFILE_COST_UNRESOLVED', dispatchPolicy: { maxCumulativeCost }, spend: undefined, maxCost: cost, expiresAt: null },
    ];
    for (const example of cases) {
        const profile = { profileId, dispatchPolicy: example.dispatchPolicy, credentialRef: privateValue, metadata: { token: privateValue } };
        const spent = example.spend ? { ...example.spend, credential: privateValue, providerProfile: profile } : undefined;
        assert.throws(() => assertProfileCanSend(profile, spent, now), error => {
            assert.ok(error instanceof ProviderFault);
            const payload = JSON.parse(JSON.stringify(error.toJSON()));
            assert.equal(payload.code, example.code);
            assert.equal(payload.retryable, false);
            assert.equal(payload.mayHaveStarted, false);
            assert.deepEqual(payload.details, { acceptance: 'not_sent', phase: 'prepared', profileId,
                expiresAt: example.expiresAt, maxCumulativeCost: example.maxCost, spend: example.spend ?? null });
            return true;
        });
    }
    assert.doesNotThrow(() => assertProfileCanSend({ profileId, dispatchPolicy: { maxCumulativeCost } }, belowLimit, now));
});

test('the second dispatch policy check preserves cost details on the unsent fault and its recorded receipt', async () => {
    const [{ GeminiAdapter }, { freezeRequest }, { ProviderDispatcher }, { newProfile }] = await Promise.all([
        import('../../../src/agent-server/providers/gemini.ts'),
        import('../../../src/agent-server/providers/assemble.ts'),
        import('../../../src/agent-server/providers/dispatch.ts'),
        import('../../../src/agent-server/profiles/profile-store.ts'),
    ]);
    const maxCumulativeCost = { currency: 'USD', amountMicros: 25 };
    const spend = { amountMicros: 25, currency: 'USD', status: 'known', sourceRef: 'fixture:dispatch-spend', observedAt: new Date(now).toISOString() };
    const profile = { ...newProfile({ profileId: 'fixture-dispatch-profile', label: 'dispatch policy fixture', protocol: 'gemini',
        modelId: 'fixture-image-model', baseUrl: 'https://offline.example.invalid/v1beta' }), dispatchPolicy: { expiresAt: deadlineAt, maxCumulativeCost } };
    const adapter = new GeminiAdapter();
    const snapshot = freezeRequest({ adapter, profile, modelId: 'fixture-image-model', rootBudgetId: 'fixture-root',
        frozenAt: new Date(now).toISOString(), deadlineAt, parameters: { generationConfig: { maxOutputTokens: 32 } },
        view: { protocol: 'gemini', contents: [{ role: 'user', parts: [{ text: 'fixture request' }] }] },
        versions: { conversationId: 'fixture-cid', runId: 'fixture-run', roundId: null, stepId: 'fixture-step', actionId: 'fixture-action',
            runEpoch: 1, historyEpoch: 0, appendSeq: 1, viewRevision: 1, workspaceRevision: 0, catalogVersion: 'fixture-catalog',
            capabilityVersion: 'fixture-capability', priceVersion: null, toolSchemaHash: 'fixture-tools', skillVersions: {},
            attachmentManifestHash: 'fixture-attachments', nativeReplayHash: 'fixture-replay' } });
    const preparedAttempts = [];
    const recordedFailures = [];
    let spendChecks = 0;
    let sends = 0;
    const dispatcher = new ProviderDispatcher({ now: () => now, maxAttempts: 3,
        transport: { request: () => { sends++; throw new Error('fixture must not send an HTTP request'); } },
        quotaScheduler: { run: (_scope, operation) => operation() },
        readProfileForDispatch: async () => profile,
        readProfileSpend: async () => ++spendChecks === 1 ? { ...spend, amountMicros: 24 } : spend,
        journal: {
            prepareAttempt: async attempt => { preparedAttempts.push(attempt.attemptId); return { status: 'send' }; },
            recordFailure: async (attempt, failure) => { recordedFailures.push({ attemptId: attempt.attemptId, failure }); },
        } });
    let refusal;
    await assert.rejects(dispatcher.execute(adapter, snapshot, 'fixture-root',
        { currency: 'USD', amountMicros: 20, reliable: true, source: 'price_table', sourceRef: 'fixture:price' }), error => {
        assert.ok(error instanceof ProviderFault);
        assert.equal(error.code, 'E_PROFILE_COST_LIMIT');
        refusal = error.toJSON();
        return true;
    });
    assert.equal(spendChecks, 2);
    assert.equal(sends, 0);
    assert.equal(preparedAttempts.length, 1);
    assert.equal(recordedFailures.length, 1);
    const [attemptId] = preparedAttempts;
    const [recorded] = recordedFailures;
    assert.equal(recorded.attemptId, attemptId);
    assert.equal(recorded.failure.acceptance, 'not_sent');
    for (const result of [refusal, recorded.failure.error]) {
        assert.equal(result.code, 'E_PROFILE_COST_LIMIT');
        assert.equal(result.retryable, false);
        assert.equal(result.mayHaveStarted, false);
        const { acceptance, phase, profileId, expiresAt, maxCumulativeCost: limit, spend: observedSpend } = result.details;
        assert.deepEqual({ acceptance, phase, profileId, expiresAt, limit, observedSpend },
            { acceptance: 'not_sent', phase: 'prepared', profileId: profile.profileId, expiresAt: deadlineAt, limit: maxCumulativeCost, observedSpend: spend });
        assert.equal(result.details.attemptId, attemptId);
        assert.equal(result.details.actionId, snapshot.actionId);
    }
});
