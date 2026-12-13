import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultOutputBudget, entryFromMetadata } from '../../../src/agent-server/models/catalog.js';
import { interactiveChunkPolicy } from '../../../src/agent-server/context/server-adapter.js';
import { validateContextPolicy } from '../../../src/agent-server/context/config.js';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.js';
import { publicSummary } from '../../../src/agent-server/providers/display-summary.js';
import { decodeResponse } from '../../../src/agent-server/providers/http.js';
import { appendTransferredHistory, convertHistoryExchange } from '../../../src/agent-server/providers/history-transfer.js';

const baseUrl = 'https://opencode.ai/inference/go/openai/v1';
test('long interactive tasks leave room for UTF-8 summaries without moving either compression threshold', () => {
    const previous = validateContextPolicy({});
    const normal = validateContextPolicy(interactiveChunkPolicy({}, 1000000, true));
    assert.deepEqual(normal, { ...previous, chunkInputTokens: 96000 });
    assert.equal(interactiveChunkPolicy({}, 256000, true).chunkInputTokens, 32000);
    assert.equal(interactiveChunkPolicy({ chunkInputTokens: 16000 }, 1000000, true).chunkInputTokens, 16000);
    assert.equal(interactiveChunkPolicy({ localContextWindowTokens: 65536 }, 1000000, true).chunkInputTokens, undefined);
    assert.deepEqual(interactiveChunkPolicy({}, 1000000, false), {});
    assert.deepEqual(interactiveChunkPolicy({}, 131072, true), {});
});
const profile = { baseUrl, protocol: 'compatible_chat', routePolicy: { kind: 'direct' } };
test('Go five-hour allowance stops here; ambiguous 429 or evidence of work stays protected', () => {
    const error = { type: 'GoUsageLimitError' };
    const metadata = { product: 'go', limitName: '5 hour' };
    const endpoint = baseUrl + '/chat/completions';
    const reply = (change, target = endpoint, headers = { 'retry-after': '7400' }) => decodeResponse({
        status: 429, headers, body: JSON.stringify({ type: 'error', error, metadata, ...change }),
    }, 'compatible_chat', target);
    assert.throws(() => reply({}), fault => fault.acceptance === 'rejected' && fault.code === 'E_QUOTA'
        && !fault.retryable && fault.retryAfterMs === 7400000 && /五小时.*124 分钟/u.test(fault.message));
    for (const change of [{ choices: [{}] }, { usage: { total_tokens: 3 } }]) {
        assert.throws(() => reply(change), fault => fault.acceptance === 'accepted' && !fault.retryable);
    }
    for (const invoke of [() => reply({}, endpoint, {}), () => reply({}, 'https://relay.invalid/chat/completions'),
        () => reply({ metadata: {} }), () => reply({ error: { type: 'Busy' } }), () => reply({ id: 'pending' })]) {
        assert.throws(invoke, fault => fault.acceptance === 'unknown' && !fault.retryable);
    }
});
const raw = json => ({ httpStatus: 200, headers: {}, body: '', json });
const entry = (changes = {}, route = {}) => entryFromMetadata({ ...profile, ...route }, {
    id: 'office-fixture', context_window: 1000000, max_output_tokens: 64000, ...changes,
}, new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 60000).toISOString());

test('only a reviewed Go chat route without explicit restrictions can infer streaming', () => {
    assert.equal(entry().streaming.value, true);
    assert.equal(entry().streaming.source, 'official_doc');
    assert.equal(entry({ capabilities: { streaming: false } }).streaming.value, false);
    assert.notEqual(entry({ capabilities: { streaming: { supported: false } } }).streaming.value, true);
    for (const route of [{ baseUrl: baseUrl + '?x' }, { baseUrl: baseUrl.replace('opencode.ai', 'mirror.invalid') },
        { baseUrl: baseUrl.replace('go/', '') }, { routePolicy: { kind: 'pool' } }]) {
        assert.notEqual(entry({}, route).streaming.value, true);
    }
});

test('interactive allowance follows the actual window and output ceiling; bounded roots retain the old allowance', () => {
    assert.equal(defaultOutputBudget(entry(), true), 32768);
    assert.equal(defaultOutputBudget(entry(), true, { localContextWindowTokens: 131072 }), 16384);
    assert.equal(defaultOutputBudget(entry({ context_window: 32000 }), true), 4096);
    assert.equal(defaultOutputBudget(entry({ max_output_tokens: 2048 }), true), 2048);
    assert.equal(defaultOutputBudget(entry({ max_output_tokens: null }), true), 4096);
    assert.equal(defaultOutputBudget(entry(), false), 4096);
});

const choice = (message, reason = 'length') => raw({ choices: [{ index: 0, finish_reason: reason,
    message: { role: 'assistant', content: null, ...message } }] });
const interrupted = { reasoning_content: 'display only', tool_calls: [
    { id: 'unfinished', type: 'function', function: { name: 'write_file', arguments: '{"path":"unused' } },
] };
const exchange = (response, overrides = {}) => ({ response, sourceProtocol: 'compatible_chat', itemId: 'item',
    sourceModelId: 'office-fixture', results: [], ...overrides });
const target = { protocol: 'compatible_chat', modelId: 'office-fixture' };

test('confirmed length without dispatched tools keeps text but cannot replay partial arguments, including on model change', () => {
    const response = normalizeChatResponse('attempt', choice({ ...interrupted, content: '前一段' }));
    const original = JSON.stringify(response);
    assert.deepEqual(response.problems, ['E_TOOL_ARGUMENTS']);
    for (const next of [target, { protocol: 'gemini', modelId: 'next' }]) {
        const view = convertHistoryExchange(exchange(response), next);
        assert.equal(view.provenance.operation, 'target_protocol_view');
        assert.match(JSON.stringify(view.response.replayMessages), /前一段.*没有执行/u);
        assert.doesNotMatch(JSON.stringify(view.response.replayMessages), /tool_calls|unused|display only|write_file/u);
        assert.deepEqual(view.response.toolCalls, []);
        assert.equal(view.response.canExecuteTools, false);
    }
    assert.equal(JSON.stringify(response), original);
    const empty = normalizeChatResponse('attempt', choice({ reasoning_content: 'display only' }));
    assert.match(convertHistoryExchange(exchange(empty), target).response.replayMessages[0].content, /尚未生成正文/u);
});

test('legacy truncated function arguments never reach the next request, with or without an endpoint change', () => {
    const adapter = new CompatibleChatAdapter();
    const original = normalizeChatResponse('legacy', choice({ content: '保留这段', function_call: interrupted.tool_calls[0].function }));
    const base = { protocol: 'compatible_chat', messages: [] };
    const sourceEndpoint = 'https://before.invalid/v1/chat/completions';
    for (const endpoint of [sourceEndpoint, 'https://after.invalid/v1/chat/completions']) {
        const next = appendTransferredHistory(adapter, base, exchange(original, { sourceEndpoint }), target.modelId, endpoint);
        const messages = adapter.encode(next.view, target.modelId, {}).messages;
        assert.equal(messages.length, 1);
        assert.doesNotMatch(JSON.stringify(messages), /function_call|unused|write_file/u);
        assert.match(messages[0].content, /保留这段.*没有执行/su);
    }
    assert.equal(original.replayMessages[0].function_call.name, 'write_file');
    assert.equal(original.canExecuteTools, false);
});

test('disconnects, other faults, signatures and existing tool results still require reconciliation', () => {
    const response = normalizeChatResponse('attempt', choice(interrupted));
    for (const sample of [{ ...response, complete: false }, { ...response, raw: { ...response.raw, stream: { complete: false } } },
        { ...response, problems: ['E_RESPONSE_SCHEMA'] }, normalizeChatResponse('attempt', choice({ ...interrupted, signature: 'sig' })),
        normalizeChatResponse('attempt', choice(interrupted, 'tool_calls'))]) {
        assert.throws(() => convertHistoryExchange(exchange(sample), target), { code: 'E_HISTORY_INCOMPLETE' });
    }
    assert.throws(() => convertHistoryExchange(exchange(response, { results: [{ callId: 'unfinished' }] }), target),
        { code: 'E_HISTORY_INCOMPLETE' });
});

test('non-streamed display summaries stay separate from visible text and never fall back to hidden fields', () => {
    const visible = choice({ content: 'answer', reasoning_content: 'summary' }, 'stop');
    const response = normalizeChatResponse('attempt', visible);
    assert.equal(response.displayThought, 'summary');
    assert.deepEqual(response.blocks.map(block => block.text), ['answer']);
    assert.deepEqual(publicSummary({ ...visible, stream: { complete: true } }, 'compatible_chat'), {});
    assert.deepEqual(publicSummary(choice({ reasoning_content: 'hidden', redacted: true }), 'compatible_chat'), {});
    assert.deepEqual(publicSummary(raw({ output: [{ type: 'reasoning', encrypted_content: 'private',
        summary: [{ type: 'summary_text', text: 'display' }] }] }), 'openai_responses'), { displayThought: 'display' });
    assert.deepEqual(publicSummary(raw({ content: [{ type: 'redacted_thinking', data: 'private' },
        { type: 'thinking', thinking: 'display', signature: 'omit' }] }), 'anthropic'), { displayThought: 'display' });
});
