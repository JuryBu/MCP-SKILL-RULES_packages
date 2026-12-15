import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.js';
import { createContextServerAdapter } from '../../../src/agent-server/context/server-adapter.js';
import { entryFromMetadata, MemoryCatalogPort, requireModelContextWindow, resolveRuntimeOutputBudget } from '../../../src/agent-server/models/catalog.js';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.js';
import { createProfileModelService } from '../../../src/agent-server/profiles/service.js';
import { createProviderServices } from '../../../src/agent-server/providers/services.js';
import { createMemoryStore } from '../../../src/agent-server/storage/memory.js';

const day = 86_400_000;
const profileId = 'offline-catalog';
const modelId = 'fixture-model';
const instant = Date.parse('2026-12-15T20:10:00.000Z');
const localTime = value => new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'shortOffset',
}).format(new Date(value));

function fixture(metadata = { id: modelId, context_window: 65536, max_output_tokens: 8192 }) {
    let time = instant;
    let status = 200;
    let responseBody;
    let profile = { ...newProfile({ profileId, modelId, label: 'offline', protocol: 'compatible_chat', baseUrl: 'https://catalog.invalid/v1' }), revision: 1 };
    const requests = [];
    const port = new MemoryCatalogPort();
    const now = () => time;
    const profilePort = { get: async () => structuredClone(profile) };
    const provider = createProviderServices({ catalogPort: port, accountingPort: new MemoryAccountingPort(), now, profilePort,
        transport: { async request(request) {
            assert.equal(request.method, 'GET');
            assert.equal(new URL(request.url).pathname, '/v1/models');
            requests.push(request.method);
            const payload = status === 200 ? { data: [metadata] } : { error: { message: 'private upstream payload' } };
            return { status, headers: {}, body: responseBody ?? JSON.stringify(payload) };
        } } });
    return { now, port, provider, profilePort, requests, profile: () => profile,
        advance: delta => { time += delta; }, fail: body => { status = 503; responseBody = body; },
        recover: () => { status = 200; responseBody = undefined; },
        disable: () => { profile = { ...profile, discovery: { ...profile.discovery, enabled: false } }; } };
}

async function contextFor(sample) {
    const conversationId = 'catalog-ux';
    const store = createMemoryStore();
    const key = { conversationId, kind: 'conversation', id: conversationId };
    await store.commitTransition({ expected: [{ key, revision: null }],
        records: [{ key, revision: 1, value: { conversationId, state: 'open', historyEpoch: 1, appendSeq: 0, viewRevision: 1,
            options: { profileId, modelId } } }] });
    return { conversationId, context: createContextServerAdapter({ store, provider: sample.provider, dispatcher: {}, journal: {}, now: sample.now }) };
}

test('disabled discovery with expired evidence offers an offline recovery and preserves ISO on the fault', async () => {
    const sample = fixture();
    const catalog = await sample.provider.refreshModels(profileId);
    sample.advance(day);
    sample.disable();
    const { context, conversationId } = await contextFor(sample);
    const status = await context.status({ conversationId });
    assert.equal(status.unavailable.code, 'CONTEXT_CONFIG_INVALID');
    assert.match(status.unavailable.message, /压缩模型 fixture-model.*发现已关闭/);
    assert.ok(status.unavailable.message.includes(localTime(catalog.expiresAt)));
    assert.ok(!status.unavailable.message.includes(catalog.expiresAt));
    assert.match(status.unavailable.message, /model list.*offline-catalog.*model declare.*--context-window.*--max-output.*--source-ref.*expectedCatalogVersion/);
    assert.doesNotMatch(status.unavailable.message, /model refresh|请刷新|自动刷新失败/);
    await assert.rejects(context.compact({ conversationId }), error => {
        assert.equal(error.code, 'CONTEXT_CONFIG_INVALID');
        assert.match(error.message, /主模型 fixture-model.*发现已关闭/);
        assert.equal(error.details.capability, 'contextWindow');
        assert.equal(error.details.evidenceState, 'expired');
        assert.equal(error.details.evidenceExpiresAt, catalog.expiresAt);
        return true;
    });
    await assert.rejects(sample.provider.refreshModels(profileId), error => {
        assert.equal(error.code, 'E_DISCOVERY_DISABLED');
        assert.match(error.message, /发现已关闭.*model list.*model declare/);
        assert.doesNotMatch(error.message, /model refresh/);
        return true;
    });
    assert.equal(sample.requests.length, 1);
    assert.deepEqual(await sample.port.read(profileId), catalog);
});

test('HTTP 503 tells the caller when and how to refresh without retrying or replacing the old catalog', async () => {
    const sample = fixture();
    const catalog = await sample.provider.refreshModels(profileId);
    sample.advance(day);
    sample.fail();
    const read = () => sample.provider.getExecutionModel(sample.profile(), modelId, { role: '压缩模型' });
    await assert.rejects(read(), error => {
        assert.equal(error.code, 'CONTEXT_CONFIG_INVALID');
        assert.match(error.message, /压缩模型 fixture-model.*自动刷新失败.*HTTP 503.*恢复后.*model refresh --profile offline-catalog/);
        assert.match(error.message, /model declare/);
        assert.ok(error.message.includes(localTime(catalog.expiresAt)));
        assert.ok(!error.message.includes(catalog.expiresAt));
        assert.equal(error.details.expiresAt, catalog.expiresAt);
        assert.equal(error.details.evidenceExpiresAt, catalog.entries[0].contextWindow.expiresAt);
        assert.equal(error.details.autoRefreshError.code, 'E_CATALOG_HTTP');
        assert.equal(error.details.autoRefreshError.httpStatus, 503);
        assert.doesNotMatch(error.message + JSON.stringify(error.details), /private upstream payload/);
        return true;
    });
    await assert.rejects(read(), { code: 'CONTEXT_CONFIG_INVALID' });
    assert.equal(sample.requests.length, 2);
    assert.deepEqual(await sample.port.read(profileId), catalog);
    await assert.rejects(sample.provider.refreshModels(profileId), error => {
        assert.equal(error.code, 'E_RESULT_UNKNOWN');
        assert.equal(error.details.httpStatus, 503);
        assert.match(error.message, /HTTP 503.*恢复后.*model refresh --profile offline-catalog/);
        return true;
    });
    assert.equal(sample.requests.length, 3);
    assert.deepEqual(await sample.port.read(profileId), catalog);
    sample.recover();
    const renewed = await sample.provider.refreshModels(profileId);
    assert.notEqual(renewed.catalogVersion, catalog.catalogVersion);
    assert.equal((await read()).catalog.catalogVersion, renewed.catalogVersion);
    assert.equal(sample.requests.length, 4);
});

test('a plain-text 503 keeps the native parse error and omits the upstream body from the instruction', async () => {
    const sample = fixture();
    sample.fail('private upstream text');
    await assert.rejects(sample.provider.refreshModels(profileId), error => {
        assert.equal(error.code, 'E_RESPONSE_INCOMPLETE');
        assert.equal(error.details.httpStatus, 503);
        assert.equal(error.details.acceptance, 'unknown');
        assert.match(error.message, /HTTP 503.*恢复后.*model refresh --profile offline-catalog/);
        assert.doesNotMatch(error.message + JSON.stringify(error.details), /private upstream text/);
        return true;
    });
    assert.equal(sample.requests.length, 1);
    assert.equal(await sample.port.read(profileId), null);
});

test('a current names-only catalog does not turn model IDs into context or output capabilities', async () => {
    const sample = fixture({ id: modelId, object: 'model' });
    const { catalog, entry } = await sample.provider.getExecutionModel(sample.profile(), modelId);
    assert.equal(entry.contextWindow.value, null);
    assert.equal(entry.contextWindow.source, 'api');
    assert.equal(entry.maxOutputTokens.value, null);
    assert.equal(entry.pricing.status, 'unknown');
    const { context, conversationId } = await contextFor(sample);
    const status = await context.status({ conversationId });
    assert.equal(status.unavailable.code, 'CONTEXT_CONFIG_INVALID');
    assert.match(status.unavailable.message, /只确认了模型名称.*上下文窗口.*model declare/);
    assert.doesNotMatch(status.unavailable.message, /model refresh|请刷新/);
    assert.throws(() => resolveRuntimeOutputBudget(entry, sample.profile(), 4096, sample.now()), {
        code: 'E_CAPABILITY_UNKNOWN', message: /只确认了模型名称.*最大输出量/,
    });
    assert.equal(sample.requests.length, 1);
    assert.deepEqual(await sample.port.read(profileId), catalog);
});

test('an incomplete output declaration in Context keeps the capability code and identifies the compression model', async () => {
    const sample = fixture({ id: modelId, context_window: 65536 });
    const { entry } = await sample.provider.getExecutionModel(sample.profile(), modelId);
    assert.equal(requireModelContextWindow(entry, sample.profile(), sample.now()), 65536);
    const { context, conversationId } = await contextFor(sample);
    const status = await context.status({ conversationId });
    assert.equal(status.unavailable.code, 'E_CAPABILITY_UNKNOWN');
    assert.match(status.unavailable.message, /压缩模型 fixture-model.*最大输出量.*model declare/);
    assert.doesNotMatch(status.unavailable.message, /只确认了模型名称/);
    assert.equal(sample.requests.length, 1);
});

test('a permanently disabled catalog can be repaired with a source-scoped declaration rather than discovery', async () => {
    const sample = fixture({ id: modelId });
    await sample.provider.refreshModels(profileId);
    sample.disable();
    const service = createProfileModelService({ profilePort: sample.profilePort, catalog: sample.provider.models,
        refreshModels: sample.provider.refreshModels });
    const client = {};
    const page = await service.handle('models.list', { profileId }, { client });
    const observedAt = new Date(sample.now()).toISOString();
    const expiresAt = new Date(sample.now() + day).toISOString();
    const declared = entryFromMetadata(sample.profile(), { id: modelId, context_window: 65536, max_output_tokens: 8192 }, observedAt, expiresAt);
    for (const property of ['contextWindow', 'maxOutputTokens', 'inputModalities', 'outputModalities', 'tools', 'streaming', 'pricing']) {
        declared[property] = { ...declared[property], source: 'manual', sourceRef: 'https://catalog.invalid/example-model-contract' };
    }
    for (const [parameter, evidence] of Object.entries(declared.parameters)) {
        declared.parameters[parameter] = { ...evidence, source: 'manual', sourceRef: 'https://catalog.invalid/example-model-contract' };
    }
    const input = { profileId, entry: declared, expectedCatalogVersion: page.catalogVersion, clientCommandId: 'catalog-ux-declare' };
    await assert.rejects(service.handle('models.declare', input, { client }), { code: 'E_GLOBAL_AUTH_REQUIRED' });
    assert.equal((await sample.port.read(profileId)).catalogVersion, page.catalogVersion);
    let authorizations = 0;
    const authorized = { client, authorizeGlobalWrite: async () => { authorizations++; } };
    const result = await service.handle('models.declare', input, authorized);
    assert.equal(authorizations, 1);
    assert.notEqual(result.catalogVersion, page.catalogVersion);
    const catalog = await sample.port.read(profileId);
    assert.equal(catalog.catalogVersion, result.catalogVersion);
    const { entry } = await sample.provider.getExecutionModel(sample.profile(), modelId);
    assert.equal(requireModelContextWindow(entry, sample.profile(), sample.now()), 65536);
    assert.equal(resolveRuntimeOutputBudget(entry, sample.profile(), 16384, sample.now()), 8192);
    assert.equal(entry.contextWindow.source, 'manual');
    assert.equal(catalog.declarations[0].contextWindow.expiresAt, expiresAt);
    assert.equal(entry.pricing.status, 'unknown');
    assert.equal(sample.requests.length, 1);
});
