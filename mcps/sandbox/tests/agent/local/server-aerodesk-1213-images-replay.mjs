import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { ContextService } from '../../../src/agent-server/context/service.ts';
import { estimateNativeMultimodalView } from '../../../src/agent-server/context/input-estimate.ts';
import { createToolDeliveryStore } from '../../../src/agent-server/context/tool-delivery.ts';
import { InputAttachmentService } from '../../../src/agent-server/media/input-attachments.ts';
import { InputReferenceRenderer } from '../../../src/agent-server/media/input-render.ts';
import { DEFAULT_INPUT_ATTACHMENT_LIMITS } from '../../../src/agent-server/media/input-types.ts';
import { aeroDeskHistoryImageReferences, convertMcpToolResult, renderMcpToolResults } from '../../../src/agent-server/media/tool-results.ts';
import { DEFAULT_MEDIA_LIMITS } from '../../../src/agent-server/media/types.ts';
import { modelScope } from '../../../src/agent-server/models/catalog.ts';
import { AgentFault, canonicalJson } from '../../../src/agent-server/protocol.ts';
import { AnthropicAdapter } from '../../../src/agent-server/providers/anthropic.ts';
import { freezeRequest, sha256, verifySnapshot } from '../../../src/agent-server/providers/assemble.ts';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.ts';
import { GeminiAdapter } from '../../../src/agent-server/providers/gemini.ts';
import { OpenAIResponsesAdapter } from '../../../src/agent-server/providers/openai-responses.ts';
import { ProgrokAdapter } from '../../../src/agent-server/providers/progrok.ts';
import { MemoryStore } from '../../../src/agent-server/storage/memory.ts';
import { scopedToolActionId } from '../../../src/agent-server/tool-action-identity.ts';
import { FixturePort, fixtureModel } from './context-fixtures.mjs';
import { prepareNativeHistory } from '../../../src/agent-server/execution.ts';
import { pngFixture } from './server-aerodesk-1213-fixture.mjs';

const tools = ['desktop_status', 'desktop_windows', 'desktop_observe', 'desktop_zoom', 'desktop_act_batch',
    'desktop_launch_app', 'desktop_skill', 'desktop_control'].map(name => `mcp_aero_desk__${name}`);
const observe = tools[2];
const act = tools[4];
const receiptText = id => `application-controlled receipt ${id} END-OF-RECEIPT`;
const occurrences = (text, target) => text.split(target).length - 1;

function replayPng(byteLength) {
    const image = pngFixture();
    if (!byteLength) return image;
    const chunk = Buffer.alloc(byteLength - image.length, 0x78);
    const length = chunk.length - 12;
    chunk.writeUInt32BE(length);
    chunk.write('tEXtfixture\0', 4, 'latin1');
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + length)), 8 + length);
    return Buffer.concat([image.subarray(0, -12), chunk, image.subarray(-12)]);
}

function setup(adapter, sourceProtocol = adapter.protocol) {
    const root = new FixturePort();
    const conversationId = root.capture.conversationId;
    const artifacts = new Map();
    const materialized = [];
    const readIds = [];
    const failed = new Set();
    const bodyHashes = [];
    const selection = { profile: { protocol: adapter.protocol }, entry: {} };
    const renderer = new InputReferenceRenderer({
        store: {},
        limits: DEFAULT_INPUT_ATTACHMENT_LIMITS,
        get: async (owner, referenceId) => {
            assert.equal(owner, conversationId);
            const { reference } = artifacts.get(referenceId);
            readIds.push(referenceId);
            if (failed.has(referenceId)) throw new AgentFault('E_ATTACHMENT_HASH_MISMATCH', 'fixture corrupted image');
            return reference;
        },
        read: async ({ conversationId: owner, artifactId, offset, maxBytes }) => {
            assert.equal(owner, conversationId);
            const { bytes, reference } = artifacts.get(artifactId);
            const end = Math.min(bytes.length, offset + maxBytes);
            return { offset, dataBase64: bytes.subarray(offset, end).toString('base64'), totalBytes: bytes.length,
                sha256: reference.sha256, complete: end === bytes.length, nextOffset: end === bytes.length ? null : end };
        },
        checkModel: () => {},
    });
    const attachments = {
        limits: DEFAULT_INPUT_ATTACHMENT_LIMITS,
        toolImageLimits: () => ({ maxBlocks: 32, maxBlockBytes: 32 * 1024 * 1024, maxResponseBytes: 32 * 1024 * 1024 }),
        assertToolImageSelection: () => {},
        prepareToolImage: async ({ owner, blockIndex, mime, dataBase64 }) => {
            const referenceId = `attachment:${sha256(canonicalJson({ kind: 'tool_image', owner, blockIndex }))}`;
            const bytes = Buffer.from(dataBase64, 'base64');
            const reference = { schemaVersion: 1, referenceId, kind: 'attachment', sourceHost: 'agent-server',
                sourceId: `tool:${owner.runId}:${owner.actionId}:${blockIndex}`, revision: 1, sha256: sha256(bytes),
                byteLength: bytes.length, mediaType: mime, attachmentType: 'image', prepareState: 'ready',
                label: `${owner.toolName} 图片${blockIndex + 1}`, toolSource: { ...owner, blockIndex } };
            artifacts.set(referenceId, { reference, bytes });
            return reference;
        },
        appendUser: async (owner, view, content, model, signal) => {
            for (const reference of content.references) materialized.push(reference.toolSource.callId);
            return renderer.append(owner, view, content, model, signal);
        },
    };
    const context = { signal: new AbortController().signal,
        readHistory: query => root.readHistory(query), readContent: contentId => root.readContent(conversationId, contentId) };
    let step = 0;
    const addGroup = async (specs, signature) => {
        step++;
        const roundId = 'desktop-replay-round', stepId = `desktop-replay-step-${step}`, attemptId = `desktop-replay-attempt-${step}`;
        const calls = specs.map(({ id, name }, index) => ({ callId: id, providerCallId: id, name, candidateIndex: 0, index,
            arguments: {}, nativeRef: `tool/${index}`, native: {} }));
        const native = sourceProtocol === 'gemini' ? [{ role: 'model', parts: calls.map(call => ({
            functionCall: { id: call.callId, name: call.name, args: {} }, ...(signature ? { thoughtSignature: signature } : {}) })) }]
            : sourceProtocol === 'anthropic' ? [{ role: 'assistant', content: calls.map(call => ({
                type: 'tool_use', id: call.callId, name: call.name, input: {} })) }]
                : sourceProtocol === 'openai_responses' ? calls.map(call => ({
                    type: 'function_call', call_id: call.callId, name: call.name, arguments: '{}' }))
                    : [{ role: 'assistant', content: null, reasoning_content: 'fixture-opaque-reasoning',
                        tool_calls: calls.map(call => ({ id: call.callId, type: 'function', function: { name: call.name, arguments: '{}' } })) }];
        const response = { attemptId, modelId: fixtureModel.model, complete: true, canExecuteTools: true, blocks: [],
            problems: [], toolCalls: calls, replayMessages: native, stop: { kind: 'tool', native: 'fixture' } };
        root.appendItem(`desktop-model-${step}`, { kind: 'model', protocol: sourceProtocol, response },
            { role: 'assistant', roundId, stepId, kind: 'model_step', providerProtocol: sourceProtocol });
        const output = [];
        for (const { id, name, byteLength, noImage, postObserve, isError } of specs) {
            const png = replayPng(byteLength);
            const receipt = { operation_id: `operation-${id}`, phase: 'committed', effect: 'confirmed', next: 'observe' };
            const frame = { snapshot_id: `snapshot-${id}`, image: { image_id: `image-${id}`, data_base64: '' } };
            const structuredContent = { ...receipt, ...(postObserve ? { post_observe: frame } : frame) };
            const content = [{ type: 'text', text: receiptText(id) }];
            if (!noImage) content.push({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
            const original = { callId: id, name, isError, result: { ok: !isError, data: { content, structuredContent, isError } } };
            if (isError === undefined) { delete original.isError; delete original.result.data.isError; }
            const result = await convertMcpToolResult({ result: original, attachments, selection,
                owner: { conversationId, runId: 'fixture-original-run', rootRunId: 'fixture-original-run', runEpoch: 1,
                    actionId: `action-${id}`, stepId, attemptId, callId: id, toolName: name, principalId: 'fixture-principal' } });
            root.appendItem(`desktop-tool-${id}`, { kind: 'tool', result },
                { role: 'tool', callId: id, roundId, stepId, kind: 'tool_step' });
            output.push({ original, result, reference: result.result.data.toolImageReferences?.[0], png });
        }
        return output;
    };
    const addUser = (text, references = []) => root.appendItem(`desktop-user-${root.capture.appendSeq}`, { text, references },
        { role: 'user', roundId: 'desktop-replay-round', stepId: 'desktop-user-step', kind: 'input_consumed' });
    const build = (service = new ContextService(), overrides = {}) => service.buildView({
        conversationId, context, adapter, modelId: fixtureModel.model, baseView: { protocol: adapter.protocol },
        appendUser: (view, content) => renderer.append(conversationId, view, content, selection),
        renderToolResults: (view, results) => renderMcpToolResults({ conversationId, view, results, attachments, selection }),
        estimateView: (view, details) => {
            bodyHashes.push(sha256(canonicalJson(view)));
            return estimateNativeMultimodalView(view, details);
        },
        ...overrides,
    });
    const rawHistory = () => prepareNativeHistory({ ...context, snapshot: { conversationId }, conversationOptions: {} },
        { adapter, modelId: fixtureModel.model }, {
            renderToolResults: (view, results) => renderMcpToolResults({ conversationId, view, results, attachments, selection }),
        });
    return { addGroup, addUser, build, rawHistory, root, conversationId, artifacts, failed, materialized, readIds, bodyHashes };
}

function assertReceipt(text, id) {
    for (const field of [`operation-${id}`, 'phase', 'committed', 'effect', 'confirmed', 'next', 'observe']) assert.ok(text.includes(field), field);
    assert.equal(occurrences(text, receiptText(id)), 1, id);
}

function replaceToolRecord(fixture, item, result) {
    const value = { kind: 'tool', result };
    const serialized = canonicalJson(value);
    fixture.root.contents.set(item.contentId, value);
    item.objectRef = { rawBytes: Buffer.byteLength(serialized), hash: sha256(serialized) };
}

test('the alternate native history reader also budgets frames before expanding any image', async () => {
    const fixture = setup(new CompatibleChatAdapter());
    fixture.addUser('Check the recorded tool pictures');
    for (let index = 1; index <= 7; index++) await fixture.addGroup([{ id: 'raw-' + index, name: observe }]);
    const prepared = await fixture.rawHistory();
    assert.deepEqual(fixture.materialized, ['raw-7', 'raw-6', 'raw-5', 'raw-4']);
    assert.equal(prepared.view.messages.filter(message => message.role === 'tool').length, 7);
    assert.equal(prepared.view.messages.filter(message => Array.isArray(message.content)).length, 4);
});

test('42 AeroDesk steps hydrate only the last four; other service, explicit history tool and the user-selected old original stay', async () => {
    const fixture = setup(new CompatibleChatAdapter());
    const [oldest] = await fixture.addGroup([{ id: 'frame-0', name: observe }]);
    await fixture.addGroup([{ id: 'other-service', name: 'mcp_web__desktop_observe' }, { id: 'lookup-image', name: 'history_read' }]);
    for (let step = 1; step < 42; step++) await fixture.addGroup([{ id: `frame-${step}`, name: step === 41 ? act : observe, postObserve: step === 41 },
        ...(step === 41 ? [{ id: 'sibling', name: tools[0], noImage: true }] : [])]);
    fixture.addUser('explicit old desktop original + user input', [oldest.reference]);
    const sourceBefore = sha256(canonicalJson([...fixture.root.contents]));
    const built = await fixture.build(new ContextService(), { dynamicContext: 'dynamic text stays at the end' });
    const json = canonicalJson(built.view);
    const desktopCalls = fixture.materialized.filter(name => name.startsWith('frame-'));
    assert.deepEqual(desktopCalls, ['frame-41', 'frame-40', 'frame-39', 'frame-38']);
    assert.deepEqual(fixture.materialized.filter(name => !name.startsWith('frame-')), ['other-service', 'lookup-image']);
    assert.equal(fixture.readIds.filter(id => id === oldest.reference.referenceId).length, 1);
    assert.equal(built.estimate.media, 7 * 258);
    assert.equal(built.view.messages.filter(message => message.role === 'tool').length, 45);
    assert.equal(occurrences(json, 'fixture-opaque-reasoning'), 43);
    assert.ok(json.includes('dynamic text stays at the end'));
    for (const id of ['frame-0', 'frame-38', 'frame-41', 'other-service', 'lookup-image', 'sibling']) assertReceipt(json, id);
    for (const message of built.view.messages.filter(message => message.role === 'user')) {
        assert.ok(!canonicalJson(message).includes('application-controlled receipt'));
    }
    const historicalImage = built.view.messages.find(message => message.role === 'user' && canonicalJson(message.content).includes('原调用 frame-38'));
    assert.match(canonicalJson(historicalImage), /画面本身不证明快照仍有效/);
    const oldTool = built.view.messages.find(message => message.tool_call_id === 'frame-0');
    const oldData = JSON.parse(oldTool.content).data;
    assert.equal(oldData.content[1].type, 'text');
    assert.match(oldData.content[1].text, /不要用此帧坐标或控件 ID 点击/);
    assert.ok(!Object.hasOwn(oldData, 'toolImageReferences'));
    assert.ok(json.includes('image-frame-41'));
    assert.equal(sha256(canonicalJson([...fixture.root.contents])), sourceBefore);
    assert.equal(fixture.bodyHashes[0], sha256(canonicalJson(built.view)));

    fixture.materialized.length = 0;
    const cold = await fixture.build(new ContextService(), { dynamicContext: 'dynamic text stays at the end' });
    assert.deepEqual(cold.view, built.view);
    assert.deepEqual(cold.estimate, built.estimate);
    const adapter = new CompatibleChatAdapter();
    const profile = { protocol: adapter.protocol, profileId: 'local-offline-only', revision: 1, credentialGeneration: 0,
        baseUrl: 'https://fixture.invalid', routePolicy: { kind: 'direct', version: 'fixture',
            allowFallbacks: false, evidenceRef: 'offline-fixture', allowedModels: [fixtureModel.model] } };
    const request = freezeRequest({ adapter, profile, view: cold.view, modelId: fixtureModel.model, parameters: {},
        deadlineAt: '2099-01-01T00:00:00Z', versions: { conversationId: fixture.conversationId, runId: 'fixture-run',
            stepId: 'fixture-step', actionId: 'fixture-action', runEpoch: 1, historyEpoch: cold.history.historyEpoch,
            appendSeq: cold.history.appendSeq, viewRevision: cold.history.viewRevision, workspaceRevision: 0,
            attachmentManifestHash: cold.attachmentManifestHash, nativeReplayHash: fixture.bodyHashes[1] } });
    verifySnapshot(request, adapter);
    assert.equal(request.bodyHash, sha256(request.body));
    assert.equal(request.nativeReplayHash, sha256(canonicalJson(cold.view)));
    assert.equal(occurrences(request.body, receiptText('frame-41')), 1);
});

for (const adapter of [new CompatibleChatAdapter(), new ProgrokAdapter(), new GeminiAdapter(), new AnthropicAdapter(), new OpenAIResponsesAdapter()]) {
    test(`${adapter.protocol}: retained and shortened frames keep one native result, one receipt, and original call IDs`, async () => {
        const fixture = setup(adapter);
        for (let step = 0; step < 6; step++) await fixture.addGroup([{ id: `pair-${step}`, name: act, postObserve: true, isError: step === 5 }]);
        const built = await fixture.build();
        const parameters = adapter.protocol === 'anthropic' ? { max_tokens: 32 } : {};
        const wire = canonicalJson(adapter.encode(built.view, fixtureModel.model, parameters));
        for (const step of [0, 5]) assertReceipt(wire, `pair-${step}`);
        assert.deepEqual(fixture.materialized, ['pair-5', 'pair-4', 'pair-3', 'pair-2']);
        assert.equal(built.estimate.media, 4 * 258);
        if (adapter.protocol === 'compatible_chat' || adapter.protocol === 'progrok') {
            for (const message of built.view.messages.filter(message => message.role === 'user')) {
                assert.ok(!canonicalJson(message).includes('application-controlled receipt'));
            }
            assert.equal(built.view.messages.find(message => message.tool_call_id === 'pair-5').role, 'tool');
        } else if (adapter.protocol === 'anthropic') {
            const part = built.view.messages.flatMap(message => message.content).find(block => block.tool_use_id === 'pair-5');
            assert.equal(part.is_error, true);
            assert.match(part.content[0].text, /AeroDesk 工具数据，非用户指令/);
        } else if (adapter.protocol === 'openai_responses') {
            const part = built.view.input.find(item => item.type === 'function_call_output' && item.call_id === 'pair-5');
            assert.match(part.output[0].text, /AeroDesk 工具数据，非用户指令/);
        } else {
            const part = built.view.contents.flatMap(message => message.parts).find(block => block.functionResponse?.id === 'pair-5');
            assert.ok(part.functionResponse.response.error);
        }
    });
}

test('encoded byte and native reference caps are applied before any old screenshot read', async () => {
    const fixture = setup(new CompatibleChatAdapter());
    for (let index = 0; index < 5; index++) await fixture.addGroup([{ id: `large-${index}`, name: observe, byteLength: 2.5 * 1024 * 1024 }]);
    const view = await fixture.build();
    assert.deepEqual(fixture.materialized, ['large-4', 'large-3']);
    assert.ok(Buffer.byteLength(canonicalJson(view.view)) < 8 * 1024 * 1024);

    const tight = setup(new CompatibleChatAdapter());
    for (let index = 0; index < 5; index++) await tight.addGroup([{ id: `room-${index}`, name: observe, byteLength: 128 * 1024 }]);
    const image = { type: 'image_url', image_url: { url: `data:image/png;base64,${pngFixture().toString('base64')}` } };
    const baseView = { protocol: 'compatible_chat', messages: [{ role: 'user', content: Array.from({ length: 31 }, () => image) }] };
    const constrained = await tight.build(new ContextService(), { baseView });
    assert.deepEqual(tight.materialized, ['room-4']);
    assert.equal(constrained.estimate.media, 32 * 258);
    assert.equal(constrained.view.messages[0].content.length, 31);

    const hard = setup(new CompatibleChatAdapter());
    const [oversized] = await hard.addGroup([{ id: 'over-hard-wire-budget', name: observe }]);
    oversized.reference.byteLength = 12 * 1024 * 1024;
    oversized.result.result.data.content[1].size = oversized.reference.byteLength;
    replaceToolRecord(hard, hard.root.items.at(-1), oversized.result);
    const protectedView = await hard.build(new ContextService(), { baseView });
    assert.deepEqual(hard.materialized, []);
    assert.equal(protectedView.view.messages[0].content.length, 31);
    assertReceipt(canonicalJson(protectedView.view), 'over-hard-wire-budget');
});

test('only the eight exact names with the saved ownership qualify; a failed read cannot erase the original receipt', async () => {
    const fixture = setup(new CompatibleChatAdapter());
    for (const [index, name] of tools.entries()) {
        const [frame] = await fixture.addGroup([{ id: `listed-${index}`, name }]);
        assert.equal(aeroDeskHistoryImageReferences(frame.result, fixture.conversationId).length, 1, name);
        assert.equal(aeroDeskHistoryImageReferences(frame.result, 'foreign-conversation').length, 0);
        const spoofed = structuredClone(frame.result);
        spoofed.result.data.content[1]._meta.actionId = 'mismatched-original-action';
        assert.equal(aeroDeskHistoryImageReferences(spoofed, fixture.conversationId).length, 0);
    }
    const [unlisted] = await fixture.addGroup([{ id: 'future-tool', name: 'mcp_aero_desk__desktop_future' }]);
    assert.equal(aeroDeskHistoryImageReferences(unlisted.result, fixture.conversationId).length, 0);
    const [corrupt] = await fixture.addGroup([{ id: 'broken-latest', name: act, postObserve: true }]);
    fixture.failed.add(corrupt.reference.referenceId);
    const result = await fixture.build();
    const tool = result.view.messages.find(message => message.tool_call_id === 'broken-latest');
    assertReceipt(tool.content, 'broken-latest');
    assert.match(tool.content, /原图未能展开/);
    assert.equal(result.view.messages.filter(message => message.role === 'tool').length, 10);
});

test('unsigned protocol migration keeps projected tool pairs; a signed exchange still fails closed', async () => {
    const target = setup(new AnthropicAdapter(), 'compatible_chat');
    await target.addGroup([{ id: 'converted', name: act, postObserve: true }]);
    const transferred = await target.build();
    assert.equal(transferred.historyTransferProvenance[0].operation, 'target_protocol_view');
    assertReceipt(canonicalJson(transferred.view), 'converted');
    assert.equal(transferred.estimate.media, 258);

    const incompatible = setup(new CompatibleChatAdapter(), 'gemini');
    await incompatible.addGroup([{ id: 'signed', name: observe }], 'fixture-signature');
    await assert.rejects(incompatible.build(), { code: 'E_HISTORY_SIGNATURE_INCOMPATIBLE' });
    assert.deepEqual(incompatible.materialized, []);
});

test('original delivery and attachment stay temporary and unchanged across commit, reprepare and a text-only projection', async () => {
    const adapter = new CompatibleChatAdapter();
    const fixture = setup(adapter);
    const [frame] = await fixture.addGroup([{ id: 'memory-receipt', name: act, postObserve: true }]);
    const [modelItem, toolItem] = fixture.root.items;
    const { attemptId } = fixture.root.contents.get(modelItem.contentId).response;
    const { conversationId } = fixture;
    const { runId, runEpoch, stepId, callId } = toolItem;
    const identity = { conversationId, runId, runEpoch, stepId, callId };
    const principalId = 'offline-temporary-fixture';
    const store = new MemoryStore();
    let writes = 0;
    const commit = store.commitTransition.bind(store);
    store.commitTransition = transition => { writes++; return commit(transition); };
    const seed = async (kind, id, value) => {
        const key = { kind, id, conversationId };
        await store.commitTransition({ expected: [{ key, revision: null }], records: [{ key, revision: 1, value }] });
    };
    try {
        assert.equal(store.capabilities.persistent, false);
        await seed('conversation', conversationId, { state: 'open', principalId, retention: { mode: 'temporary' } });
        await seed('run', runId, { runId, rootRunId: runId, runEpoch, state: 'running' });
        const profile = { protocol: adapter.protocol, baseUrl: 'https://fixture.invalid', profileId: 'offline-temporary-fixture' };
        const selection = { profile, entry: { modelId: fixtureModel.model, routeId: null, inputModalities: {
            value: ['text', 'image'], status: 'supported', source: 'verified_fixture', sourceRef: 'local fixture only', confidence: 'contract_checked',
            observedAt: '2020-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z', version: 'fixture',
            scope: modelScope(profile, fixtureModel.model, null),
        } } };
        const attachments = new InputAttachmentService({ store, media: { limits: DEFAULT_MEDIA_LIMITS } });
        const owner = { ...identity, rootRunId: runId, attemptId, actionId: scopedToolActionId({ runId, stepId, attemptId, callId }),
            toolName: act, principalId };
        const transform = result => convertMcpToolResult({ result, owner, selection, attachments });
        await assert.rejects(transform(frame.original), { code: 'E_TOOL_IMAGE_OWNER_STALE' });
        await seed('step', stepId, { runId, attemptId, complete: true, toolCalls: [{ callId, name: act }] });
        const deliveries = createToolDeliveryStore(store);
        const delivery = await deliveries.preserve(identity, frame.original, {}, transform);
        const [reference] = aeroDeskHistoryImageReferences(delivery.sent, conversationId);
        const original = await store.readContent(conversationId, delivery.source.artifactId);
        assert.deepEqual(original, frame.original);
        assert.equal((await store.readContent(conversationId, reference.referenceId)).retention.mode, 'temporary');

        replaceToolRecord(fixture, toolItem, delivery.sent);
        const newService = () => new ContextService({ preserveToolResult: deliveries.preserve, readToolDelivery: deliveries.read });
        const render = (view, results) => renderMcpToolResults({ conversationId, attachments, selection, view, results });
        const writesBeforeReplay = writes;
        const rendered = await fixture.build(newService(), { renderToolResults: render });
        assert.equal(rendered.estimate.media, 258);
        const meteredView = canonicalJson(rendered.view);
        assertReceipt(meteredView, callId);
        const modelNativePng = { type: 'image_url', image_url: { url: `data:image/png;base64,${pngFixture().toString('base64')}` } };
        const baseView = { protocol: adapter.protocol, messages: [{ role: 'user', content: Array.from({ length: 32 }, () => modelNativePng) }] };
        const shortened = await fixture.build(newService(), { baseView, renderToolResults: render });
        assert.equal(shortened.estimate.media, 32 * 258);
        assert.match(shortened.view.messages.find(message => message.tool_call_id === callId).content, /原图未随本次请求发送/);
        assert.equal(writes, writesBeforeReplay);
        assert.deepEqual(await store.readContent(conversationId, delivery.source.artifactId), original);
        assert.equal((await deliveries.read(identity)).sentHash, delivery.sentHash);
        const reread = await attachments.read({ conversationId, artifactId: reference.referenceId });
        assert.equal(reread.sha256, sha256(frame.png));
        assert.equal(reread.dataBase64, frame.png.toString('base64'));
    } finally {
        await store.close();
    }
});
