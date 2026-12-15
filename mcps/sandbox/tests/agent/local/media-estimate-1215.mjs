import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { canonicalJson } from '../../../src/agent-server/protocol.ts';
import { checkContextGate, totalContextTokens } from '../../../src/agent-server/context/budget.ts';
import { hashContext } from '../../../src/agent-server/context/config.ts';
import { createGeminiContextEstimator, estimateNativeMultimodalView, estimateNativeTextView, nativeViewHasMedia } from '../../../src/agent-server/context/input-estimate.ts';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.ts';
import { encodeGeminiCountTokensRequest, GeminiAdapter } from '../../../src/agent-server/providers/gemini.ts';
import { AnthropicAdapter } from '../../../src/agent-server/providers/anthropic.ts';
import { OpenAIResponsesAdapter } from '../../../src/agent-server/providers/openai-responses.ts';

const corruptLegacyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMdQAAAAASUVORK5CYII=';
const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAARACEDASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAEH/8QAGRABAQADAQAAAAAAAAAAAAAAAAERITFh/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQB/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AxtbMSc36grSADQAAAAAAAB//2Q==';
const progressiveJpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAARACEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAWAQEBAQAAAAAAAAAAAAAAAAAAAwH/2gAMAwEAAhADEAAAAY0ViGgAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAw/9oACAEBAAEFAn//xAAUEQEAAAAAAAAAAAAAAAAAAAAg/9oACAEDAQE/AV//xAAUEQEAAAAAAAAAAAAAAAAAAAAg/9oACAECAQE/AV//xAAUEAEAAAAAAAAAAAAAAAAAAAAw/9oACAEBAAY/An//xAAUEAEAAAAAAAAAAAAAAAAAAAAw/9oACAEBAAE/IX//2gAMAwEAAgADAAAAEEwQQQQf/8QAFBEBAAAAAAAAAAAAAAAAAAAAIP/aAAgBAwEBPxBf/8QAFBEBAAAAAAAAAAAAAAAAAAAAIP/aAAgBAgEBPxBf/8QAGhABAAEFAAAAAAAAAAAAAAAAAQARITAxYf/aAAgBAQABPxCJQNX7m//Z';
const gif = 'R0lGODdhIQARAIEAADpPIQsgMwAAAAAAACwAAAAAIQARAEAIKgADCBxIsKDBgwgTKlzIsKHDhxAjSpwoEQDFixgzatzIsaPHjyBDinQYEAA7';
const animatedGif = 'R0lGODlhIQARAIEAADpPIQsgMwAAAAAAACH5BAAKAAAALAAAAAAhABEAAAgqAAMIHEiwoMGDCBMqXMiwocOHECNKnCgRAMWLGDNq3Mixo8ePIEOKdBgQACH5BAEKAAEALAAAAAAhABEAgQcRGAAAAAAAAAAAAAgoAAEIHEiwoMGDCBMqXMiwocOHECNKnEixosWLGDNq3Mixo8ePIEMGBAA7';
const lossyWebp = 'UklGRkYAAABXRUJQVlA4IDoAAAAQAwCdASohABEAPm02l0ikIyIhJWgAgA2JaQAALKXNOAAA/vk3PFyZLlyD/O1bH2ff6S6XIQZUoAAA';
const losslessWebp = 'UklGRi4AAABXRUJQVlA4TCEAAAAvIAAEAA9wkJcvvHzGff4DDwrSNmC649/3mIGI/idruQAA';
const animatedWebp = 'UklGRp4AAABXRUJQVlA4WAoAAAACAAAAIAAAEAAAQU5JTQYAAAAAAAAAAABBTk1GQAAAAAAAAAAAACAAABAAAGQAAAJWUDhMJwAAAC8gAAQAD3CQly+8fMZ9/gMPBtK2ybb7930HEf2vAwAAAOAAAIBvCwBBTk1GKgAAAAAAAAAAACAAABAAAGQAAABWUDhMEQAAAC8gAAQAB9CIHhSj/4GI6H8AAA==';

function pngChunk(type, data) {
    const payload = Buffer.concat([Buffer.from(type), data]);
    const chunk = Buffer.alloc(data.length + 12);
    chunk.writeUInt32BE(data.length);
    payload.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(payload), data.length + 8);
    return chunk;
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

function pngHeader(width, height, color = 6) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = color;
    return pngChunk('IHDR', header);
}

function pngFixture(width = 1, height = 1, extras = []) {
    const pixels = Buffer.alloc((width * 4 + 1) * height);
    for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) pixels.set([20, 100, 200, 255], row * (width * 4 + 1) + 1 + column * 4);
    }
    return Buffer.concat([pngSignature, pngHeader(width, height), ...extras,
        pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const png = pngFixture();
const url = (data = png, mime = 'image/png') => `data:${mime};base64,${data}`;
const chatImage = (value = url()) => ({ type: 'image_url', image_url: { url: value, detail: 'high' } });
const responseImage = (value = url()) => ({ type: 'input_image', image_url: value });
const anthropicImage = (data = png, mime = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type: mime, data } });
const geminiImage = (data = png, mimeType = 'image/png') => ({ inlineData: { mimeType, data } });
const chat = (part, protocol = 'compatible_chat') => ({ protocol, messages: [{ role: 'user', content: [part] }] });
const gemini = (part) => ({ protocol: 'gemini', contents: [{ role: 'user', parts: [part] }] });
const anthropic = (part) => ({ protocol: 'anthropic', messages: [{ role: 'user', content: [part] }] });
const responses = (part) => ({ protocol: 'openai_responses', input: [{ role: 'user', content: [part] }] });
const estimate = (view, baseView = { protocol: view.protocol }) => estimateNativeMultimodalView(view, { baseView, summaryTokens: 0 });

function assertUnknown(view) {
    assert.equal(nativeViewHasMedia(view), true);
    const result = estimateNativeMultimodalView(view, { baseView: { protocol: view.protocol }, summaryTokens: 7 },
        () => assert.fail('unknown media did not belong in the text counter'));
    assert.equal(result.confidence, 'unknown');
    assert.equal(result.inputUpperBoundReliable, false);
    assert.equal(result.summary, 7);
    assert.equal(result.media, null);
    assert.throws(() => totalContextTokens(result), { code: 'CONTEXT_CONFIG_INVALID' });
}

test('legacy PNG bytes and other supported formats are metered by real geometry, including frames', () => {
    const cases = [[png, 'image/png', 258], [pngFixture(33, 17), 'image/png', 268],
        [jpeg, 'image/jpeg', 268], [progressiveJpeg, 'image/jpeg', 268], [gif, 'image/gif', 268],
        [animatedGif, 'image/gif', 536], [lossyWebp, 'image/webp', 268], [losslessWebp, 'image/webp', 268],
        [animatedWebp, 'image/webp', 536]];
    for (const [data, mime, media] of cases) {
        const view = gemini(geminiImage(data, mime));
        const result = estimate(view);
        assert.equal(result.media, media, mime);
        assert.equal(result.confidence, 'estimated');
        assert.equal(result.inputUpperBoundReliable, false);
        assert.equal(result.totalInputTokens, undefined);
        assert.equal(result.tokenCountEvidence, undefined);
    }
});

test('a valid 4K grayscale image is billed by measured dimensions, not its compressed byte size', () => {
    const width = 4096, height = 4096;
    const compressed = deflateSync(Buffer.alloc((width + 1) * height));
    const data = Buffer.concat([pngSignature, pngHeader(width, height, 0),
        pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
    assert.ok(data.length < 32 * 1024);
    const result = estimate(gemini(geminiImage(data)));
    assert.equal(result.media, 131_328);
    assert.equal(result.inputUpperBoundReliable, false);
});

test('four protocol envelopes and Progrok use the same local estimate and preserve the legacy text-only contract', () => {
    const views = [chat(chatImage()), chat(chatImage(), 'progrok'), responses(responseImage()), anthropic(anthropicImage()),
        gemini(geminiImage()), gemini({ inline_data: { mime_type: 'image/png', data: png } })];
    for (const view of views) {
        const details = { baseView: { protocol: view.protocol }, summaryTokens: 0 };
        assert.equal(nativeViewHasMedia(view), true);
        assert.equal(estimateNativeTextView(view, details, () => assert.fail('legacy estimator counted media as text')).confidence, 'unknown');
        assert.equal(estimateNativeMultimodalView(view, details).media, 258);
    }
});

test('system, schemas, summary, prior images and tool history are preserved without re-counting base64 as text', () => {
    const textPadding = pngChunk('tEXt', Buffer.concat([Buffer.from('Fixture\0'), Buffer.alloc(512 * 1024, 65)]));
    const largeB64 = pngFixture(1, 1, [textPadding]);
    const schema = { name: 'ordinary_tool', parameters: { type: 'object', properties: { image_url: { type: 'string' } } } };
    const baseView = { protocol: 'gemini', systemInstruction: { parts: [{ text: '系统规则' }, geminiImage()] }, tools: [schema] };
    const historical = { inlineData: { mimeType: 'image/png', data: largeB64 }, thoughtSignature: 'preserved-native-signature' };
    const view = { ...baseView, contents: [{ role: 'model', parts: [historical] },
        { role: 'user', parts: [{ text: '已保留摘要' }, { functionResponse: { name: 'ordinary_tool', response: { ok: true },
            parts: [geminiImage(), geminiImage()] } }] }] };
    const original = structuredClone(view);
    const measuredText = [];
    const details = { baseView, summaryTokens: 10 };
    const result = estimateNativeMultimodalView(view, details,
        text => { measuredText.push(text); return Buffer.byteLength(text, 'utf8'); });
    const maskedBase = { ...baseView, systemInstruction: { parts: [{ text: '系统规则' }, geminiImage('')] } };
    const maskedView = { ...maskedBase, contents: [{ role: 'model', parts: [{ ...historical, inlineData: { mimeType: 'image/png', data: '' } }] },
        { role: 'user', parts: [{ text: '已保留摘要' }, { functionResponse: { name: 'ordinary_tool', response: { ok: true },
            parts: [geminiImage(''), geminiImage('')] } }] }] };
    assert.deepEqual(measuredText, [canonicalJson(maskedBase), canonicalJson([schema]), canonicalJson(maskedView)]);
    assert.equal(result.summary, 10);
    assert.equal(result.media, 4 * 258);
    assert.equal(totalContextTokens(result), Buffer.byteLength(canonicalJson(maskedView), 'utf8') + result.media);
    assert.deepEqual(view, original);
    assert.ok(largeB64.length > 512 * 1024);
    assert.equal(checkContextGate(result, { inputBudget: totalContextTokens(result) }).allowed, false);
    assert.equal(checkContextGate(result, { inputBudget: totalContextTokens(result) + 1 }).allowed, true);
});

test('schema examples, tool arguments, tool JSON and text are not media locations', () => {
    const example = { type: 'image_url', image_url: { url: 'https://example.invalid/fixture' } };
    const schema = { name: 'normal_tool', parameters: { type: 'object', properties: { inlineData: { type: 'object' },
        fileData: { type: 'string' }, image_url: { type: 'string' } }, examples: [example] } };
    const rules = 'Rules: include the words image_url, fileData and inlineData.';
    const baseView = { protocol: 'gemini', systemInstruction: { parts: [{ text: rules }] }, tools: [schema] };
    const view = { ...baseView, contents: [{ role: 'model', parts: [{ functionCall: { name: 'normal_tool', args: {
        inlineData: { mimeType: 'image/png', data: 'example' }, input_audio: 'label' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'normal_tool', response: {
        content: [example], fileData: { fileUri: 'ordinary JSON data' } } } }, { text: url() }] }] };
    const details = { baseView, summaryTokens: 0 };
    assert.equal(nativeViewHasMedia(view), false);
    assert.deepEqual(estimateNativeMultimodalView(view, details), estimateNativeTextView(view, details));
    assert.equal(totalContextTokens(estimate(view, baseView)), Buffer.byteLength(canonicalJson(view), 'utf8'));
    assert.equal(nativeViewHasMedia(chat({ type: 'text', text: JSON.stringify(example) })), false);
    assert.equal(nativeViewHasMedia({ protocol: 'compatible_chat', messages: [
        { role: 'tool', content: JSON.stringify({ examples: [example] }) },
    ] }), false);
});

test('real adapter tool-result envelopes and replay keep local image positions', () => {
    const call = { callId: 'fixture-call', providerCallId: 'fixture-call', name: 'normal_tool', arguments: {} };
    const cases = [
        [new CompatibleChatAdapter(), chat(chatImage()), chatImage(), [{ role: 'assistant', content: [chatImage()],
            tool_calls: [{ type: 'function', id: call.callId, function: { name: call.name, arguments: '{}' } }] }]],
        [new AnthropicAdapter(), anthropic(anthropicImage()), anthropicImage(), [{ role: 'assistant', content: [
            anthropicImage(), { type: 'tool_use', id: call.callId, name: call.name, input: {} }] }]],
        [new OpenAIResponsesAdapter(), responses(responseImage()), responseImage(), [
            { type: 'message', role: 'assistant', content: [responseImage()] },
            { type: 'function_call', call_id: call.callId, name: call.name, arguments: '{}' }]],
        [new GeminiAdapter(), gemini(geminiImage()), geminiImage(), [{ role: 'model', parts: [
            { ...geminiImage(), thoughtSignature: 'opaque-fixture' }, { functionCall: { id: call.callId, name: call.name, args: {} } }] }]],
    ];
    for (const [adapter, view, part, replayMessages] of cases) {
        const response = { complete: true, canExecuteTools: true, toolCalls: [call], replayMessages };
        const result = { callId: call.callId, name: call.name, isError: false, result: { ok: true }, nativeParts: [part] };
        const rendered = adapter.continueView(view, response, [result]);
        const parameters = adapter.protocol === 'anthropic' ? { max_tokens: 32 } : {};
        const encoded = canonicalJson(adapter.encode(rendered, 'fixture-model', parameters));
        assert.equal(encoded.split(png).length - 1, 3, adapter.protocol);
        assert.ok(encoded.includes(call.callId), adapter.protocol);
        const priorCount = estimate(rendered);
        assert.equal(priorCount.media, 3 * 258, adapter.protocol);
        assert.equal(priorCount.inputUpperBoundReliable, false);
    }
    assert.equal(estimate({ protocol: 'openai_responses', input: [
        { type: 'image_generation_call', result: png }, { type: 'message', role: 'user', content: [responseImage()] },
    ] }).media, 2 * 258);
});

test('Gemini native count uses the complete original view and frozen parameters, with no local replacement or retry', async () => {
    const profile = { profileId: 'estimate-fixture', protocol: 'gemini', revision: 1, credentialGeneration: 0 };
    const parameters = { generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } };
    const modelId = 'fixture-native-count';
    const deadlineAt = '2099-01-01T00:00:00.000Z';
    const view = { ...gemini(geminiImage()), systemInstruction: { parts: [{ text: 'fixture system' }] },
        tools: [{ name: 'fixture_tool', parameters: { type: 'object' } }] };
    const details = { baseView: { protocol: 'gemini' }, summaryTokens: 0 };
    let calls = 0, stale = false;
    const counter = { async countTokens(profileId, model, original, signal, deadline, suppliedParameters) {
        calls++;
        assert.equal(original, view);
        assert.equal(suppliedParameters, parameters);
        assert.equal(deadline, deadlineAt);
        const endpoint = `https://example.invalid/models/${model}:countTokens`;
        const requestBodyHash = hashContext(encodeGeminiCountTokensRequest(original, model, stale ? undefined : suppliedParameters));
        const requestHash = hashContext({ method: 'POST', endpoint, profileId, modelId: model,
            profileRevision: profile.revision, credentialGeneration: profile.credentialGeneration, requestBodyHash });
        return { inputTokens: 431, raw: { httpStatus: 200, json: { totalTokens: 431 } },
            source: { kind: 'gemini_count_tokens', endpoint, profileId, modelId: model, deadlineAt, requestHash, requestBodyHash,
                profileRevision: profile.revision, credentialGeneration: profile.credentialGeneration,
                observedAt: '2026-12-15T00:00:00.000Z' } };
    } };
    const native = createGeminiContextEstimator({ counter, profile, modelId, parameters, deadlineAt, adapterVersion: new GeminiAdapter().version });
    const result = await native(view, details);
    assert.equal(result.confidence, 'actual');
    assert.equal(result.tokenCountEvidence.viewHash, hashContext(view));
    assert.equal(totalContextTokens(result), 431);
    assert.equal(estimateNativeMultimodalView(view, details).inputUpperBoundReliable, false);
    assert.equal(calls, 1);
    stale = true;
    await assert.rejects(native(view, details), { code: 'CONTEXT_HISTORY_STALE' });
    assert.equal(calls, 2);
});

test('remote, file and non-image content remain unknown even when another local image is present', () => {
    for (const view of [
        chat(chatImage('https://example.invalid/fixture.png')), chat(chatImage('file:///fixture/not-read.png')),
        chat({ image_url: { url: url() } }),
        chat({ type: 'input_audio', input_audio: { data: 'Zml4dHVyZQ==', format: 'wav' } }),
        { protocol: 'compatible_chat', messages: [{ role: 'assistant', content: 'text', audio: { id: 'fixture-remote' } }] },
        responses({ type: 'input_image', file_id: 'fixture-file' }), responses({ type: 'input_file', file_id: 'fixture-document' }),
        anthropic({ type: 'image', source: { type: 'url', url: 'https://example.invalid/fixture' } }),
        anthropic({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'Zml4dHVyZQ==' } }),
        gemini(geminiImage(png, 'audio/wav')), gemini({ file_data: { mime_type: 'image/png', file_uri: 'https://example.invalid/fixture' } }),
        { protocol: 'gemini', contents: [{ role: 'model', parts: [geminiImage(), { fileData: { fileUri: 'gs://fixture/remote' } }] }] },
    ]) assertUnknown(view);
});

test('corrupt headers, mismatched MIME and unsafe dimensions never become geometric estimates', () => {
    const image = Buffer.from(png, 'base64');
    const forgedPng = Buffer.concat([pngSignature, pngHeader(1, 1), pngChunk('IEND', Buffer.alloc(0))]);
    const oversizedPng = Buffer.concat([pngSignature, pngHeader(32_768, 32_768), image.subarray(33)]);
    const mismatchedGif = Buffer.from(gif, 'base64');
    mismatchedGif.writeUInt16LE(16, 32);
    const webpHeader = Buffer.from(animatedWebp, 'base64').subarray(0, 30);
    webpHeader.writeUInt32LE(webpHeader.length - 8, 4);
    const fixtures = [
        [corruptLegacyPng, 'image/png'], [forgedPng.toString('base64'), 'image/png'],
        [oversizedPng.toString('base64'), 'image/png'], [png, 'image/jpeg'], ['%%%not-base64%%%', 'image/png'],
        [image.subarray(0, 33).toString('base64'), 'image/png'], [png + '\n', 'image/png'],
        [Buffer.from('ffd8ffc0000b080001000101011100ffd9', 'hex').toString('base64'), 'image/jpeg'],
        [Buffer.from(gif, 'base64').subarray(0, 13).toString('base64'), 'image/gif'],
        [mismatchedGif.toString('base64'), 'image/gif'],
        [Buffer.from(lossyWebp, 'base64').subarray(0, -2).toString('base64'), 'image/webp'],
        [webpHeader.toString('base64'), 'image/webp'],
    ];
    for (const [data, mime] of fixtures) assertUnknown(gemini(geminiImage(data, mime)));
});
