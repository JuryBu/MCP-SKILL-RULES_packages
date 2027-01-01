import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { freezeRequest, prepareAttempt, sha256 } from '../../../src/agent-server/providers/assemble.js';
import { OpenAIResponsesAdapter, normalizeResponsesResponse } from '../../../src/agent-server/providers/openai-responses.js';
import { openAIImageRates } from '../../../src/agent-server/models/openai-image-rate.js';
import { canonicalJson } from '../../../src/agent-server/protocol.js';
import { openAgentStore } from '../../../src/agent-server/storage/index.js';
import { minimalUpperBound, validateTemporarySettlement } from '../../../src/agent-server/storage/temporary-finance.js';
import { createAgentProviderPorts } from '../../../src/agent-server/storage/temporary-provider.js';
import { readUsageSummary } from '../../../src/agent-server/storage/usage.js';

const quotaScopeId = 'image-charge-local-fixture';
const textModel = 'storage-text-fixture';
const imageModel = 'gpt-image-2.6-sunburst';
const frozenAt = '2027-01-02T00:00:00.000Z';
const imageSettings = { quality: 'low', output_format: 'png' };
const imagePrice = { ...openAIImageRates(imageModel, Date.parse(frozenAt)), parameterHash: sha256(canonicalJson(imageSettings)) };
const textPrice = { priceVersion: 'storage-text-price', currency: 'USD', unitTokens: 1, inputUncached: 2, inputCacheRead: 2,
    inputCacheWrite: null, output: 3, reasoningBilledSeparately: false, media: 'included_in_tokens', serverTools: 'disabled',
    sourceRef: 'test-price/storage-text', validFrom: '2027-01-01T00:00:00.000Z', expiresAt: '2027-02-01T00:00:00.000Z' };
const upper = { currency: 'USD', amountMicros: 2500, reliable: true, source: 'fixture', sourceRef: 'storage-image-upper-fixture' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR4nGNg+A+EYLCKoZ4hgOE/ACcEBHd1CzpXAAAAAElFTkSuQmCC';
const storagePrefix = 'sandbox-image-charge-storage-1220-';
const deadline = () => new Date(Date.now() + 120_000).toISOString();
const dollars = amountMicros => [{ currency: 'USD', amountMicros }];

async function seed(store, ports, mode, hasImage) {
    const conversationId = randomUUID();
    const runId = randomUUID();
    const rootBudgetId = randomUUID();
    const now = new Date().toISOString();
    const conversation = { key: { conversationId, kind: 'conversation', id: conversationId }, revision: 1,
        value: { conversationId, principalId: 'image-charge-fixture', state: 'open',
            retention: { mode: mode === 'temporary' ? 'temporary' : 'archive', lastRunEnd: null, lastClose: null, expiresAt: null, activeRuns: 1 },
            createdAt: now, updatedAt: now,
            historyEpoch: 1, appendSeq: 0, viewRevision: 0, workspaceRevision: 0, runEpoch: 1,
            eventGeneration: randomUUID(), eventSeq: '0', policyRevision: 1, activeRunId: runId, options: {} } };
    const run = { key: { conversationId, kind: 'run', id: runId }, revision: 1,
        value: { conversationId, runId, rootRunId: runId, parentRunId: null, kind: 'task', runEpoch: 1,
            state: 'running', phase: 'awaiting_response', effectState: 'none', cleanupState: 'pending',
            activeRoundId: randomUUID(), activeStepId: randomUUID(), pendingInteractionIds: [], budget: {},
            resultStatus: null, stopReason: null, deadlineAt: deadline(), createdAt: now, updatedAt: now } };
    await store.commitTransition({ expected: [{ key: conversation.key, revision: null }, { key: run.key, revision: null }], records: [conversation, run] });
    await ports.accountingPort.createBudget({ rootBudgetId, mode: 'hard', currency: 'USD', maxCostMicros: 10000, maxModelCalls: 6,
        maxOutputTokens: 128, deadlineAt: deadline(), sourceRef: 'storage-image-budget-fixture' });
    const profile = { schemaVersion: 1, profileId: 'image-charge-profile', revision: 1, label: 'synthetic',
        protocol: 'openai_responses', baseUrl: 'https://api.openai.com/v1', credentialRef: null, credentialGeneration: 0,
        quotaScopeId, defaultModel: textModel, routePolicy: { version: 'fixture', kind: 'direct', allowedModels: [textModel, imageModel],
            allowedRoutes: [], allowFallbacks: false, evidenceRef: 'local-only' }, parameterDefaults: {},
        discovery: { enabled: false, pageSize: 20 }, remoteRetention: 'disabled', globalModelRulesRef: null, compressionModelRef: null };
    const adapter = new OpenAIResponsesAdapter();
    const snapshot = freezeRequest({ adapter, profile, rootBudgetId, modelId: textModel,
        ...(hasImage ? { imageToolPricing: imagePrice } : {}), pricingSnapshot: textPrice, frozenAt,
        versions: { conversationId, runId, runEpoch: 1, roundId: null, stepId: randomUUID(), actionId: randomUUID(),
            historyEpoch: 1, appendSeq: 0, viewRevision: 0, workspaceRevision: 0, catalogVersion: 'local-catalog', capabilityVersion: 'local-capability',
            priceVersion: textPrice.priceVersion, toolSchemaHash: 'local-tools', skillVersions: {}, attachmentManifestHash: 'none', nativeReplayHash: 'local-native' },
        view: { protocol: profile.protocol, input: [{ type: 'message', role: 'user', content: 'local fixture' }], tools: [] },
        parameters: { max_output_tokens: 64, ...(hasImage ? { imageGeneration: { model: imageModel, action: 'generate', ...imageSettings } } : {}) },
        deadlineAt: deadline() });
    return prepareAttempt(snapshot, rootBudgetId);
}

function responseFor(attempt, scenario) {
    const json = { id: 'resp_' + randomUUID(), model: textModel, status: 'completed',
        usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12, input_tokens_details: { cached_tokens: 0 } },
        output: scenario === 'text' ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'local reply' }] }]
            : [{ type: 'image_generation_call', id: 'ig_fixture', status: 'completed', output_format: 'png', result: png }] };
    if (scenario === 'exact' || scenario === 'estimate') {
        json.tool_usage = { image_gen: { input_tokens: 5, output_tokens: 40, total_tokens: 45,
            input_tokens_details: { text_tokens: 4, image_tokens: 1, ...(scenario === 'exact' ? { cached_tokens: 0 } : {}) },
            output_tokens_details: { text_tokens: 0, image_tokens: 40 }, private_marker: 'not a fee field' } };
    }
    return normalizeResponsesResponse(attempt.attemptId, { httpStatus: 200, headers: {}, body: JSON.stringify(json), json });
}

test('SQLite journals settle synthetic hosted image and model charges separately, with no resending or private fee metadata', { timeout: 30_000 }, async () => {
    const tempRoot = await realpath(tmpdir());
    const fixture = await mkdtemp(join(tempRoot, storagePrefix));
    let store;
    try {
        store = await openAgentStore({ dataDir: join(fixture, 'store') });
        const ports = createAgentProviderPorts(store);
        const checks = [];
        for (const [mode, scenario] of [['temporary', 'exact'], ['persistent', 'exact'], ['temporary', 'estimate'],
            ['persistent', 'estimate'], ['temporary', 'unknown'], ['persistent', 'unknown'], ['temporary', 'text']]) {
            const attempt = await seed(store, ports, mode, scenario !== 'text');
            const response = responseFor(attempt, scenario);
            assert.equal(response.complete, true);
            assert.deepEqual(response.problems, []);
            assert.equal((await ports.journal.prepareAttempt(attempt, upper)).status, 'send');
            assert.deepEqual(await ports.journal.commitResponse(attempt, response), { canExecuteTools: false });
            assert.deepEqual(await ports.journal.commitResponse(attempt, response), { canExecuteTools: false });
            const { budget, charges, reservations } = await ports.accountingPort.read(attempt.rootBudgetId);
            const image = charges.find(charge => charge.component === 'image_generation');
            const model = charges.find(charge => charge.component === 'model_usage');
            assert.equal(charges.length, scenario === 'text' ? 1 : 2);
            assert.equal(model.amountMicros, 27);
            assert.equal(budget.spentMicros, scenario === 'exact' ? 1255 : 27);
            assert.equal(reservations[0].state, scenario === 'exact' || scenario === 'text' ? 'settled' : 'unsettled');
            assert.equal((await ports.journal.readAttempt(attempt.attemptId)).response.blocks[0].type, scenario === 'text' ? 'text' : 'image');
            if (image) {
                assert.equal(image.amountMicros, scenario === 'exact' ? 1228 : null);
                assert.ok(!JSON.stringify(image.usage).includes('not a fee field'));
                const usage = mode === 'temporary' ? image.usage : image.usage.settlement.normalized;
                assert.equal(usage.inputTokens, scenario === 'unknown' ? null : 5);
                assert.equal(usage.outputTokens, scenario === 'unknown' ? null : 40);
                assert.equal(usage.inputImageTokens, scenario === 'unknown' ? null : 1);
                assert.equal(usage.cacheReadTokens, scenario === 'exact' ? 0 : null);
                if (mode === 'temporary') {
                    const fee = await store.persistent.readTemporaryFeeAttempt(attempt.attemptId);
                    assert.equal(fee.state, 'committed');
                    assert.equal(image.usage.sourceFingerprint, sha256(imagePrice.sourceRef));
                    assert.equal(model.usage.sourceFingerprint, sha256(textPrice.sourceRef));
                    assert.equal(image.usage.conservativeEstimateMicros, scenario === 'estimate' ? 1228 : undefined);
                    assert.equal(image.usage.priceSourceRef, undefined);
                    const feeCharge = { component: image.component, amountMicros: image.amountMicros, currency: image.currency,
                        kind: image.kind, usage: image.usage };
                    const envelope = { intent: fee.intent, usageRevision: 1, providerExecutionId: response.providerResponseId,
                        complete: scenario === 'exact', charges: [feeCharge] };
                    validateTemporarySettlement(envelope);
                    assert.throws(() => validateTemporarySettlement({ ...envelope, charges: [feeCharge, feeCharge] }), { code: 'TEMPORARY_FINANCE_INVALID' });
                    assert.throws(() => validateTemporarySettlement({ ...envelope,
                        charges: [{ ...feeCharge, usage: { ...feeCharge.usage, raw: 'must stay volatile' } }] }), { code: 'TEMPORARY_FINANCE_INVALID' });
                    if (scenario === 'exact') {
                        const modelCharge = { component: model.component, amountMicros: model.amountMicros, currency: model.currency,
                            kind: model.kind, usage: model.usage };
                        assert.deepEqual(await store.persistent.executeTemporaryFee({ type: 'settle',
                            settlement: { ...envelope, charges: [modelCharge, feeCharge] } }),
                        { status: 'committed', fenceLive: false, replayed: true });
                    }
                    assert.equal(fee.upperBound.sourceRef, minimalUpperBound(upper).sourceRef);
                } else {
                    assert.equal(image.usage.priceSourceRef, imagePrice.sourceRef);
                    assert.equal(model.usage.priceSourceRef, textPrice.sourceRef);
                }
            }
            checks.push({ rootBudgetId: attempt.rootBudgetId, scenario, mode, attemptId: attempt.attemptId });
        }
        await store.close();
        store = await openAgentStore({ dataDir: join(fixture, 'store') });
        for (const { rootBudgetId, scenario, mode, attemptId } of checks) {
            const summary = await store.persistent.readUsage({ rootBudgetIds: [rootBudgetId], includeUnknownModelCharges: true });
            assert.deepEqual(summary.costs, dollars(scenario === 'exact' ? 1255 : 27));
            assert.deepEqual(summary.estimatedCosts ?? [], scenario === 'estimate' ? dollars(1228) : []);
            assert.equal(summary.inputTokens, 9);
            assert.equal(summary.outputTokens, 3);
            if (scenario === 'unknown') {
                assert.equal(summary.unknownModelCharges.length, 1);
                const [detail] = summary.unknownModelCharges;
                assert.equal(detail.component, 'image_generation');
                assert.equal(detail.modelId, mode === 'persistent' ? imageModel : null);
                assert.equal(detail.attemptId, attemptId);
                assert.equal(detail.usage.inputTokens, null);
                assert.equal(detail.usage.outputTokens, null);
            } else assert.equal(summary.unknownModelCharges, undefined);
        }
        console.log('local image fee storage: 7 synthetic journal cases, 0 network/API requests');
    } finally {
        await store?.close();
        const resolved = await realpath(fixture);
        assert.equal(dirname(resolved), tempRoot);
        assert.ok(basename(resolved).startsWith(storagePrefix));
        await rm(resolved, { recursive: true });
    }
});

test('old and new usage rows select the latest independent fee component and never add image tokens to model totals', () => {
    const database = new DatabaseSync(':memory:');
    try {
        database.exec(`CREATE TABLE charges (root_budget_id TEXT, quota_scope_id TEXT, execution_key TEXT, attempt_id TEXT,
            usage_revision INTEGER, component TEXT, amount_micros INTEGER, record_json TEXT, usage_json TEXT);
            CREATE TABLE reservations (root_budget_id TEXT, quota_scope_id TEXT, state TEXT);`);
        const insert = database.prepare('INSERT INTO charges VALUES (?,?,?,?,?,?,?,?,?)');
        const add = (component, revision, amount, usage) =>
            insert.run('task', quotaScopeId, 'execution', 'attempt', revision, component, amount, '{"currency":"USD"}', JSON.stringify(usage));
        const estimate = { kind: 'conservative_estimate', currency: 'USD', amountMicros: 90 };
        add('model_usage', 4, 27, { normalized: { inputTokens: 9, outputTokens: 3, totalTokens: 12 } });
        add('image_generation', 1, null, { settlement: { estimate: { ...estimate, amountMicros: 40 } } });
        add('image_generation', 2, null, { settlement: { estimate } });
        const summary = () => readUsageSummary(database, { rootBudgetIds: ['task'], includeUnknownModelCharges: true });
        assert.deepEqual(summary().estimatedCosts, dollars(90));
        assert.equal(summary().unknownModelCharges, undefined);
        add('image_generation', 3, null, { settlement: { estimate: { ...estimate, currency: 'EUR' },
            normalized: { inputTokens: 5, inputTextTokens: 4, inputImageTokens: 1, outputTokens: 40, outputImageTokens: 40 } } });
        assert.equal(summary().estimatedCosts, undefined);
        assert.deepEqual(summary().unknownModelCharges[0].usage.modalityUsage.input.tokens, { text: 4, image: 1 });
        assert.equal(summary().unknownModelCharges[0].usage.modalityUsage.output.status, 'partial');
        assert.equal(summary().inputTokens, 9);
        assert.equal(summary().totalTokens, 12);
        add('image_generation', 4, 100, {});
        assert.equal(summary().unknownModelCharges, undefined);
    } finally { database.close(); }
});
