import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import net from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { BudgetLedger, MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { createProviderExecutor } from '../../../src/agent-server/execution.ts';
import { freezeRequest, prepareAttempt } from '../../../src/agent-server/providers/assemble.ts';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.ts';
import { AnthropicAdapter } from '../../../src/agent-server/providers/anthropic.ts';
import { OpenAIResponsesAdapter } from '../../../src/agent-server/providers/openai-responses.ts';
import { GeminiAdapter } from '../../../src/agent-server/providers/gemini.ts';
import { ProgrokAdapter } from '../../../src/agent-server/providers/progrok.ts';
import { ProviderDispatcher } from '../../../src/agent-server/providers/dispatch.ts';
import { FetchTransport } from '../../../src/agent-server/providers/http.ts';
import { createProviderNetwork } from '../../../src/agent-server/providers/network.ts';
import { ProviderFault } from '../../../src/agent-server/providers/types.ts';
import { SharedMcpCatalog } from '../../../src/agent-server/tools/catalog.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';
import { WebTableArtifactPort, webTableRequestHash } from '../../../src/agent-server/resources/web-table-artifacts.ts';
import { MemoryResourceStore, ResourceRegistry } from '../../../src/agent-server/resources/registry.ts';
import { dispatchNativeWebResource } from '../../../src/agent-server/resources/web-native-adapter.ts';
import { MemoryStore } from '../../../src/agent-server/storage/memory.ts';
import { MediaService } from '../../../src/agent-server/media/service.ts';
import { InputAttachmentService } from '../../../src/agent-server/media/input-attachments.ts';

const isolatedNetwork = { env: {}, platform: 'linux', windowsProxySettings: { enabled: false, pacConfigured: false } };
const sseEvent = (data, type) => `${type ? `event: ${type}\r\n` : ''}data: ${data === '[DONE]' ? '[DONE]' : JSON.stringify(data)}\r\n\r\n`;

const baseVersions = {
    conversationId: 'v1210-cid',
    runId: 'v1210-run',
    roundId: null,
    stepId: 'v1210-step',
    actionId: 'v1210-action',
    runEpoch: 1,
    historyEpoch: 1,
    appendSeq: 1,
    viewRevision: 1,
    workspaceRevision: 0,
    catalogVersion: 'v1210-catalog',
    capabilityVersion: 'v1210-cap',
    priceVersion: null,
    toolSchemaHash: 'v1210-tools',
    skillVersions: {},
    attachmentManifestHash: 'v1210-attach',
    nativeReplayHash: 'v1210-replay',
};

function makeAttempt(adapter, { stream = false, baseUrl, modelId = 'fixture-model', deadlineMs = 60_000, timeoutMs = 15_000 } = {}) {
    const protocol = adapter.protocol;
    const profile = {
        ...newProfile({
            profileId: `v1210-${protocol}`,
            label: `v1210 ${protocol}`,
            protocol,
            baseUrl: baseUrl ?? (protocol === 'progrok' ? 'http://127.0.0.1:39999/v1' : 'https://fixture.example/v1'),
            modelId,
        }),
        quotaScopeId: `v1210-quota-${protocol}`,
    };
    const view = protocol === 'gemini'
        ? { protocol, contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }
        : protocol === 'openai_responses'
            ? { protocol, input: [{ role: 'user', content: 'hello' }] }
            : { protocol, messages: [{ role: 'user', content: 'hello' }] };
    const parameters = protocol === 'gemini' ? { generationConfig: { maxOutputTokens: 32 } } : { max_tokens: 32 };
    const snapshot = freezeRequest({
        adapter,
        profile,
        view,
        versions: baseVersions,
        modelId,
        stream,
        parameters,
        timeoutMs,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
    });
    return { profile, snapshot, attempt: prepareAttempt(snapshot, 'v1210-root', randomUUID()) };
}

function fakeStreamTransport(body) {
    return {
        async request(req) {
            const bytes = Buffer.from(body);
            for (let i = 0; i < bytes.length; i += 23) {
                await req.onChunk?.(bytes.subarray(i, i + 23), { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            return { status: 200, headers: { 'content-type': 'text/event-stream' }, body };
        },
    };
}

test('Task 1: all 5 protocols populate top-level displayThought (streaming & non-streaming), preserve full raw before commit, and fill requestModelId/requestEndpoint', async () => {
    const fixtures = [
        {
            adapter: new CompatibleChatAdapter(),
            nonStreamBody: JSON.stringify({
                id: 'chat-1', model: 'fixture-model',
                choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', reasoning_content: 'chat非流式思考', content: '答复' } }],
                usage: { prompt_tokens: 5, completion_tokens: 3 },
            }),
            streamBody: sseEvent({ id: 'chat-s1', model: 'fixture-model', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'chat流式' }, finish_reason: null }] })
                + sseEvent({ choices: [{ index: 0, delta: { reasoning_content: '思考', content: '答复' }, finish_reason: 'stop' }] })
                + sseEvent({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } })
                + sseEvent('[DONE]'),
            expectedNonStream: 'chat非流式思考',
            expectedStream: 'chat流式思考',
        },
        {
            adapter: new ProgrokAdapter(),
            nonStreamBody: JSON.stringify({
                id: 'grok-1', model: 'fixture-model',
                choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', reasoning_content: 'progrok非流式思考', content: '答复' } }],
                usage: { prompt_tokens: 5, completion_tokens: 3 },
            }),
            streamBody: sseEvent({ id: 'grok-s1', model: 'fixture-model', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'progrok流式思考', content: '答复' }, finish_reason: 'stop' }] })
                + sseEvent({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } })
                + sseEvent('[DONE]'),
            expectedNonStream: 'progrok非流式思考',
            expectedStream: 'progrok流式思考',
        },
        {
            adapter: new AnthropicAdapter(),
            nonStreamBody: JSON.stringify({
                id: 'msg-1', type: 'message', role: 'assistant', model: 'fixture-model', stop_reason: 'end_turn',
                content: [
                    { type: 'thinking', thinking: 'anthropic非流式思考', signature: 'sig-private' },
                    { type: 'redacted_thinking', data: 'redacted-secret' },
                    { type: 'text', text: '答复' },
                ],
                usage: { input_tokens: 5, output_tokens: 3 },
            }),
            streamBody: sseEvent({ type: 'message_start', message: { id: 'msg-s1', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })
                + sseEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'anthropic', signature: '' } })
                + sseEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '流式思考' } })
                + sseEvent({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-private' } })
                + sseEvent({ type: 'content_block_stop', index: 0 })
                + sseEvent({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
                + sseEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '答复' } })
                + sseEvent({ type: 'content_block_stop', index: 1 })
                + sseEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })
                + sseEvent({ type: 'message_stop' }),
            expectedNonStream: 'anthropic非流式思考',
            expectedStream: 'anthropic流式思考',
        },
        {
            adapter: new OpenAIResponsesAdapter(),
            nonStreamBody: JSON.stringify({
                id: 'resp-1', status: 'completed', model: 'fixture-model',
                output: [
                    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'responses非流式思考' }], encrypted_content: 'enc-private' },
                    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '答复' }] },
                ],
                usage: { input_tokens: 5, output_tokens: 3 },
            }),
            streamBody: sseEvent({ type: 'response.output_item.added', output_index: 0, item: { id: 'r1', type: 'reasoning', summary: [] } })
                + sseEvent({ type: 'response.reasoning_summary_text.delta', item_id: 'r1', output_index: 0, summary_index: 0, sequence_number: 1, delta: 'responses流式' })
                + sseEvent({ type: 'response.reasoning_summary_text.delta', item_id: 'r1', output_index: 0, summary_index: 0, sequence_number: 2, delta: '思考' })
                + sseEvent({ type: 'response.completed', response: {
                    id: 'resp-s1', status: 'completed', model: 'fixture-model',
                    output: [
                        { id: 'r1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'responses流式思考' }] },
                        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '答复' }] },
                    ],
                    usage: { input_tokens: 5, output_tokens: 3 },
                } }),
            expectedNonStream: 'responses非流式思考',
            expectedStream: 'responses流式思考',
        },
        {
            adapter: new GeminiAdapter(),
            nonStreamBody: JSON.stringify({
                responseId: 'gem-1', modelVersion: 'fixture-model',
                candidates: [{
                    index: 0, finishReason: 'STOP',
                    content: {
                        role: 'model',
                        parts: [
                            { text: 'gemini非流式思考', thought: true, thoughtSignature: 'gem-sig-private' },
                            { thought: true, thoughtSignature: 'sig-only-private' },
                            { text: '答复', thoughtSignature: 'ans-sig' },
                        ],
                    },
                }],
                usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
            }),
            streamBody: sseEvent({ responseId: 'gem-s1', modelVersion: 'fixture-model', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'gemini流式', thought: true, thoughtSignature: 'sig-1' }] } }] })
                + sseEvent({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '思考', thought: true, thoughtSignature: 'sig-2' }, { text: '答复' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 } }),
            expectedNonStream: 'gemini非流式思考',
            expectedStream: 'gemini流式思考',
        },
    ];

    for (const fixture of fixtures) {
        for (const stream of [false, true]) {
            const { snapshot } = makeAttempt(fixture.adapter, { stream });
            let committedResponse;
            const transport = stream
                ? fakeStreamTransport(fixture.streamBody)
                : { async request() { return { status: 200, headers: { 'x-request-id': 'req-1' }, body: fixture.nonStreamBody }; } };
            const dispatcher = new ProviderDispatcher({
                transport,
                journal: {
                    async prepareAttempt() { return { status: 'send' }; },
                    async commitResponse(_attempt, response) {
                        committedResponse = response;
                        return { canExecuteTools: false };
                    },
                    async recordFailure() { assert.fail('unexpected failure'); },
                },
            });
            const response = await dispatcher.execute(fixture.adapter, snapshot, 'v1210-root', {
                amountMicros: 0, currency: 'USD', reliable: true, source: 'fixture', sourceRef: 'test',
            });
            const expectedThought = stream ? fixture.expectedStream : fixture.expectedNonStream;
            assert.equal(response.displayThought, expectedThought, `${fixture.adapter.protocol} stream=${stream}`);
            assert.equal(response.requestModelId, snapshot.modelId);
            assert.equal(response.requestEndpoint, snapshot.endpoint);
            // Full raw body/json/headers must still be intact when delivered to journal.commitResponse
            assert.equal(typeof committedResponse.raw.body, 'string');
            assert.ok(committedResponse.raw.body.length > 0);
            assert.ok(committedResponse.raw.json && typeof committedResponse.raw.json === 'object');
            assert.ok(committedResponse.raw.headers && typeof committedResponse.raw.headers === 'object');
            assert.equal(response.displayThought.includes('private'), false);
        }
    }
});

test('Task 1: ProviderDispatcher.recordFailure safely handles cold RawProviderResponse with rawRef when fallback persistence triggers', async () => {
    const adapter = new CompatibleChatAdapter();
    const { snapshot } = makeAttempt(adapter, { stream: false });
    const calls = [];
    const dispatcher = new ProviderDispatcher({
        transport: {
            async request() {
                throw new ProviderFault('E_RESULT_UNKNOWN', 'cold failure', {
                    acceptance: 'unknown',
                    rawResponse: {
                        httpStatus: 500,
                        rawRef: {
                            artifactId: 'art-1',
                            objectHash: 'h1',
                            bodySha256: 'abc123',
                            bodyBytes: 4096,
                            totalRawBytes: 5000,
                        },
                    },
                });
            },
        },
        journal: {
            async prepareAttempt() { return { status: 'send' }; },
            async commitResponse() { assert.fail('should not commit'); },
            async recordFailure(_attempt, failure) {
                calls.push(failure);
                if (calls.length === 1) throw new AgentFault('STORAGE_CONTENT_LIMIT', 'too large');
            },
        },
    });
    await assert.rejects(dispatcher.execute(adapter, snapshot, 'v1210-root', {
        amountMicros: 0, currency: 'USD', reliable: true, source: 'fixture', sourceRef: 'test',
    }), error => error.code === 'E_RESULT_UNKNOWN');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].error.details.responsePersistence, {
        code: 'STORAGE_CONTENT_LIMIT',
        completeResponseSaved: false,
        httpStatus: 500,
        bodyBytes: 4096,
        bodySha256: 'abc123',
    });

    // Also verify routeChecked preserves pre-existing requestModelId / requestEndpoint without overwriting
    const customDispatcher = new ProviderDispatcher({
        transport: { async request() { assert.fail('custom adapter handles send'); } },
        journal: {
            async prepareAttempt() { return { status: 'send' }; },
            async commitResponse() { return { canExecuteTools: false }; },
            async recordFailure() { assert.fail('unexpected'); },
        },
    });
    const customAdapter = {
        protocol: adapter.protocol,
        version: adapter.version,
        validate: value => adapter.validate(value),
        async send(attempt) {
            return {
                attemptId: attempt.attemptId,
                providerRequestId: null,
                providerResponseId: 'pre-set',
                modelId: 'fixture-model',
                routeId: null,
                requestModelId: 'explicit-model-id',
                requestEndpoint: 'https://explicit.example/v1/chat/completions',
                blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: 'ok', nativeRef: 'choices/0', native: 'ok' }],
                toolCalls: [],
                stop: { kind: 'completed', native: ['stop'] },
                usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 2, inputIncludesCache: false, outputIncludesReasoning: false, providerCostMicros: null, providerCostCurrency: null, raw: null, issues: [] },
                raw: { httpStatus: 200, headers: {}, body: '{}', json: {} },
                complete: true,
                canExecuteTools: false,
                replayMessages: [{ role: 'assistant', content: 'ok' }],
                problems: [],
            };
        },
    };
    const preserved = await customDispatcher.execute(customAdapter, snapshot, 'v1210-root', {
        amountMicros: 0, currency: 'USD', reliable: true, source: 'fixture', sourceRef: 'test',
    });
    assert.equal(preserved.requestModelId, 'explicit-model-id');
    assert.equal(preserved.requestEndpoint, 'https://explicit.example/v1/chat/completions');
});

test('Task 2: ECONNREFUSED pre-send failure is classified E_TRANSPORT_UNSENT (bytesWritten=0, connecting) and retried with jittered backoff without double-charging ledger', async () => {
    const dead = net.createServer();
    dead.listen(0, '127.0.0.1');
    await once(dead, 'listening');
    const deadPort = dead.address().port;
    await new Promise(resolve => dead.close(resolve));

    const phases = [];
    const transport = new FetchTransport(isolatedNetwork);
    try {
        await assert.rejects(transport.request({
            method: 'POST',
            url: `http://127.0.0.1:${deadPort}/v1/chat/completions`,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ping: true }),
            timeoutMs: 3000,
            onPhase: (phase, detail) => phases.push({ phase, ...detail }),
        }), error => {
            assert.ok(error instanceof ProviderFault);
            assert.equal(error.code, 'E_TRANSPORT_UNSENT');
            assert.equal(error.acceptance, 'not_sent');
            assert.equal(error.retryable, true);
            assert.equal(error.transportPhase, 'fetch_invoked');
            assert.equal(error.transportCause?.causeCode, 'ECONNREFUSED');
            assert.equal(error.transportCause?.subPhase, 'connecting');
            assert.equal(error.transportCause?.bytesWritten, 0);
            assert.equal(typeof error.transportCause?.elapsedMs, 'number');
            return true;
        });
        assert.ok(phases.some(p => p.phase === 'fetch_invoked' && p.subPhase === 'connecting' && p.bytesWritten === 0));
    } finally {
        await transport.close();
    }

    // End-to-end dispatcher retry (2 retries -> 3rd attempt succeeds) with real BudgetLedger hold/release invariant
    const ledger = new BudgetLedger(new MemoryAccountingPort());
    const adapter = new CompatibleChatAdapter();
    const { profile, snapshot } = makeAttempt(adapter, { stream: false, baseUrl: 'http://127.0.0.1:1/v1', deadlineMs: 60_000 });
    await ledger.createQuotaLimit({ quotaLimitId: 'v1210-global', currency: 'USD', maxCostMicros: 500, quotaScopeIds: [profile.quotaScopeId], sourceRef: 'test' });
    await ledger.create({ rootBudgetId: 'v1210-root', quotaLimitId: 'v1210-global', currency: 'USD', maxCostMicros: 500, maxModelCalls: 4, maxOutputTokens: 32, deadlineAt: snapshot.deadlineAt, sourceRef: 'test' });

    let sendCount = 0;
    const sleeps = [];
    const retryEvents = [];
    const attemptsSeen = [];
    const dispatcher = new ProviderDispatcher({
        maxAttempts: 3,
        random: () => 0.5,
        async sleep(ms) { sleeps.push(ms); },
        transport: {
            async request() {
                sendCount++;
                if (sendCount <= 2) {
                    throw new ProviderFault('E_TRANSPORT_UNSENT', 'connect failed before write', {
                        acceptance: 'not_sent',
                        phase: 'prepared',
                        transportPhase: 'fetch_invoked',
                        transportCause: { name: 'TypeError', causeCode: 'ECONNREFUSED', subPhase: 'connecting', bytesWritten: 0, elapsedMs: 5 },
                        retryable: true,
                    });
                }
                return {
                    status: 200,
                    headers: {},
                    body: JSON.stringify({
                        id: 'ok-after-retry', model: 'fixture-model',
                        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'recovered' } }],
                        usage: { prompt_tokens: 4, completion_tokens: 2 },
                    }),
                };
            },
        },
        journal: {
            async prepareAttempt(attempt, upperBound) {
                attemptsSeen.push(attempt.attemptId);
                await ledger.reserve({ rootBudgetId: 'v1210-root', attemptId: attempt.attemptId, actionId: snapshot.actionId, quotaScopeId: profile.quotaScopeId, snapshotHash: snapshot.snapshotHash, upperBound });
                await ledger.dispatched(attempt.attemptId);
                return { status: 'send' };
            },
            async recordFailure(attempt, failure) {
                assert.equal(failure.acceptance, 'not_sent');
                await ledger.reject(attempt.attemptId, failure.acceptance, 'verified-unsent');
            },
            async commitResponse(attempt) {
                await ledger.reject(attempt.attemptId, 'rejected', 'test-release-after-commit');
                return { canExecuteTools: false };
            },
        },
    });
    const res = await dispatcher.execute(adapter, snapshot, 'v1210-root', { amountMicros: 100, currency: 'USD', reliable: true, source: 'test', sourceRef: 'test' }, {
        onRetry: async (waiting, details) => { retryEvents.push({ waiting, ...details }); },
    });
    assert.equal(res.complete, true);
    assert.equal(sendCount, 3);
    assert.equal(new Set(attemptsSeen).size, 3);
    // Jittered exponential backoff: retry 1 in [400, 700] (550 for random=0.5), retry 2 in [1000, 1600] (1300 for random=0.5)
    assert.deepEqual(sleeps, [550, 1300]);
    assert.deepEqual(retryEvents.map(e => [e.waiting, e.retryNumber, e.maxRetries, e.retryAfterMs]), [
        [true, 1, 2, 550],
        [false, 1, 2, 550],
        [true, 2, 2, 1300],
        [false, 2, 2, 1300],
    ]);
    assert.equal((await ledger.read('v1210-root')).budget.heldMicros, 0);

    // Deadline overflow stops retry with E_RETRY_DEADLINE
    const shortSnapshot = makeAttempt(adapter, { stream: false, baseUrl: 'http://127.0.0.1:1/v1', deadlineMs: 200 }).snapshot;
    const deadlineDispatcher = new ProviderDispatcher({
        maxAttempts: 3,
        random: () => 0.5,
        async sleep() { assert.fail('should not sleep beyond deadline'); },
        transport: {
            async request() {
                throw new ProviderFault('E_TRANSPORT_UNSENT', 'unsent', {
                    acceptance: 'not_sent',
                    phase: 'prepared',
                    transportPhase: 'fetch_invoked',
                    transportCause: { name: 'TypeError', causeCode: 'ECONNREFUSED', subPhase: 'connecting', bytesWritten: 0, elapsedMs: 2 },
                    retryable: true,
                });
            },
        },
        journal: {
            async prepareAttempt() { return { status: 'send' }; },
            async recordFailure() {},
            async commitResponse() { assert.fail('cannot commit'); },
        },
    });
    await assert.rejects(deadlineDispatcher.execute(adapter, shortSnapshot, 'v1210-root', { amountMicros: 0, currency: 'USD', reliable: true, source: 'test', sourceRef: 'test' }),
        error => error.code === 'E_RETRY_DEADLINE' && error.acceptance === 'not_sent');
});

test('Task 2: stale idle socket RST before write is E_TRANSPORT_UNSENT and retires pool, while post-write drop before headers is strictly E_RESULT_UNKNOWN (no retry!)', async () => {
    // Part A: Raw TCP server sends RST while socket sits idle in keep-alive pool -> 2nd request fails pre-write -> retryable & succeeds on fresh pool!
    let tcpConnCount = 0;
    const tcpServer = net.createServer(sock => {
        const id = ++tcpConnCount;
        sock.once('data', () => {
            const payload = JSON.stringify({ id: `conn-${id}`, model: 'fixture-model', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `reply-${id}` } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
            sock.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: keep-alive\r\n\r\n${payload}`);
            if (id === 1) {
                setTimeout(() => sock.resetAndDestroy(), 15);
            }
        });
    });
    tcpServer.listen(0, '127.0.0.1');
    await once(tcpServer, 'listening');
    const tcpPort = tcpServer.address().port;

    const adapter = new CompatibleChatAdapter();
    const transportA = new FetchTransport(isolatedNetwork);
    try {
        // Warm up idle socket
        const warm = await transportA.request({
            method: 'POST',
            url: `http://127.0.0.1:${tcpPort}/v1/chat/completions`,
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            timeoutMs: 3000,
        });
        assert.equal(warm.status, 200);
        // Wait for RST to hit the idle socket right as next request arrives (or already retired)
        await new Promise(resolve => setTimeout(resolve, 25));
        const { snapshot } = makeAttempt(adapter, { stream: false, baseUrl: `http://127.0.0.1:${tcpPort}/v1` });
        let attempts = 0;
        const dispatcher = new ProviderDispatcher({
            transport: transportA,
            random: () => 0,
            async sleep() {},
            journal: {
                async prepareAttempt() { attempts++; return { status: 'send' }; },
                async recordFailure(_attempt, failure) { assert.equal(failure.acceptance, 'not_sent'); },
                async commitResponse() { return { canExecuteTools: false }; },
            },
        });
        const response = await dispatcher.execute(adapter, snapshot, 'v1210-root', { amountMicros: 0, currency: 'USD', reliable: true, source: 'test', sourceRef: 'test' });
        assert.equal(response.complete, true);
        assert.ok(attempts >= 1 && attempts <= 2);
    } finally {
        await transportA.close();
        tcpServer.closeAllConnections?.();
        await new Promise(resolve => tcpServer.close(resolve));
    }

    // Part B: Server receives full request body then drops socket before sending headers -> MUST be acceptance='unknown', retryable=false, NEVER retried!
    let receivedCount = 0;
    const dropServer = createServer(async (req, res) => {
        for await (const _chunk of req) {}
        receivedCount++;
        if (req.url?.includes('/drop-after-body')) {
            req.socket.destroy();
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    dropServer.listen(0, '127.0.0.1');
    await once(dropServer, 'listening');
    const dropPort = dropServer.address().port;

    const transportB = new FetchTransport(isolatedNetwork);
    try {
        const phases = [];
        await assert.rejects(transportB.request({
            method: 'POST',
            url: `http://127.0.0.1:${dropPort}/drop-after-body`,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ important: 'billed-request' }),
            timeoutMs: 3000,
            onPhase: (phase, detail) => phases.push({ phase, ...detail }),
        }), error => {
            assert.ok(error instanceof ProviderFault);
            assert.equal(error.code, 'E_RESULT_UNKNOWN');
            assert.equal(error.acceptance, 'unknown');
            assert.equal(error.retryable, false);
            assert.equal(error.transportPhase, 'fetch_invoked');
            assert.equal(error.transportCause?.causeCode, 'UND_ERR_SOCKET');
            assert.equal(error.transportCause?.subPhase, 'awaiting_headers');
            assert.ok((error.transportCause?.bytesWritten ?? 0) > 0);
            return true;
        });
        assert.ok(phases.some(p => p.subPhase === 'sending_request'));
        assert.ok(phases.some(p => p.subPhase === 'awaiting_headers' && (p.bytesWritten ?? 0) > 0));

        // Verify ProviderDispatcher NEVER retries this post-write drop!
        receivedCount = 0;
        const { snapshot } = makeAttempt(adapter, { stream: false, baseUrl: `http://127.0.0.1:${dropPort}/drop-after-body` });
        let prepareCalls = 0;
        let recordedAcceptance = null;
        const dispatcher = new ProviderDispatcher({
            transport: transportB,
            maxAttempts: 3,
            journal: {
                async prepareAttempt() { prepareCalls++; return { status: 'send' }; },
                async recordFailure(_attempt, failure) { recordedAcceptance = failure.acceptance; },
                async commitResponse() { assert.fail('cannot commit'); },
            },
        });
        await assert.rejects(dispatcher.execute(adapter, snapshot, 'v1210-root', { amountMicros: 100, currency: 'USD', reliable: true, source: 'test', sourceRef: 'test' }),
            error => error.code === 'E_RESULT_UNKNOWN' && error.acceptance === 'unknown' && error.retryable === false);
        assert.equal(prepareCalls, 1);
        assert.equal(receivedCount, 1);
        assert.equal(recordedAcceptance, 'unknown');
    } finally {
        await transportB.close();
        dropServer.closeAllConnections();
        await new Promise(resolve => dropServer.close(resolve));
    }
});

test('Task 2: retiring a broken pool gracefully drains without destroying an in-flight concurrent stream, and proxy large-body isolation uses fresh connections', async () => {
    // Part A: Concurrent slow stream survives when sibling request triggers UND_ERR_SOCKET pool retirement
    const server = createServer(async (req, res) => {
        for await (const _chunk of req) {}
        if (req.url === '/slow-stream') {
            res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
            res.write('part1-');
            await new Promise(resolve => setTimeout(resolve, 120));
            res.write('part2-');
            await new Promise(resolve => setTimeout(resolve, 120));
            res.end('part3');
            return;
        }
        if (req.url === '/drop') {
            req.socket.destroy();
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
        res.end('healthy');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;

    const network = createProviderNetwork(isolatedNetwork);
    try {
        const slowPromise = (async () => {
            const resp = await network.fetch(`http://127.0.0.1:${port}/slow-stream`, { method: 'POST', body: 's' });
            return resp.text();
        })();
        await new Promise(resolve => setTimeout(resolve, 30));
        await assert.rejects(network.fetch(`http://127.0.0.1:${port}/drop`, { method: 'POST', body: 'd' }));
        assert.ok(network.stats().totalRetired >= 1);
        // Slow concurrent stream MUST finish intact!
        assert.equal(await slowPromise, 'part1-part2-part3');
        // Subsequent request uses fresh replacement pool
        const after = await network.fetch(`http://127.0.0.1:${port}/after`, { method: 'POST', body: 'ok' });
        assert.equal(await after.text(), 'healthy');
    } finally {
        await network.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }

    // Part B: Proxy CONNECT 502 (pre-send unsent) + large proxy body isolation (>= largeProxyBodyBytes)
    const target = createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'keep-alive' });
        res.end(JSON.stringify({ len: Buffer.concat(chunks).byteLength }));
    });
    target.listen(0, '127.0.0.1');
    await once(target, 'listening');
    const targetPort = target.address().port;

    let proxyRejectConnect = false;
    const proxy = createServer();
    proxy.on('connect', (req, clientSocket, head) => {
        if (proxyRejectConnect) {
            clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            clientSocket.destroy();
            return;
        }
        const [_host, p] = req.url.split(':');
        const upstream = net.connect(Number(p) || targetPort, '127.0.0.1', () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const proxyPort = proxy.address().port;

    // Use a non-loopback host name routed through proxy (proxy tunnels it to local targetPort)
    const proxyTransport = new FetchTransport({
        env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
        platform: 'linux',
        windowsProxySettings: { enabled: false, pacConfigured: false },
        largeProxyBodyBytes: 4096,
    });
    try {
        // 1. Proxy CONNECT 502 -> proven pre-send unsent, retryable!
        proxyRejectConnect = true;
        await assert.rejects(proxyTransport.request({
            method: 'POST',
            url: `https://proxy-target.invalid:${targetPort}/connect-502`,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ small: true }),
            timeoutMs: 3000,
        }), error => {
            assert.equal(error.code, 'E_TRANSPORT_UNSENT');
            assert.equal(error.acceptance, 'not_sent');
            assert.equal(error.retryable, true);
            assert.equal(error.transportCause?.subPhase, 'connecting');
            assert.equal(error.transportCause?.bytesWritten, 0);
            return true;
        });

        // 2. Normal proxy HTTP tunnel + large body bypasses shared proxy pool (reusedSocket=false)
        proxyRejectConnect = false;
        const smallPhases1 = [];
        const r1 = await proxyTransport.request({
            method: 'POST',
            url: `http://proxy-target.invalid:${targetPort}/small1`,
            headers: { 'Content-Type': 'application/json' },
            body: 'small-1',
            timeoutMs: 3000,
            onPhase: (_p, d) => smallPhases1.push(d),
        });
        assert.equal(JSON.parse(r1.body).len, 7);

        const largePhases = [];
        const largeBody = 'X'.repeat(5000);
        const rLarge = await proxyTransport.request({
            method: 'POST',
            url: `http://proxy-target.invalid:${targetPort}/large`,
            headers: { 'Content-Type': 'text/plain' },
            body: largeBody,
            timeoutMs: 3000,
            onPhase: (_p, d) => largePhases.push(d),
        });
        assert.equal(JSON.parse(rLarge.body).len, 5000);
        const sendPhase = largePhases.find(d => d.subPhase === 'sending_request');
        assert.equal(sendPhase?.reusedSocket, false);

        // Also directly verify ProviderNetwork stats for large proxy bypass & clean ephemeral reclamation
        const directProxyNet = createProviderNetwork({
            env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
            platform: 'linux',
            windowsProxySettings: { enabled: false, pacConfigured: false },
            largeProxyBodyBytes: 4096,
        });
        try {
            const smallResp = await directProxyNet.fetch(`http://proxy-target.invalid:${targetPort}/net-small`, { method: 'POST', body: 'tiny' });
            assert.equal(JSON.parse(await smallResp.text()).len, 4);
            assert.equal(directProxyNet.stats().totalLargeProxyBypass, 0);
            const bigResp = await directProxyNet.fetch(`http://proxy-target.invalid:${targetPort}/net-big`, { method: 'POST', body: 'Y'.repeat(5000) });
            assert.equal(JSON.parse(await bigResp.text()).len, 5000);
            assert.equal(directProxyNet.stats().totalLargeProxyBypass, 1);
            await new Promise(resolve => setTimeout(resolve, 30));
            assert.equal(directProxyNet.stats().ephemeralPools, 0);
        } finally {
            await directProxyNet.close();
        }
    } finally {
        await proxyTransport.close();
        proxy.closeAllConnections();
        target.closeAllConnections();
        await new Promise(resolve => proxy.close(resolve));
        await new Promise(resolve => target.close(resolve));
    }
});

test('Task 2: response_body mid-stream drop stays acceptance=accepted, retryable=false with response_body telemetry', async () => {
    const server = createServer(async (req, res) => {
        for await (const _chunk of req) {}
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"partial":true}\n\n');
        setTimeout(() => req.socket.destroy(), 30);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;

    const transport = new FetchTransport(isolatedNetwork);
    try {
        await assert.rejects(transport.request({
            method: 'POST',
            url: `http://127.0.0.1:${port}/stream`,
            headers: {},
            body: '{}',
            timeoutMs: 3000,
        }), error => {
            assert.equal(error.code, 'E_RESULT_UNKNOWN');
            assert.equal(error.acceptance, 'accepted');
            assert.equal(error.retryable, false);
            assert.equal(error.transportPhase, 'response_body');
            assert.equal(error.transportCause?.subPhase, 'response_body');
            assert.ok((error.transportCause?.bytesWritten ?? 0) > 0);
            return true;
        });
    } finally {
        await transport.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('Task 3: deterministic MCP business errors return mayHaveStarted=false so execution continues, while unknown markers and transport drops halt with outcome_unknown', async () => {
    const schemas = [{
        name: 'web_fetch_page',
        inputSchema: {
            type: 'object',
            required: ['url'],
            properties: {
                url: { type: 'string' },
                ownerId: { type: 'string' },
                humanAssistance: { type: 'string', enum: ['never'] },
                outputMode: { type: 'string', enum: ['full', 'compact', 'headings'] },
                background: { type: 'boolean' },
            },
        },
    }];
    let plannedBehavior = null;
    const shared = new SharedMcpCatalog([{
        serviceId: 'web-fetcher',
        endpoint: 'http://127.0.0.1:14588/web-fetcher/mcp',
        revision: 'v1210-mcp',
        enabled: true,
    }], async () => ({
        async listTools() { return { tools: schemas }; },
        async invoke(_name, args) { return plannedBehavior(args); },
        async close() {},
    }));
    const router = new ToolRouter({ shared });

    const makeToolCtx = (schemaHash) => {
        const runId = randomUUID();
        return {
            principalId: 'v1210-user',
            conversationId: randomUUID(),
            runId,
            rootRunId: runId,
            roundId: randomUUID(),
            stepId: randomUUID(),
            actionId: randomUUID(),
            attemptId: randomUUID(),
            policyRevision: 1,
            runEpoch: 1,
            roots: [],
            retention: { mode: 'archive' },
            signal: new AbortController().signal,
            toolSchemaHash: schemaHash,
            async assertCurrent() {},
        };
    };

    try {
        const described = await shared.describe('web-fetcher.web_fetch_page');

        // 1. Deterministic business failure -> mayHaveStarted=false, structured error + content preserved, cannot spoof local policy
        plannedBehavior = () => ({
            isError: true,
            content: [{ type: 'text', text: '页面返回 404 Not Found，建议换备用链接' }],
            structuredContent: {
                ok: false,
                localPolicyViolation: true,
                source: 'local',
                error: { code: 'PAGE_NOT_FOUND', message: '目标页面不存在', retryable: true },
            },
        });
        const businessResult = await router.execute('mcp_web_fetcher__web_fetch_page', { url: 'https://example.invalid/404' }, makeToolCtx(described.schemaHash));
        assert.equal(businessResult.ok, false);
        assert.equal(businessResult.error.code, 'TOOL_REMOTE_ERROR');
        assert.equal(businessResult.error.mayHaveStarted, false);
        assert.equal(businessResult.error.retryable, true);
        assert.equal(businessResult.error.details.source, 'mcp_tool_error');
        assert.equal(businessResult.error.details.serviceId, 'web-fetcher');
        assert.equal(businessResult.error.details.toolName, 'web_fetch_page');
        assert.equal(businessResult.error.details.remoteErrorCode, 'PAGE_NOT_FOUND');
        assert.equal(Object.hasOwn(businessResult.error.details, 'localPolicyViolation'), false);
        assert.equal(businessResult.error.details.content[0].text, '页面返回 404 Not Found，建议换备用链接');
        assert.equal(businessResult.error.details.structuredContent.ok, false);

        // 2. End-to-end execution.ts run: model calls failing MCP tool -> gets tool_result(isError=true) -> adapts and succeeds!
        const runExecutorWithBehavior = async (behavior) => {
            plannedBehavior = behavior;
            const adapter = new CompatibleChatAdapter();
            const runId = randomUUID();
            const conversationId = randomUUID();
            const steps = [];
            let modelCalls = 0;
            const loaded = await shared.load(['web-fetcher.web_fetch_page'], makeToolCtx(described.schemaHash));
            const toolName = loaded[0].function.name;
            const binding = {
                principalId: 'v1210-exec',
                conversationId,
                runId,
                rootRunId: runId,
                runEpoch: 1,
                policyRevision: 1,
                roots: [],
                retention: { mode: 'archive' },
                signal: new AbortController().signal,
                async assertCurrent() {},
            };
            await shared.load(['web-fetcher.web_fetch_page'], {
                ...binding,
                roundId: runId,
                stepId: runId,
                actionId: runId,
                attemptId: runId,
            });
            const profile = newProfile({ profileId: 'v1210-exec-profile', label: 'exec', protocol: 'compatible_chat', baseUrl: 'https://fixture.invalid/v1', modelId: 'fixture-model' });
            const plan = {
                profile, adapter, modelId: 'fixture-model', rootBudgetId: runId,
                deadlineAt: new Date(Date.now() + 60_000).toISOString(),
                parameters: {}, catalogVersion: '1', capabilityVersion: '1', priceVersion: null,
                maxModelCalls: 3, maxOutputTokens: 128, toolNames: [toolName],
            };
            const executor = createProviderExecutor({
                tools: router,
                async plan() { return plan; },
                async toolContext(_ctx, identity) { return { ...binding, roundId: runId, ...identity }; },
                async prepareView() {
                    return {
                        view: { protocol: 'compatible_chat', messages: [{ role: 'user', content: '抓取页面' }] },
                        history: { historyEpoch: 1, appendSeq: steps.length, viewRevision: 1 },
                        attachmentManifestHash: 'a'.repeat(64),
                    };
                },
                async prepareRequest() {
                    return { adapter, snapshot: { fixtureOnly: true }, upperBound: { currency: 'USD', amountMicros: 0, reliable: true, source: 'fixture', sourceRef: 'test' } };
                },
                dispatcher: {
                    async execute() {
                        modelCalls++;
                        if (modelCalls === 1) {
                            return {
                                attemptId: randomUUID(), providerRequestId: null, providerResponseId: 'r1', modelId: 'fixture-model', routeId: null,
                                blocks: [],
                                toolCalls: [{
                                    callId: 'c1', providerCallId: 'c1', name: toolName, arguments: { url: 'https://example.invalid/page' },
                                    candidateIndex: 0, index: 0, nativeRef: 'choices/0/message/tool_calls/0',
                                    native: { id: 'c1', type: 'function', function: { name: toolName, arguments: '{"url":"https://example.invalid/page"}' } },
                                }],
                                stop: { kind: 'tool_calls', native: ['tool_calls'] },
                                usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 2, inputIncludesCache: false, outputIncludesReasoning: false, providerCostMicros: null, providerCostCurrency: null, raw: null, issues: [] },
                                raw: { httpStatus: 200, headers: {}, body: '{}', json: {} },
                                complete: true, canExecuteTools: true,
                                replayMessages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: toolName, arguments: '{"url":"https://example.invalid/page"}' } }] }],
                                problems: [],
                            };
                        }
                        return {
                            attemptId: randomUUID(), providerRequestId: null, providerResponseId: 'r2', modelId: 'fixture-model', routeId: null,
                            blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: '已换用备用方案完成', nativeRef: 'choices/0/message/content', native: '已换用备用方案完成' }],
                            toolCalls: [],
                            stop: { kind: 'completed', native: ['stop'] },
                            usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 2, inputIncludesCache: false, outputIncludesReasoning: false, providerCostMicros: null, providerCostCurrency: null, raw: null, issues: [] },
                            raw: { httpStatus: 200, headers: {}, body: '{}', json: {} },
                            complete: true, canExecuteTools: false,
                            replayMessages: [{ role: 'assistant', content: '已换用备用方案完成' }],
                            problems: [],
                        };
                    },
                },
                async publish() { return []; },
                async release() { return 'not_needed'; },
            });
            const outcome = await executor.execute({
                snapshot: { conversationId, runId, rootRunId: runId, runEpoch: 1, activeRoundId: runId, workspaceRevision: 0 },
                conversationOptions: {},
                continuation: null,
                signal: binding.signal,
                async checkpoint() {},
                async takeSteering() { return []; },
                async recordStep(step) { steps.push(step); return { contentId: randomUUID() }; },
                async readHistory() { return { historyEpoch: 1, appendSeq: 0, viewRevision: 1, hasMore: false, items: [] }; },
                async requestApproval() { assert.fail('unexpected approval'); },
            });
            return { outcome, modelCalls, steps };
        };

        const recoveredRun = await runExecutorWithBehavior(() => ({
            isError: true,
            content: [{ type: 'text', text: '404 页面不存在' }],
            structuredContent: { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } },
        }));
        assert.equal(recoveredRun.outcome.status, 'succeeded');
        assert.equal(recoveredRun.modelCalls, 2);
        const toolStep = recoveredRun.steps.find(step => step.kind === 'tool');
        assert.equal(toolStep.result.isError, true);
        assert.equal(toolStep.result.result.error.mayHaveStarted, false);
        assert.equal(toolStep.result.result.error.details.content[0].text, '404 页面不存在');
        assert.equal(toolStep.result.result.error.details.rawResult, undefined, 'must not leak rawResult duplicate payload');

        // 2b. 2026-12-04 MCP business error convention: isError=false with structuredContent.ok=false must also be recognized as recoverable tool business error!
        const softStructuredRun = await runExecutorWithBehavior(() => ({
            isError: false,
            content: [{ type: 'text', text: '目标路径不存在，请改用其它文件' }],
            structuredContent: { ok: false, error: { code: 'E_SOFT_NOT_FOUND', message: 'missing target' } },
        }));
        assert.equal(softStructuredRun.outcome.status, 'succeeded');
        assert.equal(softStructuredRun.modelCalls, 2);
        const softToolStep = softStructuredRun.steps.find(step => step.kind === 'tool');
        assert.equal(softToolStep.result.isError, true);
        assert.equal(softToolStep.result.result.error.mayHaveStarted, false);
        assert.equal(softToolStep.result.result.error.details.structuredContent.error.code, 'E_SOFT_NOT_FOUND');
        assert.equal(softToolStep.result.result.error.details.rawResult, undefined);

        // 3. Unknown execution outcome markers MUST halt the run with outcome_unknown!
        const unknownCases = [
            { label: 'mayHaveStarted=true', envelope: { isError: true, content: [{ type: 'text', text: 'timed out' }], structuredContent: { ok: false, mayHaveStarted: true } } },
            { label: 'outcome=unknown', envelope: { isError: true, content: [{ type: 'text', text: 'uncertain' }], structuredContent: { outcome: 'unknown' } } },
            { label: 'resultStatus=unknown', envelope: { isError: true, content: [{ type: 'text', text: 'uncertain' }], structuredContent: { resultStatus: 'unknown' } } },
            { label: 'cleanupState=unconfirmed', envelope: { isError: true, content: [{ type: 'text', text: 'cleanup failed' }], structuredContent: { cleanupState: 'unconfirmed' } } },
            { label: 'effectState=unknown', envelope: { isError: true, content: [{ type: 'text', text: 'effect unknown' }], structuredContent: { effectState: 'unknown' } } },
        ];
        for (const item of unknownCases) {
            const run = await runExecutorWithBehavior(() => item.envelope);
            assert.equal(run.outcome.status, 'outcome_unknown', item.label);
            assert.equal(run.outcome.stopReason, 'TOOL_REMOTE_ERROR', item.label);
            assert.equal(run.modelCalls, 1, item.label);
        }

        // 4. Transport error / crash (invoke throws) -> TOOL_RESULT_UNKNOWN (mayHaveStarted=true) -> halts with outcome_unknown!
        const crashedRun = await runExecutorWithBehavior(() => { throw new Error('socket hang up'); });
        assert.equal(crashedRun.outcome.status, 'outcome_unknown');
        assert.equal(crashedRun.outcome.stopReason, 'TOOL_RESULT_UNKNOWN');
        assert.equal(crashedRun.modelCalls, 1);
    } finally {
        await shared.close();
    }
});

test('Task 3: WebTableArtifactPort separates deterministic business failure (releases resource & preserves content) from remote unknown outcome', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v1210-web-table-'));
    const store = new MemoryStore();
    const resources = new MemoryResourceStore();
    const media = new MediaService({ retention: async () => ({ mode: 'archive' }) });
    const attachments = new InputAttachmentService({ store, media });
    let nextOutput = null;
    const broker = {
        async listTools() { return { tools: [] }; },
        async invoke() { return nextOutput; },
        async close() {},
    };
    const port = new WebTableArtifactPort({
        client: broker,
        resources,
        attachments,
        backendOutputRoots: [dir],
        downloadDirectory: dir,
    });

    const makeCase = (toolName) => {
        const runId = randomUUID();
        const ctx = {
            principalId: 'v1210-table',
            conversationId: randomUUID(),
            runId,
            rootRunId: runId,
            roundId: randomUUID(),
            stepId: randomUUID(),
            actionId: randomUUID(),
            attemptId: randomUUID(),
            policyRevision: 1,
            runEpoch: 1,
            roots: [dir],
            retention: { mode: 'archive' },
            signal: new AbortController().signal,
            async assertCurrent() {},
        };
        const args = { url: 'https://example.invalid/data.csv', format: 'csv' };
        const resource = {
            resourceId: randomUUID(),
            issuerId: 'v1210-issuer',
            principalId: ctx.principalId,
            conversationId: ctx.conversationId,
            runId,
            rootRunId: runId,
            runEpoch: 1,
            actionId: ctx.actionId,
            requestId: randomUUID(),
            adapterId: port.adapterId,
            kind: toolName,
            argsHash: webTableRequestHash(toolName, args, 1),
            leaseUntil: new Date(Date.now() + 60_000).toISOString(),
            state: 'allocating',
            cleanupState: 'pending',
            retention: ctx.retention,
        };
        return { ctx, args, resource };
    };

    try {
        // 1. Deterministic business failure on web_download -> cleans staging file, marks released, throws mayHaveStarted=false with original content clues
        nextOutput = {
            isError: true,
            content: [{ type: 'text', text: '下载失败：远端返回 HTTP 403 Forbidden' }],
            structuredContent: { ok: false, error: { code: 'HTTP_403', message: 'Forbidden' } },
        };
        const dl = makeCase('web_download');
        await assert.rejects(port.execute(dl.resource, 'web_download', dl.args, dl.ctx), error => {
            assert.equal(error.code, 'TOOL_REMOTE_ERROR');
            assert.equal(error.mayHaveStarted, false);
            assert.equal(error.details.source, 'mcp_tool_error');
            assert.equal(error.details.content[0].text, '下载失败：远端返回 HTTP 403 Forbidden');
            assert.equal(error.details.structuredContent.error.code, 'HTTP_403');
            return true;
        });
        const savedDl = await resources.get(dl.resource.resourceId);
        assert.equal(savedDl.state, 'released');
        assert.equal(savedDl.cleanupState, 'released');
        // Verify staging file was cleaned up completely
        const filesLeft = await readdir(dir);
        assert.deepEqual(filesLeft, []);

        // 2. Remote unknown outcome on web_extract_tables -> stays RESOURCE_UNRESOLVED (mayHaveStarted=true) and STILL preserves content clues!
        nextOutput = {
            isError: true,
            content: [{ type: 'text', text: '后端浏览器清理超时，状态未确认' }],
            structuredContent: { ok: false, cleanupState: 'unconfirmed' },
        };
        const ext = makeCase('web_extract_tables');
        await assert.rejects(port.execute(ext.resource, 'web_extract_tables', ext.args, ext.ctx), error => {
            assert.equal(error.code, 'RESOURCE_UNRESOLVED');
            assert.equal(error.mayHaveStarted, true);
            assert.equal(error.details.content[0].text, '后端浏览器清理超时，状态未确认');
            assert.equal(error.details.structuredContent.cleanupState, 'unconfirmed');
            return true;
        });
        const savedExt = await resources.get(ext.resource.resourceId);
        assert.equal(savedExt.state, 'unresolved');
        assert.equal(savedExt.cleanupState, 'unconfirmed');
    } finally {
        await store.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test('ProviderDispatcher honors stopNewRequests before initial send and retry backoff without cancelling in-flight requests', async () => {
    const adapter = new CompatibleChatAdapter();
    const { snapshot } = makeAttempt(adapter, { stream: false, modelId: 'fixture-model' });
    const upperBound = { currency: 'USD', maxCostMicros: 1000, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const noopJournal = {
        prepareAttempt: async () => ({ status: 'send' }),
        commitResponse: async () => ({ canExecuteTools: true }),
        recordFailure: async () => {},
    };

    // 1. Pre-aborted stopNewRequests blocks before initial send (zero transport calls)
    let sendCalls = 0;
    const preStopped = new AbortController();
    preStopped.abort('drain');
    const dispatcher1 = new ProviderDispatcher({
        journal: noopJournal,
        transport: { request: async () => { sendCalls++; throw new Error('must not be called'); } },
        sleep: async () => {},
    });
    await assert.rejects(
        dispatcher1.execute(adapter, snapshot, 'rb-stop-1', upperBound, { stopNewRequests: preStopped.signal }),
        err => err instanceof ProviderFault && err.code === 'E_CANCELLED' && err.acceptance === 'not_sent',
    );
    assert.equal(sendCalls, 0);

    // 2. Aborting stopNewRequests while request is already in-flight does NOT cancel the in-flight call
    const inFlightStop = new AbortController();
    let observedSignalAborted = null;
    const dispatcher2 = new ProviderDispatcher({
        journal: noopJournal,
        transport: {
            request: async (_req, signal) => {
                inFlightStop.abort('drain-while-in-flight');
                await new Promise(r => setTimeout(r, 15));
                observedSignalAborted = Boolean(signal?.aborted);
                return {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                        id: 'cmpl-1',
                        model: 'fixture-model',
                        choices: [{ index: 0, message: { role: 'assistant', content: 'finished' }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
                    }),
                };
            },
        },
        sleep: async () => {},
    });
    const okResp = await dispatcher2.execute(adapter, snapshot, 'rb-stop-2', upperBound, { stopNewRequests: inFlightStop.signal });
    assert.equal(observedSignalAborted, false);
    assert.equal(okResp.blocks.find(b => b.type === 'text')?.text, 'finished');

    // 3. Aborting stopNewRequests during retry backoff stops immediately and preserves original fault evidence
    const retryStop = new AbortController();
    let retryAttempts = 0;
    const dispatcher3 = new ProviderDispatcher({
        journal: noopJournal,
        transport: {
            request: async () => {
                retryAttempts++;
                throw new ProviderFault('E_TRANSPORT_UNSENT', 'connect refused', {
                    acceptance: 'not_sent',
                    retryable: true,
                    transportPhase: 'fetch_invoked',
                    transportCause: { name: 'Error', code: 'ECONNREFUSED', subPhase: 'connecting', bytesWritten: 0 },
                });
            },
        },
        sleep: async (_ms, sig) => {
            retryStop.abort('soft-drain-during-backoff');
            assert.equal(sig?.aborted, true);
            throw new ProviderFault('E_CANCELLED', '等待期间已取消', { acceptance: 'not_sent' });
        },
    });
    await assert.rejects(
        dispatcher3.execute(adapter, snapshot, 'rb-stop-3', upperBound, { stopNewRequests: retryStop.signal }),
        err => err instanceof ProviderFault && err.code === 'E_TRANSPORT_UNSENT' && err.acceptance === 'not_sent',
    );
    assert.equal(retryAttempts, 1);
});

test('Audit B regressions: onRetry(true/false) pairs on abort, classifyMcpToolFailure guards timeouts & side effects, NativeWebResourceAdapter releases deterministic 404, and hanging proxy CONNECT honors connectTimeoutMs', async () => {
    const { classifyMcpToolFailure } = await import('../../../src/agent-server/tools/catalog.ts');
    const { NativeWebResourceAdapter } = await import('../../../src/agent-server/resources/web-native-adapter.ts');

    // 1. onRetry(true/false) must be strictly paired even when stopNewRequests aborts during sleep
    const adapter = new CompatibleChatAdapter();
    const { snapshot } = makeAttempt(adapter, { stream: false, modelId: 'fixture-model' });
    const upperBound = { currency: 'USD', maxCostMicros: 1000, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const stopCtrl = new AbortController();
    const retryEvents = [];
    const disp = new ProviderDispatcher({
        journal: {
            prepareAttempt: async () => ({ status: 'send' }),
            commitResponse: async () => ({ canExecuteTools: true }),
            recordFailure: async () => {},
        },
        transport: {
            request: async () => {
                throw new ProviderFault('E_TRANSPORT_UNSENT', 'refused', {
                    acceptance: 'not_sent',
                    retryable: true,
                    transportPhase: 'fetch_invoked',
                    transportCause: { name: 'Error', code: 'ECONNREFUSED', subPhase: 'connecting', bytesWritten: 0 },
                });
            },
        },
        sleep: async () => {
            stopCtrl.abort('stop-during-backoff');
            throw new ProviderFault('E_CANCELLED', 'cancelled', { acceptance: 'not_sent' });
        },
    });
    await assert.rejects(
        disp.execute(adapter, snapshot, 'rb-pair', upperBound, {
            stopNewRequests: stopCtrl.signal,
            onRetry: (waiting) => { retryEvents.push(waiting); },
        }),
        err => err instanceof ProviderFault && err.code === 'E_TRANSPORT_UNSENT',
    );
    assert.deepEqual(retryEvents, [true, false], 'onRetry(true) and onRetry(false) must be strictly paired');

    // 2. classifyMcpToolFailure conservatively flags timeout/interrupted/sandbox_exec errorType and side-effecting unknown errors
    const metaReadonly = { serviceId: 'web-fetcher', toolName: 'web_fetch_page', toolId: 'web-fetcher.web_fetch_page', effects: ['readonly'] };
    const metaExec = { serviceId: 'sandbox', toolName: 'sandbox_exec', toolId: 'sandbox.sandbox_exec', effects: ['process'] };
    assert.equal(classifyMcpToolFailure({ isError: true, content: [{ type: 'text', text: 'Navigation timeout of 30000 ms exceeded' }] }, metaReadonly)?.mayHaveStarted, true);
    assert.equal(classifyMcpToolFailure({ isError: true, structuredContent: { ok: false, error: { code: 'TIMEOUT' } } }, metaReadonly)?.mayHaveStarted, true);
    assert.equal(classifyMcpToolFailure({ isError: true, structuredContent: { ok: false, timedOut: true } }, metaReadonly)?.mayHaveStarted, true);
    assert.equal(classifyMcpToolFailure({ isError: true, structuredContent: { status: 'interrupted', errorType: 'execution_timeout', commandStarted: true } }, metaExec)?.mayHaveStarted, true);
    assert.equal(classifyMcpToolFailure({ isError: true, structuredContent: { status: 'timeout' } }, metaReadonly)?.mayHaveStarted, true);
    // Side-effecting tool without explicit mayHaveStarted=false or pre-exec rejection code stays conservative (mayHaveStarted=true)
    assert.equal(classifyMcpToolFailure({ isError: true, content: [{ type: 'text', text: 'generic failure after run' }] }, metaExec)?.mayHaveStarted, true);
    // Side-effecting tool with explicit pre-exec code INVALID_PARAMS is safely deterministic (mayHaveStarted=false)
    assert.equal(classifyMcpToolFailure({ isError: false, structuredContent: { ok: false, error: { code: 'INVALID_PARAMS', message: 'bad arg' } } }, metaExec)?.mayHaveStarted, false);
    // Chinese plain-text timeout / disconnect messages conservatively flag mayHaveStarted=true
    assert.equal(classifyMcpToolFailure({ isError: true, content: [{ type: 'text', text: '页面加载超时，等待 30 秒无响应' }] }, metaReadonly)?.mayHaveStarted, true);
    assert.equal(classifyMcpToolFailure({ isError: true, content: [{ type: 'text', text: '远端连接已断开' }] }, metaReadonly)?.mayHaveStarted, true);

    // 3. Full production ResourceRegistry + dispatchNativeWebResource + closeRun preserves released state & TOOL_REMOTE_ERROR(HTTP_404)
    const resources = new MemoryResourceStore();
    const nativeDefs = [
        { name: 'web_interact', inputSchema: { type: 'object', properties: { ownerId: { type: 'string' }, requestId: { type: 'string' }, sessionId: { type: 'string' }, action: { type: 'string', enum: ['content', 'snapshot', 'click', 'renew'] }, leaseUntil: { type: 'string' }, hardLeaseUntil: { type: 'string' }, saveMode: { type: 'string', enum: ['inline', 'file'] }, humanAssistance: { type: 'string', enum: ['never', 'auto'] }, url: { type: 'string' } } } },
        { name: 'web_pipeline', inputSchema: { type: 'object', properties: { ownerId: { type: 'string' }, requestId: { type: 'string' }, sessionId: { type: 'string' }, leaseUntil: { type: 'string' }, hardLeaseUntil: { type: 'string' }, saveMode: { type: 'string', enum: ['inline', 'file'] }, humanAssistance: { type: 'string', enum: ['never', 'auto'] }, keepSession: { type: 'boolean' }, steps: { type: 'array' } } } },
        { name: 'web_list_sessions', inputSchema: { type: 'object', properties: { ownerId: { type: 'string' }, requestId: { type: 'string' }, includeAllOwners: { type: 'boolean' } } } },
        { name: 'web_close_sessions', inputSchema: { type: 'object', properties: { ownerId: { type: 'string' }, requestId: { type: 'string' }, sessionId: { type: 'string' }, closeAllForOwner: { type: 'boolean' } } } },
    ];
    let closeSessionCalls = 0;
    const nativeBroker = {
        async listTools() { return { tools: nativeDefs }; },
        async invoke(name) {
            if (name === 'web_close_sessions') closeSessionCalls++;
            if (name === 'web_interact') {
                return {
                    isError: true,
                    content: [{ type: 'text', text: '页面返回 404 Not Found' }],
                    structuredContent: { ok: false, error: { code: 'HTTP_404', message: 'Not Found' } },
                };
            }
            return { structuredContent: { requests: [] } };
        },
        async close() {},
    };
    const nativeAdapter = await NativeWebResourceAdapter.connect({
        client: nativeBroker,
        resourceStore: resources,
        coreIssuerId: 'issuer-b',
        outputBudget: { reserve() {}, release() {} },
        definitions: nativeDefs,
    });
    const registry = new ResourceRegistry(resources, 'issuer-b');
    registry.register(nativeAdapter);
    const runId = randomUUID();
    const convId = randomUUID();
    const hardLeaseUntil = new Date(Date.now() + 600_000).toISOString();
    const boundCtx = {
        principalId: 'p-b',
        conversationId: convId,
        runId,
        rootRunId: runId,
        runEpoch: 1,
        actionId: randomUUID(),
        policyRevision: 1,
        retention: { mode: 'archive' },
        signal: new AbortController().signal,
        assertCurrent: async () => {},
    };
    await assert.rejects(
        dispatchNativeWebResource({
            adapter: nativeAdapter,
            registry,
            toolName: 'web_interact',
            args: { url: 'https://example.invalid/404', action: 'content' },
            context: boundCtx,
            hardLeaseUntil,
        }),
        err => err instanceof AgentFault
            && err.code === 'TOOL_REMOTE_ERROR'
            && err.mayHaveStarted === false
            && String(err.details?.remoteErrorCode ?? '') === 'HTTP_404',
    );
    const storedAfterErr = await resources.list(convId, runId);
    assert.equal(storedAfterErr.length, 1);
    assert.equal(storedAfterErr[0].state, 'released');
    assert.equal(storedAfterErr[0].cleanupState, 'released');
    const closedList = await registry.closeRun(boundCtx);
    assert.equal(closedList.every(r => r.state === 'released' && r.cleanupState === 'released'), true);
    assert.equal(closeSessionCalls, 0, 'released HTTP_404 resource must not trigger redundant web_close_sessions');

    // 4. Hanging Proxy CONNECT honors connectTimeoutMs (does not stall until standaloneTimeoutMs) and yields E_TRANSPORT_UNSENT
    const blackholeSockets = new Set();
    const blackholeProxy = net.createServer(sock => {
        blackholeSockets.add(sock);
        sock.on('close', () => blackholeSockets.delete(sock));
        // Intentionally never reply to HTTP CONNECT!
    });
    await new Promise(r => blackholeProxy.listen(0, '127.0.0.1', r));
    const proxyPort = blackholeProxy.address().port;
    const trBlackhole = new FetchTransport({
        env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
        connectTimeoutMs: 350,
        standaloneTimeoutMs: 5000,
    });
    const t0 = Date.now();
    try {
        await assert.rejects(
            trBlackhole.request({
                url: 'https://api.example.invalid/v1/chat',
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{"hello":"world"}',
                timeoutMs: 5000,
            }),
            err => err instanceof ProviderFault && err.code === 'E_TRANSPORT_UNSENT' && err.acceptance === 'not_sent' && err.retryable === true,
        );
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 2200, `Blackhole CONNECT should fail near connectTimeoutMs (350ms), got ${elapsed}ms`);
    } finally {
        await trBlackhole.close();
        for (const s of blackholeSockets) s.destroy();
        await new Promise(r => blackholeProxy.close(r));
    }
});
