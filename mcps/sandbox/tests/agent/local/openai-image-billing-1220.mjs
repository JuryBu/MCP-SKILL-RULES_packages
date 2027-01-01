import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BudgetLedger, MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.js';
import { normalizeRetainedProviderResponse } from '../../../src/agent-server/accounting/retained-provider-response.js';
import { settlementForResponse } from '../../../src/agent-server/accounting/settlement.js';
import { entryFromMetadata } from '../../../src/agent-server/models/catalog.js';
import { isOpenAIImagePrice, openAIImageRates, openAIImageRequestRate } from '../../../src/agent-server/models/openai-image-rate.js';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.js';
import { freezeRequest, prepareAttempt } from '../../../src/agent-server/providers/assemble.js';
import { ProviderDispatcher } from '../../../src/agent-server/providers/dispatch.js';
import { transportFailure } from '../../../src/agent-server/providers/http.js';
import { normalizeImagesResponse } from '../../../src/agent-server/providers/openai-images.js';
import { normalizeResponsesResponse, OpenAIResponsesAdapter } from '../../../src/agent-server/providers/openai-responses.js';

const now = Date.parse('2027-01-02T00:00:00.000Z');
const frozenAt = new Date(now).toISOString();
const deadlineAt = new Date(now + 60_000).toISOString();
const requestDeadline = new Date(Math.max(now, Date.now()) + 60_000).toISOString();
const official = 'https://api.openai.com/v1';
const models = ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'];
const parameters = { output_format: 'png', size: '1536x1024', quality: 'high', complexity: 'high' };
const rootBudgetId = 'loopback-root';
const exactUsage = { input_tokens: 300, output_tokens: 400, total_tokens: 700,
    input_tokens_details: { text_tokens: 100, image_tokens: 200, cached_tokens: 60, cached_tokens_details: { text_tokens: 40, image_tokens: 20 } },
    output_tokens_details: { image_tokens: 400, text_tokens: 0 } };
const zeroImageGen = { input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_tokens: 0,
    cached_tokens_details: { cached_image_tokens: 0, cached_text_tokens: 0 } };
const fixtureImage = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';

function profileFor(modelId, baseUrl = official) {
    return newProfile({ profileId: 'openai-image-billing-local', label: 'loopback only', protocol: 'openai_responses', modelId, baseUrl });
}

function entryFor(profile, modelId) {
    return entryFromMetadata(profile, { id: modelId }, new Date(now - 1_000).toISOString(), deadlineAt);
}

function frozenRequest({ adapter, profile, modelId, wire, price, view, actionId = 'fixture-action' }) {
    return freezeRequest({ adapter, profile, modelId, rootBudgetId, pricingSnapshot: price ?? undefined, parameters: wire, view,
        frozenAt, deadlineAt: requestDeadline, timeoutMs: 2000,
        versions: { conversationId: 'fixture-conversation', runId: 'fixture-run', roundId: null, stepId: 'fixture-step',
            actionId, runEpoch: 1, historyEpoch: 1, appendSeq: 1, viewRevision: 1, workspaceRevision: 1, catalogVersion: 'fixture-catalog',
            capabilityVersion: 'fixture-caps', priceVersion: price?.priceVersion ?? null, toolSchemaHash: 'fixture-tools',
            skillVersions: {}, attachmentManifestHash: 'fixture-attachments', nativeReplayHash: 'fixture-replay' } });
}

function imageFixture({ modelId = models[0], operation = 'generations', wire = parameters, actionId = 'fixture-action', prompt = 'sample' } = {}) {
    const profile = profileFor(modelId);
    const price = openAIImageRequestRate(profile, entryFor(profile, modelId), wire, null, now);
    const adapter = new OpenAIResponsesAdapter();
    const content = [{ type: 'input_text', text: prompt }];
    if (operation === 'edits') content.push({ type: 'input_image', image_url: `data:image/png;base64,${fixtureImage}` });
    const snapshot = frozenRequest({ adapter, profile, modelId, wire, price, actionId,
        view: { protocol: 'openai_responses', input: [{ role: 'user', content }] } });
    return { adapter, snapshot, attempt: prepareAttempt(snapshot, rootBudgetId, actionId) };
}

function settleImage(attempt, usage, currency = 'USD', rawFields = {}) {
    const json = { data: [{ b64_json: fixtureImage }], ...(usage === undefined ? {} : { usage }), ...rawFields };
    const response = normalizeImagesResponse(attempt.attemptId, { httpStatus: 200, json }, attempt.snapshot);
    return settlementForResponse({ attempt, response, currency });
}

test('only exact listed official direct models and supported raster parameters receive the frozen rate', () => {
    for (const modelId of models) {
        const profile = profileFor(modelId);
        const entry = entryFor(profile, modelId);
        const published = openAIImageRates(modelId, now);
        assert.deepEqual(published.inputByModality, { text: 5_000_000, image: 8_000_000 });
        assert.deepEqual(published.inputCacheReadByModality, { text: 1_250_000, image: 2_000_000 });
        assert.equal(published.output, 30_000_000);
        const price = openAIImageRequestRate(profile, entry, parameters, null, now);
        assert.ok(isOpenAIImagePrice(price));
        assert.equal(price.sourceRef, `https://developers.openai.com/api/docs/models/${modelId}`);
        assert.notEqual(price.parameterHash, openAIImageRequestRate(profile, entry, { ...parameters, complexity: 'low' }, null, now).parameterHash);
        assert.equal(openAIImageRequestRate(profile, { ...entry, rawMetadata: { name: modelId } }, parameters, null, now), null);
        assert.equal(openAIImageRequestRate(profile, { ...entry, routeId: 'relay' }, parameters, null, now), null);
        assert.equal(openAIImageRequestRate({ ...profile, routePolicy: { ...profile.routePolicy, kind: 'pinned_aggregator' } }, entry, parameters, null, now), null);
        assert.equal(openAIImageRequestRate({ ...profile, baseUrl: 'https://api.openai.com.example.test/v1' }, entry, parameters, null, now), null);
        assert.equal(openAIImageRequestRate({ ...profile, baseUrl: 'https://api.openai.com/v1?route=relay' }, entry, parameters, null, now), null);
        assert.equal(openAIImageRequestRate(profile, entry, parameters, { ...price, output: 1 }, now), null);
        assert.equal(openAIImageRequestRate(profile, entry, parameters, null, Date.parse(deadlineAt)), null);
        for (const output_format of ['svg', 'gif', ['png']]) {
            assert.equal(openAIImageRequestRate(profile, entry, { ...parameters, output_format }, null, now), null);
        }
        for (const option of [{ frame_count: 3 }, { frame_duration_ms: 250 }, { stream: true }, { partial_images: 1 }]) {
            assert.equal(openAIImageRequestRate(profile, entry, { ...parameters, ...option }, null, now), null);
        }
    }
    assert.equal(openAIImageRates('gpt-image-2.6', now), undefined);
    assert.equal(openAIImageRates(models[0], Date.parse('2027-02-02T00:00:00Z')), undefined);
});

test('explicit detail settings use reported token counts; missing or incomplete usage never becomes a flat per-image fee', () => {
    for (const modelId of models) {
        const standard = imageFixture({ modelId });
        for (const quality of ['xhigh', 'max']) {
            const { attempt, snapshot } = imageFixture({ modelId, wire: { ...parameters, quality } });
            assert.notEqual(snapshot.pricingSnapshot.parameterHash, standard.snapshot.pricingSnapshot.parameterHash);
            assert.equal(settleImage(attempt, exactUsage).charges[0].amountMicros, 13_830);
            const more = { ...exactUsage, output_tokens: 500, total_tokens: 800, output_tokens_details: { text_tokens: 0, image_tokens: 500 } };
            assert.equal(settleImage(attempt, more).charges[0].amountMicros, 16_830);
            const estimate = settleImage(attempt, { ...exactUsage, input_tokens_details: undefined });
            assert.equal(estimate.charges[0].amountMicros, null);
            assert.equal(estimate.charges[0].usage.conservativeEstimate.amountMicros, 14_400);
            assert.equal(settleImage(attempt, undefined).complete, false);
        }
    }
});

test('Images exact mixed rates, cached fractions and unknown budget currency stay separate from generic Responses', () => {
    for (const [index, modelId] of models.entries()) {
        const { attempt } = imageFixture({ modelId, operation: index ? 'edits' : 'generations' });
        const result = settleImage(attempt, exactUsage, index ? 'XXX' : 'USD');
        assert.equal(result.complete, true);
        assert.equal(result.charges[0].amountMicros, 13_830);
        assert.equal(result.charges[0].currency, 'USD');
        const alias = settleImage(attempt, exactUsage, 'USD', {
            output_format: 'image/png', data: [{ b64_json: fixtureImage, output_format: 'PNG' }],
        });
        assert.equal(alias.complete, true);
        assert.equal(alias.charges[0].amountMicros, 13_830);
        assert.equal(settleImage(attempt, exactUsage, 'USD', {
            output_format: 'image/webp', data: [{ b64_json: fixtureImage, output_format: 'png' }],
        }).complete, false);
        assert.deepEqual(result.charges[0].usage.normalized.raw, exactUsage);
    }
    const { attempt } = imageFixture();
    const fractional = { input_tokens: 1, output_tokens: 1, total_tokens: 2,
        input_tokens_details: { text_tokens: 1, image_tokens: 0, cached_tokens: 1 }, output_tokens_details: { image_tokens: 1 } };
    assert.equal(settleImage(attempt, fractional).charges[0].amountMicros, 32);
    assert.equal(settleImage(JSON.parse(JSON.stringify(attempt)), { ...exactUsage,
        input_tokens_details: { ...exactUsage.input_tokens_details, cached_tokens_details: { text_tokens: 40 } } }).charges[0].amountMicros, 13_830);
    const topLevel = { ...exactUsage, input_tokens_details: { text_tokens: 100, image_tokens: 200 }, cached_tokens: 60,
        cached_tokens_details: { cached_text_tokens: 40, cached_image_tokens: 20 } };
    assert.equal(settleImage(attempt, topLevel).charges[0].amountMicros, 13_830);
    assert.equal(settleImage(attempt, { ...topLevel, cached_tokens_details: undefined }, 'USD',
        { cached_tokens_details: topLevel.cached_tokens_details }).charges[0].amountMicros, 13_830);
    assert.equal(settleImage(attempt, exactUsage, 'USD', { tool_usage: { image_gen: zeroImageGen } }).charges[0].amountMicros, 13_830);
    assert.throws(() => settleImage(attempt, exactUsage, 'CNY'), { code: 'E_CURRENCY_MISMATCH' });
});

test('missing or ambiguous counts are never actual USD; a consistent maximum is separate from settlement', () => {
    const { attempt } = imageFixture();
    for (const [usage, upper] of [
        [{ ...exactUsage, input_tokens_details: { text_tokens: 100, image_tokens: 200 } }, 14_100],
        [{ ...exactUsage, input_tokens_details: { text_tokens: 100, image_tokens: 200, cached_tokens: 60 } }, 14_100],
        [{ ...exactUsage, input_tokens_details: { text_tokens: 100, image_tokens: 200 }, cached_tokens: 60 }, 14_100],
        [{ ...exactUsage, input_tokens_details: undefined }, 14_400],
        [{ ...exactUsage, output_tokens_details: undefined }, 13_830],
    ]) {
        const result = settleImage(attempt, usage);
        assert.equal(result.complete, false);
        assert.equal(result.charges[0].amountMicros, null);
        assert.equal(result.charges[0].usage.conservativeEstimate.amountMicros, upper);
        assert.equal(result.postResponseUpperBound, undefined);
    }
    for (const usage of [undefined, { ...exactUsage, total_tokens: 699 }, { ...exactUsage, output_tokens: 0, total_tokens: 300 },
        { ...exactUsage, output_tokens_details: { image_tokens: 399, text_tokens: 1 } },
        { ...exactUsage, input_tokens_details: { text_tokens: 80, image_tokens: 200, cached_tokens: 0 } },
        { ...exactUsage, input_tokens_details: { ...exactUsage.input_tokens_details, cached_tokens: 400 } },
        { ...exactUsage, input_tokens_details: { ...exactUsage.input_tokens_details, cached_tokens: 1 } },
        { ...exactUsage, input_tokens_details: { ...exactUsage.input_tokens_details, cached_tokens: 300, cached_tokens_details: { text_tokens: 40 } } },
        { ...exactUsage, cached_tokens: 61 }, { ...exactUsage, cached_tokens_details: { cached_image_tokens: 0 } },
        { ...exactUsage, tool_usage: { image_generation: { calls: 1 } } }, { ...exactUsage, service_tier: 'priority' },
    ]) {
        const result = settleImage(attempt, usage);
        assert.equal(result.complete, false);
        assert.equal(result.charges[0].amountMicros, null);
        assert.equal(result.charges[0].usage.conservativeEstimate, null);
    }
    assert.equal(settleImage(attempt, exactUsage, 'USD', { output_format: 'gif' }).complete, false);
    assert.equal(settleImage(imageFixture({ wire: { ...parameters, output_format: 'gif', frame_count: 3 } }).attempt, exactUsage).complete, false);
});

test('Responses text settlement is unchanged, but an image-generation tool observation is a separate unknown charge', () => {
    const modelId = 'fixture-text-model';
    const price = { priceVersion: 'fixture-responses-text', currency: 'USD', unitTokens: 1_000_000, inputUncached: 2_000_000,
        inputCacheRead: 500_000, inputCacheWrite: null, output: 4_000_000, reasoningBilledSeparately: false,
        media: 'included_in_tokens', serverTools: 'disabled', sourceRef: 'fixture-text-rate', validFrom: frozenAt, expiresAt: deadlineAt };
    const snapshot = frozenRequest({ adapter: new OpenAIResponsesAdapter(), profile: profileFor(modelId), modelId, wire: {}, price,
        view: { protocol: 'openai_responses', input: [{ role: 'user', content: 'text sample' }] } });
    const attempt = prepareAttempt(snapshot, rootBudgetId, 'responses-text');
    const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fixture' }] };
    const json = { id: 'resp-fixture-text', model: modelId, status: 'completed', output: [message],
        usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3, total_tokens: 13 } };
    const settle = data => settlementForResponse({ attempt, currency: 'USD',
        response: normalizeResponsesResponse(attempt.attemptId, { httpStatus: 200, json: data }) });
    assert.deepEqual(settle(json).charges.map(charge => [charge.component, charge.amountMicros]), [['model_usage', 29]]);
    assert.equal(settle({ ...json, tool_usage: { image_generation: 0 } }).complete, true);
    assert.deepEqual(settle({ ...json, tool_usage: { image_gen: zeroImageGen } }).charges.map(charge => charge.component), ['model_usage']);
    const usageWithoutImage = settle({ ...json, output: [], tool_usage: { image_gen: { ...zeroImageGen, cached_tokens_details: { cached_image_tokens: 1 } } } });
    assert.deepEqual(usageWithoutImage.charges.map(charge => [charge.component, charge.amountMicros]), [['model_usage', 29], ['image_generation', null]]);
    assert.equal(usageWithoutImage.complete, false);
    const upstream = settle({ ...json, tool_usage: { image_generation: { calls: 1 } } });
    assert.deepEqual(upstream.charges.map(charge => [charge.component, charge.amountMicros]), [['model_usage', 29], ['image_generation', null]]);
    assert.equal(upstream.complete, false);
    const withImage = settle({ ...json, output: [message, { type: 'image_generation_call', id: 'ig-fixture', status: 'completed', result: fixtureImage }] });
    assert.deepEqual(withImage.charges.map(charge => [charge.component, charge.amountMicros]), [['model_usage', 29], ['image_generation', null]]);
    const noImage = settle({ ...json, output: [message, { type: 'image_generation_call', id: 'ig-fixture', status: 'failed' }] });
    assert.equal(noImage.complete, false);
    assert.deepEqual(noImage.charges.map(charge => [charge.component, charge.amountMicros]), [['model_usage', 29], ['image_generation', null]]);
    const malformed = settle({ ...json, output: [message, null, { type: 'image_generation_call', id: 'ig-fixture', status: 'failed' }] });
    assert.deepEqual(malformed.charges.map(charge => [charge.component, charge.amountMicros]), [['model_usage', null], ['image_generation', null]]);
});

test('loopback dispatcher keeps the returned image when usage is absent and never resends an uncertain Images POST', async () => {
    const sent = [];
    const server = createServer(async (request, reply) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        sent.push([request.method, request.url, body.prompt, body.images?.[0]?.image_url ?? null]);
        if (body.prompt === 'disconnect') { request.socket.destroy(); return; }
        reply.writeHead(200, { 'content-type': 'application/json', 'x-request-id': `req-local-${sent.length}` });
        reply.end(JSON.stringify({ data: [{ b64_json: fixtureImage }], usage: body.prompt === 'missing usage' ? undefined : exactUsage }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const origin = `http://127.0.0.1:${server.address().port}`;
        const ledger = new BudgetLedger(new MemoryAccountingPort(() => now));
        await ledger.create({ rootBudgetId, mode: 'metered', currency: 'USD', maxCostMicros: null,
            maxModelCalls: 5, maxOutputTokens: 3000, deadlineAt, sourceRef: 'loopback fixture' });
        const committed = new Map();
        const failures = [];
        const dispatcher = new ProviderDispatcher({ now: () => now, quotaScheduler: { run: (_, work) => work() },
            sleep: () => assert.fail('uncertain Images POST cannot be resubmitted'),
            transport: { async request(request) {
                assert.ok([`${official}/images/generations`, `${official}/images/edits`].includes(request.url));
                try {
                    const reply = await fetch(origin + new URL(request.url).pathname, { method: request.method,
                        headers: request.headers, body: request.body, redirect: 'error', signal: AbortSignal.timeout(request.timeoutMs) });
                    return { status: reply.status, headers: Object.fromEntries(reply.headers), body: await reply.text() };
                } catch (error) {
                    throw transportFailure(error, { phase: 'fetch_invoked', telemetry: { subPhase: 'awaiting_headers', bytesWritten: Buffer.byteLength(request.body) } });
                }
            } },
            journal: { async prepareAttempt(attempt, upperBound) {
                const old = (await ledger.read(rootBudgetId)).reservations.find(item => item.attemptId === attempt.attemptId);
                if (committed.has(attempt.attemptId)) return { status: 'committed', response: committed.get(attempt.attemptId) };
                if (old) return { status: 'unknown' };
                await ledger.reserve({ rootBudgetId, attemptId: attempt.attemptId, actionId: attempt.snapshot.actionId,
                    snapshotHash: attempt.snapshot.snapshotHash, quotaScopeId: attempt.snapshot.profile.quotaScopeId, upperBound });
                await ledger.dispatched(attempt.attemptId);
                return { status: 'send' };
            }, async commitResponse(attempt, response) {
                await ledger.settle(settlementForResponse({ attempt, response, currency: 'USD' }));
                committed.set(attempt.attemptId, response);
                return { canExecuteTools: false };
            }, async recordFailure(attempt, failure) {
                failures.push(failure.acceptance);
                await ledger.unknown(attempt.attemptId);
            } },
        });
        const run = ({ adapter, snapshot, attempt }) => dispatcher.execute(adapter, snapshot, rootBudgetId,
            { currency: 'USD', amountMicros: 50_000, reliable: false, source: 'estimated', sourceRef: 'loopback fixture' }, { attemptId: attempt.attemptId });
        const exact = imageFixture({ actionId: 'exact' });
        const original = await run(exact);
        const recovered = await normalizeRetainedProviderResponse(exact.attempt, original.raw);
        assert.equal(recovered.blocks[0].dataBase64, fixtureImage);
        assert.equal(settlementForResponse({ attempt: exact.attempt, response: recovered, currency: 'USD' }).charges[0].amountMicros, 13_830);
        const incomplete = imageFixture({ actionId: 'missing', operation: 'edits', prompt: 'missing usage' });
        assert.equal((await run(incomplete)).raw.json.data[0].b64_json, fixtureImage);
        assert.equal((await run(incomplete)).blocks[0].dataBase64, fixtureImage);
        const disconnected = imageFixture({ actionId: 'uncertain', operation: 'edits', prompt: 'disconnect' });
        await assert.rejects(run(disconnected), { code: 'E_RESULT_UNKNOWN' });
        await assert.rejects(run(disconnected), { code: 'E_RESULT_UNKNOWN' });
        const view = await ledger.read(rootBudgetId);
        assert.equal(view.budget.spentCalls, 3);
        assert.equal(view.budget.spentMicros, 13_830);
        assert.equal(view.budget.heldMicros, 100_000);
        assert.equal(view.budget.amountUnknown, true);
        assert.deepEqual(view.reservations.map(row => [row.attemptId, row.state]), [['exact', 'settled'], ['missing', 'unsettled'], ['uncertain', 'unknown']]);
        assert.deepEqual(failures, ['unknown']);
        assert.deepEqual(sent, [['POST', '/v1/images/generations', 'sample', null],
            ['POST', '/v1/images/edits', 'missing usage', `data:image/png;base64,${fixtureImage}`],
            ['POST', '/v1/images/edits', 'disconnect', `data:image/png;base64,${fixtureImage}`]]);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
