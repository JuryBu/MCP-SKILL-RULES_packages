import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeGeminiResponse } from '../../../src/agent-server/providers/gemini.js';
import { InputReferenceRenderer } from '../../../src/agent-server/media/input-render.js';
import { DEFAULT_INPUT_ATTACHMENT_LIMITS } from '../../../src/agent-server/media/input-types.js';

const request = { toolCall: { id: 'local-1', toolType: 'MEDIA_PROCESSING' }, thoughtSignature: 'opaque-a' };
const receipt = { toolResponse: { id: 'local-1', toolType: 'MEDIA_PROCESSING' }, thoughtSignature: 'opaque-b' };
const picture = { inlineData: { mimeType: 'image/jpeg', data: '/9j/2Q==' }, thoughtSignature: 'opaque-c' };

function reply(parts, finishReason = 'STOP', extra = {}, streaming = false) {
    return normalizeGeminiResponse('fixture', { headers: {}, json: { modelVersion: 'gemini-nano-banana-3',
        candidates: [{ index: 0, finishReason, content: { role: 'model', parts } }], ...extra },
        ...(streaming ? { stream: { protocol: 'gemini' } } : {}) });
}

test('a matched Google media operation and the actual picture finish once, with native replay intact', () => {
    for (const streaming of [false, true]) {
        const parts = [request, receipt, picture];
        const result = reply(parts, 'STOP', {}, streaming);
        assert.equal(result.stop.kind, 'completed');
        assert.deepEqual(result.problems, []);
        assert.equal(result.canExecuteTools, false);
        assert.deepEqual(result.toolCalls, []);
        assert.deepEqual(result.replayMessages[0].parts, parts);
        assert.deepEqual(result.blocks.map(block => block.type), ['server_tool', 'server_tool', 'image']);
        assert.equal(result.blocks[2].nativeRef, 'candidates/0/content/parts/2');
        assert.equal(result.blocks[2].byteLength, 4);
        assert.equal(result.blocks[0].thoughtSignature, 'opaque-a');
    }
});

test('missing, duplicate, cross-candidate or foreign tool records cannot confirm a reply', () => {
    for (const parts of [[request, receipt], [request, picture], [receipt, picture], [receipt, request, picture],
        [request, receipt, receipt, picture], [request, receipt, request, receipt, picture],
        [request, { toolResponse: { ...receipt.toolResponse, id: 'wrong' } }, picture],
        [request, { toolResponse: { ...receipt.toolResponse, toolType: 'OTHER' } }, picture],
        [{ toolCall: { toolType: 'OTHER' } }, { toolResponse: { toolType: 'OTHER' } }, picture],
        [{ ...request, extra: 'unknown' }, receipt, picture], [{ thoughtSignature: 'alone' }, picture]]) {
        assert.equal(reply(parts).stop.kind, 'unknown');
    }
    const split = [request, receipt].map((part, index) => ({ index, content: { role: 'model', parts: [part, picture] }, finishReason: 'STOP' }));
    assert.equal(reply([], 'STOP', { candidates: split }).stop.kind, 'unknown');
});

test('native refusal, truncation, continuation and absent finish status remain distinct', () => {
    for (const [reason, expected] of [['SAFETY','refused'], ['MAX_TOKENS','truncated'], ['CONTINUATION','paused'], [null,'unknown'], ['OTHER','unknown']]) {
        assert.equal(reply([request, receipt, picture], reason).stop.kind, expected);
    }
});

test('selecting the saved picture ignores only paired provider records from current and prior releases', async () => {
    const renderer = new InputReferenceRenderer({ limits: DEFAULT_INPUT_ATTACHMENT_LIMITS });
    const response = reply([request, receipt, picture]);
    const render = async blocks => {
        const parts = { text: '', images: [], bytes: 0, references: 0, objects: 0, path: new Set() };
        await renderer.originalValue('offline', { kind: 'model', protocol: 'gemini', response: { ...response, blocks } }, parts);
        return parts;
    };
    const legacy = response.blocks.map(block => block.type === 'server_tool' ? { ...block, type: 'native_unknown' } : block);
    for (const blocks of [response.blocks, legacy]) {
        const parts = await render(blocks);
        assert.equal(parts.images.length, 1);
        assert.equal(parts.images[0].dataBase64, picture.inlineData.data);
        assert.doesNotMatch(parts.text, /opaque|MEDIA_PROCESSING/);
    }
    await assert.rejects(render(legacy.slice(1)), { code: 'E_REFERENCE_NATIVE_UNSUPPORTED' });
    await assert.rejects(render([{ ...legacy[0], native: { other: true } }, ...legacy.slice(1)]), { code: 'E_REFERENCE_NATIVE_UNSUPPORTED' });
});
