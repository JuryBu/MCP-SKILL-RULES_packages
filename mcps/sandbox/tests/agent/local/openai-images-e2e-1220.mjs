import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import workerThreads from 'node:worker_threads';
import { Agent } from 'undici';
import { evidenceTime, ImageLedgerWorker } from './fixtures/openai-image-clock-1220.mjs';

const origin = 'https://api.openai.com';
const models = ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'];
const dialogue = 'fixture-text';
const responses = 'POST /v1/responses';
const releaseRoot = process.env.SANDBOX_AGENT_IMAGE_TEST_RELEASE;
function implementation(name, build = releaseRoot) {
    return build ? pathToFileURL(join(build, 'dist', 'agent-server', name + '.js')).href
        : new URL('../../../src/agent-server/' + name + '.ts', import.meta.url).href;
}

function answer(request, response, count) {
    if (request.store === false && request.input.some(item => item.type === 'image_generation_call')) {
        response.writeHead(404, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ error: { message: 'stored image unavailable', code: 'item_not_found' } }));
    }
    const hosted = request.tools?.some(tool => tool.type === 'image_generation' && tool.quality !== 'medium');
    const payload = { id: 'resp_fixture_' + count, model: dialogue, status: 'completed',
        usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 },
        output: hosted ? [{ type: 'image_generation_call', id: 'ig_fixture_' + count, status: 'completed', result: png[1], output_format: 'image/png' }]
            : [{ type: 'message', role: 'assistant', id: 'msg_' + count, content: [{ type: 'output_text', text: 'ordinary text' }] }] };
    const priced = hosted && request.tools[0]?.model === models[0];
    if (priced) payload.tool_usage = { image_gen: { ...generated.usage, cached_tokens: 0,
        cached_tokens_details: { cached_image_tokens: 0, cached_text_tokens: 0 } } };
    if (request.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of [
            { type: 'response.created', response: { id: payload.id, status: 'in_progress', output: [] } },
            ...(hosted && !priced ? [{ type: 'response.image_generation_call.partial_image', item_id: payload.output[0].id, output_index: 0,
                partial_image_index: 0, partial_image_b64: png[0] }] : []),
            { type: 'response.output_item.done', item: payload.output[0], output_index: 0 },
            { type: 'response.completed', response: payload },
        ]) response.write('data: ' + JSON.stringify(event) + '\n\n');
        response.end('data: [DONE]\n\n');
    } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
    }
}
const png = [
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4nGNgAIL/IHQCSKQAMQAkxQUpcJHlvgAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR4nGNg+A+EYLCKoZ4hgOE/ACcEBHd1CzpXAAAAAElFTkSuQmCC',
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGNgYPj/nwECVtUzMAT8BwAlCwR3t6Wk2gAAAABJRU5ErkJggg==',
];
const fixtureKey = 'local-images-e2e-fake-key';
const prefix = 'sandbox-openai-images-1220-';
const parameters = { quality: 'low', background: 'transparent', output_format: 'png', n: 2 };
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'paused', 'outcome_unknown']);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function alphaPixels(bytes) {
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.toString('ascii', 12, 16), 'IHDR');
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20), bytes[24], bytes[25]], [2, 2, 8, 6]);
    assert.equal(bytes.toString('ascii', 37, 41), 'IDAT');
    const scanlines = inflateSync(bytes.subarray(41, 41 + bytes.readUInt32BE(33)), { maxOutputLength: 18 });
    assert.equal(scanlines.length, 18);
    assert.deepEqual([scanlines[0], scanlines[9]], [0, 0]);
    return [scanlines[4], scanlines[8], scanlines[13], scanlines[17]];
}

function replyFor(images, textTokens, imageTokens, outputTokens) {
    return {
        created: 1798833600, background: 'transparent', output_format: 'png', quality: 'low', size: '1024x1024',
        data: images.map(b64_json => ({ b64_json })),
        usage: {
            input_tokens: textTokens + imageTokens,
            input_tokens_details: { text_tokens: textTokens, image_tokens: imageTokens, cached_tokens: 0 },
            output_tokens: outputTokens, output_tokens_details: { text_tokens: 0, image_tokens: outputTokens },
            total_tokens: textTokens + imageTokens + outputTokens,
        },
    };
}

const generated = replyFor(png.slice(0, 2), 10, 0, 20);
const edited = replyFor([png[2]], 14, 11, 17);
const replies = new Map([
    ['GET /v1/models', { object: 'list', data: [...models, dialogue].map(id => ({ id })) }],
    ['POST /v1/images/generations', generated],
    ['POST /v1/images/edits', edited],
]);

test('direct OpenAI Images: offline service, metered generation, persisted originals and one selected edit', { timeout: 45_000 }, async testContext => {
    const parent = await realpath(tmpdir());
    const root = await mkdtemp(join(parent, prefix));
    const requests = [];
    const blocked = [];
    testContext.after(() => assert.deepEqual(blocked, [], 'unexpected provider routes or external resources were blocked'));
    const dispatcher = new Agent();
    let beforeReply;
    const server = createServer(async (request, response) => {
        const route = request.method + ' ' + new URL(request.url, 'http://127.0.0.1').pathname;
        const received = { route, body: null };
        requests.push(received);
        try {
            assert.ok(replies.has(route) || route === responses, 'mock provider received an unexpected route');
            assert.equal(request.headers.authorization, 'Bearer ' + fixtureKey);
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            if (chunks.length) received.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (request.method === 'POST') assert.match(request.headers['content-type'], /^application\/json\b/i);
            if (route === responses) {
                const stage = beforeReply;
                beforeReply = undefined;
                await stage?.();
                return answer(received.body, response, requests.length);
            }
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(received.body?.prompt === 'Fixture without usage'
                ? { data: [{ b64_json: png[0] }], output_format: 'png' } : replies.get(route)));
        } catch (error) {
            response.writeHead(400, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: { message: error.message, type: 'invalid_request_error' } }));
        }
    });
    let store, runtime, services;
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const { port } = server.address();
        const nativeConnect = Socket.prototype.connect;
        testContext.mock.method(Socket.prototype, 'connect', function (...args) {
            const target = Array.isArray(args[0]) ? args[0][0] : args[0];
            if (target?.host !== '127.0.0.1' || Number(target.port) !== port) {
                blocked.push('socket outside the mock provider');
                throw new Error('OpenAI Images fixture blocks all non-fixture sockets');
            }
            return nativeConnect.apply(this, args);
        });
        const nativeFetch = globalThis.fetch;
        testContext.mock.method(globalThis, 'fetch', async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            const route = request.method + ' ' + url.pathname;
            const queryAllowed = !url.search || (route === 'GET /v1/models' && /^\?limit=[1-9]\d{0,3}$/.test(url.search));
            if (url.origin !== origin || url.username || url.password || !queryAllowed || url.hash || (!replies.has(route) && route !== responses)) {
                blocked.push(url.origin === origin ? route : 'fetch outside the mock provider');
                throw new Error('OpenAI Images fixture rejects unexpected network routes');
            }
            assert.equal(request.headers.has('authorization'), false, 'fixture profiles cannot load a real credential');
            const headers = new Headers(request.headers);
            headers.set('authorization', 'Bearer ' + fixtureKey);
            return nativeFetch('http://127.0.0.1:' + port + url.pathname + url.search, {
                method: request.method, headers, signal: init?.signal ?? request.signal, redirect: 'error', dispatcher,
                ...(request.method === 'POST' ? { body: await request.text() } : {}),
            });
        });
        testContext.mock.method(childProcess, 'spawnSync', (executable, args) => {
            if (executable === 'reg.exe' && args?.[0] === 'query' && args[1]?.endsWith('\\Internet Settings')) {
                return { status: 1, stdout: '', stderr: '' };
            }
            blocked.push('unexpected synchronous child process');
            throw new Error('OpenAI Images fixture does not open system configuration');
        });
        const originalWorker = workerThreads.Worker;
        workerThreads.Worker = ImageLedgerWorker;
        testContext.after(() => {
            workerThreads.Worker = originalWorker;
            syncBuiltinESMExports();
        });
        syncBuiltinESMExports();
        testContext.mock.timers.enable({ apis: ['Date'], now: evidenceTime });

        const { newProfile } = await import(implementation('profiles/profile-store'));

        const client = { principalId: 'openai-images-local-fixture', clientId: randomUUID(), callerHost: 'standalone-cli' };
        const open = async build => {
            const { openAgentStore } = await import(implementation('storage/index', build));
            const { createAgentRuntime } = await import(implementation('runtime', build));
            const { createAgentServices } = await import(implementation('server-services', build));
            const { createSqliteConfigurationPorts } = await import(implementation('storage/configuration', build));
            store = await openAgentStore({ dataDir: join(root, 'store') });
            runtime = createAgentRuntime({ store, cleanupGraceMs: 1000,
                reconcileRunCleanup: input => services.reconcileRunCleanup(input),
                onConversationClosed: conversation => services?.onConversationClosed(conversation) });
            services = await createAgentServices({ store, runtime, catalogPort: createSqliteConfigurationPorts(store.persistent).catalogPort,
                sharedServices: [], configurationSourceRoots: [], authority: { dataDir: root, runtimeDir: join(root, 'runtime'),
                    principalId: client.principalId, credentialRef: 'fixture-control-only', endpoint: 'fixture-control-only', secret: Buffer.alloc(32) } });
        };
        await open();

        const rpc = (method, params) => services.dispatch(method, params, client);
        const must = async (method, params) => {
            const result = await rpc(method, params);
            assert.equal(result.ok, true, method + ': ' + (result.error?.code ?? '') + ' ' + (result.error?.message ?? ''));
            return result.data;
        };
        const lease = value => ({ controlLeaseId: value.controlLeaseId, controlEpoch: value.controlEpoch });
        const globalLease = lease(await must('server.claimControl', { scope: 'server', clientCommandId: randomUUID() }));
        const profileId = 'openai-images-local-profile';
        const profile = structuredClone(newProfile({ profileId, label: 'Synthetic OpenAI Images', protocol: 'openai_responses',
            baseUrl: origin + '/v1', modelId: models[0] }));
        profile.routePolicy.allowedModels = [...models, dialogue];
        await must('profiles.put', { ...globalLease, clientCommandId: randomUUID(), profile, expectedRevision: 0 });
        const refreshed = await must('models.refresh', { ...globalLease, clientCommandId: randomUUID(), profileId });
        assert.equal(refreshed.entryCount, 3);

        await testContext.test('catalog only supplies IDs; both image model guides remain available', async () => {
            for (const modelId of models) {
                const { entry } = await must('models.get', { profileId, modelId });
                assert.equal(entry.contextWindow.status, 'unknown');
                assert.equal(entry.maxOutputTokens.status, 'unknown');
                assert.equal(entry.imageGeneration?.api, 'images', modelId + ' lacks Images guidance');
                assert.equal(entry.imageGeneration.refreshRequired, false);
                assert.ok(entry.imageGeneration.outputFormats.includes('png'));
                assert.ok(entry.imageGeneration.maxReferenceImages >= 1);
            }
        });

        const create = async (modelId, imageParameters) => {
            const value = await must('conversations.create', { clientCommandId: randomUUID(), retention: { mode: 'archive' },
                options: { profileId, modelId, toolsEnabled: false, tools: [], parameters: imageParameters } });
            return { conversationId: value.conversationId, ...lease(value) };
        };
        const start = (control, input, options) => ({ ...control, clientCommandId: randomUUID(), input, ...(options ? { options } : {}),
            onTerminalEvent: { enabled: false } });
        const waitRun = async (conversationId, runId) => {
            const until = performance.now() + 10_000;
            while (performance.now() < until) {
                const run = await must('runs.get', { conversationId, runId });
                if (terminal.has(run.state)) return run;
                await delay(20);
            }
            assert.fail('own run did not reach a terminal state');
        };
        const requireSuccess = run => assert.equal(run.state, 'succeeded',
            'image run: ' + (run.failure?.error?.code ?? '') + ' ' + (run.failure?.error?.message ?? run.stopReason ?? ''));
        const verifyCharge = async (run, expectedMicros) => {
            const ledger = await must('budgets.get', { rootBudgetId: run.runId });
            assert.equal(ledger.budget.mode, 'metered');
            assert.equal(ledger.budget.maxCostMicros, null);
            assert.equal(ledger.quotaLimit, null);
            assert.equal(ledger.budget.amountUnknown, false);
            assert.equal(ledger.budget.spentCalls, 1);
            assert.equal(ledger.budget.heldCalls, 0);
            assert.equal(ledger.charges.length, 1);
            const [charge] = ledger.charges;
            assert.equal(charge.currency, 'USD');
            assert.equal(charge.amountMicros, expectedMicros);
            assert.ok(charge.attemptId);
            return charge.attemptId;
        };
        const readArtifact = async (conversationId, artifactId, mime, maxBytes) => {
            const chunks = [];
            let offset = 0, page;
            do {
                page = await must('conversations.readArtifact', { conversationId, artifactId, offset, maxBytes });
                assert.equal(page.mime, mime);
                assert.equal(page.offset, offset);
                const bytes = Buffer.from(page.dataBase64, 'base64');
                chunks.push(bytes);
                assert.equal(page.complete, page.nextOffset === null);
                if (!page.complete) {
                    assert.ok(bytes.length > 0);
                    assert.equal(page.nextOffset, offset + bytes.length);
                }
                offset = page.nextOffset;
            } while (offset !== null);
            const bytes = Buffer.concat(chunks);
            assert.equal(bytes.length, page.totalBytes);
            assert.equal(sha256(bytes), page.sha256);
            return bytes;
        };
        const verifyRaw = async (conversationId, run, attemptId, expected) => {
            const bytes = await readArtifact(conversationId, 'attempt:' + attemptId, 'application/json', 256);
            const raw = JSON.parse(bytes.toString('utf8'));
            assert.equal(raw.runId, run.runId);
            assert.equal(raw.attemptId, attemptId);
            assert.deepEqual(JSON.parse(raw.original.body), expected);
        };

        const control = await create(models[0], parameters);
        const { conversationId } = control;
        const generationPrompt = 'Create two synthetic red and green swatches with transparent backgrounds.';
        const generation = await must('runs.startInteractive', start(control, { text: generationPrompt }));
        const first = await waitRun(conversationId, generation.runId);
        requireSuccess(first);
        const firstAttempt = await verifyCharge(first, 650);
        await verifyRaw(conversationId, first, firstAttempt, generated);
        const originals = await must('conversations.listArtifacts', { conversationId, limit: 10 });
        assert.equal(originals.items.length, 2);
        const selected = [];
        const transparency = [];
        for (const encoded of png.slice(0, 2)) {
            const bytes = Buffer.from(encoded, 'base64');
            const item = originals.items.find(value => value.sha256 === sha256(bytes));
            assert.ok(item, 'missing original PNG');
            assert.equal(item.state, 'ready');
            const originalBytes = await readArtifact(conversationId, item.artifactId, 'image/png', 53);
            assert.deepEqual(originalBytes, bytes);
            transparency.push(alphaPixels(originalBytes));
            selected.push(item);
        }
        assert.deepEqual(transparency, [[0, 255, 255, 255], [255, 0, 127, 255]]);
        const references = [];
        for (const item of selected.toReversed()) {
            const { reference } = await must('conversations.references.prepare', { ...control, clientCommandId: randomUUID(),
                kind: 'attachment', source: item.artifactId, expectedSha256: item.sha256 });
            assert.equal(reference.sha256, item.sha256);
            references.push(reference);
        }
        const editPrompt = 'Use the green reference first and the red reference second; make a transparent blue swatch.';
        const edit = start(control, { text: editPrompt, references }, { parameters: { ...parameters, n: 1 } });
        const second = await waitRun(conversationId, (await must('runs.startInteractive', edit)).runId);
        requireSuccess(second);
        const secondAttempt = await verifyCharge(second, 668);
        await verifyRaw(conversationId, second, secondAttempt, edited);
        const artifacts = await must('conversations.listArtifacts', { conversationId, limit: 10 });
        assert.equal(artifacts.items.length, 3);
        assert.ok(selected.every(original => artifacts.items.some(item => item.artifactId === original.artifactId)));
        const editedBytes = Buffer.from(png[2], 'base64');
        const editedArtifact = artifacts.items.find(item => item.sha256 === sha256(editedBytes));
        assert.ok(editedArtifact, 'missing edited PNG');
        assert.deepEqual(await readArtifact(conversationId, editedArtifact.artifactId, 'image/png', 53), editedBytes);
        assert.equal((await must('runs.startInteractive', edit)).runId, second.runId, 'same command must return the original run');
        assert.equal(await verifyCharge(second, 668), secondAttempt);

        const visible = await must('conversations.export', { conversationId, format: 'markdown' });
        const transcript = JSON.stringify(visible);
        assert.ok(transcript.includes(generationPrompt) && transcript.includes(editPrompt));
        for (const secret of [...png, fixtureKey, 'b64_json', 'data:image/png;base64,']) {
            assert.equal(transcript.includes(secret), false, 'original payload must not leak into readable history');
        }
        const rejectedControl = await create(models[1], { ...parameters, output_format: 'jpeg' });
        const rejected = await rpc('runs.startInteractive', start(rejectedControl, { text: 'Reject invalid transparent JPEG.' }));
        if (rejected.ok) {
            const failed = await waitRun(rejectedControl.conversationId, rejected.data.runId);
            assert.equal(failed.state, 'failed');
            assert.equal(failed.failure?.error?.code, 'E_PARAMETER_INVALID');
        } else {
            assert.equal(rejected.error.code, 'E_PARAMETER_INVALID');
        }

        assert.deepEqual(requests.map(request => request.route), [...replies.keys()]);
        const [, generationWire, editWire] = requests.map(request => request.body);
        for (const [wire, prompt, count] of [[generationWire, generationPrompt, 2], [editWire, editPrompt, 1]]) {
            assert.equal(wire.model, models[0]);
            assert.equal(wire.prompt, prompt);
            assert.equal(wire.quality, 'low');
            assert.equal(wire.background, 'transparent');
            assert.equal(wire.output_format, 'png');
            assert.equal(wire.n, count);
            for (const field of ['input', 'messages', 'tools', 'maxOutputTokens', 'max_output_tokens']) assert.ok(!Object.hasOwn(wire, field));
        }
        assert.ok(!Object.hasOwn(generationWire, 'images'));
        assert.deepEqual(editWire.images, [png[1], png[0]].map(encoded => ({ image_url: 'data:image/png;base64,' + encoded })));
        testContext.diagnostic('loopback: GET /v1/models, POST generations, POST edits; transparent PNGs, ordered references, raw and 650 + 668 USD micros verified');

        await testContext.test('Responses registers image generation for one explicit turn only, including the streaming result', async () => {
            const scope = { endpoint: origin + '/v1', modelId: dialogue, routeId: null };
            const evidence = value => ({ version: 'local-1', sourceRef: 'test-only', confidence: 'declared', source: 'manual', scope,
                observedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(),
                status: value === null ? 'unknown' : 'supported', value });
            const entry = { modelId: dialogue, displayName: 'Local text', protocol: profile.protocol, routeId: null,
                contextWindow: evidence(131072), maxOutputTokens: evidence(4096), inputModalities: evidence(['text', 'image']),
                outputModalities: evidence(['text']), tools: evidence(true), streaming: evidence(true), parameters: {
                    maxOutputTokens: evidence({ type: 'integer', min: 1, max: 4096, wirePath: 'max_output_tokens', required: true }),
                }, pricing: evidence(null), rawMetadata: { id: dialogue }, retired: false };
            await must('models.declare', { ...globalLease, clientCommandId: randomUUID(), profileId, entry,
                expectedCatalogVersion: refreshed.catalogVersion });
            const active = await create(dialogue, {});
            const chatId = active.conversationId;
            const request = async options => {
                const started = await must('runs.startInteractive', start(active, { text: 'Fixture prompt.' }, options));
                const done = await waitRun(chatId, started.runId);
                if (done.state !== 'succeeded') testContext.diagnostic(JSON.stringify({ details: done.failure?.error?.details,
                    state: done.state, blocked, routes: requests.map(item => item.route) }));
                requireSuccess(done);
                return done;
            };
            await request();
            const imageGeneration = { model: models[1], background: 'transparent', action: 'generate', output_format: 'png' };
            const called = await request({ imageGeneration, toolsEnabled: true, tools: [] });
            const proofs = await must('conversations.listArtifacts', { conversationId: chatId, limit: 10 });
            assert.equal(proofs.items.length, 1);
            const imageBytes = await readArtifact(chatId, proofs.items[0].artifactId, 'image/png', 24);
            assert.deepEqual(imageBytes, Buffer.from(png[1], 'base64'));
            const usage = await must('budgets.get', { rootBudgetId: called.runId });
            assert.ok(usage.charges.some(charge => charge.component === 'image_generation' && charge.amountMicros === null));
            await request();
            const calls = requests.filter(item => item.route === responses).map(item => item.body);
            assert.equal(calls.length, 3);
            assert.equal(calls[0].tools, undefined);
            assert.equal(calls[1].stream, true);
            assert.deepEqual(calls[1].tools, [{ type: 'image_generation', ...imageGeneration }]);
            assert.deepEqual(calls[1].tool_choice, { type: 'image_generation' });
            assert.equal(calls[1].max_tool_calls, 1);
            assert.equal(calls[1].imageGeneration, undefined);
            assert.equal(calls[2].tools, undefined);
            assert.equal(calls[2].store, false);
            assert.doesNotMatch(JSON.stringify(calls[2].input), /image_generation_call|ig_fixture_|iVBOR/);
            const pricedRun = await request({ imageGeneration: { ...imageGeneration, model: models[0] }, toolsEnabled: true, tools: [] });
            const priced = await must('budgets.get', { rootBudgetId: pricedRun.runId });
            const imageCharge = priced.charges.filter(charge => charge.component === 'image_generation');
            assert.equal(imageCharge.length, 1);
            assert.equal(imageCharge[0].currency, 'USD');
            assert.equal(imageCharge[0].amountMicros, 650);
            assert.equal(imageCharge[0].usage.priceSourceRef, 'https://developers.openai.com/api/docs/models/' + models[0]);
            assert.equal(priced.budget.amountUnknown, true, 'text model has no published price in this fixture');
            assert.equal(requests.filter(item => item.route === responses).length, 4);
            const baseline = requests.length;
            let queued;
            const started = must('runs.startInteractive', start(active, { text: 'Generate one.' },
                { imageGeneration, toolsEnabled: true, tools: [] }));
            beforeReply = async () => {
                const current = await started;
                queued = await must('inputs.submit', { ...active, clientCommandId: randomUUID(), runId: current.runId,
                    expectedRunEpoch: current.runEpoch, expectedHistoryEpoch: 1, content: { text: 'Just describe it in text.' }, mode: 'queue' });
            };
            const result = await waitRun(chatId, (await started).runId);
            assert.ok(queued?.inputId);
            requireSuccess(result);
            const pair = requests.slice(baseline);
            assert.equal(pair.length, 2);
            assert.equal(pair[0].body.tool_choice.type, 'image_generation');
            assert.equal(pair[1].body.tools, undefined, 'queued text must not inherit a paid image tool');
            assert.doesNotMatch(JSON.stringify(pair[1].body.input), /image_generation_call|ig_fixture_|iVBOR/);
            assert.equal(pair[1].body.tool_choice, undefined);
            const ledger = await must('budgets.get', { rootBudgetId: result.runId });
            assert.equal(ledger.charges.filter(charge => charge.component === 'image_generation').length, 1);
            const withoutImage = await create(dialogue, {});
            const expectedAnswer = await must('runs.startInteractive', start(withoutImage, { text: 'No final image' },
                { toolsEnabled: true, tools: [], imageGeneration: { model: models[1], action: 'generate', quality: 'medium' } }));
            const incomplete = await waitRun(withoutImage.conversationId, expectedAnswer.runId);
            assert.equal(incomplete.state, 'paused', 'an explicit image request needs an image, not a text-only success');
            assert.equal(requests.length, baseline + 3, 'missing images cannot trigger a second billable call');
        });

        await testContext.test('a temporary Responses conversation keeps its image and charges both components once', async () => {
            const prepared = await must('conversations.prepareTemporaryCreate', {});
            const created = await must('conversations.create', { clientCommandId: prepared.clientCommandId,
                retention: { mode: 'temporary' }, options: { profileId, modelId: dialogue, toolsEnabled: false, tools: [] } });
            const temporary = { conversationId: created.conversationId, ...lease(created) };
            const firstRequest = requests.length;
            const command = start(temporary, { text: 'One temporary picture.' }, { toolsEnabled: true, tools: [],
                imageGeneration: { model: models[0], action: 'generate', output_format: 'png' } });
            const result = await must('runs.startInteractive', command);
            const run = await waitRun(temporary.conversationId, result.runId);
            requireSuccess(run);
            assert.equal((await must('runs.startInteractive', command)).runId, result.runId);
            assert.equal(requests.length, firstRequest + 1);
            const ledger = await must('budgets.get', { rootBudgetId: result.runId });
            assert.deepEqual(ledger.charges.map(row => row.component).sort(), ['image_generation', 'model_usage']);
            assert.equal(ledger.charges.find(row => row.component === 'image_generation').amountMicros, 650);
            assert.equal(ledger.charges.find(row => row.component === 'model_usage').amountMicros, null);
            const artifacts = await must('conversations.listArtifacts', { conversationId: temporary.conversationId, limit: 10 });
            assert.equal(artifacts.items.length, 1);
            assert.deepEqual(await readArtifact(temporary.conversationId, artifacts.items[0].artifactId, 'image/png', 43), Buffer.from(png[1], 'base64'));
            const rawId = 'attempt:' + ledger.charges[0].attemptId;
            const original = await readArtifact(temporary.conversationId, rawId, 'application/json', 256);
            const commit = store.commitTransition;
            const blocked = testContext.mock.method(store, 'commitTransition', function (transition) {
                if (transition.purgeConversationId === temporary.conversationId) throw new Error('simulated close not committed');
                return commit.call(this, transition);
            });
            try {
                await must('conversations.close', { ...temporary, clientCommandId: randomUUID() });
                const stillHere = await must('conversations.get', { conversationId: temporary.conversationId });
                assert.equal(stillHere.state, 'closing');
                assert.equal(stillHere.cleanupError.details.stage, 'contents');
                assert.deepEqual(await readArtifact(temporary.conversationId, rawId, 'application/json', 256), original);
                const foreign = await services.dispatch('conversations.readArtifact', { conversationId: temporary.conversationId,
                    artifactId: artifacts.items[0].artifactId, offset: 0, maxBytes: 43 }, { ...client, clientId: randomUUID() });
                assert.equal(foreign.error?.code, 'E_ATTACHMENT_OWNER_STALE');
                assert.deepEqual(await readArtifact(temporary.conversationId, artifacts.items[0].artifactId, 'image/png', 43), Buffer.from(png[1], 'base64'));
                assert.deepEqual((await must('budgets.get', { rootBudgetId: result.runId })).charges, ledger.charges);
                assert.equal(requests.length, firstRequest + 1);
            } finally { blocked.mock.restore(); }
            await must('conversations.close', { ...temporary, clientCommandId: randomUUID() });
            assert.equal((await rpc('conversations.get', { conversationId: temporary.conversationId })).error?.code, 'TEMPORARY_GONE');
            assert.equal(requests.length, firstRequest + 1);
        });

        await testContext.test('Images returns the original artifact even when the provider omits usage', async () => {
            const before = requests.length;
            const isolated = await create(models[1], { background: 'transparent', output_format: 'png' });
            const command = start(isolated, { text: 'Fixture without usage' });
            const original = await must('runs.startInteractive', command);
            const result = await waitRun(isolated.conversationId, original.runId);
            requireSuccess(result);
            const budget = await must('budgets.get', { rootBudgetId: original.runId });
            assert.equal(budget.budget.amountUnknown, true);
            assert.equal(budget.charges[0].amountMicros, null);
            const returned = await must('conversations.listArtifacts', { conversationId: isolated.conversationId, limit: 10 });
            assert.equal(returned.items.length, 1);
            assert.deepEqual(await readArtifact(isolated.conversationId, returned.items[0].artifactId, 'image/png', 23),
                Buffer.from(png[0], 'base64'));
            assert.equal((await must('runs.startInteractive', command)).runId, original.runId);
            assert.equal(requests.length, before + 1);
        });

        await testContext.test('a cold reopen retrieves the archived PNG, command, raw receipt and charge without contacting the provider', async () => {
            const before = requests.length;
            await runtime.close();
            await services.close();
            runtime = undefined;
            services = undefined;
            store = undefined;
            await open();
            assert.equal(await verifyCharge(second, 668), secondAttempt);
            await verifyRaw(conversationId, second, secondAttempt, edited);
            assert.deepEqual(await readArtifact(conversationId, editedArtifact.artifactId, 'image/png', 41), editedBytes);
            assert.equal((await must('runs.get', { conversationId, runId: first.runId })).state, 'succeeded');
            assert.equal(requests.length, before);
        });
        const shutdown = async mode => {
            const serverLease = lease(await must('server.claimControl', { scope: 'server', clientCommandId: randomUUID() }));
            return rpc('server.shutdown', { ...serverLease, clientCommandId: randomUUID(), mode, graceMs: 1000 });
        };
        const reopen = async () => {
            await runtime.close();
            await services.close();
            runtime = undefined;
            services = undefined;
            store = undefined;
            await open();
        };
        for (const temporary of [true, false]) {
            await testContext.test(temporary ? 'closing preserves a late failure until the caller ends the wait'
                : 'a paused unknown can be acknowledged after cancel shutdown and reopen', async () => {
                const firstRequest = requests.length;
                const created = temporary ? await must('conversations.create', {
                    clientCommandId: (await must('conversations.prepareTemporaryCreate', {})).clientCommandId,
                    retention: { mode: 'temporary' }, options: { profileId, modelId: dialogue, toolsEnabled: false, tools: [] },
                }) : await create(dialogue, {});
                const conversationId = created.conversationId;
                const control = { conversationId, ...lease(created) };
                const release = Promise.withResolvers();
                let entered = false;
                beforeReply = () => { entered = true; return release.promise; };
                try {
                    const { runId } = await must('runs.startInteractive', start(control, { text: 'Stop before response' }));
                    const until = performance.now() + 5000;
                    while (!entered && performance.now() < until) await delay(10);
                    assert.ok(entered, 'fixture never received the provider request');
                    const query = { conversationId, runId };
                    const running = await must('runs.get', query);
                    if (temporary) await must('conversations.close', { ...control, clientCommandId: randomUUID() });
                    else await must('runs.interrupt', { ...control, runId, expectedRunEpoch: running.runEpoch, clientCommandId: randomUUID() });
                    let stopped = await waitRun(conversationId, runId);
                    release.resolve();
                    assert.equal(stopped.state, temporary ? 'cancelled' : 'paused');
                    const original = await must('budgets.get', { rootBudgetId: runId });
                    assert.equal(original.budget.amountUnknown, true);
                    if (temporary) {
                        assert.equal((await shutdown('drain')).error?.code, 'CLEANUP_UNCONFIRMED');
                    } else {
                        assert.equal((await shutdown('cancel')).ok, true);
                        await reopen();
                        Object.assign(control, lease(await must('server.claimControl', { scope: 'conversation', conversationId, clientCommandId: randomUUID() })));
                        stopped = await must('runs.get', query);
                        assert.equal(stopped.stopReason, 'SERVER_SHUTDOWN');
                    }
                    const ended = await must('runs.cancel', { ...control, runId, expectedRunEpoch: stopped.runEpoch,
                        acknowledgeUnknown: true, clientCommandId: randomUUID() });
                    assert.equal(ended.accountingUnchanged, true);
                    if (temporary) {
                        assert.equal((await rpc('conversations.get', { conversationId })).error?.code, 'TEMPORARY_GONE');
                        assert.equal((await shutdown('drain')).ok, true);
                        await reopen();
                    } else {
                        assert.deepEqual((await must('budgets.get', { rootBudgetId: runId })).charges, original.charges);
                    }
                    assert.equal(requests.length, firstRequest + 1);
                } finally { beforeReply = undefined; release.resolve(); }
            });
        }
        if (process.env.SANDBOX_AGENT_IMAGE_TEST_PREVIOUS) {
            await testContext.test('the previous release can still read new originals, receipts and charges in the isolated store', async () => {
                const before = requests.length;
                await runtime.close();
                await services.close();
                runtime = undefined;
                services = undefined;
                store = undefined;
                await open(process.env.SANDBOX_AGENT_IMAGE_TEST_PREVIOUS);
                assert.equal(await verifyCharge(first, 650), firstAttempt);
                await verifyRaw(conversationId, second, secondAttempt, edited);
                assert.deepEqual(await readArtifact(conversationId, selected[0].artifactId, 'image/png', 29), Buffer.from(png[0], 'base64'));
                assert.equal(requests.length, before);
            });
        }
    } finally {
        try {
            try {
                await runtime?.close();
            } finally {
                try { await services?.close(); } finally { await store?.close(); }
            }
        } finally {
            try {
                await dispatcher.destroy();
                if (server.listening) {
                    server.closeAllConnections();
                    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
                }
            } finally {
                testContext.mock.restoreAll();
                syncBuiltinESMExports();
                assert.equal(dirname(root), parent);
                assert.ok(basename(root).startsWith(prefix));
                await rm(root, { recursive: true, force: true, maxRetries: 3 });
            }
        }
    }
});
