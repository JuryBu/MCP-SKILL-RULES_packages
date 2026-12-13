import assert from 'node:assert/strict';
import test from 'node:test';
import { bindChildBudget, verifyChildAccount } from '../../../src/agent-server/delegation/budget-binding.ts';
import { canUseInternalDelegation } from '../../../src/agent-server/delegation/execution-plan.ts';
import { rootAvailability } from '../../../src/agent-server/delegation/runtime-children.ts';
import { createGeminiTokenCounter } from '../../../src/agent-server/providers/gemini-count-tokens.ts';

const profile = { profileId: 'fixture', revision: 2, quotaScopeId: 'own', quotaLimitId: null };
const selection = { ...profile, profileRevision: profile.revision, currency: null };
const account = { budget: { mode: 'metered', currency: 'XXX', maxCostMicros: null, maxModelCalls: 8, spentCalls: 2, heldCalls: 1 },
    quotaLimit: null };
const quotaError = { code: 'CHILD_QUOTA_UNSUPPORTED' };

test('a changed profile cannot receive a child count request, even before generation', async () => {
    let sent = 0;
    const counter = createGeminiTokenCounter({ profiles: { get: async () => ({ ...profile, protocol: 'gemini', credentialGeneration: 4 }) },
        transport: { request: async () => { sent++; throw new Error('unexpected request'); } } });
    try {
        for (const change of [{ profileRevision: 1 }, { profileRevision: 2, credentialGeneration: 3 }]) {
            await assert.rejects(counter.countTokens(profile.profileId, 'fixture', { protocol: 'gemini' }, undefined,
                new Date(Date.now() + 10000).toISOString(), {}, { conversationId: 'fixture', ...change }),
                { code: 'MODEL_STALE' });
        }
        assert.equal(sent, 0);
    } finally { await counter.close(); }
});

test('interactive child work keeps the original account and remaining calls, including when no price is published', () => {
    const plan = bindChildBudget(account, selection, 'fixture', null);
    assert.equal(plan.currency, 'XXX');
    assert.equal(plan.quotaBindingSource, 'metered_parent');
    assert.deepEqual(rootAvailability(account), { calls: 5, micros: null });
    for (const compression of [false, true]) {
        verifyChildAccount(account, plan, profile, compression);
        for (const change of [{ profileId: 'other' }, { quotaScopeId: 'other' }, { revision: 3 }, { quotaLimitId: 'other' }]) {
            assert.throws(() => verifyChildAccount(account, plan, { ...profile, ...change }, compression), quotaError);
        }
    }
    assert.throws(() => bindChildBudget(account, selection, 'other', null), quotaError);
    assert.throws(() => bindChildBudget(account, { ...selection, quotaLimitId: 'pending' }, 'fixture', null), quotaError);
    assert.throws(() => bindChildBudget(account, { ...selection, quotaScopeId: null }, 'fixture', null), quotaError);
    assert.throws(() => bindChildBudget(account, selection, 'fixture', 100), { code: 'CHILD_BUDGET_REQUIRED' });
    assert.throws(() => bindChildBudget(account, { ...selection, currency: 'USD' }, 'fixture', null), { code: 'CHILD_CURRENCY_UNSUPPORTED' });
    const context = { conversationOptions: { allowSubagents: true }, snapshot: { runId: 'root', rootRunId: 'root', parentRunId: null } };
    assert.equal(canUseInternalDelegation(context), true);
    assert.equal(canUseInternalDelegation({ ...context, conversationOptions: {} }), false);
    assert.equal(canUseInternalDelegation({ ...context, snapshot: { ...context.snapshot, parentRunId: 'other' } }), false);
});

test('a hard or estimated parent still requires priced and in-scope quota at dispatch and submission', () => {
    for (const mode of ['hard', 'estimated']) {
        const ledger = { budget: { mode, currency: 'USD', quotaLimitId: 'group', maxCostMicros: 100 },
            quotaLimit: { currency: 'USD', quotaLimitId: 'group', quotaScopeIds: ['own'] } };
        const priced = { ...selection, currency: 'USD' };
        const plan = bindChildBudget(ledger, priced, 'fixture');
        assert.equal(plan.quotaLimitId, 'group');
        verifyChildAccount(ledger, plan, profile, false);
        assert.throws(() => bindChildBudget(ledger, selection, 'fixture'), { code: 'MODEL_RULE_UNSUPPORTED' });
        assert.throws(() => bindChildBudget(ledger, { ...priced, currency: 'CNY' }, 'fixture'), { code: 'CHILD_CURRENCY_UNSUPPORTED' });
        assert.throws(() => bindChildBudget(ledger, { ...priced, quotaScopeId: 'other' }, 'fixture'), quotaError);
        assert.throws(() => verifyChildAccount(ledger, plan, { ...profile, quotaScopeId: 'other' }, true), quotaError);
    }
});
