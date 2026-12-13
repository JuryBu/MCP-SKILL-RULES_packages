import assert from 'node:assert/strict';
import test from 'node:test';
import { newProfile, MemoryProfilePort } from '../../../src/agent-server/profiles/profile-store.js';
import { createProviderServices } from '../../../src/agent-server/providers/services.js';
import { MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.js';
import { entryFromMetadata, MemoryCatalogPort } from '../../../src/agent-server/models/catalog.js';
import { enrichGoogleCatalogEntry } from '../../../src/agent-server/models/google.js';
import { normalizeGeminiResponse } from '../../../src/agent-server/providers/gemini.js';
import { settlementForResponse } from '../../../src/agent-server/accounting/settlement.js';

const modelId = 'gemini-nano-banana-3';
const config = { ...newProfile({ profileId: 'fixture', label: 'offline', protocol: 'gemini', modelId,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }), revision: 1, quotaScopeId: 'fixture-account' };
const now = Date.now();
const observedAt = new Date(now - 5000).toISOString();
const expiresAt = new Date(now + 3600000).toISOString();
const originalRate = { currency: 'USD', unitTokens: 1000000, inputUncached: 1500000, inputCacheRead: null, inputCacheWrite: null,
    output: 30000000, outputByModality: { image: 30000000, text: 7500000 }, reasoning: 7500000, priceVersion: 'manual-rate',
    sourceRef: 'manual-public-example', validFrom: observedAt, expiresAt };
const usage = { serviceTier: 'standard', promptTokenCount: 5426, thoughtsTokenCount: 7016, candidatesTokenCount: 1680,
    candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1680 }], totalTokenCount: 14122 };
const image = index => ({ inlineData: { mimeType: 'image/png', data: Buffer.from([index]).toString('base64') } });

async function prepare({ manual = originalRate, totalImages = 3, historyImages = 0, currency = 'USD', countOnly = false, custom = null } = {}) {
    const port = new MemoryCatalogPort();
    const entry = enrichGoogleCatalogEntry(config, entryFromMetadata(config, { name: 'models/' + modelId,
        supportedGenerationMethods: ['generateContent'], inputTokenLimit: 131072, outputTokenLimit: 65536, thinking: true }, observedAt, expiresAt), now);
    if (manual) entry.pricing = { ...entry.contextWindow, source: 'manual', value: manual };
    if (custom) custom(entry);
    await port.publish({ schemaVersion: 1, profileId: config.profileId, catalogVersion: 'offline', profileRevision: 1, entries: [entry], observedAt, expiresAt }, null);
    const providers = createProviderServices({ profilePort: new MemoryProfilePort(), accountingPort: new MemoryAccountingPort(), catalogPort: port,
        transport: { request: () => assert.fail('no external call') } });
    providers.profiles.get = async () => config;
    providers.ledger.read = async () => ({ budget: { maxOutputTokens: 65536, mode: 'metered', deadlineAt: expiresAt, currency } });
    const contents = [{ role: 'user', parts: [{ text: 'offline' }, ...Array.from({ length: totalImages }, (_, index) => image(index))] }];
    if (historyImages) contents.unshift({ role: 'model', parts: Array.from({ length: historyImages }, (_, index) => image(index + 64)) });
    if (countOnly) return providers.countRequestTokens(config.profileId, modelId, { protocol: 'gemini', contents }, undefined, expiresAt, {});
    return providers.prepareRequest({ profileId: config.profileId, rootBudgetId: 'root', modelId, view: { protocol: 'gemini', contents },
        parameters: { maxOutputTokens: 65536, imageSize: '2K', aspectRatio: '16:9', thinkingLevel: 'HIGH' },
        maxOutputTokens: 65536, inputTokenUpperBound: 6000, inputUpperBoundReliable: true, inputModalities: ['text','image'],
        outputModalities: ['image'], versions: { conversationId: 'fixture', runId: 'run', roundId: 'first', stepId: 'step',
            actionId: 'action', runEpoch: 1, historyEpoch: 1, appendSeq: 1, viewRevision: 0, workspaceRevision: 0,
            toolSchemaHash: '', skillVersions: {}, attachmentManifestHash: '', nativeReplayHash: '' } });
}

function settle(snapshot, usageMetadata = usage, currency = 'USD') {
    const response = normalizeGeminiResponse('attempt', { headers: {}, json: { modelVersion: modelId, usageMetadata,
        candidates: [{ content: { role: 'model', parts: [image(9)] }, finishReason: 'STOP' }] } });
    return settlementForResponse({ attempt: { attemptId: 'attempt', snapshot }, response, currency });
}

test('actual wire body keeps every reference including replayed history; the 15th fails before dispatch', async () => {
    const { snapshot } = await prepare({ totalImages: 13, historyImages: 1 });
    const wire = JSON.parse(snapshot.body);
    const refs = wire.contents.flatMap(item => item.parts).filter(part => part.inlineData);
    assert.equal(new Set(refs.map(part => part.inlineData.data)).size, 14);
    assert.equal(wire.generationConfig.maxOutputTokens, undefined);
    await assert.rejects(prepare({ totalImages: 14, historyImages: 1 }), error =>
        error.code === 'E_IMAGE_REFERENCE_LIMIT' && error.details.count === 15 && error.details.acceptance === 'not_sent');
    await assert.rejects(prepare({ totalImages: 14, historyImages: 1, countOnly: true }), { code: 'E_IMAGE_REFERENCE_LIMIT' });
});

test('default metered roots without a known currency can use the scoped USD rate, explicit currency stays binding', async () => {
    const { snapshot, upperBound } = await prepare({ manual: null, currency: 'XXX' });
    assert.equal(upperBound.currency, 'XXX');
    assert.equal(upperBound.amountMicros, null);
    const charge = settle(snapshot, usage, 'XXX').charges[0];
    assert.equal(charge.currency, 'USD');
    assert.equal(charge.amountMicros, 111159);
    await assert.rejects(prepare({ manual: null, currency: 'CNY' }), { code: 'E_CURRENCY_MISMATCH' });
});

test('a verified standard rate is frozen for this image request; a missing cache counter stays unknown', async () => {
    for (const manual of [originalRate, null]) {
        const { snapshot, upperBound } = await prepare({ manual });
        assert.equal(upperBound.reliable, false);
        assert.ok(snapshot.pricingSnapshot?.parameterHash);
        const result = settle(snapshot);
        assert.equal(result.complete, true);
        assert.equal(result.charges[0].kind, 'calculated');
        assert.equal(result.charges[0].amountMicros, 111159);
        assert.equal(result.charges[0].usage.normalized.cacheReadTokens, null);
    }
});

test('198 unclassified tokens give a separate maximum, not an invented charge or an output cap', async () => {
    const { snapshot } = await prepare();
    const result = settle(snapshot, { ...usage, promptTokenCount: 5255, candidatesTokenCount: 1878, thoughtsTokenCount: 10066, totalTokenCount: 17199 });
    assert.equal(result.complete, false);
    assert.equal(result.charges[0].amountMicros, null);
    assert.equal(result.charges[0].usage.conservativeEstimate?.amountMicros, 139718);
    assert.equal(result.postResponseUpperBound, undefined);
});

test('mismatched rate scopes, stale tariffs, nonstandard service, inconsistent totals and unverified cache do not settle', async () => {
    for (const manual of [{ ...originalRate, inputUncached: 1 }, { ...originalRate, parameterHash: 'other' },
        { ...originalRate, expiresAt: new Date(now - 2000).toISOString() }, { ...originalRate, coversAllParameters: false }]) {
        assert.equal(settle((await prepare({ manual })).snapshot).complete, false);
    }
    const { snapshot } = await prepare();
    for (const extra of [{ serviceTier: 'priority' }, { totalTokenCount: 12 }, { cachedContentTokenCount: 7 }, { toolUsePromptTokenCount: 30 }]) {
        assert.equal(settle(snapshot, { ...usage, ...extra }).complete, false);
    }
});
