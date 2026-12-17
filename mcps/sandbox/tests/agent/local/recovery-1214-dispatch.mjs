import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { ProviderDispatcher } from '../../../src/agent-server/providers/dispatch.ts';
import { FetchTransport } from '../../../src/agent-server/providers/http.ts';
import { ProviderFault } from '../../../src/agent-server/providers/types.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { freezeRequest } from '../../../src/agent-server/providers/assemble.ts';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.ts';
import { OpenAIResponsesAdapter } from '../../../src/agent-server/providers/openai-responses.ts';
import { AnthropicAdapter } from '../../../src/agent-server/providers/anthropic.ts';
import { GeminiAdapter } from '../../../src/agent-server/providers/gemini.ts';
import { ProgrokAdapter } from '../../../src/agent-server/providers/progrok.ts';
import { createProviderNetwork } from '../../../src/agent-server/providers/network.ts';
import { permissionConfiguration } from '../../../src/agent-server/security/configuration-policy.ts';

const upper = { amountMicros: 100, currency: 'USD', reliable: true, source: 'test', sourceRef: 'test' };
function requestFor(adapter, { baseUrl = 'https://fixture.example/v1', params = {}, deadline = 90000, stream = false, retain = true } = {}) {
    const protocol = adapter.protocol;
    const modelId = 'fixture-model';
    const profile = { ...newProfile({ profileId: 'fixture-route', label: 'Recovery', protocol, baseUrl, modelId }),
        remoteRetention: retain ? 'allowed' : 'disabled' };
    const versions = { conversationId: 'local-conversation', runId: 'local-run', roundId: 'local-round',
        stepId: 'step', actionId: 'action', runEpoch: 1, historyEpoch: 1, appendSeq: 1,
        viewRevision: 1, workspaceRevision: 1, catalogVersion: 'cat', capabilityVersion: 'cap',
        priceVersion: null, toolSchemaHash: 'tools', skillVersions: {}, attachmentManifestHash: 'images', nativeReplayHash: 'history' };
    const messages = [{ role: 'user', content: 'local' }];
    const view = { protocol, tools: [{ name: 'local_click', parameters: { type: 'object', properties: {} } }],
        ...(protocol === 'gemini' ? { contents: [{ role: 'user', parts: [{ text: 'local' }] }] }
            : protocol === 'openai_responses' ? { input: messages } : { messages }) };
    return freezeRequest({ adapter, profile, versions, view, modelId, parameters: params, stream,
        deadlineAt: new Date(Date.now() + deadline).toISOString() });
}

function success() {
    return { status: 200, headers: {}, body: JSON.stringify({ id: 'reply', model: 'fixture-model',
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
            tool_calls: [{ id: 'click-1', type: 'function', function: { name: 'local_click', arguments: '{}' } }] } }],
        usage: { prompt_tokens: 6, completion_tokens: 3 } }) };
}

function dropped(phase = 'awaiting_headers') {
    return new ProviderFault('E_RESULT_UNKNOWN', 'peer closed', { acceptance: 'unknown', transportPhase: 'fetch_invoked', retryable: true,
        transportCause: { name: 'TypeError', causeCode: 'UND_ERR_SOCKET', bytesWritten: 422312, subPhase: phase } });
}

function harness(request, overrides = {}) {
    const record = { attempts: [], sleeps: [], failures: [], events: [], commits: [], reads: [] };
    const journal = {
        async prepareAttempt(attempt, limit) { record.attempts.push({ attempt, limit }); return { status: 'send' }; },
        async recordFailure(attempt, failure) { record.failures.push({ attempt, failure }); },
        async commitResponse(attempt, response) { record.commits.push({ attempt, response }); return { canExecuteTools: true }; },
    };
    const dispatcher = new ProviderDispatcher({ journal, transport: { request }, random: () => 0.5,
        sleep: async duration => { record.sleeps.push(duration); }, ...overrides });
    return { record, dispatcher, run(adapter, snapshot, options = {}) {
        return dispatcher.execute(adapter, snapshot, 'budget', upper, { onRetry: async (waiting, details) => {
            record.events.push({ waiting, ...details });
        }, ...options });
    } };
}

test('two socket losses: three distinct reservations, preserved old failures, one adopted tool result', async () => {
    const adapter = new CompatibleChatAdapter();
    let count = 0;
    const { record, run } = harness(async () => { if (++count < 3) throw dropped(); return success(); });
    const result = await run(adapter, requestFor(adapter));
    assert.equal(result.canExecuteTools, true);
    assert.equal(result.toolCalls[0].name, 'local_click');
    assert.deepEqual(record.failures.map(item => item.failure.acceptance), ['unknown', 'unknown']);
    assert.equal(new Set(record.attempts.map(item => item.attempt.attemptId)).size, 3);
    assert.equal(new Set(record.attempts.map(item => item.attempt.snapshot.bodyHash)).size, 1);
    assert.deepEqual(record.attempts.map(item => item.limit.amountMicros), [100, 100, 100]);
    assert.deepEqual(record.sleeps, [500, 1000]);
    assert.deepEqual(record.events.map(event => event.waiting), [true, false, true, false]);
    assert.ok(record.events.every(event => event.previousAcceptanceUnknown === true));
    assert.equal(record.commits.length, 1);
    assert.equal(record.commits[0].attempt.attemptId, result.attemptId);
});

test('lookup is attached to a failed request with a retained provider id, and no second POST is made', async () => {
    const adapter = new OpenAIResponsesAdapter();
    const calls = [];
    const { record, run } = harness(async request => {
        calls.push(request.method);
        if (request.method === 'POST') throw new ProviderFault('E_RESPONSE_INCOMPLETE', 'incomplete', {
            acceptance: 'accepted', httpStatus: 200, transportPhase: 'response_body',
            rawResponse: { httpStatus: 200, json: { id: 'resp_keep', status: 'in_progress' } } });
        assert.match(request.url, /responses\/resp_keep$/);
        return { status: 200, headers: {}, body: JSON.stringify({ id: 'resp_keep', model: 'fixture-model',
            status: calls.length < 4 ? 'in_progress' : 'completed', output: [{ type: 'message', id: 'msg',
                role: 'assistant', content: [{ type: 'output_text', text: 'original answer' }] }],
            usage: { input_tokens: 12, output_tokens: 3 } }) };
    });
    const response = await run(adapter, requestFor(adapter));
    assert.deepEqual(calls, ['POST', 'GET', 'GET', 'GET']);
    assert.deepEqual(record.sleeps, [2000, 5000, 15000]);
    assert.equal(record.failures.length, 0);
    assert.equal(record.attempts.length, 1);
    assert.equal(record.commits.length, 1);
    assert.equal(response.providerResponseId, 'resp_keep');
});

test('even a permanently pending original is queried at most three times and never resubmitted', async () => {
    let count = 0;
    const { dispatcher, record } = harness(async () => assert.fail('not a generation'));
    const status = await dispatcher.lookup({ lookup: async () => { count++; return { status: 'pending' }; } },
        { attemptId: 'attempt', snapshot: requestFor(new CompatibleChatAdapter()) });
    assert.equal(status.status, 'pending');
    assert.equal(count, 3);
    assert.deepEqual(record.sleeps, [2000, 5000, 15000]);
});

test('unknown after write retained at exhaustion, pre-dispatch failure and interruption', async () => {
    for (const cause of ['end', 'stop', 'budget']) {
        const adapter = new CompatibleChatAdapter();
        const stop = new AbortController();
        const entry = harness(async () => { throw dropped(); }, cause === 'stop' ? { sleep: async () => { stop.abort(); } } : {});
        if (cause === 'budget') {
            const prior = entry.dispatcher.options.journal.prepareAttempt;
            entry.dispatcher.options.journal.prepareAttempt = async (...args) => {
                if (entry.record.attempts.length) throw new Error('next reservation denied');
                return prior(...args);
            };
        }
        await assert.rejects(entry.run(adapter, requestFor(adapter), { stopNewRequests: stop.signal }),
            error => error.code === 'E_RESULT_UNKNOWN' && error.acceptance === 'unknown' && Boolean(error.details.attemptId));
        assert.equal(entry.record.attempts.length, cause === 'end' ? 3 : 1);
        assert.equal(entry.record.commits.length, 0);
        assert.equal(entry.record.failures.length, entry.record.attempts.length);
    }
});


test('generation retries actually reach the wire across protocols and respect Retry-After on each new preflight', async () => {
    const adapters = [new CompatibleChatAdapter(), new OpenAIResponsesAdapter(), new GeminiAdapter(), new AnthropicAdapter(), new ProgrokAdapter()];
    for (const adapter of adapters) {
        for (const status of [429, 500, 502, 503, 504]) {
            const baseUrl = adapter.protocol === 'progrok' ? 'http://127.0.0.1:39999/v1' : 'https://fixture.example/v1';
            const { record, run } = harness(async () => ({ status, headers: { 'retry-after': '3' },
                body: status === 500 ? '' : status === 502 ? '<h1>Bad Gateway</h1>' : '{"error":{"message":"temporarily unavailable"}}' }));
            const snapshot = requestFor(adapter, { baseUrl, stream: true,
                params: adapter.protocol === 'gemini' ? { generationConfig: { maxOutputTokens: 32 } } : { max_tokens: 32 } });
            const label = adapter.protocol + ' status=' + status;
            await assert.rejects(run(adapter, snapshot), error => error.httpStatus === status, label);
            assert.deepEqual(record.sleeps, [3125, 3250], label);
            assert.equal(record.events.length, 4, label);
            assert.equal(record.attempts.length, 3, label);
            assert.deepEqual(record.failures.map(item => item.failure.acceptance), ['unknown', 'unknown', 'unknown'], label);
            assert.equal(record.commits.length, 0, label);
        }
    }
});

test('lookup cancellation, no storage, mismatched identity and pending lookup never turn into a second POST', async () => {
    for (const scenario of ['cancel', 'disabled', 'mismatch', 'pending', 'deadline']) {
        const adapter = new OpenAIResponsesAdapter();
        const calls = [];
        const stop = new AbortController();
        const { record, run } = harness(async request => {
            calls.push(request.method);
            if (request.method === 'POST') throw new ProviderFault('E_RESPONSE_INCOMPLETE', 'partial', {
                acceptance: 'accepted', rawResponse: { httpStatus: 200, json: { id: 'resp_old' } } });
            return { status: 200, headers: {}, body: JSON.stringify({ id: scenario === 'mismatch' ? 'resp_wrong' : 'resp_old',
                status: 'in_progress' }) };
        });
        await assert.rejects(run(adapter, requestFor(adapter, { retain: scenario !== 'disabled', deadline: scenario === 'deadline' ? 800 : 90000 }),
            { signal: stop.signal, onRetry: async (waiting, details) => {
                assert.equal(details.operation, 'lookup');
                if (waiting && scenario === 'cancel') stop.abort();
            } }), error => error.acceptance === 'accepted' && error.code === 'E_RESPONSE_INCOMPLETE');
        assert.equal(calls.filter(method => method === 'POST').length, 1);
        assert.equal(calls.filter(method => method === 'GET').length, scenario === 'pending' ? 3 : scenario === 'mismatch' ? 1 : 0);
        assert.equal(record.commits.length, 0);
        assert.equal(record.failures.length, 1);
    }
});

test('abort during asynchronous profile revalidation prevents any wire call and records not_sent', async () => {
    const stop = new AbortController();
    const adapter = new CompatibleChatAdapter();
    const snapshot = requestFor(adapter);
    let checks = 0;
    let wire = 0;
    const { run, record } = harness(async () => { wire++; return success(); }, {
        readProfileForDispatch: async () => {
            if (++checks === 2) stop.abort();
            return snapshot.profile;
        },
    });
    await assert.rejects(run(adapter, snapshot, { signal: stop.signal }), error => error.code === 'E_CANCELLED');
    assert.equal(wire, 0);
    assert.equal(record.failures[0].failure.acceptance, 'not_sent');
});

test('a changed approval requirement changes policy identity, not tool selection', () => {
    const tools = ['aero-desk.desktop_act_batch'];
    assert.notEqual(permissionConfiguration({ tools }), permissionConfiguration({ tools, approvalRequiredTools: tools }));
    assert.equal(permissionConfiguration({ tools }), permissionConfiguration({ tools, approvalRequiredTools: [] }));
});

test('every reserved attempt is linked before the wire; failure to save a replacement preserves the first unknown', async () => {
    const adapter = new CompatibleChatAdapter();
    const links = [];
    let submissions = 0;
    const { run, record } = harness(async () => { submissions++; throw dropped(); });
    await assert.rejects(run(adapter, requestFor(adapter), { onAttemptReserved: async attempt => {
        links.push(attempt.attemptId);
        assert.equal(record.attempts.length, links.length);
        assert.equal(submissions, links.length - 1);
        if (links.length === 2) throw new Error('could not persist new link');
    } }), error => error.acceptance === 'unknown' && error.details.attemptId === links[0]);
    assert.equal(submissions, 1);
    assert.equal(links.length, 2);
    assert.deepEqual(record.failures.map(item => item.failure.acceptance), ['unknown', 'not_sent']);
});

test('an unrecognized provider result id defeats a contradictory rate-limit marker', async () => {
    const adapter = new CompatibleChatAdapter();
    const { record, run } = harness(async () => ({ status: 429, headers: {}, body: JSON.stringify({
        id: 'gen-synthetic-01', error: { code: 'rate_limit_exceeded' } }) }));
    await assert.rejects(run(adapter, requestFor(adapter)), error => ['accepted', 'unknown'].includes(error.acceptance));
    assert.equal(record.attempts.length, 1);
    assert.equal(record.failures.length, 1);
    assert.notEqual(record.failures[0].failure.acceptance, 'rejected');
});

test('Gemini permanent quota violations are not retried but per-minute congestion is', async () => {
    for (const [quotaId, quotaValue, transient] of [['RequestsPerDay', '50', false], ['limit', '0', false],
        ['RequestsPerMinute', '50', true]]) {
        const adapter = new GeminiAdapter();
        const { record, run } = harness(async () => ({ status: 429, headers: {}, body: JSON.stringify({
            error: { status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [{ quotaId, quotaValue }] }] } }) }));
        await assert.rejects(run(adapter, requestFor(adapter)), { code: transient ? 'E_RATE_LIMIT' : 'E_QUOTA' });
        assert.equal(record.attempts.length, transient ? 3 : 1);
    }
});

test('a lookup cannot erase usage observed before the disconnect, or retry before the provider permits', async () => {
    const adapter = new OpenAIResponsesAdapter();
    const methods = [];
    const { record, run } = harness(async request => {
        methods.push(request.method);
        if (request.method === 'POST') {
            const response = { id: 'resp_usage', status: 'in_progress', model: 'fixture-model', output: [],
                usage: { input_tokens: 18, output_tokens: 3 } };
            const frame = 'data: ' + JSON.stringify({ type: 'response.created', response }) + '\n\n';
            await request.onChunk(Buffer.from(frame), { status: 200, headers: { 'content-type': 'text/event-stream' } });
            throw new TypeError('stream disconnected');
        }
        if (methods.length === 2) return { status: 503, headers: { 'retry-after': '6' }, body: 'busy' };
        return { status: 200, headers: {}, body: JSON.stringify({ id: 'resp_usage', status: 'completed',
            model: 'fixture-model', output: [{ type: 'message', role: 'assistant',
                content: [{ type: 'output_text', text: 'done' }] }] }) };
    });
    await run(adapter, requestFor(adapter, { stream: true }));
    assert.deepEqual(methods, ['POST', 'GET', 'GET']);
    assert.deepEqual(record.sleeps, [2000, 6000]);
    const usage = record.commits[0].response.usage;
    assert.equal(usage.inputTokens, 18);
    assert.equal(usage.outputTokens, 3);
    assert.ok(usage.issues.includes('partial_stream_usage'));
});

test('shared Retry-After is a floor, not a synchronized retry slot', async () => {
    const adapter = new CompatibleChatAdapter();
    const delays = [];
    for (const sample of [0.1, 0.8]) {
        const { record, run } = harness(async () => ({ status: 503, headers: { 'retry-after': '3' }, body: 'busy' }),
            { random: () => sample, maxAttempts: 2 });
        await assert.rejects(run(adapter, requestFor(adapter)));
        assert.ok(record.sleeps[0] >= 3000);
        delays.push(record.sleeps[0]);
    }
    assert.notEqual(delays[0], delays[1]);
});

test('a late pure text reply is recorded without adoption or a second failure commit', async () => {
    const adapter = new CompatibleChatAdapter();
    const { dispatcher, record, run } = harness(async () => ({ status: 200, headers: {}, body: JSON.stringify({
        id: 'late', model: 'fixture-model', choices: [{ index: 0, finish_reason: 'stop',
            message: { role: 'assistant', content: 'do not publish this obsolete answer' } }] }) }));
    dispatcher.options.journal.commitResponse = async (attempt, response) => {
        record.commits.push({ attempt, response });
        return { canExecuteTools: false, acceptedForAction: false };
    };
    await assert.rejects(run(adapter, requestFor(adapter)), error => error.code === 'E_RESPONSE_SUPERSEDED');
    assert.equal(record.commits.length, 1);
    assert.equal(record.failures.length, 0);
    assert.equal(record.attempts.length, 1);
});

test('non-reconnectable socket evidence and user abort never start a new generation', async () => {
    const adapter = new CompatibleChatAdapter();
    const { record, run } = harness(async () => {
        throw new ProviderFault('E_RESULT_UNKNOWN', 'expired', { acceptance: 'unknown',
            transportPhase: 'fetch_invoked', retryable: false, transportCause: dropped().transportCause });
    });
    await assert.rejects(run(adapter, requestFor(adapter)), error => error.acceptance === 'unknown');
    assert.equal(record.attempts.length, 1);
});

test('a real Responses stream break or 200 in_progress recovers by original response id only', async () => {
    for (const streaming of [false, true]) {
        const adapter = new OpenAIResponsesAdapter();
        const methods = [];
        const original = { id: 'resp_item', status: 'in_progress', model: 'fixture-model', output: [] };
        const { record, run } = harness(async request => {
            methods.push(request.method);
            if (request.method === 'POST') {
                if (!streaming) return { status: 200, headers: {}, body: JSON.stringify(original) };
                const frame = 'data: ' + JSON.stringify({ type: 'response.created', response: original }) + '\n\n';
                await request.onChunk(Buffer.from(frame), { status: 200, headers: { 'content-type': 'text/event-stream' } });
                throw new TypeError('partial response disconnected');
            }
            assert.match(request.url, /responses\/resp_item$/);
            return { status: 200, headers: {}, body: JSON.stringify({ ...original, status: 'completed',
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'retrieved once' }] }],
                usage: { input_tokens: 14, output_tokens: 4 } }) };
        });
        const outcome = await run(adapter, requestFor(adapter, { stream: streaming }));
        assert.deepEqual(methods, ['POST', 'GET']);
        assert.equal(outcome.complete, true);
        assert.equal(record.commits.length, 1);
        assert.equal(record.failures.length, 0);
        assert.equal(record.commits[0].response.attemptId, record.attempts[0].attempt.attemptId);
    }
});
test('no generation retry after body, partial emission, cancellation, or on media/server actions', async () => {
    for (const reason of ['sending_request', 'response_body', 'partial', 'abort', 'media', 'remote', 'action', 'quota', 'deadline']) {
        const adapter = new CompatibleChatAdapter();
        const signal = new AbortController();
        const entry = harness(async () => {
            if (reason === 'abort') signal.abort();
            if (reason === 'quota') throw new ProviderFault('E_QUOTA', 'quota', { acceptance: 'rejected', httpStatus: 429 });
            throw dropped(reason === 'sending_request' || reason === 'response_body' ? reason : 'awaiting_headers');
        });
        const snapshot = requestFor(adapter, { deadline: reason === 'deadline' ? 150 : 90000 });
        const patched = { ...snapshot };
        if (reason === 'media') patched.body = JSON.stringify({ ...JSON.parse(snapshot.body), modalities: ['image'] });
        if (reason === 'remote') patched.body = JSON.stringify({ ...JSON.parse(snapshot.body), tools: [{ type: 'web_search' }] });
        if (reason === 'action') patched.body = JSON.stringify({ ...JSON.parse(snapshot.body), conversation: 'remote-state' });
        if (['media','remote','action','partial'].includes(reason)) {
            adapter.validate = () => {};
            adapter.send = async (attempt, context) => {
                if (reason === 'partial') await context.onPartial({ attemptId: attempt.attemptId, seq: 1, kind: 'event',
                    receivedAt: new Date().toISOString(), textDelta: 'partial', eventType: 'text', native: null, providerResponseId: null });
                return context.transport.request({});
            };
        }
        await assert.rejects(entry.run(adapter, patched, { signal: signal.signal }));
        assert.equal(entry.record.attempts.length, 1, reason);
        assert.equal(entry.record.commits.length, 0);
    }
});

test('same live action cannot be dispatched twice in parallel', async () => {
    const adapter = new CompatibleChatAdapter();
    const snapshot = requestFor(adapter);
    const entry = harness(async () => success());
    const pair = await Promise.allSettled([entry.run(adapter, snapshot), entry.run(adapter, snapshot)]);
    assert.equal(pair.filter(item => item.status === 'fulfilled' && item.value.canExecuteTools).length, 1);
    assert.equal(entry.record.attempts.length, 1);
    assert.equal(entry.record.commits.length, 1);
});

test('real local HTTP: lose headers after a large body, then recover with one tool result', async () => {
    let arrivals = 0;
    const bodies = [];
    const server = createServer(async (request, response) => {
        const pieces = [];
        for await (const piece of request) pieces.push(piece);
        bodies.push(Buffer.concat(pieces));
        if (++arrivals === 1) return request.socket.destroy();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(success().body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const transport = new FetchTransport(createProviderNetwork({ env: {}, platform: 'linux' }));
    try {
        const adapter = new CompatibleChatAdapter();
        const snapshot = requestFor(adapter, { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
            params: { user: 'z'.repeat(360000) } });
        const { record, run } = harness(null, { transport });
        const response = await run(adapter, snapshot);
        assert.equal(arrivals, 2);
        assert.ok(bodies[0].length >= 360000);
        assert.deepEqual(bodies[0], bodies[1]);
        assert.equal(record.failures[0].failure.acceptance, 'unknown');
        assert.equal(response.toolCalls.length, 1);
        assert.equal(record.commits.length, 1);
    } finally {
        await transport.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
