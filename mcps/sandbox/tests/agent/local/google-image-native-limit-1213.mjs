import assert from 'node:assert/strict';
import test from 'node:test';
import { newProfile, MemoryProfilePort } from '../../../src/agent-server/profiles/profile-store.js';
import { createProviderServices } from '../../../src/agent-server/providers/services.js';
import { MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.js';
import { defaultOutputBudget, entryFromMetadata, MemoryCatalogPort } from '../../../src/agent-server/models/catalog.js';

const endpoint = 'https://generativelanguage.googleapis.com/v1beta';
const image = 'gemini-nano-banana-3';
const maximum = 65536;

async function prepare({ modelId = image, baseUrl = endpoint, mode = 'metered', limit = maximum,
    stale = false, status = 'unsupported', modalities = ['TEXT', 'IMAGE'] } = {}) {
    const config = { ...newProfile({ profileId: 'only-fixture', label: 'offline', protocol: 'gemini', modelId, baseUrl }),
        revision: 1, quotaScopeId: 'fixture-account' };
    const observed = new Date(Date.now() - 1000).toISOString();
    const expiresAt = new Date(Date.now() + 120000).toISOString();
    const entry = entryFromMetadata(config, { name: 'models/' + modelId, inputTokenLimit: 131072, outputTokenLimit: maximum }, observed, expiresAt);
    const declare = value => ({ ...entry.contextWindow, value });
    entry.inputModalities = declare(['text']);
    entry.outputModalities = declare(['text', 'image']);
    entry.parameters.responseModalities = declare({ type: 'array', schema: { type: 'array', items: { type: 'string' } },
        wirePath: 'generationConfig.responseModalities', default: modalities });
    if (status !== 'supported') entry.parameters.maxOutputTokens = { ...declare(null), status,
        expiresAt: stale ? new Date(Date.now() - 100).toISOString() : expiresAt };
    const service = createProviderServices({ accountingPort: new MemoryAccountingPort(), profilePort: new MemoryProfilePort(),
        catalogPort: new MemoryCatalogPort(), transport: { request: () => assert.fail('no external request') } });
    service.profiles.get = async () => config;
    service.models.get = async () => ({ catalog: { version: 'test', profileRevision: 1, expiresAt }, entry });
    service.ledger.read = async () => ({ budget: { maxOutputTokens: limit, mode, currency: 'USD', deadlineAt: expiresAt,
        quotaLimitId: 'fixture-quota' }, quotaLimit: mode === 'metered' ? undefined : { amountMode: mode } });
    const result = await service.prepareRequest({ profileId: config.profileId, rootBudgetId: 'fixture-root', modelId,
        view: { protocol: 'gemini', contents: [{ role: 'user', parts: [{ text: 'offline test' }] }] },
        parameters: { maxOutputTokens: limit }, maxOutputTokens: limit, inputTokenUpperBound: 1000, inputUpperBoundReliable: true,
        inputModalities: ['text'], outputModalities: ['image'], versions: { conversationId: 'fixture', runId: 'run', roundId: 'first',
            stepId: 'step', actionId: 'action', runEpoch: 1, historyEpoch: 0, appendSeq: 1, viewRevision: 0,
            workspaceRevision: 0, toolSchemaHash: '', skillVersions: {}, attachmentManifestHash: '', nativeReplayHash: '' } });
    return { config: JSON.parse(result.snapshot.body).generationConfig, upperBound: result.upperBound, defaultLimit: defaultOutputBudget(entry, true) };
}

test('official image requests omit unsupported length, keep image parameters and report uncapped billing', async () => {
    const result = await prepare();
    assert.equal(result.defaultLimit, maximum);
    assert.deepEqual(result.config.responseModalities, ['TEXT', 'IMAGE']);
    assert.equal(Object.hasOwn(result.config, 'maxOutputTokens'), false);
    assert.equal(result.upperBound.reliable, false);
    assert.ok(result.upperBound.estimateBasis.missingHardBounds.includes('billable_output_tokens'));
    assert.equal((await prepare({ status: 'supported' })).config.maxOutputTokens, maximum);
});

test('bounded requests, stale declarations, relays and other models never silently lose limits', async () => {
    for (const change of [{ mode: 'hard' }, { mode: 'estimated' }, { baseUrl: 'https://mirror.invalid/v1beta' },
        { modelId: 'different' }, { limit: 4096 }, { modalities: ['TEXT'] }]) {
        await assert.rejects(prepare(change), { code: 'E_PARAMETER_UNSUPPORTED' });
    }
    await assert.rejects(prepare({ stale: true }), { code: 'E_CAPABILITY_UNKNOWN' });
});
