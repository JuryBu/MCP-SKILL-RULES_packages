import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.js';
import { FetchTransport } from '../../../src/agent-server/providers/http.js';
import { watchProviderContent } from '../../../src/agent-server/providers/provider-idle.js';
import { requestProviderResponse } from '../../../src/agent-server/providers/streaming.js';

const endpoint = 'https://fixture.invalid/v1/chat/completions';
const snapshot = { endpoint, modelId: 'fixture', streaming: true, profile: { baseUrl: endpoint, protocol: 'compatible_chat' } };
const encoder = new TextEncoder();
const event = data => `data: ${JSON.stringify(data)}\n\n`;

function streamFixture(script, state) {
    let stop;
    return new Response(new ReadableStream({
        start(controller) {
            stop = script({
                push: chunk => controller.enqueue(encoder.encode(chunk)),
                end: () => controller.close(),
                breakStream: () => controller.error(new Error('synthetic stream break')),
            });
        },
        cancel() { state.bodyCancelled = true; stop?.(); },
    }), { headers: { 'content-type': 'text/event-stream' } });
}

async function requestFixture(context, fetcher, { semanticIdleTimeoutMs = 85, timeoutMs = 450, signal, streaming = true } = {}) {
    const state = { sends: 0, bodyCancelled: false, partials: [] };
    context.mock.method(globalThis, 'fetch', async (input, init) => {
        assert.equal(input.url, endpoint);
        state.sends++;
        return fetcher(init.signal, state);
    });
    const transport = new FetchTransport({ env: {}, platform: 'linux' });
    context.after(() => transport.close());
    return {
        state,
        result: requestProviderResponse({ attemptId: 'attempt-fixture', snapshot: { ...snapshot, streaming } },
            { transport, onPartial: partial => state.partials.push(partial) },
            { method: 'POST', url: endpoint, headers: {}, body: '{}', timeoutMs, maxResponseBytes: 32_768 },
            normalizeChatResponse, signal, { semanticIdleTimeoutMs }),
    };
}

function waitUntilAbort(signal) {
    return sleep(2000, undefined, { signal });
}

test('the production first-content limit is 600 seconds and a shorter total timeout takes priority', context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const firstContent = watchProviderContent(700_000);
    const shorterTotal = watchProviderContent(500_000);
    try {
        context.mock.timers.tick(599_999);
        assert.equal(firstContent.signal.aborted, false);
        context.mock.timers.tick(1);
        assert.equal(firstContent.timeoutCode, 'E_PROVIDER_FIRST_CONTENT_TIMEOUT');
        assert.equal(shorterTotal.signal.aborted, false);
    } finally {
        firstContent.close();
        shorterTotal.close();
    }
});

test('complete silence before headers expires independently, without pretending the request was rejected', async context => {
    const { result, state } = await requestFixture(context, signal => waitUntilAbort(signal));
    await assert.rejects(result, { code: 'E_PROVIDER_FIRST_CONTENT_TIMEOUT', acceptance: 'unknown',
        transportPhase: 'fetch_invoked', retryable: false });
    assert.equal(state.sends, 1);
    assert.equal(state.partials.length, 0);
});

test('successful headers with no body do not reset the first-content timer or become retryable', async context => {
    const { result, state } = await requestFixture(context, (_signal, inner) => streamFixture(() => {}, inner));
    await assert.rejects(result, { code: 'E_PROVIDER_FIRST_CONTENT_TIMEOUT', acceptance: 'accepted',
        transportPhase: 'response_body', httpStatus: 200, retryable: false });
    assert.equal(state.sends, 1);
    assert.equal(state.bodyCancelled, true);
});

test('regular SSE comments, ping frames, and role-only deltas cannot keep first content alive', async context => {
    const { result, state } = await requestFixture(context, (_signal, inner) => streamFixture(({ push }) => {
        push(event({ choices: [{ index: 0, delta: { role: 'assistant' } }] }));
        const timer = setInterval(() => push(': ping\n\n' + event({ type: 'ping' })), 12);
        return () => clearInterval(timer);
    }, inner));
    await assert.rejects(result, { code: 'E_PROVIDER_FIRST_CONTENT_TIMEOUT', acceptance: 'accepted', retryable: false });
    assert.equal(state.sends, 1);
    assert.ok(state.partials.some(partial => partial.keepAliveOnly === true));
    assert.equal(state.bodyCancelled, true);
});

test('semantic stall keeps text, usage and partial tool requests, but cannot execute or resend them', async context => {
    const { result, state } = await requestFixture(context, (_signal, inner) => streamFixture(({ push }) => {
        push(event({ id: 'chatcmpl-fixture', model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '已收到文字',
            tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'fixture_only', arguments: '{}' } }] },
            finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 8, completion_tokens: 4 } }));
    }, inner));
    await assert.rejects(result, fault => {
        assert.equal(fault.code, 'E_PROVIDER_SEMANTIC_IDLE');
        assert.equal(fault.acceptance, 'accepted');
        assert.equal(fault.retryable, false);
        assert.equal(fault.partialResponse.canExecuteTools, false);
        assert.equal(fault.partialResponse.complete, false);
        assert.equal(fault.partialResponse.blocks.find(block => block.type === 'text')?.text, '已收到文字');
        assert.equal(fault.partialResponse.toolCalls[0]?.providerCallId, 'call_fixture');
        assert.equal(fault.usage.inputTokens, 8);
        assert.match(fault.rawResponse.body, /已收到文字/);
        return true;
    });
    assert.equal(state.sends, 1);
    assert.equal(state.bodyCancelled, true);
});

test('real semantic deltas refresh the timer, so a longer healthy stream can complete', async context => {
    const { result, state } = await requestFixture(context, (_signal, inner) => streamFixture(({ push, end }) => {
        const initial = { model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '开' } }] };
        push(event(initial));
        const timers = [
            setTimeout(() => push(event({ choices: [{ index: 0, delta: { content: '始' } }] })), 55),
            setTimeout(() => {
                push(event({ choices: [{ index: 0, delta: { content: '了' }, finish_reason: 'stop' }] }));
                push('data: [DONE]\n\n');
                end();
            }, 110),
        ];
        return () => timers.forEach(clearTimeout);
    }, inner), { semanticIdleTimeoutMs: 100 });
    const raw = await result;
    assert.equal(raw.stream.complete, true);
    assert.equal(raw.json.choices[0].message.content, '开始了');
    assert.equal(state.sends, 1);
});

test('non-stream generation also observes first-content timeout', async context => {
    const { result } = await requestFixture(context, signal => waitUntilAbort(signal), { streaming: false });
    await assert.rejects(result, { code: 'E_PROVIDER_FIRST_CONTENT_TIMEOUT', retryable: false });
});

test('a shorter total deadline is not converted to semantic idle', async context => {
    const { result } = await requestFixture(context, signal => waitUntilAbort(signal), { timeoutMs: 30, semanticIdleTimeoutMs: 150 });
    await assert.rejects(result, { code: 'E_RESULT_UNKNOWN', retryable: false, transportPhase: 'fetch_invoked' });
});

test('caller cancellation before semantic idle cannot be converted to a reconnect candidate', async context => {
    const controller = new AbortController();
    const { result } = await requestFixture(context, signal => waitUntilAbort(signal), { signal: controller.signal });
    controller.abort();
    await assert.rejects(result, fault => ['E_CANCELLED', 'E_RESULT_UNKNOWN'].includes(fault.code) && fault.retryable === false);
});

test('FetchTransport carries a diagnosed post-write connection reset to the dispatcher without resending', async context => {
    const { result, state } = await requestFixture(context, () => {
        const request = { method: 'POST' };
        channel('undici:request:create').publish({ request });
        channel('undici:client:sendHeaders').publish({ request, socket: { bytesWritten: 0 } });
        channel('undici:request:bodyChunkSent').publish({ request, chunk: encoder.encode('{}') });
        channel('undici:request:bodySent').publish({ request });
        channel('undici:request:error').publish({ request });
        throw new TypeError('synthetic fetch failed', { cause: Object.assign(new Error('synthetic reset'), { code: 'ECONNRESET' }) });
    });
    await assert.rejects(result, fault => fault.code === 'E_RESULT_UNKNOWN' && fault.acceptance === 'unknown'
        && fault.transportPhase === 'fetch_invoked' && fault.transportCause.subPhase === 'awaiting_headers'
        && fault.transportCause.bytesWritten > 0 && fault.retryable === true);
    assert.equal(state.sends, 1);
});

test('stream break after output retains the existing incomplete result and does not retry', async context => {
    const { result, state } = await requestFixture(context, (_signal, inner) => streamFixture(({ push, breakStream }) => {
        push(event({ model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '部分结果' } }] }));
        const timer = setTimeout(breakStream, 25);
        return () => clearTimeout(timer);
    }, inner));
    await assert.rejects(result, fault => fault.code === 'E_RESULT_UNKNOWN' && fault.retryable === false
        && fault.partialResponse.blocks.find(block => block.type === 'text')?.text === '部分结果');
    assert.equal(state.sends, 1);
});
