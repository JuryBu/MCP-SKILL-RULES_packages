import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createExecutionProgress } from '../../../src/agent-server/execution-progress.js';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.js';
import { appendTransferredHistory, convertHistoryExchange } from '../../../src/agent-server/providers/history-transfer.js';
import { hasNativeSignature } from '../../../src/agent-server/context/view.js';
import { requestProviderResponse } from '../../../src/agent-server/providers/streaming.js';
import { createAgentRuntime } from '../../../src/agent-server/runtime.js';
import { MemoryStore } from '../../../src/agent-server/storage/memory.js';

const url = 'https://public-thinking.invalid/v1';
const request = { method: 'POST', url, headers: {}, timeoutMs: 2000 };
const identity = { stepId: 'public-step', actionId: 'public-action' };
const attemptFor = (protocol, attemptId = 'first') => ({
    attemptId, snapshot: { actionId: identity.actionId, streaming: true, profile: { protocol, baseUrl: url } },
});
const chat = choice => ({ choices: [{ index: 0, ...choice }] });
const runProgress = events => events.filter(event => event.type === 'run.progress' && event.payload.partial).map(event => event.payload.partial);
const textOf = partials => partials.map(partial => partial.textDelta ?? '').join('');
const thoughtOf = partials => partials.map(partial => partial.thoughtDelta ?? '').join('');
const must = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data; };

async function receive(attempt, frames, progress, chunked = true) {
    const body = frames.map(frame => `data: ${frame === '[DONE]' ? frame : JSON.stringify(frame)}\r\n\r\n`).join('');
    const bytes = Buffer.from(body);
    const partials = [];
    const metadata = { status: 200, headers: { 'content-type': 'text/event-stream' } };
    const raw = await requestProviderResponse(attempt, {
        transport: { async request(outgoing) {
            if (chunked) {
                const split = bytes.indexOf(Buffer.from('公')) + 1;
                for (const chunk of [bytes.subarray(0, split), bytes.subarray(split, -1), bytes.subarray(-1)]) {
                    await outgoing.onChunk(chunk, metadata);
                }
            }
            return { ...metadata, body };
        } },
        async onPartial(partial) {
            partials.push(partial);
            await progress?.onPartial(attempt, partial);
        },
    }, request, () => { throw new Error('happy-path fixture should not need partial normalization'); });
    assert.equal(raw.body, body);
    assert.equal(raw.stream.complete, true);
    assert.equal(raw.stream.eventCount, frames.length);
    return { raw, partials };
}

test('history keeps a bounded display copy and never fills it from tool fields or redactions', async () => {
    const { raw: hidden } = await receive(attemptFor('compatible_chat'), [
        chat({ delta: { redacted: true, reasoning_content: 'hidden-placeholder' } }),
        chat({ delta: { content: 'done' }, finish_reason: 'stop' }), '[DONE]',
    ]);
    assert.equal(hidden.stream.displayThought, undefined);
    const prefix = '中'.repeat(32767);
    const { raw: bounded } = await receive(attemptFor('compatible_chat'), [
        chat({ delta: { reasoning_content: prefix + '🎶' } }),
        chat({ delta: { content: 'done', reasoning_content: 'tail' }, finish_reason: 'stop' }), '[DONE]',
    ]);
    assert.equal(bounded.stream.displayThought, prefix + '…（其余公开摘要已省略）');
    assert.equal(bounded.json.choices[0].message.content, 'done');
});

for (const protocol of ['compatible_chat', 'progrok']) {
    test(`${protocol}: only declared reasoning_content is public and the final message does not duplicate a thought`, async () => {
        const { raw, partials } = await receive(attemptFor(protocol), [
            { model: 'deepseek-flash', ...chat({ delta: { reasoning_content: '公开', thinking: 'undeclared-thinking',
                reasoning: 'opaque', signature: 'signature' } }) },
            chat({ delta: { thinking: 'standalone-undeclared-thinking', encrypted_content: 'ciphertext' } }),
            chat({ delta: { type: 'redacted_thinking', reasoning_content: 'flagged-redacted-value' } }),
            chat({ delta: { reasoning_content: '摘要', content: '正文', redacted_thinking: 'redacted',
                tool_calls: [{ index: 0, function: { arguments: '{"reasoning_content":"tool-private"}' } }] } }),
            chat({ message: { role: 'assistant', content: '正文', reasoning_content: '公开摘要的尾字' }, finish_reason: 'stop' }),
            '[DONE]',
        ], undefined, protocol === 'compatible_chat');
        assert.equal(thoughtOf(partials), '公开摘要的尾字');
        assert.equal(raw.stream.displayThought, thoughtOf(partials));
        assert.equal(textOf(partials), '正文');
        assert.equal(raw.json.choices[0].message.reasoning_content, '公开摘要的尾字');
        assert.equal(partials.find(partial => partial.eventType === '[DONE]').thoughtDelta, undefined);
        assert.ok(partials.every(partial => partial.kind !== 'transport' || partial.thoughtDelta === undefined));
    });
}

test('deepseek-flash: exact original-model tool replay, but no thought to a different model using the same Chat protocol', async () => {
    const sourceEndpoint = 'https://api.deepseek.com/v1/chat/completions';
    const toolCall = { id: 'lookup-1', type: 'function', function: { name: 'lookup', arguments: '{"topic":"public"}' } };
    const native = { role: 'assistant', content: '可见正文', reasoning_content: '公开摘要', thinking: 'undeclared-thinking',
        reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque-detail' }], signature: 'signature', tool_calls: [toolCall] };
    const { raw, partials } = await receive(attemptFor('compatible_chat'), [
        { model: 'deepseek-flash', ...chat({ delta: { reasoning_content: '公开摘要', content: '可见正文' } }) },
        chat({ message: native, finish_reason: 'tool_calls' }),
        '[DONE]',
    ]);
    assert.equal(thoughtOf(partials), '公开摘要');
    assert.equal(textOf(partials), '可见正文');
    const response = normalizeChatResponse('deepseek-fixture', raw);
    const exchange = { itemId: 'deepseek-turn', sourceProtocol: 'compatible_chat', sourceModelId: 'deepseek-flash', sourceEndpoint,
        response, results: [{ callId: 'lookup-1', name: 'lookup', result: '可见工具结果' }] };
    const base = { protocol: 'compatible_chat', messages: [{ role: 'user', content: 'fixture lookup' }] };
    const adapter = new CompatibleChatAdapter();
    const same = appendTransferredHistory(adapter, base, exchange, 'deepseek-flash', sourceEndpoint);
    assert.deepEqual(same.view.messages[1], native);
    assert.equal(same.provenance.operation, 'native_replay');
    const expected = [base.messages[0], { role: 'assistant', content: '可见正文', tool_calls: [toolCall] },
        { role: 'tool', tool_call_id: 'lookup-1', content: '可见工具结果' }];
    for (const [modelId, endpoint] of [['other-chat-model', sourceEndpoint], ['deepseek-flash', url]]) {
        const switched = appendTransferredHistory(adapter, base, exchange, modelId, endpoint);
        assert.deepEqual(adapter.encode(switched.view, modelId, {}).messages, expected);
        assert.equal(switched.provenance.operation, 'target_protocol_view');
    }
    const cross = convertHistoryExchange(exchange, { protocol: 'anthropic', modelId: 'other-provider-model' });
    assert.deepEqual(cross.response.replayMessages[0].content, [
        { type: 'text', text: '可见正文' }, { type: 'tool_use', id: 'lookup-1', name: 'lookup', input: { topic: 'public' } },
    ]);
    assert.deepEqual(response.replayMessages[0], native);
});

test('encrypted native history stays marked, and another chat route never receives the redaction fields', () => {
    assert.equal(hasNativeSignature([{ content: [{ encrypted_content: 'opaque' }] }]), true);
    assert.equal(hasNativeSignature([{ encrypted_content: '' }]), false);
    const message = { role: 'assistant', content: 'answer', redacted: true, reasoning_content: 'private-placeholder' };
    const exchange = { itemId: 'redacted-fixture', sourceProtocol: 'compatible_chat', sourceModelId: 'before',
        response: { attemptId: 'original', replayMessages: [message], blocks: [], toolCalls: [], complete: true, problems: [] }, results: [] };
    const next = convertHistoryExchange(exchange, { protocol: 'compatible_chat', modelId: 'after' });
    assert.deepEqual(next.response.replayMessages, [{ role: 'assistant', content: 'answer' }]);
    assert.equal(message.redacted, true);
});

test('changing a native model removes unsigned thought and rejects model-bound signatures without changing original history', () => {
    const answer = { type: 'text', text: 'visible-answer' };
    const messages = [
        { protocol: 'anthropic', native: { role: 'assistant', content: [{ type: 'thinking', thinking: 'public-anthropic' }, answer] },
            visible: [{ role: 'assistant', content: [answer] }] },
        { protocol: 'gemini', native: { role: 'model', parts: [{ thought: true, text: 'public-gemini' }, { text: 'visible-answer' }] },
            visible: [{ role: 'model', parts: [{ text: 'visible-answer' }] }] },
        { protocol: 'openai_responses', native: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'public-openai' }] },
            visible: [] },
    ];
    for (const { protocol, native, visible } of messages) {
        const response = { attemptId: 'original', replayMessages: [native], blocks: [], toolCalls: [], complete: true, problems: [] };
        const exchange = { itemId: 'native-turn', sourceProtocol: protocol, sourceModelId: 'old-model', response, results: [] };
        assert.deepEqual(convertHistoryExchange(exchange, { protocol, modelId: 'old-model' }).response.replayMessages, [native]);
        const projected = convertHistoryExchange(exchange, { protocol, modelId: 'new-model' });
        assert.deepEqual(projected.response.replayMessages, visible);
        assert.equal(projected.provenance.operation, 'target_protocol_view');
        const signed = { ...exchange, response: { ...response, replayMessages: [{ ...native, encrypted_content: 'model-bound' }] } };
        assert.throws(() => convertHistoryExchange(signed, { protocol, modelId: 'new-model' }),
            { code: 'E_HISTORY_SIGNATURE_INCOMPATIBLE' });
    }
});

test('Anthropic: thinking start and deltas are public, signature and redacted text do not escape', async () => {
    const event = (type, fields = {}) => ({ type, ...fields });
    const start = (index, content_block) => event('content_block_start', { index, content_block });
    const delta = (index, data) => event('content_block_delta', { index, delta: data });
    const { raw, partials } = await receive(attemptFor('anthropic'), [
        event('message_start', { message: { id: 'anthropic-fixture', content: [] } }),
        start(0, { type: 'thinking', thinking: '公开', signature: '' }),
        delta(0, { type: 'thinking_delta', thinking: '摘要' }),
        delta(0, { type: 'signature_delta', signature: 'private-signature' }),
        start(1, { type: 'redacted_thinking', data: 'private-redacted', thinking: 'private-start' }),
        delta(1, { type: 'thinking_delta', thinking: 'private-thought' }),
        delta(1, { type: 'text_delta', text: 'private-as-answer' }),
        start(2, { type: 'text', text: '' }),
        delta(2, { type: 'text_delta', text: '正文' }),
        event('message_stop'),
    ]);
    assert.equal(thoughtOf(partials), '公开摘要');
    assert.equal(textOf(partials), '正文');
    assert.equal(raw.json.content[0].signature, 'private-signature');
    assert.equal(raw.json.content[1].data, 'private-redacted');
});

test('Gemini: a signed answer remains an answer, thought parts and signatures are distinct', async () => {
    const candidate = (parts, finishReason) => ({ candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }] });
    const { raw, partials } = await receive(attemptFor('gemini'), [
        candidate([{ text: '公开摘要', thought: true, thoughtSignature: 'thought-signature' }, { thought: true, thoughtSignature: 'signature-only' }]),
        candidate([{ text: '正文', thoughtSignature: 'answer-signature' }], 'STOP'),
    ]);
    assert.equal(thoughtOf(partials), '公开摘要');
    assert.equal(textOf(partials), '正文');
    assert.equal(raw.json.candidates[0].content.parts[1].thoughtSignature, 'signature-only');
});

test('Responses: only public summary events, native sequence and snapshots are deduplicated, final-only suffix is kept', async () => {
    const reason = { id: 'reason-1', type: 'reasoning', summary: [], encrypted_content: 'private-ciphertext',
        content: [{ type: 'reasoning_text', text: 'private-raw-reasoning' }] };
    const message = { id: 'answer-1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '正文' }] };
    const summary = (type, fields = {}) => ({ type: `response.reasoning_summary_${type}`, item_id: reason.id, output_index: 0, summary_index: 0, ...fields });
    const done = { ...reason, summary: [{ type: 'summary_text', text: '公公摘要' }] };
    const finalOutput = [{ ...done, summary: [...done.summary, { type: 'summary_text', text: '末段' },
        { type: 'reasoning_text', text: 'private-incorrect-summary-type' }] }, message];
    const { raw, partials } = await receive(attemptFor('openai_responses'), [
        { type: 'response.output_item.added', output_index: 0, item: reason },
        summary('part.added', { part: { type: 'summary_text', text: '' } }),
        summary('text.delta', { sequence_number: 1, delta: '公' }),
        summary('text.delta', { sequence_number: 1, delta: '公' }),
        summary('text.delta', { sequence_number: 2, delta: '公' }),
        { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'private-raw-delta' },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'private-not-a-message' },
        summary('text.delta', { sequence_number: 3, item_id: 'other-reason', delta: 'private-mismatched-item' }),
        summary('text.done', { text: '公公摘要' }),
        summary('part.done', { part: done.summary[0] }),
        { type: 'response.output_item.done', output_index: 0, item: done },
        { type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
        { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: '正文' },
        { type: 'response.completed', response: { id: 'response-1', status: 'completed', output: finalOutput } },
    ]);
    assert.deepEqual(partials.filter(partial => partial.thoughtDelta).map(partial => partial.thoughtDelta), ['公', '公', '摘要', '末段']);
    assert.equal(textOf(partials), '正文');
    assert.deepEqual(raw.json.output, finalOutput);
});

test('progress: coalesces separate deltas, ignores stale sequences and flushes a thought-only tail before switching attempts', async () => {
    const events = [];
    const progress = createExecutionProgress({
        signal: new AbortController().signal,
        async checkpoint(phase, payload) { events.push({ phase, ...payload }); },
    }, identity);
    const original = attemptFor('compatible_chat');
    const next = attemptFor('compatible_chat', 'second');
    const partial = (attempt, seq, display = {}) => ({ attemptId: attempt.attemptId, seq, receivedAt: new Date().toISOString(),
        native: { hidden: 'private-native' }, providerResponseId: null, ...display });
    try {
        await progress.onPartial(original, partial(original, 1, { textDelta: 'A' }));
        await progress.onPartial(original, partial(original, 2, { textDelta: 'B', thoughtDelta: '甲' }));
        await progress.onPartial(original, partial(original, 2, { textDelta: 'duplicate', thoughtDelta: 'duplicate' }));
        await progress.onPartial(next, partial(next, 1));
        await progress.onPartial(original, partial(original, 3, { thoughtDelta: 'stale' }));
        await progress.onPartial(next, partial(next, 2, { thoughtDelta: '尾' }));
        await progress.onPartial(next, partial(next, 3));
        await progress.flush();
        await progress.flush();
        assert.equal(textOf(events.map(event => event.partial)), 'AB');
        assert.equal(thoughtOf(events.map(event => event.partial)), '甲尾');
        assert.equal(events.at(-1).attemptId, 'second');
        assert.equal(events.at(-1).partial.textDelta, '');
        assert.ok(events.every(event => !Object.hasOwn(event.partial, 'native')));
    } finally { progress.close(); }
});

test('runs.observe and events.read deliver pure thought without changing assistant text, including the last frame', { timeout: 5000 }, async () => {
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    const client = { principalId: 'public-thinking-owner', clientId: 'public-thinking-client' };
    const store = new MemoryStore();
    const runtime = createAgentRuntime({ store, executor: { capabilities: { hardBudget: true }, async execute(context) {
        const progress = createExecutionProgress(context, identity);
        try {
            await receive(attemptFor('compatible_chat'), [
                chat({ delta: { reasoning_content: '公开' } }),
                chat({ delta: { reasoning_content: '尾字', reasoning: 'private-native' }, finish_reason: 'stop' }),
                '[DONE]',
            ], progress);
            await progress.flush();
            arrived.resolve();
            await release.promise;
            return { status: 'succeeded', effectState: 'confirmed', cleanupState: 'released', result: { text: '' } };
        } catch (error) { arrived.reject(error); throw error; }
        finally { progress.close(); }
    } } });
    const call = (method, params) => runtime.dispatch(method, params, client);
    try {
        const issued = must(await call('conversations.prepareTemporaryCreate', {}));
        const owner = must(await call('conversations.create', { clientCommandId: issued.clientCommandId, retention: { mode: 'temporary' } }));
        const run = must(await call('runs.start', { conversationId: owner.conversationId, controlLeaseId: owner.controlLeaseId, controlEpoch: owner.controlEpoch,
            clientCommandId: randomUUID(), input: { text: 'fixture input' }, budget: { wallMs: 5000, maxModelCalls: 1, currency: 'USD', maxCostMicros: 0 } }));
        await arrived.promise;
        const query = { conversationId: owner.conversationId, runId: run.runId };
        const active = must(await call('runs.observe', query));
        assert.equal(active.visibleText, '');
        assert.equal(active.textMode, 'delta');
        assert.equal(active.textSource, 'none');
        assert.equal(thoughtOf(runProgress(active.events)), '公开尾字');
        const replay = must(await call('events.read', { conversationId: owner.conversationId, limit: 100 }));
        assert.equal(thoughtOf(runProgress(replay.events)), '公开尾字');
        assert.doesNotMatch(JSON.stringify(active.events), /private-native/);
        release.resolve();
        let ended;
        for (let poll = 0; poll < 100; poll++) {
            ended = must(await call('runs.observe', { ...query, afterCursor: active.snapshotCursor }));
            if (ended.final) break;
            await delay(10);
        }
        assert.equal(ended.final, true);
        assert.equal(ended.visibleText, '');
        assert.equal(ended.textMode, 'result');
        assert.equal(thoughtOf(runProgress(ended.events)), '');
    } finally { release.resolve(); await runtime.close(); await store.close(); }
});
