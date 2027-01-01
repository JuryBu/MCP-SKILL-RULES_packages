import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freezeRequest } from '../../../src/agent-server/providers/assemble.js';
import { retryDisposition } from '../../../src/agent-server/providers/attempt-recovery.js';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.js';
import { ProviderDispatcher } from '../../../src/agent-server/providers/dispatch.js';
import { failureHasExecutionEvidence } from '../../../src/agent-server/providers/failure-accounting.js';
import { decodeResponse } from '../../../src/agent-server/providers/http.js';
import { ProviderFault } from '../../../src/agent-server/providers/types.js';
import { reconcileRunFailureView } from '../../../src/agent-server/run-failure-view.js';

const openAiEndpoint = 'https://api.openai.com/v1/responses';
const rateLimit = { code: 'rate_limit_exceeded' };
const invalidRequest = { code: 'invalid_request_error' };
const imageOutput = { data: [{ b64_json: 'AAECAw==' }] };
const imageToolUsage = { tool_usage: { image_gen: { input_tokens: 3, output_tokens: 7 } } };
const openAiText = { endpoint: openAiEndpoint, profile: { protocol: 'openai_responses' },
    body: JSON.stringify({ input: [{ role: 'user', content: 'fixture' }] }) };
const reply = (status, payload) => ({ status, headers: { 'retry-after': '1' }, body: JSON.stringify(payload) });

function inspectFault(status, payload, endpoint = openAiEndpoint) {
    const wire = reply(status, payload);
    let fault;
    assert.throws(() => decodeResponse(wire, 'openai_responses', endpoint), error => {
        fault = error;
        return error instanceof ProviderFault;
    });
    assert.equal(fault.rawResponse.body, wire.body);
    return fault;
}

test('normal rejection stays rejected and only eligible, evidence-free temporary errors can retry', () => {
    const ordinary = inspectFault(400, { error: invalidRequest, tool_usage: null, data: [{ b64_json: null }] });
    assert.equal(ordinary.code, 'E_PARAMETER_INVALID');
    assert.equal(ordinary.acceptance, 'rejected');
    assert.equal(ordinary.mayHaveStarted, false);
    assert.equal(ordinary.retryable, false);
    assert.equal(failureHasExecutionEvidence(ordinary), false);
    assert.equal(retryDisposition(openAiText, ordinary, false), undefined);

    const rateLimited = inspectFault(429, { error: rateLimit, data: [] });
    assert.equal(rateLimited.acceptance, 'rejected');
    assert.equal(rateLimited.retryable, true);
    assert.equal(failureHasExecutionEvidence(rateLimited), false);
    assert.equal(retryDisposition(openAiText, rateLimited, false), 'safe');

    const outage = inspectFault(503, { error: { code: 'upstream_unavailable' } });
    assert.equal(outage.acceptance, 'unknown');
    assert.equal(failureHasExecutionEvidence(outage), false);
    assert.equal(retryDisposition(openAiText, outage, false), 'reserved');
    assert.equal(retryDisposition({ ...openAiText, endpoint: 'https://api.openai.com/v1/images/generations' }, outage, false), undefined);
});

test('non-2xx image result and tool usage agree with accounting and block resend', () => {
    const temporaryError = { code: 'server_is_overloaded' };
    for (const [status, error, evidence, endpoint] of [
        [400, invalidRequest, imageToolUsage, openAiEndpoint],
        [400, invalidRequest, imageOutput, 'https://api.openai.com/v1/images/generations'],
        [429, rateLimit, imageToolUsage, openAiEndpoint],
        [503, temporaryError, imageOutput, 'https://api.openai.com/v1/images/edits'],
        [503, temporaryError, { response: imageToolUsage }, openAiEndpoint],
        [429, { ...rateLimit, response: imageOutput }, { response: {} }, openAiEndpoint],
    ]) {
        const fault = inspectFault(status, { error, ...evidence }, endpoint);
        assert.equal(failureHasExecutionEvidence({ rawResponse: fault.rawResponse }), true);
        assert.equal(fault.acceptance, 'accepted');
        assert.equal(fault.mayHaveStarted, true);
        assert.equal(fault.retryable, false);
        assert.equal(retryDisposition({ ...openAiText, endpoint }, fault, false), undefined);
    }
    const ordinary = inspectFault(400, { error: invalidRequest });
    assert.equal(failureHasExecutionEvidence({ rawResponse: ordinary.rawResponse,
        partialResponse: { blocks: [], toolCalls: [], raw: { json: imageOutput } } }), true);
});

test('dispatcher attempts an evidence-free rate limit twice but sends only once with image evidence', async () => {
    const adapter = new CompatibleChatAdapter();
    const modelId = 'fixture-chat';
    const profile = { schemaVersion: 1, profileId: 'fixture', revision: 1, label: 'fixture', protocol: adapter.protocol,
        baseUrl: 'https://fixture.invalid/v1', credentialRef: null, credentialGeneration: 0, quotaScopeId: 'fixture-quota',
        defaultModel: modelId, routePolicy: { version: 'fixture', kind: 'direct', allowedModels: [modelId],
            allowedRoutes: [], allowFallbacks: false, evidenceRef: 'fixture' },
        parameterDefaults: {}, discovery: { enabled: false, pageSize: 20 }, remoteRetention: 'disabled',
        globalModelRulesRef: null, compressionModelRef: null };
    const versions = { conversationId: 'fixture-cid', runId: 'fixture-run', roundId: 'fixture-round', stepId: 'fixture-step',
        actionId: 'fixture-action', runEpoch: 1, historyEpoch: 1, appendSeq: 1, viewRevision: 1, workspaceRevision: 0,
        catalogVersion: 'fixture', capabilityVersion: 'fixture', priceVersion: 'fixture', toolSchemaHash: 'fixture',
        skillVersions: {}, attachmentManifestHash: 'fixture', nativeReplayHash: 'fixture' };
    const snapshot = freezeRequest({ adapter, profile, versions, modelId, parameters: {}, deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        view: { protocol: adapter.protocol, messages: [{ role: 'user', content: 'offline fixture' }] } });
    const upperBound = { currency: 'USD', amountMicros: 0, reliable: true, source: 'fixture', sourceRef: 'offline' };
    for (const [evidence, expectedSends, acceptance] of [[{}, 2, 'rejected'], [imageToolUsage, 1, 'accepted'], [imageOutput, 1, 'accepted']]) {
        const observed = { failures: [], sends: 0, waits: 0 };
        const dispatcher = new ProviderDispatcher({ maxAttempts: 2, random: () => 0,
            quotaScheduler: { run: async (_scope, work) => work() },
            sleep: async () => { observed.waits++; },
            journal: {
                prepareAttempt: async () => ({ status: 'send' }),
                commitResponse: async () => assert.fail('the fixture only returns failures'),
                recordFailure: async (_attempt, failure) => { observed.failures.push(failure); },
            },
            transport: { request: async request => {
                assert.equal(request.url, 'https://fixture.invalid/v1/chat/completions');
                observed.sends++;
                return reply(429, { error: rateLimit, ...evidence });
            } },
        });
        await assert.rejects(dispatcher.execute(adapter, snapshot, 'fixture-budget', upperBound), { code: 'E_RATE_LIMIT', acceptance });
        assert.equal(observed.sends, expectedSends);
        assert.equal(observed.waits, expectedSends - 1);
        assert.deepEqual(observed.failures.map(failure => [failure.acceptance, failureHasExecutionEvidence(failure)]),
            Array.from({ length: expectedSends }, () => [acceptance, acceptance === 'accepted']));
    }
});

test('legacy rejection with unresolved accounting becomes a read-only unknown view', async () => {
    const snapshot = { ok: true, data: { conversationId: 'fixture-cid', runId: 'fixture-run', rootRunId: 'fixture-root',
        state: 'failed', failure: { acceptance: 'rejected', attemptId: 'fixture-attempt',
            error: { code: 'E_RATE_LIMIT', retryable: true, mayHaveStarted: false,
                details: { acceptance: 'rejected', httpStatus: 429 } } } } };
    const original = structuredClone(snapshot);
    const reservation = { attemptId: 'fixture-attempt', state: 'unknown', dispatched: true, heldMicros: 200 };
    const finance = { budget: { rootBudgetId: 'fixture-root' }, reservations: [reservation], charges: [] };
    const recorded = { state: 'unknown', attempt: { rootBudgetId: 'fixture-root',
        snapshot: { conversationId: 'fixture-cid', runId: 'fixture-run' } } };
    const result = await reconcileRunFailureView(snapshot, { readBudget: async () => finance, readAttempt: async () => recorded });
    assert.equal(result.data.state, 'failed');
    assert.equal(result.data.failure.acceptance, 'unknown');
    assert.equal(result.data.failure.error.details.acceptance, 'unknown');
    assert.equal(result.data.failure.error.details.dispatchReconciliation.originalAcceptance, 'rejected');
    assert.equal(result.data.failure.error.details.httpStatus, 429);
    assert.equal(result.data.failure.error.mayHaveStarted, true);
    assert.equal(result.data.failure.error.retryable, false);
    assert.deepEqual(snapshot, original);
    assert.equal(reservation.heldMicros, 200);

    const notSent = structuredClone(snapshot);
    notSent.data.failure.acceptance = 'not_sent';
    const reconciledNotSent = await reconcileRunFailureView(notSent, { readBudget: async () => finance, readAttempt: async () => recorded });
    assert.equal(reconciledNotSent.data.failure.error.details.dispatchReconciliation.originalAcceptance, 'not_sent');

    const resolvedFinance = { ...finance, reservations: [{ ...reservation, state: 'rejected' }] };
    assert.equal(await reconcileRunFailureView(snapshot, { readBudget: async () => resolvedFinance,
        readAttempt: async () => assert.fail('proven rejection must not read the journal') }), snapshot);
    assert.equal(await reconcileRunFailureView(snapshot, { readBudget: async () => finance,
        readAttempt: async () => ({ ...recorded, attempt: { ...recorded.attempt, rootBudgetId: 'unrelated-root' } }) }), snapshot);
});
