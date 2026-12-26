import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentWorkspacePorts, openAgentStore } from '../../../src/agent-server/storage/index.ts';
import { ApprovalLedger } from '../../../src/agent-server/security/approvals.ts';
import { createAgentRuntime } from '../../../src/agent-server/runtime.ts';
import { createAgentServices } from '../../../src/agent-server/server-services.ts';
import { MemoryCatalogPort, entryFromMetadata, modelScope } from '../../../src/agent-server/models/catalog.ts';
import { newProfile } from '../../../src/agent-server/profiles/profile-store.ts';
import { SharedMcpCatalog } from '../../../src/agent-server/tools/catalog.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';
import { pngFixture } from './server-aerodesk-1213-fixture.mjs';

const image = pngFixture().toString('base64');
const observe = 'mcp_aero_desk__desktop_observe';
const action = 'mcp_aero_desk__desktop_act_batch';

async function exercise(testCase, mode, { receipt = 'submitted', steps = 2, recovery = false, approval = false } = {}) {
    const inspect = receipt === 'unknown';
    const approvalFirst = receipt === 'declined-after-approval';
    const declined = receipt === 'declined' || approvalFirst;
    const hardStop = !inspect && !declined && receipt !== 'submitted';
    const directory = await mkdtemp(join(tmpdir(), 'agent-stdio-fixture-'));
    const requests = [];
    const interrupted = [];
    const calls = [];
    const releases = [];
    const observed = { view: 'both' };
    const clicked = { operation_id: 'test-op-2', steps: [{ action: 'click', target: { ref: '@s1:e2' } }], post_observe: 'both' };
    const plan = declined ? [
        [observe, observed], [action, clicked], ['mcp_aero_desk__desktop_status', {}],
        [observe, observed], ['mcp_aero_desk__desktop_control', { action: 'release' }],
    ] : inspect ? [
        [observe, observed], [action, clicked], ['mcp_aero_desk__desktop_status', { operation_id: clicked.operation_id }],
        [observe, observed], ['mcp_aero_desk__desktop_control', { action: 'release' }],
    ] : Array.from({ length: steps }, (_, index) => index === 1 ? [action, clicked] : [observe, observed]);
    const tools = [...new Set(plan.map(([name]) => name))];
    const service = createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (recovery && requests.length === 2 && interrupted.length < 2) {
            interrupted.push(body);
            if (interrupted.length === 1) return request.socket.destroy();
            response.writeHead(502, { 'content-type': 'text/html', 'retry-after': '0' });
            response.end('<h1>Gateway temporarily unavailable</h1>');
            return;
        }
        requests.push(body);
        const index = requests.length;
        const tool = plan[index - 1];
        const message = !tool ? { role: 'assistant', content: 'done' } : { role: 'assistant', content: null,
            reasoning_content: 'fixture-protocol-field-' + index,
            tool_calls: [{ type: 'function', id: 'image-' + index,
                function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] };
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ id: 'test-' + index, model: 'own-service-model',
            choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 123, completion_tokens: 21 } }));
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    let store;
    let runtime;
    let services;
    testCase.after(async () => {
        await runtime?.close();
        await services?.close();
        await store?.close();
        service.closeAllConnections();
        await new Promise(done => service.close(done));
        assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
        await rm(directory, { recursive: true });
    });
    const client = { principalId: 'desktop-tools-owner', clientId: 'fixture', callerHost: 'standalone-cli' };
    const port = {
        async listTools() {
            return { tools: tools.map(tool => ({
                name: tool.slice('mcp_aero_desk__'.length), inputSchema: { type: 'object', additionalProperties: false, properties: {
                    action: { type: 'string' }, view: { type: 'string' }, steps: { type: 'array' }, operation_id: { type: 'string' },
                    caller_label: { type: 'string' }, post_observe: { type: 'string' } } },
            })) };
        },
        async invoke(name, args, binding) {
            await binding.assertCurrent();
            calls.push({ name, args, runId: binding.runId });
            if (declined && calls.length === 1) return { isError: false, content: [],
                structuredContent: { ok: false, phase: 'rejected', effect: 'none', code: 'user_declined' } };
            if (name === 'desktop_status' || name === 'desktop_control') {
                return { isError: false, structuredContent: { ok: true, phase: 'completed' }, content: [] };
            }
            const read = name === 'desktop_observe';
            if (!read && receipt === 'disconnect') throw new Error('broken pipe');
            if (!read && receipt === 'missing') return null;
            if (!read && receipt === 'no-state') return { isError: false, content: [] };
            return { isError: !read && receipt === 'error', structuredContent: read ? { ok: true, phase: 'observed', snapshot_id: 's' + calls.length }
                : { ok: false, phase: inspect || hardStop ? 'unknown' : 'submitted', effect: 'unverified',
                    code: inspect ? 'outcome_unknown' : null, next: 'inspect_target',
                    operation_id: args.operation_id, snapshot_id: 's2' },
            content: [{ type: 'text', text: read ? 'first-snapshot' : 'second-snapshot' },
                { type: 'image', mimeType: 'image/png', data: image }] };
        },
        async release(context) { releases.push(context.runId); },
        async forget() {},
        async close() {},
    };
    const shared = new SharedMcpCatalog([{ serviceId: 'aero-desk', enabled: true, revision: 'test-session' }],
        async () => assert.fail('desktop calls must not be sent to HTTP'), undefined, port);
    const dataDir = join(directory, 'agent');
    store = await openAgentStore({ dataDir: join(dataDir, 'store') });
    runtime = createAgentRuntime({ store, cleanupGraceMs: 2000,
        onConversationClosed: conversation => services.onConversationClosed(conversation) });
    const workspace = createAgentWorkspacePorts(store);
    const router = new ToolRouter({ shared, pendingTools: workspace.pendingTools, journal: workspace.journal,
        protectedPaths: [join(dataDir, 'store')],
        approvals: new ApprovalLedger(workspace.approvalStore) });
    services = await createAgentServices({ store, runtime, catalogPort: new MemoryCatalogPort(), tools: router,
        authority: { dataDir, runtimeDir: join(dataDir, 'runtime'), principalId: client.principalId,
            credentialRef: 'fixture', secret: Buffer.alloc(32), endpoint: 'test-only' } });
    const profile = (await services.provider.profiles.put(newProfile({ profileId: 'own-service-profile', label: 'Own local HTTP',
        protocol: 'compatible_chat', baseUrl: `http://127.0.0.1:${service.address().port}/v1`, modelId: 'own-service-model' }), 0, client, randomUUID())).profile;
    const expiresAt = new Date(Date.now() + 600000).toISOString();
    const evidence = value => ({ value, status: 'supported', source: 'verified_fixture', sourceRef: 'own-http-service-entry',
        observedAt: new Date().toISOString(), expiresAt, scope: modelScope(profile, 'own-service-model', null), version: 'own-v1', confidence: 'contract_checked' });
    const entry = entryFromMetadata(profile, { id: 'own-service-model' }, new Date().toISOString(), expiresAt);
    Object.assign(entry, { contextWindow: evidence(1048576), maxOutputTokens: evidence(4096), inputModalities: evidence(['text', 'image']), outputModalities: evidence(['text']),
        tools: evidence(true), parameters: { maxOutputTokens: evidence({ type: 'integer', min: 1, max: 4096, wirePath: 'max_tokens' }) },
        pricing: evidence({ priceVersion: 'own-price', currency: 'USD', unitTokens: 1000000, inputUncached: 1000, inputCacheRead: 1000,
            inputCacheWrite: null, output: 1000, reasoningBilledSeparately: false, media: 'included_in_tokens', serverTools: 'disabled',
            sourceRef: 'verified_fixture', validFrom: new Date().toISOString(), expiresAt, coversAllParameters: true }) });
    await services.provider.models.port.publish({ schemaVersion: 1, catalogVersion: 'own-catalog', profileId: profile.profileId,
        profileRevision: profile.revision, observedAt: new Date().toISOString(), expiresAt, entries: [entry] }, null);
    const command = mode === 'temporary'
        ? (await services.dispatch('conversations.prepareTemporaryCreate', {}, client)).data.clientCommandId : randomUUID();
    const required = approvalFirst ? 'desktop_observe' : declined ? 'desktop_status' : 'desktop_act_batch';
    const created = await services.dispatch('conversations.create', { clientCommandId: command, retention: { mode },
        options: { profileId: profile.profileId, modelId: 'own-service-model', tools: tools.map(name =>
            name === observe ? 'aero-desk.desktop_observe' : name),
            ...(approval ? { approvalRequiredTools: ['aero-desk.' + required] } : {}) } }, client);
    assert.equal(created.ok, true, JSON.stringify(created.error));
    const control = { conversationId: created.data.conversationId, controlLeaseId: created.data.controlLeaseId, controlEpoch: created.data.controlEpoch };
    const started = await services.dispatch('runs.startInteractive', { ...control, clientCommandId: randomUUID(),
        ...(approval ? { options: { approvalRequiredTools: [] } } : {}),
        input: { text: 'Read a synthetic image and confirm an action on the fixture.' } }, client);
    assert.equal(started.ok, true, JSON.stringify(started.error));
    let ended;
    let approved = false;
    for (let tick = 0; tick < 1800; tick++) {
        const result = await services.dispatch('runs.get', { conversationId: control.conversationId, runId: started.data.runId }, client);
        assert.equal(result.ok, true, JSON.stringify(result.error));
        ended = result.data;
        if (approval && !approved && ended.state === 'waiting') {
            if (declined) assert.equal(requests.length, approvalFirst ? 1 : 3);
            assert.deepEqual(calls.map(item => item.name), approvalFirst ? [] : ['desktop_observe']);
            const listed = await services.dispatch('interactions.list', { conversationId: control.conversationId,
                runId: started.data.runId }, client);
            assert.equal(listed.ok, true, JSON.stringify(listed.error));
            const item = listed.data.items.find(candidate => candidate.state === 'pending');
            assert.ok(item);
            const answer = { ...control, runId: started.data.runId, expectedRunEpoch: ended.runEpoch, clientCommandId: randomUUID(),
                interactionId: item.interactionId, expectedRevision: item.revision, decision: 'approve',
                actionHash: item.actionHash, scopeHash: item.scopeHash, policyRevision: item.policyRevision };
            const receipt = await services.dispatch('interactions.respond', answer, client);
            assert.equal(receipt.ok, true, JSON.stringify(receipt.error));
            const replay = await services.dispatch('interactions.respond', answer, client);
            assert.deepEqual(replay.data, receipt.data);
            approved = true;
        } else if (declined && approved && ended.state === 'waiting') {
            assert.fail('unexpected second approval request after user_declined');
        }
        if (['succeeded', 'failed', 'cancelled', 'paused', 'outcome_unknown'].includes(ended.state)) break;
        await delay(25);
    }
    assert.equal(ended.state, hardStop ? 'outcome_unknown' : 'succeeded', JSON.stringify({ stop: ended.stopReason,
        failure: ended.failure, requests: requests.length, calls: calls.length, result: ended.result }).slice(0, 1600));
    assert.equal(approved, approval, 'conversation approval must pause before the first desktop click: ' + JSON.stringify({
        sentTools: calls.map(call => call.name), lastResult: requests.at(-1)?.messages?.find(message =>
            message.tool_call_id === 'image-2')?.content?.slice(0, 520) }));
    assert.equal(requests.length, hardStop ? 2 : plan.length + 1);
    if (recovery) {
        assert.equal(interrupted.length, 2);
        assert.deepEqual(interrupted, [requests[2], requests[2]]);
        assert.equal(calls.filter(item => item.name === 'desktop_act_batch').length, 1);
        assert.ok(calls.every(item => item.runId === started.data.runId));
        const history = await store.readEvents({ conversationId: control.conversationId,
            afterSeq: '0', limit: 100, maxBytes: 256 * 1024 });
        const waits = history.items.filter(event => event.runId === started.data.runId && event.type === 'run.progress'
            && event.payload.phase === 'retry_backoff').map(event => event.payload);
        assert.deepEqual(waits.map(item => item.retryNumber), [1, 2]);
        assert.equal(new Set(waits.map(item => item.previousAttemptId)).size, 2);
        assert.ok(waits.every(item => item.operation === 'resubmit' && item.previousAcceptanceUnknown === true));
    }
    assert.deepEqual(requests[0].tools.map(tool => tool.function.name).sort(), [...tools].sort());
    if (declined) {
        assert.deepEqual(calls.map(call => call.name), ['desktop_observe', 'desktop_status', 'desktop_control']);
        assert.equal(calls[2].args.action, 'release');
        assert.ok(ended.runEpoch > started.data.runEpoch);
        const reply = index => requests[index].messages.find(message => message.tool_call_id === 'image-' + index)?.content;
        assert.match(reply(1), /user_declined/);
        assert.match(reply(2), /TOOL_NOT_ALLOWED/);
        assert.match(reply(4), /TOOL_NOT_ALLOWED/);
        assert.ok(releases.includes(started.data.runId));
        const closed = await services.dispatch('conversations.close', { ...control, clientCommandId: randomUUID() }, client);
        assert.equal(closed.ok, true, JSON.stringify(closed.error));
        return;
    }
    assert.deepEqual(calls.map(item => item.name), plan.map(([name]) => name.slice('mcp_aero_desk__'.length)));
    if (inspect) {
        assert.equal(calls[2].args.operation_id, clicked.operation_id);
        assert.equal(calls[4].args.action, 'release');
        assert.ok(calls.every(item => item.runId === started.data.runId));
        assert.equal(calls.filter(item => item.name === 'desktop_act_batch').length, 1);
    }
    assert.equal(calls[1].args.caller_label, 'SandboxAgent');
    assert.equal(calls[1].args.post_observe, 'both');
    assert.equal(calls[1].args.operation_id, 'test-op-2');
    assert.ok(releases.includes(started.data.runId));
    for (const [offset, request] of requests.slice(1).entries()) {
        const messages = request.messages;
        const count = offset + 1;
        const pictures = messages.flatMap(message => Array.isArray(message.content)
            ? message.content.filter(block => block.type === 'image_url') : []);
        const frameNumbers = plan.slice(0, count).flatMap(([name], position) =>
            name === observe || name === action ? [position + 1] : []);
        const visibleFrames = frameNumbers.slice(-4);
        assert.equal(pictures.length, visibleFrames.length);
        assert.ok(pictures.every(part => part.image_url.url === 'data:image/png;base64,' + image));
        for (let number = 1; number <= count; number++) {
            const index = messages.findIndex(message => message.tool_call_id === 'image-' + number);
            assert.ok(index > 0);
            assert.equal(messages[index - 1].role, 'assistant');
            assert.equal(messages[index - 1].reasoning_content, 'fixture-protocol-field-' + number);
            assert.equal(messages[index].role, 'tool');
            if (frameNumbers.includes(number)) {
                if (visibleFrames.includes(number)) assert.equal(messages[index + 1].role, 'user');
                else assert.match(messages[index].content, /原图未随本次请求发送/);
            }
            assert.ok(!messages[index].content.includes(image));
            if (number === 2) {
                assert.match(messages[index].content, /unverified/);
                assert.match(messages[index].content, /test-op-2/);
                if (inspect) {
                    assert.match(messages[index].content, /outcome_unknown/);
                    assert.match(messages[index].content, /inspect_target/);
                    assert.match(messages[index].content, /不要重发.*desktop_status.*desktop_observe/);
                }
            }
        }
    }
    if (hardStop) {
        assert.equal(ended.stopReason, 'TOOL_RESULT_UNKNOWN');
        return;
    }
    const closed = await services.dispatch('conversations.close', { ...control, clientCommandId: randomUUID() }, client);
    assert.equal(closed.ok, true, JSON.stringify(closed.error));
}

test('the real temporary runtime preserves chat tool pairs and both synthetic snapshots', context => exercise(context, 'temporary'));
test('structured unknown permits same-run status, observation and release without replay', context =>
    exercise(context, 'archive', { receipt: 'unknown' }));
test('user_declined survives approval of a status check and still allows release and a final reply', context =>
    exercise(context, 'archive', { receipt: 'declined', approval: true }));
test('user_declined after approval blocks ordinary calls and new prompts despite repeated protected paths', context =>
    exercise(context, 'temporary', { receipt: 'declined-after-approval', approval: true }));
for (const receipt of ['error', 'missing', 'no-state', 'disconnect']) {
    test(receipt + ': unusable receipt stops before the next model call', context => exercise(context, 'archive', { receipt }));
}
test('a 42-step temporary conversation rolls over its native image budget without losing any receipt', context => exercise(context, 'temporary', { steps: 42 }));
for (const mode of ['temporary', 'archive']) {
    test(mode + ': a dropped follow-up and a gateway error must not replay the preceding click',
        context => exercise(context, mode, { steps: 3, recovery: true }));
    test(mode + ': required desktop approval survives a per-run override and replying twice executes once',
        context => exercise(context, mode, { approval: true }));
}
