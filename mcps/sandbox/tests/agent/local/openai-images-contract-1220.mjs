import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.js';
import { normalizeRetainedProviderResponse } from '../../../src/agent-server/accounting/retained-provider-response.js';
import { entryFromMetadata, MemoryCatalogPort, ModelCatalog } from '../../../src/agent-server/models/catalog.js';
import { openAIImageEntry, hostedImageTool } from '../../../src/agent-server/models/openai-images.js';
import { describeEntry } from '../../../src/agent-server/models/presentation.js';
import { MemoryProfilePort, newProfile } from '../../../src/agent-server/profiles/profile-store.js';
import { createProfileModelService } from '../../../src/agent-server/profiles/service.js';
import { prepareAttempt } from '../../../src/agent-server/providers/assemble.js';
import { retryDisposition } from '../../../src/agent-server/providers/attempt-recovery.js';
import { failureHasExecutionEvidence } from '../../../src/agent-server/providers/failure-accounting.js';
import { normalizeImagesResponse } from '../../../src/agent-server/providers/openai-images.js';
import { normalizeResponsesResponse } from '../../../src/agent-server/providers/openai-responses.js';
import { createProviderServices } from '../../../src/agent-server/providers/services.js';
import { ProviderFault } from '../../../src/agent-server/providers/types.js';

const baseUrl = 'https://api.openai.com/v1';
const image = 'gpt-image-2.6-sunburst';
const now = Date.parse('2027-01-02T03:30:00+08:00');
const observedAt = new Date(now - 1000).toISOString();
const expiresAt = new Date(now + 3600000).toISOString();
const original = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=';
const reference = { type: 'input_image', image_url: 'data:image/png;base64,' + original };
const profile = { ...newProfile({ profileId: 'offline-images', label: 'fixture', protocol: 'openai_responses',
    baseUrl, modelId: image }), revision: 1, quotaScopeId: 'offline' };
const entry = entryFromMetadata(profile, { id: image }, observedAt, expiresAt);
const versions = { conversationId: 'sample', runId: 'run', roundId: 'round', stepId: 'step', actionId: 'action', runEpoch: 1,
    historyEpoch: 0, appendSeq: 1, viewRevision: 0, workspaceRevision: 0, toolSchemaHash: 'tools', skillVersions: {},
    attachmentManifestHash: 'attachments', nativeReplayHash: 'view' };

async function prepare({ parameters = {}, selected = profile, supplied = entry, refs = [], text = 'Test', mode = 'metered',
    profileRevision = 1, catalogExpiry = expiresAt, stream = false, extra = {} } = {}) {
    const service = createProviderServices({ profilePort: new MemoryProfilePort(), catalogPort: new MemoryCatalogPort(),
        accountingPort: new MemoryAccountingPort(), now: () => now, transport: { request: () => assert.fail('unexpected HTTP') } });
    service.profiles.get = async () => selected;
    service.models.get = async () => ({ catalog: { catalogVersion: 'test', entries: [supplied], profileRevision, expiresAt: catalogExpiry }, entry: supplied });
    service.ledger.read = async () => ({ budget: { mode, currency: 'USD', maxOutputTokens: 4096, deadlineAt: expiresAt,
        quotaLimitId: 'fixture' }, quotaLimit: mode === 'metered' ? undefined : { amountMode: mode } });
    return service.prepareRequest({ profileId: selected.profileId, rootBudgetId: 'root', profileRevision: 1,
        modelId: supplied.modelId, parameters, versions, maxOutputTokens: 4096, inputTokenUpperBound: 4096, inputUpperBoundReliable: false,
        inputModalities: refs.length ? ['text', 'image'] : ['text'], outputModalities: ['image'],
        view: { protocol: selected.protocol, input: [{ role: 'user', content: [{ type: 'input_text', text }, ...refs] }], stream }, ...extra });
}

test('both GPT Image 2.6 models accept explicitly selected detail levels without increasing the default', async () => {
    for (const modelId of [image, 'gpt-image-2.6-flare']) {
        const selected = { ...profile, routePolicy: { ...profile.routePolicy, allowedModels: [modelId] } };
        const supplied = entryFromMetadata(selected, { id: modelId }, observedAt, expiresAt);
        const details = describeEntry(supplied, selected, 1, now).parameters.quality;
        assert.deepEqual(details.value.enum, ['auto', 'low', 'medium', 'high', 'xhigh', 'max']);
        assert.match(details.sourceRef, /image-prompting/);
        const plain = await prepare({ selected, supplied });
        assert.equal(JSON.parse(plain.snapshot.body).quality, undefined);
        for (const quality of ['xhigh', 'max']) {
            for (const refs of [[], [reference]]) {
                const { snapshot } = await prepare({ selected, supplied, refs, parameters: { quality } });
                assert.equal(JSON.parse(snapshot.body).quality, quality);
                assert.equal(snapshot.endpoint, baseUrl + (refs.length ? '/images/edits' : '/images/generations'));
            }
            assert.equal(hostedImageTool(selected, 'text', { model: modelId, quality }).quality, quality);
        }
        await assert.rejects(prepare({ selected, supplied, parameters: { quality: 'unlisted' } }), { code: 'E_PARAMETER_INVALID' });
    }
});

test('current ID-only image metadata becomes usable only in its exact declared route and time scope', () => {
    const inspected = describeEntry(entry, profile, 1, now);
    assert.equal(inspected.imageGeneration.api, 'images');
    assert.equal(inspected.contextWindow.value, null);
    assert.equal(inspected.maxOutputTokens.value, null);
    assert.equal(inspected.parameters.complexity.value.wirePath, 'complexity');
    assert.deepEqual(inspected.outputModalities.value, ['image']);
    assert.equal(entry.outputModalities.status, 'unknown');
    assert.deepEqual(entry.parameters, {});
    for (const change of [{ protocol: 'compatible_chat' }, { baseUrl: baseUrl + '.invalid' }, { baseUrl: 'https://mirror.invalid/v1' },
        { routePolicy: { ...profile.routePolicy, kind: 'pinned_aggregator' } },
        { routePolicy: { ...profile.routePolicy, allowedModels: [] } }]) {
        assert.equal(openAIImageEntry({ ...profile, ...change }, entry, now), undefined);
    }
    for (const change of [{ retired: true }, { modelId: 'gpt-image-unlisted' }, { rawMetadata: { id: 'unlisted' } }, { routeId: 'relay' }]) {
        assert.equal(openAIImageEntry(profile, { ...entry, ...change }, now), undefined);
    }
    assert.equal(describeEntry(entry, profile, 2, now).imageGeneration, undefined);
    assert.equal(describeEntry(entry, profile, 1, now + 3600000).imageGeneration, undefined);
});

test('a stale Gemini catalog explains missing image guidance without a refresh or changing manual evidence', async context => {
    context.mock.timers.enable({ apis: ['Date'], now });
    const modelId = 'gemini-nano-banana-3';
    const google = { ...profile, protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        routePolicy: { ...profile.routePolicy, allowedModels: [modelId] } };
    const banana = entryFromMetadata(google, { name: 'models/' + modelId, inputTokenLimit: 131072, outputTokenLimit: 65536,
        supportedGenerationMethods: ['generateContent'] }, observedAt, expiresAt);
    banana.contextWindow.source = 'manual';
    banana.maxOutputTokens.source = 'manual';
    const port = new MemoryCatalogPort();
    const snapshot = { schemaVersion: 1, catalogVersion: 'previous', profileId: profile.profileId, profileRevision: 1,
        observedAt: new Date(now - 100000).toISOString(), expiresAt: new Date(now - 100).toISOString(), entries: [banana] };
    await port.publish(snapshot, null);
    const service = createProfileModelService({ profilePort: new MemoryProfilePort(), catalog: new ModelCatalog(port),
        refreshModels: async () => assert.fail('no hidden refresh') });
    service.profiles.get = async () => google;
    const inspect = method => service.handle(method, { profileId: profile.profileId, ...(method === 'models.get' ? { modelId } : {}) }, {});
    for (const method of ['models.get', 'models.list']) {
        const page = await inspect(method);
        const item = page.entry ?? page.entries[0];
        assert.equal(page.catalog.freshness, 'expired');
        assert.equal(page.catalogGuidance.method, 'models.refresh');
        assert.deepEqual(page.catalogGuidance.params, { profileId: profile.profileId });
        assert.equal(item.imageGeneration, undefined);
        assert.equal(item.maxOutputTokens.status, 'supported');
        assert.equal(item.maxOutputTokens.expiresAt, expiresAt);
    }
    await port.publish({ ...snapshot, expiresAt, catalogVersion: 'current' }, 'previous');
    const fresh = await inspect('models.get');
    assert.equal(fresh.catalog.freshness, 'current');
    assert.equal(fresh.catalogGuidance, undefined);
    assert.equal(fresh.entry.imageGeneration.maxReferenceImages, 14);
});

test('Images uses a single generation or edit, rejects invalid image options, budgets, untrusted references and stale evidence', async () => {
    const parameters = { n: 3, background: 'transparent', complexity: 'medium', quality: 'high', size: '1536x1024',
        output_format: 'webp', output_compression: 90 };
    const { snapshot, upperBound } = await prepare({ parameters });
    assert.equal(snapshot.endpoint, baseUrl + '/images/generations');
    assert.deepEqual(JSON.parse(snapshot.body), { ...parameters, model: image, prompt: 'Test' });
    assert.equal(upperBound.reliable, false);
    assert.equal(upperBound.amountMicros, null);
    const edit = await prepare({ refs: Array(16).fill(reference) });
    assert.equal(edit.snapshot.endpoint, baseUrl + '/images/edits');
    assert.equal(JSON.parse(edit.snapshot.body).images.length, 16);
    assert.deepEqual(Object.keys(JSON.parse(edit.snapshot.body).images[0]), ['image_url']);
    const gif = await prepare({ parameters: { output_format: 'gif', frame_count: 4, frame_duration_ms: 150 } });
    assert.equal(JSON.parse(gif.snapshot.body).frame_count, 4);
    assert.equal(gif.snapshot.pricingSnapshot, undefined);
    await assert.rejects(prepare({ refs: Array(17).fill(reference) }), { code: 'E_IMAGE_REFERENCE_LIMIT' });
    for (const invalid of [{ output_format: 'jpeg', background: 'transparent' }, { output_format: 'svg' },
        { output_compression: 60 }, { size: '2048x500' }, { size: '4096x4096' }, { n: 0 }, { n: 11 }, { frame_count: 3 },
        { frame_duration_ms: 100 }, { output_format: 'gif', frame_count: 17 }, { output_format: 'gif', background: 'transparent' }]) {
        await assert.rejects(prepare({ parameters: invalid }), { code: 'E_PARAMETER_INVALID' });
    }
    for (const change of [{ mode: 'hard' }, { mode: 'estimated' }, { parameters: { maxOutputTokens: 4096 } }, { stream: true },
        { extra: { compressionDigest: true } }, { catalogExpiry: observedAt }, { profileRevision: 3 },
        { supplied: { ...entry, retired: true } }, { supplied: { ...entry, inputModalities: { ...entry.inputModalities,
            status: 'unsupported', value: null } } }, { text: '   ' }, { text: '问'.repeat(32001) },
        { refs: [{ type: 'input_image', image_url: 'https://files.invalid/paid.png' }] },
        { refs: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,' + original }] },
        { selected: { ...profile, parameterDefaults: { tools: ['image_generation'] } } }]) {
        await assert.rejects(prepare(change), error => !!error.code);
    }
    assert.throws(() => hostedImageTool(profile, 'chat', { model: 'unlisted' }), { code: 'E_ROUTE_UNVERIFIED' });
    assert.throws(() => hostedImageTool(profile, 'chat', { model: image, n: 2 }), { code: 'E_PARAMETER_UNSUPPORTED' });
});

test('image responses preserve ordered bytes, keep insufficient and conflicting receipts separate, and never retry a sent operation', async () => {
    const { snapshot } = await prepare();
    const attempt = prepareAttempt(snapshot, 'root', 'mock-attempt');
    const json = { data: [{ b64_json: original }] };
    const raw = { httpStatus: 200, json, body: JSON.stringify(json), headers: { 'x-request-id': 'rid-one' } };
    const response = normalizeImagesResponse(attempt.attemptId, raw, snapshot);
    assert.equal(response.stop.kind, 'completed');
    assert.equal(response.blocks[0].dataBase64, original);
    assert.equal(response.providerResponseId, null);
    const recovered = await normalizeRetainedProviderResponse(attempt, raw);
    assert.equal(recovered?.blocks[0].sha256, response.blocks[0].sha256);
    assert.equal(await normalizeRetainedProviderResponse(attempt, { ...raw, body: '{}' }), null);
    const rejected = new ProviderFault('E_PROVIDER_TEMPORARY', 'mock', { acceptance: 'rejected', retryable: true, httpStatus: 503 });
    const unknown = new ProviderFault('E_RESULT_UNKNOWN', 'mock', { acceptance: 'unknown', retryable: true, httpStatus: 503 });
    for (const fault of [unknown, rejected]) {
        assert.equal(retryDisposition(snapshot, fault, false), undefined);
        const tool = { ...snapshot, endpoint: baseUrl + '/responses', body: JSON.stringify({ model: 'text',
            tools: [{ type: 'image_generation', model: image }], input: [] }) };
        assert.equal(retryDisposition(tool, fault, false), undefined);
    }
    assert.equal(failureHasExecutionEvidence({ rawResponse: { ...raw, httpStatus: 503 } }), true);
    const pair = await prepare({ parameters: { n: 2 } });
    const missing = normalizeImagesResponse('pair', raw, pair.snapshot);
    assert.notEqual(missing.stop.kind, 'completed');
    assert.ok(missing.problems.includes('E_IMAGE_OUTPUT_COUNT'));
    assert.equal(missing.blocks.length, 1);
    const first = { id: 'ig_shared', type: 'image_generation_call', status: 'completed', result: original };
    const normalize = output => normalizeResponsesResponse('test', { httpStatus: 200, headers: {}, body: '{}',
        json: { id: 'resp_fixture', status: 'completed', output } });
    const repeated = normalize([first, { ...first }]);
    assert.equal(repeated.blocks.length, 1);
    assert.equal(repeated.replayMessages.length, 1);
    assert.equal(repeated.replayMessages[0].role, 'assistant');
    assert.doesNotMatch(JSON.stringify(repeated.replayMessages), /image_generation_call|ig_shared|iVBOR/);
    const conflict = normalize([first, { ...first, result: 'broken' }]);
    assert.ok(conflict.problems.includes('E_IMAGE_OUTPUT_CONFLICT'));
    assert.equal(conflict.blocks.length, 0);
    assert.equal(conflict.replayMessages.length, 0);
});

test('manual price-only updates can round-trip a derived image entry without publishing its transient documentation', async () => {
    const port = new MemoryCatalogPort();
    await port.publish({ schemaVersion: 1, catalogVersion: 'first', profileId: profile.profileId, profileRevision: 1,
        observedAt, expiresAt, entries: [entry] }, null);
    const catalog = new ModelCatalog(port, () => now);
    const service = createProfileModelService({ profilePort: new MemoryProfilePort(), catalog, refreshModels: async () => assert.fail() });
    service.profiles.get = async () => profile;
    const edited = structuredClone(describeEntry(entry, profile, 1, now));
    edited.pricing = { ...edited.pricing, source: 'manual', sourceRef: 'local receipt prices unknown' };
    const publish = value => service.handle('models.declare', { profileId: profile.profileId, clientCommandId: 'update-fixture',
        expectedCatalogVersion: 'first', entry: value }, { authorizeGlobalWrite: async () => {} });
    await assert.rejects(publish({ ...edited, displayName: 'unreviewed' }), { code: 'E_DECLARATION_SOURCE' });
    await publish(edited);
    const stored = await port.read(profile.profileId);
    assert.equal(stored.declarations[0].pricing.source, 'manual');
    assert.deepEqual(stored.declarations[0].parameters, {});
    assert.equal(stored.declarations[0].imageGeneration, undefined);
});

test('both official base address styles preserve text defaults without sending them to Images', async () => {
    for (const suffix of ['', '/', '/responses', '/responses/']) {
        const selected = { ...profile, baseUrl: baseUrl + suffix, parameterDefaults: { maxOutputTokens: 2048, temperature: 0.5,
            max_output_tokens: 4096, reasoning: { effort: 'low' }, service_tier: 'default' } };
        const supplied = entryFromMetadata(selected, { id: image }, observedAt, expiresAt);
        const { snapshot } = await prepare({ selected, supplied });
        assert.equal(snapshot.endpoint, baseUrl + '/images/generations');
        assert.deepEqual(JSON.parse(snapshot.body), { model: image, prompt: 'Test' });
        assert.equal(snapshot.pricingSnapshot.currency, 'USD');
        assert.equal(selected.parameterDefaults.maxOutputTokens, 2048);
        const edit = await prepare({ selected, supplied, refs: [reference] });
        assert.equal(edit.snapshot.endpoint, baseUrl + '/images/edits');
        await assert.rejects(prepare({ selected, supplied, parameters: { maxOutputTokens: 2048 } }), { code: 'E_PARAMETER_UNSUPPORTED' });
    }
});
