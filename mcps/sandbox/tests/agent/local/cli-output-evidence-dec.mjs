import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArguments } from '../../../src/agent-cli/arguments.ts';
import { executeCommand, parseCommand } from '../../../src/agent-cli/commands.ts';
import { InteractiveCli } from '../../../src/agent-cli/ui.ts';
import { declaredParameterFields, modelParameterEmptyMessage, modelToolSupport } from '../../../src/agent-cli/ui-workflow.ts';
import { entryFromMetadata, MemoryCatalogPort, ModelCatalog, requireModelContextWindow, resolveParameters, resolveRuntimeOutputBudget, validateCapabilities } from '../../../src/agent-server/models/catalog.ts';
import { selectRequestedTools } from '../../../src/agent-server/models/tool-selection.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { PROVIDER_RPC_SIGNATURES } from '../../../src/agent-server/profiles/rpc-signatures.ts';
import { CompatibleChatAdapter } from '../../../src/agent-server/providers/compatible-chat.ts';

const observed = Date.parse('2026-12-13T04:00:00Z');
const observedAt = new Date(observed).toISOString();
const expiresAt = new Date(observed + 60_000).toISOString();
const profile = newProfile({ profileId: 'catalog-test', label: 'Catalog test', protocol: 'compatible_chat',
    baseUrl: 'https://catalog.invalid/v1', modelId: 'fixture-model' });
const bare = { id: 'fixture-model' };
const rich = { ...bare, context_window: 8192, max_output_tokens: 1024, input_modalities: ['text'], output_modalities: ['text'],
    capabilities: { tools: true }, parameters: { temperature: { type: 'number', min: 0, max: 1, default: 0.5, wirePath: 'temperature' } } };
const textRequest = { inputModalities: ['text'], outputModalities: ['text'], usesTools: false, inputTokenUpperBound: 32, maxOutputTokens: 64 };

function discovery(rows, requests = []) {
    return { transport: { async request({ method, url }) {
        requests.push([method, new URL(url).pathname]);
        assert.equal(method, 'GET');
        assert.equal(new URL(url).pathname, '/v1/models');
        return { status: 200, headers: {}, body: JSON.stringify({ data: rows }) };
    } } };
}

function unavailable(capability, evidenceState) {
    return error => {
        assert.equal(error.code, 'E_CAPABILITY_UNKNOWN');
        assert.equal(error.mayHaveStarted, false);
        assert.deepEqual(error.details, { capability, evidenceState });
        assert.match(error.message, /刷新模型目录/);
        assert.doesNotMatch(error.message, /catalog\.invalid|fixture-model/);
        return true;
    };
}

test('model-only discovery lists the model without treating it as ready to send', async () => {
    const requests = [];
    const catalog = new ModelCatalog(new MemoryCatalogPort(), () => observed);
    await catalog.refresh(profile, new CompatibleChatAdapter(), discovery([bare], requests));
    const { entry } = await catalog.get(profile.profileId, bare.id);
    assert.deepEqual(requests, [['GET', '/v1/models']]);
    assert.equal((await catalog.list(profile.profileId)).catalog.freshness, 'current');
    for (const field of ['contextWindow', 'maxOutputTokens', 'inputModalities', 'outputModalities', 'tools', 'pricing']) {
        assert.equal(entry[field].status, 'unknown');
        assert.equal(entry[field].value, null);
    }
    const cli = { client: { async request(method) { assert.equal(method, 'models.get'); return { ok: true, data: { entry } }; } },
        scheduleRender() {} };
    assert.equal(await InteractiveCli.prototype.requireModelTools.call(cli, profile.profileId, bare.id), false);
    assert.match(cli.menu.context[0], /能选到模型不代表能执行文件任务/);
    assert.match(cli.menu.context[0], /关闭工具不会补齐/);
    assert.ok(cli.menu.items.some(item => item.label === '选择其他模型'));
    assert.throws(() => selectRequestedTools({ toolsEnabled: true }, profile, entry, observed), { code: 'E_CAPABILITY_UNKNOWN', mayHaveStarted: false });
    assert.deepEqual(selectRequestedTools({ toolsEnabled: false }, profile, entry, observed), []);
    assert.throws(() => requireModelContextWindow(entry, profile, observed), unavailable('contextWindow', 'missing'));
    assert.throws(() => validateCapabilities(entry, profile, { ...textRequest, now: observed }), unavailable('inputModalities', 'missing'));
    assert.throws(() => resolveRuntimeOutputBudget(entry, profile, 64, observed), unavailable('maxOutputTokens', 'missing'));
    assert.deepEqual(declaredParameterFields(entry, {}, observed), []);
    const message = modelParameterEmptyMessage(entry, observed);
    assert.match(message, /没有当前可编辑的参数声明.*本次没有更改设置/);
    assert.match(message, /model get <模型ID> --profile <配置ID> --json/);
    assert.match(message, /model declare --profile <配置ID> --params <JSON>.*expectedCatalogVersion.*entry/);
    assert.doesNotMatch(message, /沿用默认|catalog\.invalid|fixture-model/);
});

test('discovery keeps a matching current declaration and cannot renew its expiry', async () => {
    let now = observed;
    const catalog = new ModelCatalog(new MemoryCatalogPort(), () => now);
    const adapter = new CompatibleChatAdapter();
    const initial = await catalog.refresh(profile, adapter, discovery([bare]));
    const original = initial.entries[0];
    const proof = value => ({ ...original.contextWindow, value, status: value === null ? 'unknown' : 'supported',
        source: 'manual', sourceRef: 'fixture evidence', observedAt, expiresAt, version: 'manual-fixture' });
    const entry = { ...original, contextWindow: proof(8192), maxOutputTokens: proof(1024),
        inputModalities: proof(['text']), outputModalities: proof(['text']), tools: proof(true), streaming: proof(false), pricing: proof(null),
        parameters: { maxOutputTokens: proof({ type: 'integer', min: 1, max: 1024, wirePath: 'max_tokens' }) } };
    const client = { async request(method, params) {
        const args = PROVIDER_RPC_SIGNATURES[method].parse(params);
        assert.equal(args.profileId, profile.profileId);
        if (method === 'models.get') {
            const { catalog: stored, entry } = await catalog.get(args.profileId, args.modelId);
            return { ok: true, data: { catalogVersion: stored.catalogVersion, entry } };
        }
        assert.equal(method, 'models.declare');
        return { ok: true, data: await catalog.declare(profile, args.entry, args.expectedCatalogVersion) };
    } };
    const run = argv => executeCommand(parseCommand(parseArguments(argv)), { client, cwd: process.cwd(), readInput: async () => undefined });
    const read = await run(['model', 'get', bare.id, '--profile', profile.profileId, '--json']);
    assert.equal(read.result.data.catalogVersion, initial.catalogVersion);
    const declaration = await run(['model', 'declare', '--profile', profile.profileId, '--params',
        JSON.stringify({ expectedCatalogVersion: read.result.data.catalogVersion, entry })]);
    assert.equal(declaration.result.ok, true);
    now += 1000;
    await catalog.refresh(profile, adapter, discovery([bare]));
    const current = await catalog.get(profile.profileId, bare.id);
    assert.equal(current.entry.maxOutputTokens.value, 1024);
    assert.equal(current.entry.maxOutputTokens.expiresAt, expiresAt);
    assert.equal(modelToolSupport(current.entry, now).supported, true);
    assert.doesNotThrow(() => validateCapabilities(current.entry, profile, { ...textRequest, now }));
    assert.deepEqual(resolveParameters(current.entry, profile, { maxOutputTokens: 64 }, now), { max_tokens: 64 });
    now = Date.parse(expiresAt);
    const stale = await catalog.get(profile.profileId, bare.id);
    assert.equal(stale.catalog.declarations[0].maxOutputTokens.expiresAt, expiresAt);
    assert.equal(stale.entry.maxOutputTokens.status, 'unknown');
    assert.equal(stale.entry.parameters.maxOutputTokens, undefined);
    assert.equal(modelToolSupport(stale.entry, now).supported, false);
    assert.throws(() => resolveRuntimeOutputBudget(stale.entry, profile, 64, now), unavailable('maxOutputTokens', 'missing'));
});

test('known expired evidence is not reusable and reports expiry instead of defaults', () => {
    const entry = entryFromMetadata(profile, rich, observedAt, expiresAt);
    const expired = Date.parse(expiresAt);
    assert.equal(modelToolSupport(entry, expired).label, '工具能力信息已过期');
    assert.match(modelParameterEmptyMessage(entry, expired), /参数声明已过期/);
    assert.deepEqual(declaredParameterFields(entry, { temperature: 0.5 }, expired), []);
    assert.throws(() => requireModelContextWindow(entry, profile, expired), unavailable('contextWindow', 'expired'));
    assert.throws(() => resolveRuntimeOutputBudget(entry, profile, 64, expired), unavailable('maxOutputTokens', 'expired'));
    assert.throws(() => resolveParameters(entry, profile, { temperature: 0.5 }, expired), unavailable('parameters', 'expired'));
    assert.throws(() => validateCapabilities(entry, profile, { ...textRequest, now: expired }), unavailable('inputModalities', 'expired'));
    assert.throws(() => resolveRuntimeOutputBudget(entry, { ...profile, baseUrl: 'https://other.invalid/v1' }, 64, observed),
        unavailable('maxOutputTokens', 'scope_mismatch'));
});

test('valid endpoint and exact official evidence are still used automatically', async () => {
    const catalog = new ModelCatalog(new MemoryCatalogPort(), () => observed);
    await catalog.refresh(profile, new CompatibleChatAdapter(), discovery([rich]));
    const { entry } = await catalog.get(profile.profileId, bare.id);
    assert.equal(entry.contextWindow.source, 'api');
    assert.equal(modelToolSupport(entry, observed).supported, true);
    assert.equal(requireModelContextWindow(entry, profile, observed), 8192);
    assert.equal(resolveRuntimeOutputBudget(entry, profile, 2048, observed), 1024);
    assert.doesNotThrow(() => validateCapabilities(entry, profile, { ...textRequest, usesTools: true, now: observed }));
    assert.equal(entry.pricing.status, 'unknown');
    assert.deepEqual(resolveParameters(entry, profile, { maxOutputTokens: 64 }, observed), { temperature: 0.5, max_tokens: 64 });
    const fields = declaredParameterFields(entry, {}, observed);
    assert.match(fields.find(field => field.key === 'temperature').label, /留空使用默认0\.5/);
    assert.match(fields.find(field => field.key === 'maxOutputTokens').label, /留空不单独设置/);
    const officialProfile = { ...profile, baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-flash' };
    const official = entryFromMetadata(officialProfile, { id: 'deepseek-flash', context_window: 8192, max_output_tokens: 1024 }, observedAt, expiresAt);
    assert.equal(official.tools.source, 'official_doc');
    assert.equal(official.tools.value, true);
    const aliasOnOtherEndpoint = entryFromMetadata(profile, { id: 'deepseek-flash' }, observedAt, expiresAt);
    assert.equal(aliasOnOtherEndpoint.tools.status, 'unknown');
    assert.equal(aliasOnOtherEndpoint.contextWindow.status, 'unknown');
    assert.equal(aliasOnOtherEndpoint.pricing.status, 'unknown');
});
