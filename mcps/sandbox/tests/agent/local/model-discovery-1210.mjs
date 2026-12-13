import assert from 'node:assert/strict';
import test from 'node:test';
import { newProfile, MemoryProfilePort } from '../../../src/agent-server/profiles/profile-store.js';
import { createProfileModelService } from '../../../src/agent-server/profiles/service.js';
import { entryFromMetadata, resolveParameters, MemoryCatalogPort, ModelCatalog } from '../../../src/agent-server/models/catalog.js';
import { enrichGoogleCatalogEntry } from '../../../src/agent-server/models/google.js';

const endpoint = 'https://generativelanguage.googleapis.com/v1beta';
const image = 'gemini-nano-banana-3';
const now = Date.now();
const observedAt = new Date(now - 1000).toISOString();
const expiresAt = new Date(now + 3600000).toISOString();
const profile = { ...newProfile({ profileId: 'fixture', label: 'offline', protocol: 'gemini', modelId: image, baseUrl: endpoint }), revision: 1 };
const fixture = (modelId = image, config = profile) => entryFromMetadata(config, {
    name: 'models/' + modelId, inputTokenLimit: 131072, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent'],
}, observedAt, expiresAt);

async function publicViews(entries, config = profile) {
    const port = new MemoryCatalogPort();
    const catalog = new ModelCatalog(port);
    const service = createProfileModelService({ profilePort: new MemoryProfilePort(), catalog });
    service.profiles.get = async () => config;
    const snapshot = { schemaVersion: 1, profileId: 'fixture', catalogVersion: 'snapshot', profileRevision: 1, observedAt, expiresAt, entries };
    await port.publish(snapshot, null);
    const list = await service.handle('models.list', { profileId: 'fixture' }, {});
    const get = await service.handle('models.get', { profileId: 'fixture', modelId: entries[0].modelId, routeId: entries[0].routeId }, {});
    assert.deepEqual(list.entries[0], get.entry);
    assert.deepEqual(await port.read('fixture'), snapshot);
    return { service, list, entry: get.entry };
}

test('an existing catalog exposes reference and output choices on both public reads without changing the saved entries', async () => {
    const models = [image, 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-3-pro-image', 'gemini-2.5-flash-image'];
    const { list } = await publicViews(models.map(model => fixture(model)));
    const [current, second, flash, pro, older] = list.entries.map(item => item.imageGeneration);
    assert.equal(current.maxReferenceImages, 14);
    assert.equal(current.referenceLimits.characters, 4);
    assert.deepEqual(current.imageSizes, ['1K', '2K', '4K', '8K']);
    assert.equal(current.aspectRatios.length, 14);
    assert.equal(current.refreshRequired, true);
    assert.ok(current.sourceRef.startsWith('https://aistudio.google.com/'));
    assert.ok(Date.parse(current.expiresAt) <= Date.parse(expiresAt));
    assert.equal(second.imageSizes.includes('8K'), false);
    assert.equal(flash.imageSizes[0], '512');
    assert.equal(pro.referenceLimits.style, 3);
    assert.equal(pro.aspectRatios.length, 10);
    assert.equal(older.maxReferenceImages, undefined);
    assert.equal(older.recommendedReferenceImages, 3);
    const lite = (await publicViews([fixture('gemini-3.1-flash-lite-image')])).entry.imageGeneration;
    assert.equal(lite.maxReferenceImages, undefined);
    assert.deepEqual(lite.imageSizes, ['1K']);
    assert.equal(lite.aspectRatiosPartial, true);
});

test('a relay, an alias, an expired row, an incompatible method or a changed profile does not inherit native Google abilities', async () => {
    const relay = { ...profile, baseUrl: 'https://example.invalid/v1beta' };
    for (const [entry, config] of [[fixture(image, relay), relay], [fixture('my-nano-banana-3'), profile],
        [{ ...fixture(), routeId: 'indirect' }, profile], [{ ...fixture(), retired: true }, profile],
        [fixture(), { ...profile, revision: 2 }], [{ ...fixture(), rawMetadata: { name: 'models/' + image, supportedGenerationMethods: [] } }, profile],
        [{ ...fixture(), contextWindow: { ...fixture().contextWindow, expiresAt: observedAt } }, profile]]) {
        assert.equal((await publicViews([entry], config)).entry.imageGeneration, undefined);
    }
});

test('refresh creates native, usable image parameters; recommendations never become arbitrary limits', async () => {
    const enriched = enrichGoogleCatalogEntry(profile, fixture(), now);
    assert.equal(enriched.parameters.maxOutputTokens.status, 'unsupported');
    assert.equal(enriched.outputModalities.value.includes('image'), true);
    const { generationConfig } = resolveParameters(enriched, profile, { aspectRatio: '16:9', imageSize: '2K' }, now);
    assert.deepEqual(generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '2K' });
    assert.equal(generationConfig.maxOutputTokens, undefined);
    assert.throws(() => resolveParameters(enriched, profile, { aspectRatio: '9:9' }, now), { code: 'E_PARAMETER_INVALID' });
    assert.equal((await publicViews([enriched])).entry.imageGeneration.refreshRequired, false);
    assert.equal(enrichGoogleCatalogEntry(profile, fixture('gemini-2.5-flash-image'), now).parameters.imageSize, undefined);
});

test('local model_info and capability arrays surface declared features without inventing an output limit', () => {
    const local = { ...profile, protocol: 'compatible_chat', baseUrl: 'http://127.0.0.1/v1' };
    const entry = entryFromMetadata(local, { id: 'sample', capabilities: ['completion','tools','vision','thinking'],
        model_info: { input_modalities: ['text', 'image'], supported_reasoning_efforts: ['low','high'] } }, observedAt, expiresAt);
    assert.equal(entry.tools.value, true);
    assert.equal(entry.thinking.value, true);
    assert.deepEqual(entry.inputModalities.value, ['text', 'image']);
    assert.deepEqual(entry.parameters.reasoningEffort.value.enum, ['low','high']);
    assert.equal(entry.maxOutputTokens.status, 'unknown');
});

test('price-only declarations can round-trip a projected row, without writing UI metadata into the catalog', async () => {
    const { service, entry } = await publicViews([fixture()]);
    assert.equal(entry.imageGeneration.maxReferenceImages, 14);
    const pricing = { ...entry.pricing, source: 'manual', status: 'supported', value: { currency: 'USD',
        unitTokens: 1000000, inputUncached: 100, inputCacheRead: null, inputCacheWrite: null, output: 200,
        reasoningBilledSeparately: false, media: 'included_in_tokens', serverTools: 'disabled', sourceRef: 'test',
        validFrom: observedAt, expiresAt, priceVersion: 'fixture-v1' } };
    const response = await service.handle('models.declare', { profileId: 'fixture', expectedCatalogVersion: 'snapshot',
        clientCommandId: 'fixture-command-1210', entry: { ...entry, pricing, imageGeneration: { maxReferenceImages: 1000 } } },
        { client: {}, authorizeGlobalWrite: async () => {} });
    assert.equal(response.entry.pricing.value.priceVersion, 'fixture-v1');
    assert.equal(response.entry.imageGeneration, undefined);
    const current = await service.handle('models.get', { profileId: 'fixture', modelId: image }, {});
    assert.equal(current.entry.imageGeneration.maxReferenceImages, 14);
});

test('Go model rates are discoverable, conditional and explicitly outside charge calculation', async () => {
    const go = { ...profile, protocol: 'compatible_chat', baseUrl: 'https://opencode.ai/inference/go/openai/v1' };
    const source = entryFromMetadata(go, { id: 'sample', limit: { context: 131072, output: 16384 },
        capabilities: { temperature: true, top_k: false, top_p: true }, cost: { text: { input: { price: 2, cache: { read: 0.2 } },
            output: { price: 5 } }, multipliers: [{ factor: 2 }] } }, observedAt, expiresAt);
    const { entry } = await publicViews([source], go);
    assert.deepEqual(entry.advertised.parameters, ['temperature', 'top_p']);
    assert.deepEqual(entry.advertised.textRates, { input: 2, cacheRead: 0.2, output: 5, conditional: true, forBilling: false, source: 'rawMetadata.cost' });
    assert.equal(entry.pricing.status, 'unknown');
});
