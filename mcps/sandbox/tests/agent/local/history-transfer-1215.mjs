import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freezeNativeHistoryView } from '../../../src/agent-server/context/native-view-build.js';
import { AnthropicAdapter } from '../../../src/agent-server/providers/anthropic.js';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.js';
import { GeminiAdapter } from '../../../src/agent-server/providers/gemini.js';
import * as historyTransfer from '../../../src/agent-server/providers/history-transfer.js';
import { OpenAIResponsesAdapter } from '../../../src/agent-server/providers/openai-responses.js';
import { ProgrokAdapter } from '../../../src/agent-server/providers/progrok.js';
import { ProviderStreamAssembly } from '../../../src/agent-server/providers/stream-assembly.js';
import { hotProviderResponse } from '../../../src/agent-server/storage/raw-projection.js';

const target = { protocol: 'compatible_chat', modelId: 'fixture-model', endpoint: 'https://fixture.invalid/v1/chat/completions' };
const badArguments = '{"fixture_only":';
const toolCall = (args = badArguments, id = 'fixture-bad-call') => ({
    id, type: 'function', function: { name: 'run_command', arguments: args },
});
const chat = (message, finishReason = 'tool_calls', extra = {}) => {
    const json = { id: 'fixture-response', model: target.modelId, choices: [{ index: 0, finish_reason: finishReason,
        message: { role: 'assistant', ...message } }], ...extra };
    return normalizeChatResponse('fixture-attempt', { httpStatus: 200, headers: {}, body: JSON.stringify(json), json });
};
const failed = (message = {}) => chat({ content: '保留这句已经生成的正文。', tool_calls: [toolCall()], ...message });
const exchange = (response, overrides = {}) => ({
    itemId: 'fixture-model-item', sourceProtocol: target.protocol, sourceModelId: target.modelId, sourceEndpoint: target.endpoint,
    response, results: [], sourceAttempt: { state: 'committed', toolsAuthorized: false }, ...overrides,
});
const initialView = () => ({ protocol: target.protocol, messages: [{ role: 'user', content: 'synthetic prompt' }] });

test('a committed malformed Chat response projects only non-execution text without changing the original response', () => {
    const response = failed({ reasoning_content: 'synthetic provider reasoning' });
    const baseline = JSON.stringify(response);
    assert.equal(response.complete, true);
    assert.equal(response.canExecuteTools, false);
    assert.deepEqual(response.toolCalls, []);
    assert.deepEqual(response.problems, ['E_TOOL_ARGUMENTS']);
    assert.deepEqual(response.stop, { kind: 'unknown', native: ['tool_calls'] });

    const transferred = historyTransfer.convertHistoryExchange(exchange(response), target);
    assert.equal(transferred.provenance.operation, 'target_protocol_view');
    assert.deepEqual(transferred.provenance.callIds, []);
    assert.ok(transferred.provenance.nativeRefs.includes('choices/0/message/tool_calls/0/function/arguments'));
    assert.equal(transferred.response.canExecuteTools, false);
    assert.deepEqual(transferred.response.toolCalls, []);
    assert.deepEqual(transferred.results, []);
    assert.equal(transferred.response.raw.body, response.raw.body);
    assert.notEqual(transferred.response.raw, response.raw);
    assert.ok(Object.isFrozen(transferred.response.raw));

    const adapter = new CompatibleChatAdapter();
    const appended = historyTransfer.appendTransferredHistory(adapter, initialView(), exchange(response), target.modelId, target.endpoint);
    const wireMessages = adapter.encode(appended.view, target.modelId, {}).messages;
    assert.equal(wireMessages.length, 2);
    assert.match(wireMessages[1].content, /保留这句.*未执行/su);
    assert.deepEqual(Object.keys(wireMessages[1]).sort(), ['content', 'role']);
    assert.doesNotMatch(JSON.stringify(wireMessages), /tool_calls|run_command|fixture_only|provider reasoning/u);
    assert.equal(JSON.stringify(response), baseline);
});

test('raw-reference-only history requires verified original evidence and then stays text across protocols', () => {
    const response = failed({ content: null });
    const compacted = hotProviderResponse(response);
    const rawRef = compacted.raw.rawRef;
    assert.equal(historyTransfer.needsMalformedChatHistoryRaw(exchange(compacted)), true);
    assert.equal(historyTransfer.needsMalformedChatHistoryRaw(exchange(compacted, { sourceAttempt: undefined })), false);
    assert.equal(historyTransfer.needsMalformedChatHistoryRaw(exchange(response)), false);
    assert.throws(() => historyTransfer.convertHistoryExchange(exchange(compacted), target), { code: 'E_HISTORY_INCOMPLETE' });
    const rehydrated = { ...compacted, raw: response.raw };
    for (const protocol of ['compatible_chat', 'progrok', 'gemini', 'anthropic', 'openai_responses']) {
        const destination = { protocol, modelId: 'next-fixture-model' };
        const converted = historyTransfer.convertHistoryExchange(exchange(rehydrated), destination);
        assert.equal(converted.provenance.operation, 'target_protocol_view', protocol);
        assert.equal(converted.response.raw.body, response.raw.body, protocol);
        assert.deepEqual(converted.results, [], protocol);
        const wire = JSON.stringify(converted.response.replayMessages);
        assert.match(wire, /未执行/u, protocol);
        assert.doesNotMatch(wire, /tool_calls|functionCall|tool_use|function_call|run_command|fixture_only/u, protocol);
    }
    assert.deepEqual(compacted.raw, { httpStatus: 200, headers: {}, rawRef });
});

test('complete SSE recovery checks original frames for a signature omitted by stream assembly', () => {
    const streamed = (signature = {}) => {
        const assembly = new ProviderStreamAssembly('compatible_chat');
        const events = [
            { choices: [{ index: 0, delta: { role: 'assistant', ...signature } }] },
            { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [toolCall()] }, finish_reason: 'tool_calls' }] },
        ];
        for (const event of events) assembly.accept('message', event);
        assembly.accept('[DONE]', null);
        const body = `${events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('')}data: [DONE]\r\n\r\n`;
        return normalizeChatResponse('fixture-attempt', { httpStatus: 200, headers: {}, body, json: assembly.data,
            stream: { protocol: 'compatible_chat', complete: assembly.complete, eventCount: assembly.eventCount } });
    };
    const normal = streamed();
    const signed = streamed({ signature: 'fixture-signature' });
    assert.deepEqual(signed.raw.json, normal.raw.json);
    assert.deepEqual(signed.replayMessages, normal.replayMessages);
    assert.match(historyTransfer.convertHistoryExchange(exchange(normal), target).response.replayMessages[0].content, /未执行/u);
    assert.throws(() => historyTransfer.convertHistoryExchange(exchange(signed), target), { code: 'E_HISTORY_INCOMPLETE' });
    assert.throws(() => historyTransfer.convertHistoryExchange(exchange({ ...normal, raw: { ...normal.raw, body: undefined } }),
        target), { code: 'E_HISTORY_INCOMPLETE' });
});

test('historical recovery fails closed when journal, completion, shape or native evidence is not sufficient', () => {
    const response = failed();
    const valid = chat({ content: null, tool_calls: [toolCall('{}', 'fixture-valid-call')] });
    const cases = [
        ['missing journal', exchange(response, { sourceAttempt: undefined })],
        ['uncertain journal', exchange(response, { sourceAttempt: { state: 'acceptance_unknown', toolsAuthorized: false } })],
        ['authorized', exchange(response, { sourceAttempt: { state: 'committed', toolsAuthorized: true } })],
        ['not an explicit boolean', exchange(response, { sourceAttempt: { state: 'committed', toolsAuthorized: 0 } })],
        ['tool result present', exchange(response, { results: [{ callId: 'fixture-bad-call', name: 'run_command', result: null }] })],
        ['normalized tool intent present', exchange({ ...response, toolCalls: valid.toolCalls })],
        ['live tool eligibility', exchange({ ...response, canExecuteTools: true })],
        ['incomplete response', exchange({ ...response, complete: false })],
        ['other problem', exchange({ ...response, problems: ['E_TOOL_ARGUMENTS', 'E_RESPONSE_SCHEMA'] })],
        ['no recorded problem', exchange({ ...response, problems: [] })],
        ['bad HTTP status', exchange({ ...response, raw: { ...response.raw, httpStatus: 502 } })],
        ['broken response JSON', exchange({ ...response, raw: { ...response.raw, parseError: 'invalid_json_or_non_object' } })],
        ['interrupted streaming transport', exchange({ ...response, raw: { ...response.raw, stream: { protocol: 'compatible_chat', complete: false } } })],
        ['other source protocol', exchange(response, { sourceProtocol: 'progrok' })],
        ['missing call', exchange(failed({ tool_calls: [] }))],
        ['different failure shape', exchange(failed({ tool_calls: [toolCall('null')] }))],
        ['mixed valid and invalid calls', exchange(failed({ tool_calls: [toolCall(), toolCall('{}', 'fixture-valid-call')] }))],
        ['result embedded in native tool envelope', exchange(failed({ tool_calls: [{ ...toolCall(), result: { done: true } }] }))],
        ['raw native tool result outside normalized results', exchange(chat({ content: null, tool_calls: [toolCall()] },
            'tool_calls', { tool_results: [{ id: 'fixture-bad-call', status: 'done' }] }))],
        ['and a refusal', exchange(failed({ refusal: 'synthetic refusal' }))],
        ['unsupported native content', exchange(failed({ content: [{ type: 'image_url', image_url: { url: 'https://fixture.invalid/image' } }] }))],
        ['signed native message', exchange(failed({ signature: 'fixture-signature' }))],
        ['signature in hidden native detail', exchange(failed({ reasoning_details: [{ type: 'reasoning', signature: 'fixture-signature' }] }))],
        ['opaque raw-only content', exchange(chat({ content: null, tool_calls: [toolCall()] }, 'tool_calls', { encryptedContent: 'fixture-signature' }))],
        ['raw disagrees with replay evidence', exchange({ ...response, raw: valid.raw })],
        ['multiple native candidates', exchange(chat({}, 'tool_calls', { choices: [response.raw.json.choices[0],
            { ...response.raw.json.choices[0], index: 1 }] }))],
    ];
    for (const [name, candidate] of cases) {
        assert.throws(() => historyTransfer.convertHistoryExchange(candidate, target), { code: 'E_HISTORY_INCOMPLETE' }, name);
    }
});

test('build append owns only the new messages and leaves an already loaded normal raw response unread', () => {
    const base = initialView();
    const originalPrefix = base.messages;
    const native = { role: 'assistant', content: 'normal text', reasoning_content: 'same-model thought', extension: { retained: true } };
    const response = { ...chat({ content: native.content }, 'stop'), replayMessages: [native] };
    Object.defineProperty(response, 'raw', { get() { assert.fail('normal native build must not touch raw'); } });
    assert.equal(historyTransfer.needsMalformedChatHistoryRaw(exchange(response)), false);
    const appended = historyTransfer.appendHistoryForBuild(new CompatibleChatAdapter(), base, exchange(response), target.modelId, target.endpoint);
    assert.strictEqual(appended.view, base);
    assert.strictEqual(appended.view.messages, originalPrefix);
    assert.equal(appended.provenance.operation, 'native_replay');
    assert.deepEqual(appended.view.messages.at(-1), native);
    assert.notStrictEqual(appended.view.messages.at(-1), native);
    assert.ok(Object.isFrozen(appended.view.messages.at(-1).extension));
    native.extension.retained = false;
    assert.equal(appended.view.messages.at(-1).extension.retained, true);
    assert.ok(Object.isFrozen(freezeNativeHistoryView(appended.view).messages));
});

test('build reuses the prefix on all built-in adapters while preserving tool result encoding and Gemini boundary', () => {
    const callFirst = toolCall('{"fixture":1}', 'fixture-first');
    const callSecond = toolCall('{"fixture":2}', 'fixture-second');
    const group = exchange(chat({ content: 'tool-step', tool_calls: [callFirst, callSecond] }), {
        results: [{ callId: callSecond.id, name: 'run_command', result: 'second' },
            { callId: callFirst.id, name: 'run_command', result: { zeta: true, alpha: { gamma: 1, beta: 2 } } }],
    });
    for (const [adapter, field, user] of [
        [new CompatibleChatAdapter(), 'messages', { role: 'user', content: 'before' }],
        [new ProgrokAdapter(), 'messages', { role: 'user', content: 'before' }],
        [new GeminiAdapter(), 'contents', { role: 'user', parts: [{ text: 'before' }] }],
        [new AnthropicAdapter(), 'messages', { role: 'user', content: [{ type: 'text', text: 'before' }] }],
        [new OpenAIResponsesAdapter(), 'input', { role: 'user', content: [{ type: 'input_text', text: 'before' }] }],
    ]) {
        const base = { protocol: adapter.protocol, [field]: [user] };
        const originalPrefix = base[field];
        const isolated = historyTransfer.appendTransferredHistory(adapter, base, group, target.modelId, target.endpoint);
        assert.equal(base[field].length, 1, adapter.protocol);
        assert.notStrictEqual(isolated.view[field], base[field], adapter.protocol);
        assert.notStrictEqual(isolated.view[field][0], user, adapter.protocol);
        assert.ok(Object.isFrozen(isolated.view[field][0]), adapter.protocol);
        const built = historyTransfer.appendHistoryForBuild(adapter, base, group, target.modelId, target.endpoint);
        assert.strictEqual(built.view[field], originalPrefix, adapter.protocol);
        assert.deepEqual(freezeNativeHistoryView(built.view), isolated.view, adapter.protocol);
        assert.deepEqual(built.provenance, isolated.provenance, adapter.protocol);
        if (adapter.protocol === 'gemini') {
            assert.throws(() => historyTransfer.validateHistoryTransferBoundary(built.view, [built.provenance]),
                { code: 'E_HISTORY_TARGET_TURN_REQUIRED' });
            built.view.contents.push({ role: 'user', parts: [{ text: 'after' }] });
            historyTransfer.validateHistoryTransferBoundary(built.view, [built.provenance]);
        }
    }
});

test('signed replay and rejection keep their prior wire and do not modify the build prefix', () => {
    const response = chat({ content: 'signed text', thoughtSignature: 'fixture-signature' }, 'stop');
    const base = initialView();
    const starting = structuredClone(base);
    const adapter = new CompatibleChatAdapter();
    for (const [modelId, endpoint] of [['other-model', target.endpoint], [target.modelId, 'https://other.invalid/v1']]) {
        assert.throws(() => historyTransfer.appendHistoryForBuild(adapter, base, exchange(response), modelId, endpoint),
            { code: 'E_HISTORY_SIGNATURE_INCOMPATIBLE' });
        assert.deepEqual(base, starting);
    }
    const invalid = exchange(chat({ content: null, tool_calls: [toolCall('{}')] }));
    assert.throws(() => historyTransfer.appendHistoryForBuild(adapter, base, invalid, target.modelId, target.endpoint),
        { code: 'E_TOOL_PAIRING' });
    assert.deepEqual(base, starting);
    const evidence = exchange(failed(), { sourceAttempt: undefined });
    assert.throws(() => historyTransfer.appendHistoryForBuild(adapter, base, evidence, target.modelId, target.endpoint),
        { code: 'E_HISTORY_INCOMPLETE' });
    assert.deepEqual(base, starting);
    const built = historyTransfer.appendHistoryForBuild(adapter, base, exchange(response), target.modelId, target.endpoint);
    assert.deepEqual(built.view.messages.at(-1), response.replayMessages[0]);
    assert.equal(built.provenance.operation, 'native_replay');
});

test('injected adapter retains full-view semantics and the builder can continue after its isolated output', () => {
    const original = new CompatibleChatAdapter();
    const base = initialView();
    const custom = { protocol: original.protocol, continueView(view, response, results) {
        assert.equal(view.messages[0].content, 'synthetic prompt');
        const next = original.continueHistoryView(view, response, results);
        return { ...next, messages: [{ role: 'user', content: 'custom prepared prefix' }, ...next.messages.slice(1)] };
    } };
    const group = exchange(chat({ content: null, tool_calls: [toolCall('{}')] }), {
        results: [{ callId: 'fixture-bad-call', name: 'run_command', result: 'synthetic result' }],
    });
    const built = historyTransfer.appendHistoryForBuild(custom, base, group, target.modelId, target.endpoint);
    assert.equal(base.messages[0].content, 'synthetic prompt');
    assert.equal(built.view.messages[0].content, 'custom prepared prefix');
    assert.equal(Object.isFrozen(built.view.messages), false);
    assert.ok(Object.isFrozen(built.view.messages[0]));
    assert.equal(historyTransfer.appendHistoryForBuild(original, built.view, exchange(chat({ content: 'next' }, 'stop')),
        target.modelId, target.endpoint).view.messages.at(-1).content, 'next');
});

test('long-history builder does not traverse the existing prefix on each append', context => {
    const response = chat({ content: 'synthetic history text '.repeat(16) }, 'stop');
    const item = exchange(response);
    const adapter = new CompatibleChatAdapter();
    const measure = (count, incremental) => {
        let prefixReads = 0;
        const instrument = entries => new Proxy(entries, { get(array, key, receiver) {
            if (typeof key === 'string' && /^\d+$/u.test(key)) prefixReads++;
            return Reflect.get(array, key, receiver);
        } });
        let view = initialView();
        if (incremental) view.messages = instrument(view.messages);
        const start = performance.now();
        for (let index = 0; index < count; index++) {
            if (!incremental) view = { ...view, messages: instrument(view.messages) };
            const append = incremental ? historyTransfer.appendHistoryForBuild : historyTransfer.appendTransferredHistory;
            view = append(adapter, view, item, target.modelId, target.endpoint).view;
        }
        const elapsedMs = Number((performance.now() - start).toFixed(2));
        assert.equal(view.messages.length, count + 1);
        return { count, prefixReads, elapsedMs };
    };
    for (const count of [96, 192]) {
        const isolated = measure(count, false);
        const built = measure(count, true);
        assert.equal(isolated.prefixReads, (count * (count + 1)) / 2);
        assert.equal(built.prefixReads, 0);
        context.diagnostic(JSON.stringify({ isolated, built }));
    }
});
