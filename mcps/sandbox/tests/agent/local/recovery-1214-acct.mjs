import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MemoryCatalogPort } from '../../../src/agent-server/models/catalog.ts';
import { evaluateProfileDispatchPolicy } from '../../../src/agent-server/profiles/dispatch-policy.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { freezeRequest, prepareAttempt } from '../../../src/agent-server/providers/assemble.ts';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.ts';
import { decodeResponse } from '../../../src/agent-server/providers/http.ts';
import { createAgentProviderPorts, openAgentStore } from '../../../src/agent-server/storage/index.ts';

const client = { principalId: 'local-acct-recovery-owner', clientId: 'local-acct-recovery-client' };
const quotaScopeId = 'local-acct-recovery-scope';
const upper = { currency: 'USD', amountMicros: 100, reliable: true, source: 'fixture', sourceRef: 'synthetic-local-only' };
const unknown = { acceptance: 'unknown', error: { code: 'E_RESULT_UNKNOWN', message: 'local fixture', retryable: false, mayHaveStarted: true } };
const goBaseUrl = 'https://opencode.ai/inference/go/openai/v1';
const toolSpec = { name: 'fixture_tool', description: 'must never execute', parameters: { type: 'object', properties: {} } };

async function withStore(operation, options = {}) {
    const root = await mkdtemp(join(tmpdir(), 'recovery-1214-acct-'));
    try {
        const store = await openAgentStore({ dataDir: join(root, 'store'), ...options });
        try { await operation(store, root); }
        finally { await store.close(); }
    } finally {
        assert.equal(dirname(resolve(root)), resolve(tmpdir()));
        assert.ok(basename(root).startsWith('recovery-1214-acct-'));
        await rm(root, { recursive: true, force: true });
    }
}

async function fixture(store, ports, options = {}) {
    const conversationId = randomUUID(), runId = randomUUID(), quotaLimitId = randomUUID();
    const modelId = 'acct-fixture-model';
    const now = new Date().toISOString();
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    await ports.accountingPort.execute({ type: 'create_quota_limit', definition: { quotaLimitId,
        currency: 'USD', maxCostMicros: options.globalCost ?? 1000, quotaScopeIds: [quotaScopeId], sourceRef: 'synthetic-local-only',
        ...(options.estimated ? { amountMode: 'estimated' } : {}) } });
    await ports.accountingPort.createBudget({ rootBudgetId: runId, mode: options.estimated ? 'estimated' : 'hard', currency: 'USD',
        maxCostMicros: options.rootCost ?? 1000, maxModelCalls: options.maxCalls ?? 12, maxOutputTokens: 32, deadlineAt, quotaLimitId,
        sourceRef: 'synthetic-local-only' });
    const conversation = { key: { conversationId, kind: 'conversation', id: conversationId }, revision: 1,
        value: { conversationId, principalId: client.principalId, state: 'open', retention: { mode: options.retention ?? 'archive',
            lastRunEnd: null, lastClose: null, expiresAt: null, activeRuns: 1 }, createdAt: now, updatedAt: now, historyEpoch: 1,
        appendSeq: 0, viewRevision: 0, workspaceRevision: 0, runEpoch: 1, eventGeneration: randomUUID(), eventSeq: '0',
        policyRevision: 1, activeRunId: runId, options: {} } };
    const run = { key: { conversationId, kind: 'run', id: runId }, revision: 1,
        value: { conversationId, runId, rootRunId: runId, parentRunId: null, kind: 'task', runEpoch: 1,
            state: 'running', phase: 'awaiting_response', effectState: 'none', cleanupState: 'pending', activeRoundId: randomUUID(),
            activeStepId: randomUUID(), pendingInteractionIds: [], budget: { rootBudgetId: runId }, resultStatus: null, stopReason: null,
            deadlineAt, createdAt: now, updatedAt: now } };
    await store.commitTransition({ expected: [{ key: conversation.key, revision: null }, { key: run.key, revision: null }],
        records: [conversation, run] });
    const profile = { ...newProfile({ profileId: options.profileId ?? randomUUID(), label: 'synthetic profile',
        protocol: 'compatible_chat', baseUrl: options.baseUrl ?? 'https://fixture.invalid/v1', modelId }), quotaScopeId,
    dispatchPolicy: { enabled: true, maxCumulativeCost: { currency: 'USD', amountMicros: 1000 } } };
    const pricingSnapshot = { priceVersion: 'fixture-price', currency: 'USD', unitTokens: 1, inputUncached: 1, inputCacheRead: 1,
        inputCacheWrite: 1, output: 2, reasoningBilledSeparately: false, media: 'included_in_tokens', serverTools: 'disabled',
        sourceRef: 'synthetic-frozen-price', validFrom: new Date(Date.now() - 1000).toISOString(), expiresAt: deadlineAt };
    const makeAttempt = (actionId = randomUUID()) => prepareAttempt(freezeRequest({ adapter: new CompatibleChatAdapter(), profile,
        rootBudgetId: runId, modelId, versions: { conversationId, runId, roundId: run.value.activeRoundId, stepId: run.value.activeStepId,
            actionId, runEpoch: 1, historyEpoch: 1, appendSeq: 0, viewRevision: 0, workspaceRevision: 0, catalogVersion: 'fixture',
            capabilityVersion: 'fixture', priceVersion: pricingSnapshot.priceVersion, toolSchemaHash: 'fixture', skillVersions: {},
            attachmentManifestHash: 'fixture', nativeReplayHash: 'fixture' },
        view: { protocol: 'compatible_chat', messages: [{ role: 'user', content: 'synthetic request' }], tools: [toolSpec] },
        parameters: { max_tokens: 32 }, pricingSnapshot, deadlineAt }), runId);
    return { profile, makeAttempt, runId, quotaLimitId, deadlineAt };
}

function toolResponse(attempt, { incomplete = false, usage = true } = {}) {
    const json = { id: `local-${attempt.attemptId}`, model: attempt.snapshot.modelId,
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'fixture-call', type: 'function',
            function: { name: 'fixture_tool', arguments: '{}' } }] }, finish_reason: incomplete ? null : 'tool_calls' }],
        ...(usage ? { usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, cache_creation_input_tokens: 0,
            prompt_tokens_details: { cached_tokens: 0 } } } : {}) };
    return normalizeChatResponse(attempt.attemptId, { httpStatus: 200, headers: { 'x-request-id': 'local-request' },
        body: JSON.stringify(json), json });
}

function goQuotaFailure(attempt, retryAfter) {
    const json = { type: 'error', error: { type: 'GoUsageLimitError' }, metadata: { product: 'go', limitName: '5 hour' } };
    try {
        decodeResponse({ status: 429, headers: { 'retry-after': retryAfter }, body: JSON.stringify(json) },
            'compatible_chat', attempt.snapshot.endpoint);
    } catch (error) {
        assert.equal(error.code, 'E_QUOTA');
        assert.equal(error.acceptance, 'rejected');
        return { acceptance: error.acceptance, error: error.toJSON(), rawResponse: error.rawResponse };
    }
    assert.fail('fixture response must be a native quota rejection');
}

for (const retention of ['archive', 'temporary']) {
    test(`send check skips only its own fresh reservation in ${retention}`, () => withStore(async store => {
        const ports = createAgentProviderPorts(store);
        const { profile, makeAttempt, runId } = await fixture(store, ports, { retention });
        const first = makeAttempt();
        assert.equal((await ports.journal.prepareAttempt(first, upper)).status, 'send');
        const read = excludeAttemptId => store.persistent.readProfileSpend(profile.profileId, 'USD', excludeAttemptId);
        assert.equal((await read()).pendingAttempts, 1);
        assert.equal((await read(randomUUID())).pendingAttempts, 1);
        const own = await read(first.attemptId);
        assert.equal(own.pendingAttempts, 0);
        assert.deepEqual(own.heldCosts, []);
        assert.equal(evaluateProfileDispatchPolicy(profile, own).allowed, true);
        const recentLimit = { ...profile, dispatchPolicy: { enabled: true, maxCumulativeCost: { currency: 'USD', amountMicros: 99 } } };
        assert.equal(evaluateProfileDispatchPolicy(recentLimit, own).reason, 'cost_limit');
        assert.equal((await ports.accountingPort.read(runId)).budget.heldMicros, 100);
        await ports.journal.recordFailure(first, unknown);
        assert.equal((await read(first.attemptId)).pendingAttempts, 1);
        const retry = makeAttempt(first.snapshot.actionId);
        assert.equal((await ports.journal.prepareAttempt(retry, upper)).status, 'send');
        const previous = await read(retry.attemptId);
        assert.equal(previous.pendingAttempts, 1);
        assert.deepEqual(previous.heldCosts, [{ currency: 'USD', amountMicros: 100 }]);
        assert.equal(evaluateProfileDispatchPolicy(profile, previous).reason, 'cost_unresolved');
        const finance = await ports.accountingPort.read(runId);
        assert.equal(finance.budget.heldMicros, 200);
        assert.equal(finance.budget.spentCalls, 2);
        assert.deepEqual(finance.reservations.map(item => item.state).sort(), ['dispatched', 'unknown']);
    }));

    test(`one action has one atomic response winner in ${retention}; loser is still billed`, () => withStore(async store => {
        const ports = createAgentProviderPorts(store);
        const { makeAttempt, runId } = await fixture(store, ports, { retention });
        const first = makeAttempt(), second = makeAttempt(first.snapshot.actionId);
        for (const attempt of [first, second]) assert.equal((await ports.journal.prepareAttempt(attempt, upper)).status, 'send');
        const results = await Promise.all([first, second].map(attempt => ports.journal.commitResponse(attempt, toolResponse(attempt))));
        assert.equal(results.filter(result => result.canExecuteTools).length, 1);
        const losingIndex = results.findIndex(result => !result.canExecuteTools);
        assert.equal(results[losingIndex].acceptedForAction, false);
        const loser = [first, second][losingIndex];
        const winner = [first, second][1 - losingIndex];
        const retainedLoser = await ports.journal.readAttempt(loser.attemptId);
        assert.equal(retainedLoser.state, 'committed');
        assert.equal(retainedLoser.lateResponse, true);
        assert.equal(retainedLoser.toolsAuthorized, false);
        assert.equal(retainedLoser.response.providerResponseId, toolResponse(loser).providerResponseId);
        assert.equal((await ports.journal.readAttempt(winner.attemptId)).lateResponse, false);
        assert.deepEqual(await ports.journal.prepareAttempt(loser, upper), { status: 'unknown' });
        assert.deepEqual(await ports.journal.commitResponse(loser, toolResponse(loser)), { canExecuteTools: false, acceptedForAction: false });
        assert.equal((await ports.journal.commitResponse(winner, toolResponse(winner))).canExecuteTools, false);
        await assert.rejects(ports.journal.prepareAttempt(makeAttempt(first.snapshot.actionId), upper),
            { code: 'E_RESPONSE_SUPERSEDED' });
        const finance = await ports.accountingPort.read(runId);
        assert.equal(finance.budget.heldMicros, 0);
        assert.equal(finance.budget.spentMicros, 18);
    }));

    test(`late unknown response never claims tools in ${retention}`, () => withStore(async store => {
        const ports = createAgentProviderPorts(store);
        const { makeAttempt, runId } = await fixture(store, ports, { retention });
        const original = makeAttempt(), retry = makeAttempt(original.snapshot.actionId);
        await ports.journal.prepareAttempt(original, upper);
        await ports.journal.recordFailure(original, unknown);
        assert.equal((await ports.journal.prepareAttempt(retry, upper)).status, 'send');
        assert.equal((await ports.journal.commitResponse(original, toolResponse(original))).canExecuteTools, false);
        assert.equal((await ports.journal.commitResponse(retry, toolResponse(retry))).canExecuteTools, true);
        const finance = await ports.accountingPort.read(runId);
        assert.equal(finance.budget.spentMicros, 18);
        assert.equal(finance.budget.heldMicros, 0);
    }));

    test(`trusted Go cooldown is rechecked after Retry-After in ${retention}`, () => withStore(async store => {
        const ports = createAgentProviderPorts(store);
        const { makeAttempt, runId, quotaLimitId, deadlineAt } = await fixture(store, ports, { retention, baseUrl: goBaseUrl });
        const original = makeAttempt();
        await ports.journal.prepareAttempt(original, upper);
        await ports.journal.recordFailure(original, goQuotaFailure(original, '2'));
        const retry = makeAttempt(original.snapshot.actionId);
        const createNext = () => ports.accountingPort.createBudget({ rootBudgetId: 'later-root', currency: 'USD', maxCostMicros: 300,
            maxModelCalls: 2, maxOutputTokens: 32, deadlineAt, quotaLimitId, sourceRef: 'synthetic-local-only' });
        await assert.rejects(createNext(), { code: 'E_GLOBAL_BUDGET_HALTED' });
        assert.equal((await ports.accountingPort.read(runId)).reservations[0].state, 'rejected');
        await delay(2200);
        await createNext();
        assert.equal((await ports.accountingPort.read(runId)).budget.blockedReason, null);
        assert.equal((await ports.journal.prepareAttempt(retry, upper)).status, 'send');
        const untrusted = goQuotaFailure(retry, '2');
        untrusted.rawResponse = { ...untrusted.rawResponse, headers: {} };
        await ports.journal.recordFailure(retry, untrusted);
        const permanent = await ports.accountingPort.read(runId);
        assert.equal(permanent.budget.blockedReason, 'E_QUOTA');
        assert.equal(permanent.budget.retryAt, undefined);
        await assert.rejects(createNext(), { code: 'E_GLOBAL_BUDGET_HALTED' });
    }));
}

test('old unknown counts against root amount/calls and cannot be bypassed under estimated supplier limits', () => withStore(async store => {
    const ports = createAgentProviderPorts(store);
    for (const [options, code] of [[{ rootCost: 199 }, 'E_BUDGET_EXCEEDED'], [{ maxCalls: 1 }, 'E_BUDGET_EXCEEDED'],
        [{ globalCost: 199 }, 'E_GLOBAL_BUDGET_EXCEEDED'], [{ estimated: true }, 'E_GLOBAL_BUDGET_HALTED']]) {
        const { makeAttempt, runId } = await fixture(store, ports, options);
        const original = makeAttempt();
        await ports.journal.prepareAttempt(original, upper);
        await ports.journal.recordFailure(original, unknown);
        const retry = makeAttempt(original.snapshot.actionId);
        await assert.rejects(ports.journal.prepareAttempt(retry, upper), { code });
        assert.deepEqual((await ports.accountingPort.read(runId)).reservations.map(row => [row.attemptId, row.state, row.heldMicros]),
            [[original.attemptId, 'unknown', 100]]);
    }
}));

test('reconcile retained raw response without publishing it or replaying tools, while raw incomplete evidence stays held', () =>
    withStore(async (store, root) => {
        const { createAgentRuntime } = await import('../../../src/agent-server/runtime.ts');
        const { createAgentServices } = await import('../../../src/agent-server/server-services.ts');
        const runtime = createAgentRuntime({ store, cleanupGraceMs: 30 });
        let services;
        try {
            services = await createAgentServices({ store, runtime, catalogPort: new MemoryCatalogPort(), sharedServices: [],
                authority: { dataDir: root, runtimeDir: join(root, 'runtime'), principalId: client.principalId,
                    credentialRef: 'synthetic-only', secret: Buffer.alloc(32), endpoint: 'synthetic-only' } });
            const ports = createAgentProviderPorts(store);
            const { makeAttempt, runId } = await fixture(store, ports);
            const first = makeAttempt(), incomplete = makeAttempt();
            for (const [attempt, responseOptions] of [[first, {}], [incomplete, { incomplete: true }]]) {
                assert.equal((await ports.journal.prepareAttempt(attempt, upper)).status, 'send');
                const response = toolResponse(attempt, responseOptions);
                await assert.rejects(ports.journal.commitResponse(attempt, { ...response,
                    blocks: [{ type: 'text', text: 'oversized normalized fixture '.repeat(1000) }] }),
                error => ['MEDIA_CODEC_LIMIT', 'STORAGE_CONTENT_LIMIT'].includes(error.code));
                await ports.journal.recordFailure(attempt, unknown);
                const stored = await ports.journal.readAttempt(attempt.attemptId);
                assert.equal(stored.state, 'unknown');
                assert.ok(stored.rawResponseArtifact);
                assert.equal(stored.response, undefined);
            }
            const control = await runtime.dispatch('server.claimControl', { clientCommandId: randomUUID(), scope: 'server' }, client);
            assert.equal(control.ok, true, JSON.stringify(control));
            const reconcile = () => services.dispatch('budgets.reconcileResponses', { clientCommandId: randomUUID(),
                controlLeaseId: control.data.controlLeaseId, controlEpoch: control.data.controlEpoch,
                attemptIds: [first.attemptId, incomplete.attemptId] }, client);
            const applied = await Promise.all([reconcile(), reconcile()]);
            for (const result of applied) assert.equal(result.ok, true, JSON.stringify(result));
            assert.deepEqual(applied.map(result => result.data.items[0].status).sort(), ['already_reconciled', 'reconciled']);
            assert.equal(applied.find(result => result.data.items[0].status === 'reconciled').data.items[0].actualAmountKnown, true);
            assert.ok(applied.every(result => result.data.items[1].status === 'retained'));
            const repeated = await reconcile();
            assert.equal(repeated.ok, true, JSON.stringify(repeated));
            assert.deepEqual(repeated.data.items.map(item => item.status), ['already_reconciled', 'retained']);
            const finance = await ports.accountingPort.read(runId);
            assert.equal(finance.budget.spentMicros, 9);
            assert.equal(finance.budget.heldMicros, 100);
            assert.equal(finance.charges.length, 1);
            assert.equal((await ports.journal.readAttempt(first.attemptId)).toolsAuthorized, false);
            assert.equal((await ports.journal.readAttempt(first.attemptId)).response, undefined);
        } finally {
            await services?.close();
            await runtime.close();
        }
    }, { maxObjectBytes: 8192 }));

