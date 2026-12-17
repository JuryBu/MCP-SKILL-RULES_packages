import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { normalizeRetainedProviderResponse } from '../../../src/agent-server/accounting/retained-provider-response.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { AnthropicAdapter } from '../../../src/agent-server/providers/anthropic.ts';
import { freezeRequest, prepareAttempt } from '../../../src/agent-server/providers/assemble.ts';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.ts';
import { GeminiAdapter } from '../../../src/agent-server/providers/gemini.ts';
import { OpenAIResponsesAdapter } from '../../../src/agent-server/providers/openai-responses.ts';
import { ProgrokAdapter } from '../../../src/agent-server/providers/progrok.ts';

const modelId = 'retained-fixture-model';
const responseId = 'retained-fixture-response';
const headers = { 'content-type': 'text/event-stream' };
const done = 'data: [DONE]\r\n\r\n';
const event = data => `data: ${JSON.stringify(data)}\r\n\r\n`;
const versions = { conversationId: 'retained-fixture-conversation', runId: 'retained-fixture-run', roundId: null,
    stepId: 'retained-fixture-step', actionId: 'retained-fixture-action', runEpoch: 1, historyEpoch: 1, appendSeq: 1,
    viewRevision: 1, workspaceRevision: 1, catalogVersion: 'fixture', capabilityVersion: 'fixture', priceVersion: null,
    toolSchemaHash: 'fixture', skillVersions: {}, attachmentManifestHash: 'fixture', nativeReplayHash: 'fixture' };
const tool = { name: 'fixture_tool', parameters: { type: 'object', properties: {} } };

function chatBody(protocol) {
    return ': keep-alive\r\n\r\n' + [
        { id: responseId, model: modelId, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [
            { index: 0, id: 'retained-tool-call', type: 'function', function: { name: tool.name, arguments: '{}' } },
        ] }, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10,
            prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 },
            ...(protocol === 'progrok' ? { cost_in_usd_ticks: '23001' } : {}) } },
    ].map(event).join('') + done;
}

function responseBody(protocol) {
    if (protocol === 'openai_responses') {
        return event({ type: 'response.completed', response: { id: responseId, status: 'completed', model: modelId,
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '合成结果' }] }],
            usage: { input_tokens: 8, output_tokens: 2 } } });
    }
    if (protocol === 'gemini') {
        return event({ responseId, modelVersion: modelId, candidates: [{ index: 0, finishReason: 'STOP',
            content: { role: 'model', parts: [{ text: '合成结果' }] } }],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, thoughtsTokenCount: 0, cachedContentTokenCount: 0 } });
    }
    if (protocol === 'anthropic') {
        return [
            { type: 'message_start', message: { id: responseId, type: 'message', role: 'assistant', model: modelId,
                content: [], stop_reason: null, usage: { input_tokens: 8, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '合成结果' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
            { type: 'message_stop' },
        ].map(event).join('');
    }
    return chatBody(protocol);
}

async function nativeResponse(adapter, requestVersions = versions) {
    const { protocol } = adapter;
    const profile = newProfile({ profileId: `retained-fixture-${protocol}`, label: 'synthetic response', protocol, modelId,
        baseUrl: protocol === 'progrok' ? 'http://127.0.0.1:39999/v1' : 'https://retained-fixture.invalid/v1' });
    const view = { protocol, ...(protocol === 'gemini' ? { contents: [{ role: 'user', parts: [{ text: 'synthetic input' }] }] }
        : protocol === 'openai_responses' ? { input: [{ role: 'user', content: 'synthetic input' }] }
            : { messages: [{ role: 'user', content: 'synthetic input' }], tools: [tool] }) };
    const attempt = prepareAttempt(freezeRequest({ adapter, profile, view, versions: requestVersions, modelId, stream: true,
        parameters: protocol === 'gemini' ? { generationConfig: { maxOutputTokens: 32 } } : { max_tokens: 32 },
        deadlineAt: new Date(Date.now() + 60_000).toISOString() }), requestVersions.runId);
    const body = responseBody(protocol);
    const transport = { async request(request) {
        const bytes = Buffer.from(body);
        for (let offset = 0; offset < bytes.length; offset += 31) {
            await request.onChunk?.(bytes.subarray(offset, offset + 31), { status: 200, headers });
        }
        return { status: 200, body, headers };
    } };
    const response = await adapter.send(attempt, { transport });
    assert.equal(response.raw.body, body);
    assert.equal(response.raw.stream.protocol, protocol);
    assert.equal(response.complete, true);
    assert.equal(response.providerResponseId, responseId);
    if (protocol === 'progrok') assert.equal(response.usage.providerCostMicros, 3);
    if (protocol === 'progrok' || protocol === 'compatible_chat') assert.equal(response.canExecuteTools, true);
    return { attempt, response };
}

for (const adapter of [new ProgrokAdapter(), new CompatibleChatAdapter(), new AnthropicAdapter(), new GeminiAdapter(), new OpenAIResponsesAdapter()]) {
    test(`retained ${adapter.protocol} SSE from the native adapter has the same ID and usage, without tool authorization`, async () => {
        const { attempt, response } = await nativeResponse(adapter);
        const retained = await normalizeRetainedProviderResponse(attempt, response.raw);
        assert.ok(retained, 'native SSE should be eligible for accounting reconciliation');
        assert.equal(retained.providerResponseId, response.providerResponseId);
        assert.deepEqual(retained.usage, response.usage);
        assert.equal(retained.canExecuteTools, false);
    });
}

for (const [scenario, alter] of [
    ['terminal marker only', raw => ({ ...raw, body: done })],
    ['invalid SSE JSON', raw => ({ ...raw, body: 'data: {invalid-json}\r\n\r\n' + raw.body })],
    ['mismatched event count', raw => ({ ...raw, stream: { ...raw.stream, eventCount: raw.stream.eventCount + 1 } })],
    ['response ID from another body', raw => ({ ...raw, json: { ...raw.json, id: 'different-response' } })],
    ['usage from another body', raw => ({ ...raw, json: { ...raw.json,
        usage: { ...raw.json.usage, completion_tokens: 3, total_tokens: 11 } } })],
]) {
    test(`retained SSE rejects ${scenario} instead of settling from the cached JSON`, async () => {
        const { attempt, response } = await nativeResponse(new CompatibleChatAdapter());
        const retained = await normalizeRetainedProviderResponse(attempt, alter(response.raw));
        assert.ok(retained === null, 'unproven original must keep the reservation');
    });
}

test('retained Progrok SSE does not accept a compatible_chat protocol label', async () => {
    const { attempt, response } = await nativeResponse(new ProgrokAdapter());
    const retained = await normalizeRetainedProviderResponse(attempt, {
        ...response.raw, stream: { ...response.raw.stream, protocol: 'compatible_chat' },
    });
    assert.ok(retained === null, 'protocol must match the native parser and the original attempt');
});

test('reconciliation of stored Progrok SSE bills once, keeps unproven reservations and does not publish a result', async () => {
    const { MemoryCatalogPort } = await import('../../../src/agent-server/models/catalog.ts');
    const { createAgentRuntime } = await import('../../../src/agent-server/runtime.ts');
    const { createAgentServices } = await import('../../../src/agent-server/server-services.ts');
    const { createAgentProviderPorts, openAgentStore } = await import('../../../src/agent-server/storage/index.ts');
    const root = await mkdtemp(join(tmpdir(), 'recovery-1214-retained-'));
    let store;
    let runtime;
    let services;
    try {
        store = await openAgentStore({ dataDir: join(root, 'store'), maxObjectBytes: 8192 });
        runtime = createAgentRuntime({ store, cleanupGraceMs: 30 });
        const client = { principalId: 'retained-fixture-owner', clientId: 'retained-fixture-client' };
        services = await createAgentServices({ store, runtime, catalogPort: new MemoryCatalogPort(), sharedServices: [],
            authority: { dataDir: root, runtimeDir: join(root, 'runtime'), principalId: client.principalId,
                credentialRef: 'synthetic-only', secret: Buffer.alloc(32), endpoint: 'synthetic-only' } });
        const { journal, accountingPort } = createAgentProviderPorts(store);
        const conversationId = randomUUID(), runId = randomUUID(), roundId = randomUUID(), stepId = randomUUID();
        const now = new Date().toISOString(), deadlineAt = new Date(Date.now() + 60_000).toISOString();
        const conversationKey = { conversationId, kind: 'conversation', id: conversationId };
        const runKey = { conversationId, kind: 'run', id: runId };
        await accountingPort.createBudget({ rootBudgetId: runId, currency: 'USD', maxCostMicros: 1000, maxModelCalls: 8,
            maxOutputTokens: 32, deadlineAt, sourceRef: 'synthetic-only' });
        await store.commitTransition({ expected: [{ key: conversationKey, revision: null }, { key: runKey, revision: null }],
            records: [{ key: conversationKey, revision: 1, value: { conversationId, principalId: client.principalId, state: 'open',
                retention: { mode: 'archive', lastRunEnd: null, lastClose: null, expiresAt: null, activeRuns: 1 }, createdAt: now,
                updatedAt: now, historyEpoch: 1, appendSeq: 0, viewRevision: 0, workspaceRevision: 0, runEpoch: 1,
                eventGeneration: randomUUID(), eventSeq: '0', policyRevision: 1, activeRunId: runId, options: {} } },
            { key: runKey, revision: 1, value: { conversationId, runId, rootRunId: runId, parentRunId: null, kind: 'task', runEpoch: 1,
                state: 'running', phase: 'awaiting_response', effectState: 'none', cleanupState: 'pending', activeRoundId: roundId,
                activeStepId: stepId, pendingInteractionIds: [], budget: { rootBudgetId: runId }, resultStatus: null, stopReason: null,
                deadlineAt, createdAt: now, updatedAt: now } }] });
        const attemptIds = [];
        for (const original of ['complete', 'terminal_only', 'missing']) {
            const { attempt, response } = await nativeResponse(new ProgrokAdapter(), {
                ...versions, conversationId, runId, roundId, stepId, actionId: randomUUID(), appendSeq: 0, viewRevision: 0, workspaceRevision: 0,
            });
            attemptIds.push(attempt.attemptId);
            assert.equal((await journal.prepareAttempt(attempt, { currency: 'USD', amountMicros: 100, reliable: true,
                source: 'fixture', sourceRef: 'synthetic-only' })).status, 'send');
            if (original !== 'missing') {
                const raw = original === 'complete' ? response.raw : { ...response.raw, body: done };
                await assert.rejects(journal.commitResponse(attempt, { ...response, raw,
                    blocks: [{ type: 'text', text: 'oversized normalized fixture '.repeat(1000) }] }),
                error => ['MEDIA_CODEC_LIMIT', 'STORAGE_CONTENT_LIMIT'].includes(error.code));
            }
            await journal.recordFailure(attempt, { acceptance: 'unknown', error: { code: 'E_RESULT_UNKNOWN',
                message: 'synthetic-only', retryable: false, mayHaveStarted: true } });
            assert.equal(Boolean((await journal.readAttempt(attempt.attemptId)).rawResponseArtifact), original !== 'missing');
        }
        const control = await runtime.dispatch('server.claimControl', { clientCommandId: randomUUID(), scope: 'server' }, client);
        assert.equal(control.ok, true, JSON.stringify(control));
        const reconcile = () => services.dispatch('budgets.reconcileResponses', { clientCommandId: randomUUID(),
            controlLeaseId: control.data.controlLeaseId, controlEpoch: control.data.controlEpoch, attemptIds }, client);
        for (const status of ['reconciled', 'already_reconciled']) {
            const result = await reconcile();
            assert.equal(result.ok, true, JSON.stringify(result));
            assert.deepEqual(result.data.items.map(item => item.status), [status, 'retained', 'retained']);
        }
        const finance = await accountingPort.read(runId);
        assert.equal(finance.budget.spentMicros, 3);
        assert.equal(finance.budget.heldMicros, 200);
        assert.equal(finance.charges.length, 1);
        for (const attemptId of attemptIds) {
            const stored = await journal.readAttempt(attemptId);
            assert.equal(stored.toolsAuthorized, false);
            assert.equal(stored.response, undefined);
        }
    } finally {
        try {
            try { await services?.close(); }
            finally { await runtime?.close(); }
        } finally {
            try { await store?.close(); }
            finally {
                assert.equal(dirname(resolve(root)), resolve(tmpdir()));
                assert.ok(basename(root).startsWith('recovery-1214-retained-'));
                await rm(root, { recursive: true, force: true });
            }
        }
    }
});
