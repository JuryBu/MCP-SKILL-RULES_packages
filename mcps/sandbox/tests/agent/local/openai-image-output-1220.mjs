import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { measureNativeImagePayloads } from '../../../src/agent-server/context/multimodal-estimate.ts';
import { DEFAULT_MEDIA_LIMITS } from '../../../src/agent-server/media/types.ts';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { imageOutputBlock } from '../../../src/agent-server/providers/openai-image-output.ts';
import { normalizeRequestedResponse, normalizeResponsesResponse } from '../../../src/agent-server/providers/openai-responses.ts';
import { requestProviderResponse } from '../../../src/agent-server/providers/streaming.ts';
import { ProviderFault } from '../../../src/agent-server/providers/types.ts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQSTnxHwAEEAJAKtk0QwAAAABJRU5ErkJggg==';
const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAARACEDASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAEH/8QAGRABAQADAQAAAAAAAAAAAAAAAAERITFh/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQB/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AxtbMSc36grSADQAAAAAAAB//2Q==';
const gif = 'R0lGODdhIQARAIEAADpPIQsgMwAAAAAAACwAAAAAIQARAEAIKgADCBxIsKDBgwgTKlzIsKHDhxAjSpwoEQDFixgzatzIsaPHjyBDinQYEAA7';
const webp = 'UklGRi4AAABXRUJQVlA4TCEAAAAvIAAEAA9wkJcvvHzGff4DDwrSNmC649/3mIGI/idruQAA';
const imageItem = { type: 'image_generation_call', id: 'ig_fixture', status: 'completed', result: png };
const usage = { input_tokens: 8, output_tokens: 3, total_tokens: 11 };
const endpoint = 'https://image-sse.invalid/v1/responses';
const fixtureText = '图已处理';

function assertBlock(block, expected, mime, index = 0, nativeRef = 'output/0') {
    const bytes = Buffer.from(expected, 'base64');
    assert.equal(block.type, 'image');
    assert.equal(block.index, index);
    assert.equal(block.candidateIndex, 0);
    assert.equal(block.nativeRef, nativeRef);
    assert.equal(block.materialization, 'inline');
    assert.equal(block.mime, mime);
    assert.equal(block.dataBase64, expected);
    assert.equal(block.byteLength, bytes.length);
    assert.equal(block.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(block.text, undefined);
    assert.equal(block.uri, undefined);
    assert.ok(!JSON.stringify(block.native).includes(expected));
}

function frame(type, fields = {}, eventType = type) {
    return `event: ${eventType}\r\ndata: ${JSON.stringify({ type, ...fields })}\r\n\r\n`;
}

function responseFrame(type, fields = {}) {
    return frame(`response.${type}`, { response: { id: 'resp_fixture', status: type === 'created' ? 'in_progress' : type,
        model: 'image-fixture', ...fields } });
}

function itemFrame(type, item, index = 0) {
    return frame(`response.output_item.${type}`, { output_index: index, item });
}

function previewFrame() {
    return frame('response.image_generation_call.partial_image', { item_id: imageItem.id, output_index: 0,
        sequence_number: 2, partial_image_index: 0, partial_image_b64: webp });
}

async function send(body, { streaming = true, disconnect = false, partials = [] } = {}) {
    const attempt = { attemptId: 'fixture-attempt', snapshot: { profile: { protocol: 'openai_responses', baseUrl: endpoint },
        streaming, conversationId: 'fixture-conversation', endpoint, modelId: 'image-fixture' } };
    return requestProviderResponse(attempt, { async onPartial(partial) { partials.push(partial); }, transport: {
        async request(request) {
            const headers = { 'content-type': streaming ? 'text/event-stream' : 'application/json', 'x-request-id': 'req_fixture' };
            if (streaming) {
                const bytes = Buffer.from(body);
                for (let offset = 0; offset < bytes.length; offset += 23) {
                    await request.onChunk(bytes.subarray(offset, offset + 23), { status: 200, headers });
                }
            }
            if (disconnect) throw new TypeError('fixture connection lost');
            return { status: 200, headers, body };
        },
    } }, { method: 'POST', url: endpoint, headers: {}, body: '{}', timeoutMs: 5000 }, normalizeResponsesResponse);
}

test('1220 normal JSON and Images API data rows preserve the original bytes of all four formats', async () => {
    const cases = [['png', png, 'image/png'], ['JPG', jpeg, 'image/jpeg'], ['webp', webp, 'image/webp'], ['gif', gif, 'image/gif']];
    const output = cases.map(([format, bytes], index) => ({ ...imageItem, id: `ig_fixture_${index}`, output_format: format, result: bytes,
        url: 'https://image-sse.invalid/not-used', preview: webp }));
    const raw = await send(JSON.stringify({ status: 'completed', output, usage }), { streaming: false });
    assert.deepEqual(raw.json.output, output);
    for (const [index, [format, bytes, mime]] of cases.entries()) {
        assertBlock(imageOutputBlock(raw.json.output[index], index, `output/${index}`), bytes, mime, index, `output/${index}`);
        assertBlock(imageOutputBlock({ b64_json: bytes }, index, `data/${index}`), bytes, mime, index, `data/${index}`);
        assertBlock(imageOutputBlock({ b64_json: bytes.replace(/=+$/, ''), output_format: format }, 0, 'output/0'),
            bytes, mime);
    }
});

test('hosted output must honor the requested still format and replay text without the private call', () => {
    const normalize = (result, output_format) => normalizeRequestedResponse('hosted', {
        json: { status: 'completed', output: [{ ...imageItem, result }] }, headers: {}, body: '{}', httpStatus: 200,
    }, { effectiveParameters: { imageGeneration: { model: 'gpt-image-2.6-sunburst', output_format } } });
    for (const [result, format] of [[png, 'webp'], [gif, undefined]]) {
        const response = normalize(result, format);
        assert.equal(response.stop.kind, 'unknown');
        assert.ok(response.problems.includes('E_IMAGE_OUTPUT_FORMAT'));
        assert.equal(response.canExecuteTools, false);
        assert.equal(response.raw.json.output[0].result, result);
    }
    const measurement = output_format => measureNativeImagePayloads({ protocol: 'openai_responses', input: [{ ...imageItem, output_format }] });
    assert.ok(measurement('png').media > 0);
    const explicit = measurement('image/png');
    assert.equal(explicit.media, measurement('png').media);
    assert.equal(explicit.textView.input[0].result, '');
    assert.equal(explicit.textView.input[0].output_format, 'image/png');
    const normal = normalize(png, 'png');
    assert.equal(normal.stop.kind, 'completed');
    assert.equal(normal.blocks[0].dataBase64, png);
    assert.equal(normal.replayMessages[0].role, 'assistant');
    assert.doesNotMatch(JSON.stringify(normal.replayMessages), /image_generation_call|ig_fixture|iVBOR/);
});

test('1220 incomplete, missing, oversize, malformed, SVG and URL-only results cannot become image blocks', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
    const truncated = Buffer.from(png, 'base64').subarray(0, 36).toString('base64');
    const tooLarge = 'A'.repeat(Math.ceil(DEFAULT_MEDIA_LIMITS.maxBlockBytes / 3) * 4 + 4);
    const failures = [
        [{ ...imageItem, status: 'in_progress' }, 'E_IMAGE_OUTPUT_INCOMPLETE'],
        [{ ...imageItem, result: null, partial_image_b64: png }, 'MEDIA_PAYLOAD_MISSING'],
        [{ url: 'https://image-sse.invalid/not-a-file' }, 'MEDIA_PAYLOAD_MISSING'],
        [{ b64_json: `data:image/png;base64,${png}` }, 'MEDIA_MIME_MISMATCH'],
        [{ b64_json: tooLarge }, 'MEDIA_CONTENT_LIMIT'],
        [{ b64_json: svg }, 'MEDIA_MIME_MISMATCH'],
        [{ b64_json: svg, output_format: 'svg' }, 'MEDIA_MIME_UNSUPPORTED'],
        [{ b64_json: png, output_format: 'webp' }, 'MEDIA_MIME_MISMATCH'],
        [{ b64_json: truncated }, 'E_MEDIA_INVALID'],
        [{ b64_json: png.slice(0, -3) + 'h==' }, 'E_MEDIA_INVALID'],
        [{ ...imageItem, type: 'other' }, 'E_IMAGE_OUTPUT_ITEM'],
    ];
    for (const [item, code] of failures) {
        assert.throws(() => imageOutputBlock(item, 0, 'output/0'), error => error instanceof AgentFault && error.code === code, code);
    }
});

test('1220 SSE restores only the matching final image, with ordinary text and repeated preview or item events', async () => {
    const partials = [];
    const added = { ...imageItem, status: 'in_progress', result: webp };
    const message = { type: 'message', id: 'msg_fixture', role: 'assistant', content: [{ type: 'output_text', text: fixtureText }] };
    const frames = responseFrame('created', { output: [] }) + previewFrame() + itemFrame('added', added)
        + previewFrame() + frame('response.output_text.delta', { output_index: 0, content_index: 0, delta: webp },
            'response.image_generation_call.partial_image')
        + frame('response.image_generation_call.completed', { item_id: imageItem.id, output_index: 0, sequence_number: 6 })
        + itemFrame('done', imageItem) + itemFrame('added', added) + itemFrame('done', imageItem)
        + itemFrame('added', { ...message, content: [] }, 1)
        + frame('response.output_text.delta', { output_index: 1, content_index: 0, delta: fixtureText })
        + itemFrame('done', message, 1) + responseFrame('in_progress', { output: [] })
        + responseFrame('completed', { output: [message, { ...imageItem, result: null }], usage });
    const raw = await send(frames, { partials });
    assert.equal(raw.stream.complete, true);
    assert.deepEqual(raw.json.output, [message, imageItem]);
    assert.deepEqual(raw.json.usage, usage);
    assert.equal(raw.body, frames);
    assert.deepEqual(partials.filter(partial => partial.textDelta).map(partial => partial.textDelta), [fixtureText]);
    assert.ok(partials.filter(partial => partial.eventType.includes('image_generation_call')).every(partial =>
        partial.textDelta === undefined && partial.thoughtDelta === undefined));
    assertBlock(imageOutputBlock(raw.json.output[1], 1, 'output/1'), png, 'image/png', 1, 'output/1');
});

test('1220 SSE accepts a final-only image, or uses item.done when the terminal output is omitted or empty', async () => {
    const terminalOnly = await send(responseFrame('completed', { output: [imageItem] }));
    assert.deepEqual(terminalOnly.json.output, [imageItem]);
    const prefix = responseFrame('created', { output: [] }) + itemFrame('done', imageItem) + previewFrame();
    for (const output of [undefined, []]) {
        const raw = await send(prefix + responseFrame('completed', { output, usage }));
        assert.deepEqual(raw.json.output, [imageItem]);
        assertBlock(imageOutputBlock(raw.json.output[0], 0, 'output/0'), png, 'image/png');
    }
    const message = { type: 'message', id: 'msg_fixture', role: 'assistant', content: [{ type: 'output_text', text: fixtureText }] };
    const trailer = itemFrame('done', message) + itemFrame('done', imageItem, 1);
    const raw = await send(trailer + responseFrame('completed', { output: [message], usage }));
    assert.deepEqual(raw.json.output, [message, imageItem]);
});

test('1220 terminal SSE coalesces identical image IDs only and preserves the original duplicate frames', async () => {
    const another = { ...imageItem, id: 'ig_other' };
    const final = responseFrame('completed', { output: [imageItem, { ...imageItem, output_format: 'png' }, another], usage });
    const raw = await send(final + final);
    assert.equal(raw.stream.complete, true);
    assert.deepEqual(raw.json.output, [{ ...imageItem, output_format: 'png' }, another]);
    assert.equal(raw.body, final + final);
    for (const [index, item] of raw.json.output.entries()) {
        assertBlock(imageOutputBlock(item, index, `output/${index}`), png, 'image/png', index, `output/${index}`);
    }
    const duplicates = responseFrame('completed', { output: [imageItem, imageItem], usage });
    const twoImages = await send(itemFrame('done', imageItem) + itemFrame('done', another, 1) + duplicates);
    assert.deepEqual(twoImages.json.output, [imageItem, another]);
});

test('1220 conflicting values for the same image ID in a terminal SSE frame cannot become a final result', async () => {
    const prefix = responseFrame('created', { output: [] }) + itemFrame('done', imageItem);
    for (const conflict of [{ ...imageItem, result: webp }, { ...imageItem, result: null }, { ...imageItem, status: 'in_progress' }]) {
        const final = prefix + responseFrame('completed', { output: [imageItem, conflict], usage });
        await assert.rejects(send(final), error => {
            assert.ok(error instanceof ProviderFault);
            assert.equal(error.code, 'E_RESPONSE_INCOMPLETE');
            assert.equal(error.acceptance, 'accepted');
            assert.equal(error.retryable, false);
            assert.equal(error.rawResponse.stream.complete, false);
            assert.deepEqual(error.rawResponse.json.output, [imageItem, conflict]);
            assert.equal(error.rawResponse.body, final);
            assert.equal(error.usage.inputTokens, 8);
            assert.ok(!error.partialResponse.blocks.some(block => block.type === 'image'));
            return true;
        });
    }
});

test('Responses only tolerates a trailing DONE after the terminal event, never as proof of a final image', async () => {
    const prefix = responseFrame('created', { output: [] }) + itemFrame('done', imageItem);
    const done = 'data: [DONE]\n\n';
    await assert.rejects(send(prefix + done), error => error.rawResponse?.stream?.complete === false);
    const accepted = await send(prefix + responseFrame('completed', { output: [imageItem], usage }) + done);
    assert.equal(accepted.stream.complete, true);
    assert.equal(accepted.json.output[0].result, png);
});

test('1220 previews and image-completed markers are not final bytes and never convert a drop into success', async () => {
    const start = responseFrame('created', { output: [] }) + previewFrame()
        + frame('response.image_generation_call.completed', { item_id: imageItem.id, output_index: 0, result: webp });
    await assert.rejects(send(start + responseFrame('completed', { output: [], usage })), error => {
        assert.ok(error instanceof ProviderFault);
        assert.equal(error.code, 'E_RESPONSE_INCOMPLETE');
        assert.deepEqual(error.rawResponse.json.output, []);
        assert.equal(error.usage.inputTokens, 8);
        return true;
    });
    const saved = start + itemFrame('done', imageItem) + responseFrame('in_progress', { output: [], usage });
    for (const disconnect of [false, true]) {
        await assert.rejects(send(saved, { disconnect }), error => {
            assert.ok(error instanceof ProviderFault);
            assert.equal(error.acceptance, 'accepted');
            assert.equal(error.retryable, false);
            assert.equal(error.rawResponse.stream.complete, false);
            assert.equal(error.rawResponse.body, saved);
            assert.equal(error.rawResponse.json.output[0].result, png);
            assert.equal(error.usage.inputTokens, 8);
            assert.equal(error.partialResponse.complete, false);
            assert.equal(error.partialResponse.canExecuteTools, false);
            assert.ok(!error.partialResponse.blocks.some(block => block.type === 'image'));
            return true;
        });
    }
});

test('1220 conflicting SSE positions, identities or bytes keep a failed receipt rather than combining images', async () => {
    const prefix = responseFrame('created', { output: [] }) + itemFrame('done', imageItem);
    const terminal = responseFrame('completed', { output: [imageItem], usage });
    for (const body of [prefix + itemFrame('done', imageItem, 1) + terminal,
        prefix + itemFrame('done', { ...imageItem, result: webp }) + terminal,
        prefix + itemFrame('done', { ...imageItem, id: 'ig_other' }) + terminal,
        prefix + responseFrame('completed', { output: [{ ...imageItem, result: webp }], usage }),
        prefix + terminal + responseFrame('completed', { output: [{ ...imageItem, result: webp }], usage }),
        prefix + responseFrame('completed', { id: 'resp_other', output: [imageItem], usage }),
        prefix + responseFrame('in_progress', { output: [{ ...imageItem, id: 'ig_other' }] }) + responseFrame('completed', { output: [], usage }),
        prefix + itemFrame('done', { type: 'function_call', id: 'fc_other', call_id: 'call_other', name: 'fixture', arguments: '{}' }, 1)
            + responseFrame('completed', { output: [], usage })]) {
        await assert.rejects(send(body), error => {
            assert.ok(error instanceof ProviderFault);
            assert.equal(error.code, 'E_RESPONSE_INCOMPLETE');
            assert.equal(error.acceptance, 'accepted');
            assert.equal(error.rawResponse.stream.complete, false);
            assert.equal(error.rawResponse.json.id, 'resp_fixture');
            assert.equal(error.rawResponse.body, body);
            return true;
        });
    }
});

test('1220 refusal, unknown items and provider failures keep their original stop and usage paths', async () => {
    const refusal = { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: '拒绝' }] };
    const unknown = { type: 'provider_extension', marker: '保留协议证据' };
    const prefix = responseFrame('created', { output: [] }) + itemFrame('done', imageItem, 1) + previewFrame();
    const refused = await send(prefix + responseFrame('completed', { output: [refusal] }));
    assert.deepEqual(refused.json.output, [refusal]);
    assert.equal(normalizeResponsesResponse('fixture-attempt', refused).stop.kind, 'refused');
    const unsupported = await send(previewFrame() + responseFrame('completed', { output: [unknown] }));
    assert.deepEqual(unsupported.json.output, [unknown]);
    assert.ok(normalizeResponsesResponse('fixture-attempt', unsupported).problems.includes('E_NATIVE_BLOCK_UNSUPPORTED'));
    for (const [status, stop] of [['failed', 'failed'], ['incomplete', 'truncated']]) {
        const raw = await send(prefix + responseFrame(status, { output: [], usage }));
        assert.deepEqual(raw.json.output, []);
        assert.equal(normalizeResponsesResponse('fixture-attempt', raw).stop.kind, stop);
    }
    await assert.rejects(send(prefix + frame('error', { error: { code: 'fixture_error' }, usage })), error => {
        assert.ok(error instanceof ProviderFault);
        assert.equal(error.code, 'E_PROVIDER_STREAM');
        assert.equal(error.usage.inputTokens, 8);
        return true;
    });
});
