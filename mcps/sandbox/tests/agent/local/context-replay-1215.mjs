import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentFault, canonicalJson } from '../../../src/agent-server/protocol.ts';
import { hashBytes, hashContext } from '../../../src/agent-server/context/config.ts';
import { backgroundInputTokens, checkContextGate, computeConversationContextLimits, minimumLocalWindowTokens } from '../../../src/agent-server/context/budget.ts';
import { automaticRootOutputCeiling, compressionDefaults } from '../../../src/agent-server/context/compression-defaults.ts';
import { resolveLayeredModelSelection } from '../../../src/agent-server/context/model-selection.ts';
import { compressionRequestView, interactiveChunkPolicy } from '../../../src/agent-server/context/server-adapter.js';
import { appendPlainUser, ContextService } from '../../../src/agent-server/context/service.ts';
import { ReplayReadCache, replayIdentities } from '../../../src/agent-server/context/replay-read.ts';
import { ObservedInput } from '../../../src/agent-server/context/observed-input.ts';
import { hotProviderResponse } from '../../../src/agent-server/storage/raw-projection.ts';
import { resolveParameters } from '../../../src/agent-server/models/catalog.ts';

const profile = { baseUrl: 'https://chat.example.test' };
const now = Date.now();
function evidence(value) {
    return { value, status: 'supported', source: 'verified_fixture', confidence: 'contract_checked',
        scope: { endpoint: profile.baseUrl, modelId: 'reader', routeId: null }, sourceRef: 'catalog', version: '1',
        observedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString() };
}

test('active round shows the first safe local window with current output reserve, never beyond provider or delegation', () => {
    for (const [input, local, reserve] of [[18539, 20480, 4096], [47852, 24576, 4096], [49221, 24576, 6144],
        [55956, 56000, 4096], [47600, 56000, 4096]]) {
        const policy = { localContextWindowTokens: local, hardThreshold: 0.85 };
        const limits = computeConversationContextLimits(1048576, reserve, policy);
        assert.ok(input >= limits.inputBudget);
        const minimum = minimumLocalWindowTokens(input, limits, policy);
        const cap = window => computeConversationContextLimits(1048576, reserve, { ...policy, localContextWindowTokens: window }).inputBudget;
        assert.ok(minimum > local && cap(minimum) > input && cap(minimum - 1) <= input);
        assert.equal(minimumLocalWindowTokens(input, { ...limits, delegatedWindowCap: minimum - 1 }, policy), null);
        assert.equal(minimumLocalWindowTokens(input, { ...limits, providerContextWindow: minimum - 1 }, policy), null);
        assert.equal(minimumLocalWindowTokens(input, limits, { ...policy, localContextWindowTokens: null }), null);
    }
});

test('all compression protocols keep evidence limits even when the next request sees only a title', () => {
    const targets = [{ text: 'Check /404', result: 'ERR_CONNECTION_CLOSED' }];
    for (const protocol of ['compatible_chat', 'anthropic', 'openai_responses', 'gemini']) {
        for (const reason of ['background', 'hard', 'fold']) {
            const body = JSON.stringify({ targets });
            const view = compressionRequestView(protocol, { reason, chunk: { body } });
            const system = view.system ?? view.systemInstruction?.parts?.[0]?.text ?? view.messages?.[0]?.content;
            assert.match(system, /title and skeleton.*on their own/);
            assert.match(system, /observed status.*requested URL/);
            assert.match(system, /partial reads.*unverified/);
            assert.match(system, /counts.*source/);
            assert.ok(!system.includes(targets[0].result));
            assert.ok(canonicalJson(view).includes(JSON.stringify(body)));
        }
    }
});

test('native digest target agrees with UTF-8 guidance and local windows scale chunks without overriding explicit budgets', () => {
    const body = JSON.stringify({ digestBudget: { maxUtf8Bytes: 5333 }, targets: [{ text: '原始内容' }] });
    const view = compressionRequestView('compatible_chat', { reason: 'hard', chunk: { body } });
    assert.match(view.messages[0].content, /888 characters/);
    assert.equal(view.messages[1].content, body);
    const policy = { localContextWindowTokens: 98304 };
    assert.deepEqual(interactiveChunkPolicy(policy, 1048576, true), { ...policy, chunkInputTokens: 24000 });
    assert.equal(interactiveChunkPolicy({ ...policy, chunkInputTokens: 16000 }, 1048576, true).chunkInputTokens, 16000);
    assert.deepEqual(interactiveChunkPolicy(policy, 1048576, false), policy);
});

test('automatic compression moderates thinking without changing chat parameters and keeps explicit settings', () => {
    const entry = { modelId: 'reader', routeId: null, maxOutputTokens: evidence(131072),
        parameters: { reasoningEffort: evidence({ enum: ['none', 'low', 'high', 'max'] }) } };
    const defaults = { inherited: { reasoningEffort: 'max', maxOutputTokens: 131072 }, rootMaximum: 131072, window: 1048576, now };
    const shortChat = { maxOutputTokens: 4096, reasoningEffort: 'high' };
    const independent = { ...defaults, inherited: shortChat, rootMaximum: automaticRootOutputCeiling(4096, true) };
    assert.equal(compressionDefaults(entry, profile, independent).maxOutputTokens, 16384);
    assert.equal(compressionDefaults(entry, profile, { ...independent, selectedMax: 2048 }).maxOutputTokens, 2048);
    assert.equal(compressionDefaults(entry, profile, { ...independent, rootMaximum: automaticRootOutputCeiling(4096, false) }).maxOutputTokens, 4096);
    assert.equal(automaticRootOutputCeiling(32768, true), 32768);
    assert.deepEqual(shortChat, { maxOutputTokens: 4096, reasoningEffort: 'high' });
    assert.deepEqual(compressionDefaults(entry, profile, defaults).parameters, { reasoningEffort: 'low', maxOutputTokens: 16384 });
    for (const type of ['enabled', 'adaptive']) {
        const inherited = { ...defaults.inherited, thinking: { type } };
        assert.deepEqual(compressionDefaults(entry, profile, { ...defaults, inherited }).parameters,
            { reasoningEffort: 'low', maxOutputTokens: 16384 });
        assert.deepEqual(compressionDefaults(entry, profile, { ...defaults, explicit: { thinking: { type } } }).parameters,
            { thinking: { type }, maxOutputTokens: 16384 });
        assert.equal(inherited.thinking.type, type);
    }
    assert.deepEqual(compressionDefaults(entry, profile, { ...defaults, inherited: { thinking: { type: 'disabled' } } }).parameters,
        { thinking: { type: 'disabled' }, maxOutputTokens: 16384 });
    assert.equal(defaults.inherited.reasoningEffort, 'max');
    assert.deepEqual(compressionDefaults(entry, profile, { ...defaults, explicit: { reasoningEffort: 'high', maxOutputTokens: 32768 } }).parameters,
        { reasoningEffort: 'high', maxOutputTokens: 32768 });
    assert.equal(compressionDefaults(entry, profile, { ...defaults, window: 10000, selectedMax: 32000 }).maxOutputTokens, 5000);
    assert.equal(compressionDefaults(entry, profile, { ...defaults, rootMaximum: 4000 }).maxOutputTokens, 4000);
    assert.throws(() => compressionDefaults(entry, profile, { ...defaults, selectedMax: 0 }), { code: 'CONTEXT_CONFIG_INVALID' });
    const other = { ...entry, parameters: { thinkingLevel: evidence({ enum: ['MINIMAL', 'MEDIUM', 'HIGH'] }) } };
    assert.equal(compressionDefaults(other, profile, { ...defaults, inherited: {} }).parameters.thinkingLevel, 'MEDIUM');
    assert.equal(compressionDefaults({ ...entry, parameters: {} }, profile, { ...defaults, inherited: {} }).parameters.reasoningEffort, undefined);
    const stale = { ...other, parameters: { thinkingLevel: { ...other.parameters.thinkingLevel, expiresAt: new Date(now - 1).toISOString() } } };
    assert.equal(compressionDefaults(stale, profile, { ...defaults, inherited: {} }).parameters.thinkingLevel, undefined);
});

test('format feedback is measured in the outgoing native view once and never enters the next history', async () => {
    const context = { snapshot: { conversationId: 'format-repair' }, signal: new AbortController().signal,
        readHistory: async () => ({ historyEpoch: 1, appendSeq: 0, viewRevision: 0, items: [], hasMore: false }) };
    const correction = '只修正参数格式，保留这段中文和双引号 "x"。';
    for (const protocol of ['compatible_chat', 'openai_responses', 'anthropic', 'gemini']) {
        const service = new ContextService();
        const plan = { modelId: 'reader', adapter: { protocol }, parameters: {} };
        const measurements = [];
        const prepare = service.createPrepareView(() => ({ dynamicContext: '现有会话信息' }),
            result => measurements.push({ hash: hashContext(result.view), estimate: result.estimate }));
        const prior = await prepare(context, plan, { tools: [] });
        const repaired = await prepare(context, plan, { tools: [], transientUserFeedback: correction });
        const after = await prepare(context, plan, { tools: [] });
        assert.deepEqual(repaired.view, appendPlainUser(prior.view, correction), protocol);
        assert.deepEqual(repaired.history, prior.history);
        assert.deepEqual(after, prior);
        assert.equal(measurements[1].hash, hashContext(repaired.view));
        assert.notEqual(measurements[0].hash, measurements[1].hash);
        const limit = checkContextGate(measurements[0].estimate, { inputBudget: 65536 }).inputTokens + 1;
        assert.equal(checkContextGate(measurements[1].estimate, { inputBudget: limit }).allowed, false);
        assert.deepEqual(measurements[2], measurements[0]);
    }
});

test('compression and chat resolve the same profile and model without crossing profile boundaries', () => {
    const nested = { modelSelection: { profileId: 'alpha', modelId: ' first ', other: true } };
    const original = structuredClone(nested);
    assert.deepEqual(resolveLayeredModelSelection(null, nested), { profileId: 'alpha', modelId: 'first' });
    assert.deepEqual(resolveLayeredModelSelection({ ...nested, modelId: 'second' }), { profileId: 'alpha', modelId: 'second' });
    assert.deepEqual(resolveLayeredModelSelection({ ...nested, profileId: 'beta' }), { profileId: 'beta', modelId: undefined });
    assert.deepEqual(resolveLayeredModelSelection({ modelSelection: { profileId: 'beta' } }, nested),
        { profileId: 'beta', modelId: undefined });
    assert.deepEqual(resolveLayeredModelSelection({ modelSelection: { modelId: 'standalone' } }, nested),
        { profileId: 'alpha', modelId: 'standalone' });
    assert.deepEqual(nested, original);
});

test('compression never inherits a large thinking budget through the chat, profile or catalog', () => {
    const parameters = { maxOutputTokens: evidence({ type: 'integer', wirePath: 'max_tokens', min: 1, max: 131072 }),
        thinkingBudget: evidence({ type: 'integer', wirePath: 'budget', min: 0, max: 65536, default: 24576 }) };
    const entry = { modelId: 'reader', routeId: null, maxOutputTokens: evidence(131072), parameters };
    const input = { inherited: { thinkingBudget: 24576 }, window: 1048576, rootMaximum: 65536, now };
    const selectedProfile = { ...profile, parameterDefaults: { thinkingBudget: 32000 } };
    const original = { ...input.inherited };
    const auto = compressionDefaults(entry, selectedProfile, input);
    assert.deepEqual(auto.parameters, { maxOutputTokens: 16384 });
    assert.deepEqual(input.inherited, original);
    assert.deepEqual(resolveParameters(entry, selectedProfile, auto.parameters, now, 'compression'), { max_tokens: 16384 });
    const required = { ...entry, parameters: { ...parameters,
        thinkingBudget: evidence({ ...parameters.thinkingBudget.value, required: true }) } };
    assert.throws(() => resolveParameters(required, selectedProfile, auto.parameters, now, 'compression'),
        { code: 'E_PARAMETER_INVALID' });
    assert.deepEqual(resolveParameters(entry, selectedProfile, { maxOutputTokens: 65536 }, now), { max_tokens: 65536, budget: 32000 });
    const custom = compressionDefaults(entry, selectedProfile, { ...input, explicit: { thinkingBudget: 1024 } });
    assert.deepEqual(resolveParameters(entry, selectedProfile, custom.parameters, now, 'compression'), { max_tokens: 16384, budget: 1024 });
    const inherited = { thinking: { type: 'enabled', budget_tokens: 32000 } };
    assert.deepEqual(compressionDefaults(entry, profile, { ...input, inherited }).parameters, { maxOutputTokens: 16384 });
    assert.equal(inherited.thinking.budget_tokens, 32000);
    for (const explicit of [{ thinkingBudget: 16384 }, inherited]) {
        assert.throws(() => compressionDefaults(entry, profile, { ...input, explicit }), { code: 'CONTEXT_CONFIG_INVALID' });
    }
});

test('recover raw for a malformed exchange only with the same committed wire identity and no authorized tool', async () => {
    const response = { attemptId: 'broken', raw: { httpStatus: 200, body: '{"stop":"bad"}', json: { stop: 'bad' } } };
    const compact = hotProviderResponse(response);
    const original = { attempt: { attemptId: 'broken', snapshot: { conversationId: 'original' } }, state: 'committed',
        toolsAuthorized: false, response };
    const load = (record = original, conversationId = 'original') => replayIdentities({}, conversationId, async () => record).originalRaw(compact);
    assert.deepEqual(await load(), response.raw);
    assert.equal(await load(original, 'another'), undefined);
    assert.equal(await load({ ...original, state: 'unknown' }), undefined);
    assert.equal(await load({ ...original, toolsAuthorized: true }), undefined);
    assert.equal(await load({ ...original, response: { ...response, raw: { ...response.raw, body: 'mismatch' } } }), undefined);
});

function inputSample() {
    const view = { protocol: 'compatible_chat', messages: [{ role: 'user', content: '沿用检票规则'.repeat(500) },
        { role: 'system', content: 'dynamic' }] };
    const measurement = { modelId: 'reader', historyEpoch: 1, viewRevision: 2, route: 'frozen', inputTokens: 9999,
        textOnly: true, confidence: 'conservative', viewHash: hashContext(view) };
    const commit = { conversationId: 'original', modelId: 'reader', attemptId: 'a1', bodyHash: hashContext([view]), view,
        usage: { inputTokens: 2900, inputIncludesCache: true, cacheReadTokens: 1500, cacheWriteTokens: null, issues: [] } };
    const estimate = { rules: 500, schema: 500, native: 9000, summary: 0, retained: 0, media: 0, protocol: 0, confidence: 'conservative' };
    const next = { ...view, messages: [view.messages[0], { role: 'assistant', content: '已核实' }, { role: 'user', content: '改成三场' }] };
    return { view, measurement, commit, estimate, next };
}

test('committed input plus new material calibrates only background scheduling; hard checks stay conservative', () => {
    const observed = new ObservedInput(2);
    const { measurement, commit, next, estimate } = inputSample();
    observed.record(commit, measurement);
    const calibrated = observed.calibrate('original', measurement, next, estimate);
    assert.equal(backgroundInputTokens(calibrated), 2900 + Buffer.byteLength(canonicalJson(next.messages.slice(1))));
    assert.deepEqual(checkContextGate(calibrated, { inputBudget: 9999 }), { allowed: false, inputTokens: 10000, remaining: -1 });
    assert.equal(observed.calibrate('elsewhere', measurement, next, estimate), estimate);
    for (const change of [{ route: 'changed' }, { viewRevision: 3 }, { historyEpoch: 2 }]) {
        assert.equal(observed.calibrate('original', { ...measurement, ...change }, next, estimate), estimate);
    }
    assert.equal(observed.calibrate('original', measurement, { ...next, tools: [] }, estimate), estimate);
    assert.equal(observed.calibrate('original', measurement, { ...next, messages: next.messages.slice(1) }, estimate), estimate);
    observed.release('original');
    assert.equal(observed.calibrate('original', measurement, next, estimate), estimate);
});

test('unknown, incomplete or mismatched usage cannot manufacture calibrated measurements', () => {
    const { measurement, commit, next, estimate } = inputSample();
    for (const change of [{ inputTokens: null }, { inputIncludesCache: false }, { issues: ['input_bucket_mismatch'] }]) {
        const observed = new ObservedInput(2);
        observed.record({ ...commit, usage: { ...commit.usage, ...change } }, measurement);
        observed.record(commit, { ...measurement, viewHash: 'wrong' });
        assert.equal(observed.calibrate('original', measurement, next, estimate), estimate);
    }
});

test('one identity batch for repeated model steps, no mixed ownership or wrong-attempt proof', async () => {
    let calls = 0;
    const lookup = replayIdentities({ async readAttemptIdentities(conversationId, attemptIds) {
        assert.equal(conversationId, 'home');
        assert.deepEqual(attemptIds, ['model-1']);
        calls++;
        return [{ attemptId: 'model-1', modelId: 'reader', endpoint: 'local', toolsAuthorized: false, state: 'committed' }];
    } }, 'home', async () => assert.fail('unexpected full attempt'));
    await lookup.prefetch(['model-1', 'model-1']);
    await lookup.prefetch(['model-1']);
    assert.equal(calls, 1);
    assert.deepEqual(await lookup({ attemptId: 'model-1' }, { attemptId: 'model-1' }), { modelId: 'reader', endpoint: 'local',
        sourceAttempt: { state: 'committed', toolsAuthorized: false } });
    await assert.rejects(lookup({ attemptId: 'mismatch' }, { attemptId: 'model-1' }), { code: 'CONTEXT_SOURCE_GAP' });
    const foreign = replayIdentities({}, 'home', async () => ({ attempt: { attemptId: 'old', snapshot: { modelId: 'reader',
        conversationId: 'foreign', endpoint: 'old' } }, state: 'committed', toolsAuthorized: false }));
    assert.equal((await foreign({}, { attemptId: 'old' })).sourceAttempt, undefined);
});

test('temporary conversations resolve from their own journal without hiding a persistent storage error', async () => {
    let code = 'TEMPORARY_BACKEND_UNSUPPORTED';
    const lookup = replayIdentities({ async readAttemptIdentities() { throw new AgentFault(code, 'no durable records'); } },
        'temporary', async attemptId => ({ state: 'committed', toolsAuthorized: false,
            attempt: { attemptId, snapshot: { conversationId: 'temporary', modelId: 'local', endpoint: 'local' } } }));
    await lookup.prefetch(['temp-1']);
    assert.equal((await lookup({}, { attemptId: 'temp-1' })).modelId, 'local');
    code = 'STORAGE_UNAVAILABLE';
    await assert.rejects(lookup.prefetch(['temp-2']), { code });
});

test('legacy raw wire is verified then left out of the request; stale and cross-session data never reuse that entry', async () => {
    const original = { kind: 'model', response: { raw: { httpStatus: 200, body: 'x'.repeat(470000), json: {} },
        replayMessages: [{ role: 'assistant', content: '保留' }] } };
    const bytes = Buffer.from(canonicalJson(original));
    const item = { itemId: 'first', kind: 'model_step', contentId: 'content', objectRef: { hash: hashBytes(bytes), rawBytes: bytes.length } };
    let reads = 0;
    const cache = new ReplayReadCache({ async readArtifact({ artifactId, offset, maxBytes }) {
        reads++;
        const part = bytes.subarray(offset, offset + maxBytes);
        const complete = offset + part.length === bytes.length;
        return { artifactId, offset, nextOffset: complete ? null : offset + part.length, totalBytes: bytes.length, complete,
            dataBase64: part.toString('base64'), sha256: item.objectRef.hash, mime: 'application/json' };
    } });
    const read = (conversationId, epoch = 1, record = item) => cache.read(conversationId, epoch, record, 262144, new AbortController().signal);
    const first = await read('one');
    cache.cover('one', 1, [item]);
    assert.equal(cache.hasCoverage('one'), true);
    assert.equal(cache.hasCoverage('two'), false);
    assert.deepEqual(first.response.raw, { httpStatus: 200 });
    first.response.replayMessages[0].content = 'changed';
    assert.equal((await read('one')).response.replayMessages[0].content, '保留');
    assert.equal(reads, 2);
    await read('two');
    await read('one', 2);
    cache.releaseConversation('one');
    assert.equal(cache.hasCoverage('one'), false);
    await read('one');
    assert.equal(reads, 8);
    await assert.rejects(read('one', 1, { ...item, value: { kind: 'unknown' } }), { code: 'CONTEXT_HISTORY_STALE' });
});
