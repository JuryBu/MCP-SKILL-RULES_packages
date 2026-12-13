import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { selectChildTools } from '../../../src/agent-server/delegation/tool-policy.ts';
import { createProviderExecutor } from '../../../src/agent-server/execution.ts';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.ts';
import { SharedMcpCatalog } from '../../../src/agent-server/tools/catalog.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';

const toolId = 'sandbox.sandbox_status';
const modelName = 'mcp_sandbox__sandbox_status';
const shortName = 'sandbox_status';
const nativeSchema = { type: 'object', additionalProperties: false, properties: {
    action: { type: 'string', enum: ['overview', 'envs', 'gpu', 'gc'] },
    gcScope: { type: 'string', enum: ['council'] },
    gcMode: { type: 'string', enum: ['dryRun', 'apply', 'restore', 'purge'] },
    quarantineId: { type: 'string' },
} };

function fixture(testContext, { sandboxEnabled = true, statusSchema = nativeSchema } = {}) {
    const calls = [];
    const connections = [];
    const shared = new SharedMcpCatalog([
        { serviceId: 'sandbox', endpoint: 'http://127.0.0.1:14588/fixture-sandbox/mcp', enabled: sandboxEnabled, revision: 'status-fixture' },
        { serviceId: 'web-fetcher', endpoint: 'http://127.0.0.1:14588/fixture-web/mcp', enabled: true, revision: 'web-fixture' },
    ], async ({ serviceId }) => {
        connections.push(serviceId);
        assert.equal(serviceId, 'sandbox', 'temporary access must not open the web broker');
        return { async listTools() { return { tools: [
            { name: shortName, inputSchema: statusSchema },
            { name: 'sandbox_launch', inputSchema: nativeSchema },
        ] }; }, async invoke(name, args) { calls.push({ name, args }); return { structuredContent: { ok: true } }; },
        async close() {} };
    });
    testContext.after(() => shared.close());
    const router = new ToolRouter({ shared });
    const context = { principalId: 'fixture', conversationId: 'fixture-conversation', runId: 'fixture-run',
        rootRunId: 'fixture-run', roots: [], retention: { mode: 'temporary' }, signal: new AbortController().signal };
    return { router, shared, context, calls, connections };
}

async function successful(router, name, args, context) {
    const result = await router.execute(name, args, context);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
}

test('temporary task can discover, describe and load the status name given in the model instructions', async testContext => {
    const { router, context, calls, connections } = fixture(testContext);
    const page = await successful(router, 'tool_catalog', { query: shortName }, context);
    const match = page.entries.find(entry => entry.toolId === toolId);
    assert.equal(match.name, modelName);
    assert.equal(match.availability, 'schema_pending');
    assert.deepEqual(match.publication, { allowed: true, reason: null });
    assert.ok((await successful(router, 'tool_catalog', { query: 'environment' }, context)).entries.some(entry => entry.toolId === toolId));
    assert.deepEqual(connections, []);
    assert.ok(!router.modelFunctionSchemasFor(context).some(definition => definition.name === modelName));

    const loaded = await successful(router, 'tool_load', { names: [shortName, toolId, modelName] }, context);
    assert.equal(loaded.effectiveFrom, 'next_model_request');
    assert.deepEqual(loaded.unavailable, []);
    assert.deepEqual(loaded.loaded.map(entry => entry.name), [modelName]);
    const { schemaHash } = loaded.loaded[0];
    for (const name of [shortName, toolId, modelName]) {
        const described = await successful(router, 'tool_describe', { name }, context);
        assert.equal(described.function.name, modelName);
        assert.equal(described.schemaHash, schemaHash);
    }
    const definition = router.modelFunctionSchemasFor(context).find(entry => entry.name === modelName);
    assert.deepEqual(Object.keys(definition.parameters.properties), ['action']);
    assert.deepEqual(definition.parameters.properties.action.enum, ['overview', 'envs']);
    assert.equal(router.modelSchemaHashesFor(context)[modelName], schemaHash);

    await successful(router, modelName, {}, { ...context, toolSchemaHash: schemaHash });
    await successful(router, modelName, { action: 'envs' }, { ...context, toolSchemaHash: schemaHash });
    assert.deepEqual(calls, [{ name: shortName, args: { action: 'overview' } }, { name: shortName, args: { action: 'envs' } }]);
    assert.equal(router.isIndependentRead(modelName, { action: 'envs' }, context), true);
    const raw = await router.execute(shortName, {}, { ...context, toolSchemaHash: schemaHash });
    assert.equal(raw.error.code, 'TOOL_NOT_ALLOWED');
    const stale = await router.execute(modelName, {}, { ...context, toolSchemaHash: 'wrong' });
    assert.equal(stale.error.code, 'TOOL_SCHEMA_STALE');
    for (const args of [{ action: 'gpu' }, { action: 'gc' }, { gcMode: 'purge' }, { gcScope: 'council' }, { quarantineId: 'fixture' }]) {
        assert.equal(router.isIndependentRead(modelName, args, context), false);
        const denied = await router.execute(modelName, args, { ...context, toolSchemaHash: schemaHash });
        assert.equal(denied.ok, false, JSON.stringify(denied));
    }
    assert.equal(calls.length, 2);
});

test('aliases stay inside the configured service, explicit task choices and temporary routes', async testContext => {
    const { router, context, connections, calls } = fixture(testContext);
    const restricted = { ...context, modelToolNames: ['tool_catalog', 'tool_load'] };
    const listed = await successful(router, 'tool_catalog', { query: shortName }, restricted);
    assert.equal(listed.entries.find(entry => entry.toolId === toolId).publication.allowed, false);
    const web = await successful(router, 'tool_load', { names: ['web-fetcher.web_fetch_page'] }, context);
    assert.match(web.unavailable[0].reason, /临时会话/u);
    assert.deepEqual(web.loaded, []);
    for (const name of [shortName, toolId, modelName]) {
        const denied = await successful(router, 'tool_load', { names: [name] }, restricted);
        assert.deepEqual(denied.loaded, []);
        assert.equal(denied.effectiveFrom, null);
        assert.equal(denied.unavailable[0].toolId, toolId);
    }
    assert.equal((await router.execute('tool_load', { names: ['sandbox.sandbox_launch'] }, context)).error.code, 'TOOL_NOT_ALLOWED');
    assert.equal((await router.execute('tool_load', { names: ['sandbox_launch'] }, context)).error.code, 'TOOL_NOT_ALLOWED');
    assert.deepEqual(connections, []);
    assert.deepEqual(calls, []);
    const disabled = fixture(testContext, { sandboxEnabled: false });
    assert.equal((await disabled.router.execute('tool_load', { names: [shortName] }, disabled.context)).error.code, 'TOOL_NOT_ALLOWED');
    assert.deepEqual(disabled.connections, []);
});

test('an incompatible native status schema does not publish a model tool', async testContext => {
    const drifted = structuredClone(nativeSchema);
    drifted.properties.action.enum = ['gc'];
    const { router, context, calls } = fixture(testContext, { statusSchema: drifted });
    const load = await router.execute('tool_load', { names: [shortName] }, context);
    assert.equal(load.error.code, 'TOOL_CAPABILITY_UNVERIFIED');
    assert.ok(!router.modelFunctionSchemasFor(context).some(definition => definition.name === modelName));
    const page = await successful(router, 'tool_catalog', { query: shortName }, context);
    const match = page.entries.find(entry => entry.toolId === toolId);
    assert.equal(match.availability, 'unavailable');
    assert.equal(match.schemaStatus, 'unsupported');
    assert.deepEqual(calls, []);
});

test('child selection still needs verified facts and a scope after recovery must load independently', async testContext => {
    const { shared, router, context } = fixture(testContext);
    const childContext = { ...context, conversationId: 'fixture-child', runId: 'fixture-child', modelToolNames: ['tool_catalog', 'tool_load'] };
    const explicitChild = { parentTools: [toolId, 'sandbox.sandbox_launch'], childRetentionMode: 'temporary' };
    assert.deepEqual(selectChildTools(explicitChild, shared.childToolFacts()).tools, []);
    await successful(router, 'tool_load', { names: [toolId] }, context);
    const facts = shared.childToolFacts();
    assert.deepEqual(selectChildTools(explicitChild, facts).tools, [modelName]);
    assert.ok(!selectChildTools({ childRetentionMode: 'temporary' }, facts).tools.includes(modelName));
    assert.ok(!router.modelFunctionSchemasFor(childContext).some(definition => definition.name === modelName));
    const childDenied = await successful(router, 'tool_load', { names: [shortName] }, childContext);
    assert.deepEqual(childDenied.loaded, []);
    const approvedChild = { ...childContext, modelToolNames: ['tool_catalog', 'tool_load', modelName] };
    assert.deepEqual((await successful(router, 'tool_load', { names: [shortName] }, approvedChild)).loaded.map(item => item.name), [modelName]);

    const nextStep = { ...context, roundId: 'fixture-next-round', stepId: 'fixture-next-step' };
    assert.ok(router.modelFunctionSchemasFor(nextStep).some(definition => definition.name === modelName));
    const recovered = { ...context, runId: 'fixture-recovered', rootRunId: 'fixture-recovered', runEpoch: 2 };
    const page = await successful(router, 'tool_catalog', { query: shortName }, recovered);
    assert.equal(page.entries.find(entry => entry.toolId === toolId).publication.allowed, true);
    assert.ok(!router.modelFunctionSchemasFor(recovered).some(definition => definition.name === modelName));
    assert.deepEqual((await successful(router, 'tool_load', { names: [shortName] }, recovered)).loaded.map(item => item.name), [modelName]);
});

test('compatible-chat executor publishes the loaded status name only on the next request', async testContext => {
    const { router, context, calls } = fixture(testContext);
    const adapter = new CompatibleChatAdapter();
    const selectedTools = ['tool_catalog', 'tool_load', modelName];
    const scripted = [
        { name: 'tool_catalog', args: { query: shortName } },
        { name: 'tool_load', args: { names: [shortName] } },
        { name: modelName, args: { action: 'envs' } },
    ];
    const published = [];
    const toolResults = [];
    const executor = createProviderExecutor({ tools: router,
        async plan() {
            return { profile: { profileId: 'local-fixture', revision: 1 }, adapter, modelId: 'local-fixture', rootBudgetId: context.rootRunId,
                deadlineAt: new Date(Date.now() + 10000).toISOString(), maxModelCalls: 4, toolNames: selectedTools };
        },
        async toolContext() { return { ...context, policyRevision: 1 }; },
        async prepareView() {
            return { view: { protocol: adapter.protocol, messages: [{ role: 'user', content: 'Read the local environment.' }] },
                history: { historyEpoch: 1, appendSeq: published.length, viewRevision: 1 }, attachmentManifestHash: 'fixture' };
        },
        async prepareRequest(_context, _plan, { view }) {
            published.push(view.tools.map(tool => tool.name));
            return { adapter, snapshot: {}, upperBound: {} };
        },
        dispatcher: { async execute() {
            const call = scripted[published.length - 1];
            const id = randomUUID();
            const message = call ? { role: 'assistant', content: null, tool_calls: [
                { id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } },
            ] } : { role: 'assistant', content: 'Environment read.' };
            const json = { id, model: 'local-fixture', choices: [{ index: 0, message, finish_reason: call ? 'tool_calls' : 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5 } };
            return normalizeChatResponse(id, { httpStatus: 200, headers: {}, body: JSON.stringify(json), json });
        } },
        async publish() { return []; },
        async release() { return router.release(context); },
    });
    const result = await executor.execute({ snapshot: { ...context, runEpoch: 1 }, signal: context.signal, conversationOptions: {},
        async checkpoint() {}, async takeSteering() {}, async recordStep(step) {
            if (step.kind === 'tool') toolResults.push(step.result);
            return { contentId: randomUUID() };
        } });
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    assert.deepEqual(published, [selectedTools.slice(0, 2), selectedTools.slice(0, 2), selectedTools, selectedTools]);
    assert.deepEqual(toolResults.map(result => [result.name, result.isError]), scripted.map(call => [call.name, false]));
    assert.deepEqual(calls, [{ name: shortName, args: { action: 'envs' } }]);
});
