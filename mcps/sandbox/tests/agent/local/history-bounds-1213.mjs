import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson } from '../../../src/agent-server/protocol.ts';
import { readHistoryArtifact } from '../../../src/agent-server/context/artifact-source.ts';
import { hashBytes, hashContext } from '../../../src/agent-server/context/config.ts';
import { ContextService } from '../../../src/agent-server/context/service.ts';
import { MAX_MEDIA_HISTORY_SOURCE_BYTES, MAX_ORDINARY_HISTORY_BYTES } from '../../../src/agent-server/context/sources.ts';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.ts';
import { GeminiAdapter } from '../../../src/agent-server/providers/gemini.ts';

const MiB = 1024 * 1024;
const conversationId = 'offline-history-bounds';
const modelId = 'fixture-ds-flash';
const adapter = new CompatibleChatAdapter();
const baseView = { protocol: adapter.protocol, messages: [] };

function pack(value) {
    const bytes = Buffer.from(canonicalJson(value));
    return { bytes, objectRef: { hash: hashBytes(bytes), rawBytes: bytes.length } };
}

function historyFixture() {
    const items = [], archives = new Map(), frames = new Map();
    const context = {
        signal: new AbortController().signal,
        async readHistory({ cursor, limit }) {
            const end = cursor === undefined ? items.length : Number(cursor);
            const start = Math.max(0, end - limit);
            return { items: items.slice(start, end).reverse(), hasMore: start > 0, nextCursor: start > 0 ? String(start) : null,
                historyEpoch: 1, appendSeq: items.length, viewRevision: 0 };
        },
        async readContent() { assert.fail('history must use bounded archive reads'); },
    };
    const store = {
        async readArtifact({ artifactId, offset, maxBytes }) {
            const { bytes, objectRef } = archives.get(artifactId);
            const end = Math.min(offset + maxBytes, bytes.length);
            frames.set(artifactId, (frames.get(artifactId) ?? 0) + 1);
            return { artifactId, offset, totalBytes: bytes.length, mime: 'application/json', sha256: objectRef.hash,
                dataBase64: bytes.subarray(offset, end).toString('base64'), complete: end === bytes.length,
                nextOffset: end === bytes.length ? null : end };
        },
    };
    return { items, archives, frames, store,
        add(archive, role, roundId, stepId) {
            const seq = items.length + 1;
            const kind = { user: 'input_consumed', assistant: 'model_step', tool: 'tool_step' }[role];
            const item = { seq, itemId: `item-${seq}`, contentId: `content-${seq}`, objectRef: archive.objectRef, role, kind, roundId, stepId,
                effective: true, view: 'raw', runId: 'fixture-run', runEpoch: 1, providerProtocol: adapter.protocol };
            items.push(item);
            archives.set(item.contentId, archive);
            return item;
        },
        build(overrides = {}) {
            return new ContextService().buildView({ conversationId, context, adapter, modelId, baseView,
                readItem: (item, bounds) => readHistoryArtifact(store, { conversationId, item, ...bounds, mediaExpansion: item.kind === 'model_step' }),
                ...overrides });
        },
    };
}

function archiveModel(attemptId, message, finishReason = 'stop', request) {
    const json = { model: modelId, choices: [{ index: 0, message, finish_reason: finishReason }], ...(request ? { request } : {}) };
    const response = normalizeChatResponse(attemptId, { json, body: JSON.stringify(json), headers: {}, httpStatus: 200 });
    return { kind: 'model', protocol: adapter.protocol, response };
}

test('14 rounds replay all 225 user, model and tool items while large audit copies stay in the archive', async () => {
    const fixture = historyFixture();
    const expectedMessages = [];
    const audit = 'AUDIT_COPY_ONLY_'.repeat(11_000);
    for (let round = 1; round <= 14; round++) {
        const roundId = `round-${round}`;
        const prompt = `用户原文 ${round}`;
        fixture.add(pack({ text: prompt, references: [] }), 'user', roundId, null);
        expectedMessages.push({ role: 'user', content: prompt });
        for (let step = 1; step <= 7; step++) {
            const callId = `call-${round}-${step}`;
            const message = { role: 'assistant', content: null, reasoning_content: `native-${callId}`,
                tool_calls: [{ id: callId, type: 'function', function: { name: 'fixture_tool', arguments: '{}' } }] };
            const result = `工具结果 ${callId}`;
            const model = archiveModel(callId, message, 'tool_calls', { body: audit, ordinal: callId });
            fixture.add(pack(model), 'assistant', roundId, callId);
            fixture.add(pack({ kind: 'tool', protocol: adapter.protocol, result: { callId, name: 'fixture_tool', result } }), 'tool', roundId, callId);
            expectedMessages.push(message, { role: 'tool', tool_call_id: callId, content: result });
        }
        const answer = { role: 'assistant', content: `原生回答 ${round}`, native_extension: { intact: true } };
        fixture.add(pack(archiveModel(roundId, answer, 'stop', { body: audit })), 'assistant', roundId, `finish-${round}`);
        expectedMessages.push(answer);
    }
    fixture.add(pack({ text: '继续', references: [] }), 'user', 'round-15', null);
    expectedMessages.push({ role: 'user', content: '继续' });
    const archivedBytes = fixture.items.reduce((sum, item) => sum + item.objectRef.rawBytes, 0);
    assert.ok(archivedBytes > MAX_ORDINARY_HISTORY_BYTES && archivedBytes < MAX_MEDIA_HISTORY_SOURCE_BYTES);
    const built = await fixture.build();
    const wire = adapter.encode(built.view, modelId, {});
    assert.deepEqual(wire.messages, expectedMessages);
    assert.equal(built.history.loadedItems, 225);
    assert.equal(built.history.pages, 5);
    assert.equal(built.history.completeTail, true);
    assert.equal(built.nativeReplayHash, hashContext(fixture.items.map(item => [item.itemId, item.objectRef.hash])));
    assert.equal(built.historyTransferProvenance.length, 112);
    assert.ok(!canonicalJson(wire).includes('AUDIT_COPY_ONLY_'));
    assert.ok(fixture.frames.get('content-2') > 1);
    const archive = fixture.archives.get('content-2');
    assert.equal(hashBytes(archive.bytes), archive.objectRef.hash);
    assert.equal(JSON.parse(archive.bytes).response.raw.json.request.body, audit);
    assert.equal(JSON.parse(JSON.parse(archive.bytes).response.raw.body).request.body, audit);
});

test('32 MiB still rejects actual UTF-8 assistant replay even with a larger final-view budget', async () => {
    const fixture = historyFixture();
    const text = '原'.repeat(Math.ceil((17 * MiB) / 3));
    for (let seq = 1; seq <= 2; seq++) {
        const response = archiveModel(`body-${seq}`, { role: 'assistant', content: 'fixture' }).response;
        const value = { kind: 'model', protocol: adapter.protocol, response: { ...response, replayMessages: [{ role: 'assistant', content: text }] } };
        const archive = pack(value);
        assert.ok(archive.objectRef.rawBytes < MAX_ORDINARY_HISTORY_BYTES);
        fixture.add(archive, 'assistant', `round-${seq}`, `body-${seq}`);
    }
    await assert.rejects(fixture.build({ maxViewBytes: 48 * MiB }),
        { code: 'CONTEXT_INPUT_BUDGET', message: '普通历史累计正文超过32MiB材料预算' });
    assert.equal(fixture.frames.size, 2);
});

test('archive-only tampering is still rejected by the original hash', async () => {
    const fixture = historyFixture();
    const value = archiveModel('tampered', { role: 'assistant', content: 'unchanged' }, 'stop', { body: 'original' });
    fixture.add(pack(value), 'assistant', 'round-1', 'tampered');
    const changed = structuredClone(value);
    changed.response.raw.json.request.body = 'changed!';
    await assert.rejects(fixture.build({ readItem: async () => changed }), { code: 'CONTEXT_HISTORY_STALE' });
});

test('cross-protocol conversion cannot evade the source bound with a small native replay', async () => {
    const fixture = historyFixture();
    const text = 'a'.repeat(17 * MiB);
    const value = archiveModel('cross-protocol', { role: 'assistant', content: 'small replay representation' });
    const archive = pack({ ...value, response: { ...value.response, blocks: [{ ...value.response.blocks[0], text }] } });
    fixture.add(archive, 'assistant', 'round-1', 'cross-1');
    fixture.add(archive, 'assistant', 'round-2', 'cross-2');
    await assert.rejects(fixture.build({ adapter: new GeminiAdapter(), maxViewBytes: 48 * MiB,
        baseView: { protocol: 'gemini', contents: [] } }),
        { code: 'CONTEXT_INPUT_BUDGET', message: '普通历史累计正文超过32MiB材料预算' });
});

test('the unchanged 256 MiB cumulative archive ceiling stops before reading the over-limit object', async () => {
    const fixture = historyFixture();
    const saved = archiveModel('recovery', { role: 'assistant', content: 'short reply' });
    const value = { ...saved, response: { ...saved.response, raw: { ...saved.response.raw, body: 'a'.repeat(30 * MiB) } } };
    const archive = pack(value);
    for (let seq = 1; seq <= 9; seq++) fixture.add(archive, 'assistant', `round-${seq}`, `recovery-${seq}`);
    assert.ok(8 * archive.objectRef.rawBytes < MAX_MEDIA_HISTORY_SOURCE_BYTES && 9 * archive.objectRef.rawBytes > MAX_MEDIA_HISTORY_SOURCE_BYTES);
    const reads = [];
    await assert.rejects(fixture.build({ readItem: async item => { reads.push(item.itemId); return value; } }), error =>
        error.code === 'CONTEXT_INPUT_BUDGET' && error.details?.maxRecoveryBytes === MAX_MEDIA_HISTORY_SOURCE_BYTES
        && error.details.nextItemId === 'item-1');
    assert.deepEqual(reads, ['item-9', 'item-8', 'item-7', 'item-6', 'item-5', 'item-4', 'item-3', 'item-2']);
});
