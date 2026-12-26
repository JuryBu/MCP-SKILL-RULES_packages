import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AgentFault, describeMethodSpec } from '../../../src/agent-server/protocol.ts';
import { SharedMcpCatalog, isSharedToolName } from '../../../src/agent-server/tools/catalog.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';
import { requiresToolOutcomeReconciliation } from '../../../src/agent-server/tools/remote-outcome.ts';
import { pngFixture } from './server-aerodesk-1213-fixture.mjs';

const configured = { serviceId: 'aero-desk', revision: 'session-fixture', enabled: true };
const tools = ['desktop_status', 'desktop_windows', 'desktop_observe', 'desktop_zoom', 'desktop_act_batch',
    'desktop_launch_app', 'desktop_control', 'desktop_skill'];
const fullName = name => 'mcp_aero_desk__' + name;
const qualified = name => 'aero-desk.' + name;
const properties = { caller_label: { type: 'string' }, operation_id: { type: 'string' }, action: { type: 'string' },
    copy_to_clipboard: { type: 'boolean' }, snapshot_id: { type: 'string' }, region: { type: 'array', items: { type: 'integer' } },
    steps: { type: 'array' }, post_observe: { type: 'string' }, view: { type: 'string' }, app: { type: 'string' },
    client_id: { type: 'string' }, owner: { type: 'string' } };
const schema = { type: 'object', properties, additionalProperties: false };
const frame = { type: 'image', mimeType: 'image/png', data: pngFixture().toString('base64') };
const click = { operation_id: 'once', steps: [{ action: 'click', target: { ref: '@s1:e1' } }], post_observe: 'both' };
const feedback = (state = {}, content = []) => ({ isError: false,
    structuredContent: { ok: true, code: null, phase: 'completed', effect: 'verified', ...state }, content });

function createFixture(testCase, options = {}) {
    const calls = [];
    const releases = [];
    const stale = [];
    const events = [];
    const port = {
        async listTools() { events.push('schema'); return { tools: [...tools, 'desktop_other'].map(name => ({ name, inputSchema: schema })) }; },
        async invoke(name, args, context) {
            calls.push({ name, args, runId: context.runId, conversationId: context.conversationId });
            return options.invoke ? options.invoke(name, args, context) : feedback();
        },
        async release(context) { releases.push([context.conversationId, context.runId, context.runEpoch]); },
        async forget(owner) { stale.push(owner); },
        async close() { events.push('close'); },
    };
    const catalog = new SharedMcpCatalog([configured], async () => assert.fail('no HTTP bridge'), undefined, options.absent ? null : port);
    const router = new ToolRouter({ shared: catalog });
    const principalId = 'desktop-fixture';
    const context = { conversationId: randomUUID(), runId: randomUUID(), runEpoch: 1, principalId, roots: [],
        modelToolNames: tools.map(fullName), signal: new AbortController().signal,
        retention: { mode: options.retention ?? 'temporary' } };
    testCase.after(() => catalog.close());
    const load = async (current = context, names = tools.map(qualified)) => {
        const response = await router.execute('tool_load', { names }, current);
        assert.equal(response.ok, true, JSON.stringify(response.error));
        return response.data;
    };
    const call = (name, args = {}, current = context, bound = current) =>
        router.execute(fullName(name), args, { ...current, toolSchemaHash: router.modelSchemaHashesFor(bound)[fullName(name)] });
    return { port, catalog, router, calls, releases, events, context, stale, load, call };
}

test('the desktop adapter is local and absent installations never dial the broker', async testCase => {
    const { catalog, events, load } = createFixture(testCase, { absent: true });
    assert.equal(catalog.list().entries.length, 8);
    assert.ok(catalog.list().entries.every(entry => entry.availability === 'unavailable'));
    assert.equal((await load()).unavailable.length, 8);
    await assert.rejects(catalog.describe(qualified('desktop_zoom')), { code: 'TOOL_SERVICE_UNAVAILABLE' });
    assert.throws(() => new SharedMcpCatalog([{ ...configured, endpoint: 'http://127.0.0.1:14588/other/mcp' }]), { code: 'INVALID_PARAMS' });
    assert.deepEqual(events, []);
});

test('only explicitly selected root tools load; unknown tools, children, borrowed hashes and ownership fields stay out', async testCase => {
    const { catalog, events, calls, context, call, load, router } = createFixture(testCase);
    assert.deepEqual(events, []);
    assert.equal((await load({ ...context, modelToolNames: null })).loaded.length, 0);
    assert.equal((await load({ ...context, rootRunId: 'parent' })).loaded.length, 0);
    assert.deepEqual(events, []);
    const selected = { ...context, modelToolNames: [qualified('desktop_zoom')] };
    assert.deepEqual((await load(selected)).loaded.map(item => item.name), [fullName('desktop_zoom')]);
    assert.equal((await load()).loaded.length, 8);
    assert.deepEqual(events, ['schema']);
    for (const name of tools) {
        assert.ok(isSharedToolName(qualified(name)) && isSharedToolName(fullName(name)));
        const { function: definition } = await catalog.describe(qualified(name));
        assert.equal(definition.name, fullName(name));
        for (const field of ['client_id', 'owner', 'caller_label']) assert.ok(!(field in definition.parameters.properties));
    }
    await assert.rejects(catalog.describe('aero-desk.desktop_other'), { code: 'TOOL_NOT_ALLOWED' });
    for (const overrides of [{ runEpoch: 2 }, { principalId: 'other' }, { conversationId: randomUUID() }, { policyRevision: 2 },
        { runId: randomUUID() }, { rootRunId: 'parent' }, { modelToolNames: null }, { modelToolNames: [] },
        { approvalRequiredTools: [qualified('desktop_act_batch')] }]) {
        assert.equal((await call('desktop_act_batch', click, { ...context, ...overrides }, context)).ok, false);
    }
    for (const field of ['client_id', 'owner', 'caller_label']) {
        assert.equal((await call('desktop_act_batch', { ...click, [field]: 'other' })).ok, false);
    }
    assert.equal(calls.length, 0);
    assert.equal(router.isIndependentRead(fullName('desktop_zoom'), { copy_to_clipboard: true }, context), false);
    assert.ok(catalog.childToolFacts().every(fact => !fact.argumentPolicy));
});

test('clipboard writes survive native argument filtering; no persistent skill edits in a temporary conversation', async testCase => {
    const { context, calls, catalog, call, load, router, releases, stale } = createFixture(testCase);
    await load();
    for (const name of ['desktop_observe', 'desktop_zoom']) {
        const args = name === 'desktop_zoom' ? { snapshot_id: 'screen1', region: [1, 2, 10, 12] } : { view: 'both' };
        assert.equal((await call(name, { ...args, copy_to_clipboard: true })).ok, true);
        assert.equal(calls.at(-1).args.copy_to_clipboard, true);
    }
    assert.equal(calls[0].args.caller_label, 'SandboxAgent');
    assert.ok(!('caller_label' in calls[1].args));
    for (const action of ['save', 'rollback', 'mark']) assert.equal((await call('desktop_skill', { action })).ok, false);
    assert.equal((await call('desktop_skill', { action: 'list' })).ok, true);
    assert.equal(calls.length, 3);
    assert.equal((await call('desktop_control', { action: 'release' })).ok, true);
    assert.notEqual(await router.release(context), 'unconfirmed');
    assert.deepEqual(releases, [[context.conversationId, context.runId, 1]]);
    const owner = { conversationId: context.conversationId, principalId: context.principalId };
    await catalog.prepareTemporaryConversationClose(owner);
    await catalog.forgetTemporaryConversation(owner);
    assert.deepEqual(stale, [owner]);
});

test('submitted plus unverified is a receipt with a picture, not a second click or a success assertion', async testCase => {
    const result = feedback({ ok: false, phase: 'submitted', effect: 'unverified', operation_id: click.operation_id }, [frame]);
    const { calls, context, load, call } = createFixture(testCase, { invoke: () => result });
    await load();
    const reply = await call('desktop_act_batch', click);
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.data, result);
    assert.equal((await call('desktop_act_batch', click)).error.code, 'TOOL_DUPLICATE_OPERATION');
    assert.equal(calls.length, 1);
    assert.equal((await call('desktop_status', { operation_id: 'once' })).ok, true);
    const other = { ...context, conversationId: randomUUID(), runId: randomUUID() };
    await load(other);
    assert.equal((await call('desktop_act_batch', click, other)).ok, true);
    assert.equal(calls.length, 3);
    assert.notEqual(calls[0].conversationId, calls[2].conversationId);
});

test('ordinary refusals keep their next step and evidence, user takeover also stops queued actions in the same run', async testCase => {
    const { load, call, calls } = createFixture(testCase, { invoke: (name, args) => feedback({
        ok: false, code: args.operation_id, phase: 'rejected', next: 'inspect', effect: 'none' }, [frame]) });
    await load();
    for (const code of ['busy', 'scope_denied', 'invalid_params', 'hard_forbidden', 'confirmation_required', 'stale_ref',
        'daemon_offline', 'ambiguous_target', 'value_mismatch', 'user_control']) {
        const reply = await call('desktop_act_batch', { ...click, operation_id: code });
        assert.equal(reply.ok, true);
        assert.equal(reply.data.structuredContent.code, code);
        assert.equal(reply.data.structuredContent.next, 'inspect');
        assert.deepEqual(reply.data.content, [frame]);
    }
    const count = calls.length;
    assert.equal((await call('desktop_control', { action: 'resume' })).ok, false);
    assert.equal((await call('desktop_act_batch', click)).ok, false);
    assert.equal(calls.length, count);
    assert.equal((await call('desktop_control', { action: 'release' })).ok, true);
});

test('user_declined ends desktop work for this run without blocking status, release or another run', async testCase => {
    const denied = feedback({ ok: false, code: 'user_declined', phase: 'rejected', effect: 'none' });
    const { load, call, calls, context } = createFixture(testCase, { invoke: name =>
        name === 'desktop_observe' ? denied : feedback() });
    await load();
    const receipt = await call('desktop_observe', { view: 'both' });
    assert.equal(receipt.ok, true);
    assert.deepEqual(receipt.data.structuredContent, denied.structuredContent);
    assert.match(receipt.data.content.at(-1).text, /本轮.*桌面.*后台.*汇报/);
    await load();
    const forced = { ...context, approvalRequiredTools: [qualified('desktop_act_batch')] };
    const blocked = await call('desktop_act_batch', click, forced);
    assert.equal(blocked.error.code, 'TOOL_NOT_ALLOWED');
    assert.equal(blocked.error.mayHaveStarted, false);
    assert.equal(blocked.approval, undefined);
    for (const [tool, args] of [['desktop_act_batch', click], ['desktop_windows', {}],
        ['desktop_observe', { view: 'both' }], ['desktop_control', { action: 'resume' }]]) {
        const result = await call(tool, args);
        assert.equal(result.ok, false, tool);
        assert.equal(result.error.code, 'TOOL_NOT_ALLOWED');
        assert.match(result.error.message, /本轮.*桌面.*后台.*汇报/);
    }
    assert.equal((await call('desktop_status')).ok, true);
    assert.equal((await call('desktop_control', { action: 'release' })).ok, true);
    assert.deepEqual(calls.map(call => call.name), ['desktop_observe', 'desktop_status', 'desktop_control']);
    const next = { ...context, runId: randomUUID() };
    await load(next);
    assert.equal((await call('desktop_act_batch', click, next)).ok, true);
    assert.equal(calls.at(-1).runId, next.runId);
});

test('local tool discovery describes the installed set without assuming an MCP count', () => {
    assert.match(describeMethodSpec('server.tools.list').description, /本机已接入工具/);
});

test('a restored desktop refusal is checked before approval and cannot spend an approval ticket', async testCase => {
    const { calls, load, catalog, context, call, router } = createFixture(testCase);
    const resumed = { ...context, runEpoch: 2, desktopDeclined: true, approvalRequiredTools: [qualified('desktop_act_batch')] };
    await load(resumed);
    const name = fullName('desktop_act_batch');
    const result = await call('desktop_act_batch', click, resumed);
    assert.equal(result.error.code, 'TOOL_NOT_ALLOWED');
    assert.equal(result.approval, undefined);
    let consumed = false;
    await assert.rejects(catalog.execute(name, click, { ...resumed, approvalId: 'old',
        pendingExecution: { pendingToolId: 'old', claimToken: 'old' }, toolSchemaHash: router.modelSchemaHashesFor(resumed)[name] },
    async () => { consumed = true; }), { code: 'TOOL_NOT_ALLOWED' });
    assert.equal(consumed, false);
    assert.equal(calls.length, 0);
    assert.equal((await call('desktop_status', {}, resumed)).ok, true);
    assert.equal((await call('desktop_control', { action: 'release' }, resumed)).ok, true);
});

test('structured unknown keeps the original operation and image available for inspection, never for replay', async testCase => {
    for (const marker of [{ phase: 'unknown', code: null }, { phase: 'submitted', code: 'outcome_unknown' }]) {
        const state = { ok: false, effect: 'unverified', next: 'inspect_target', operation_id: 'once', ...marker };
        const original = feedback(state, [{ type: 'text', text: 'native evidence' }, frame]);
        const { load, call, calls } = createFixture(testCase, { invoke: name =>
            name === 'desktop_act_batch' ? original : feedback() });
        await load();
        const reply = await call('desktop_act_batch', click);
        assert.equal(reply.ok, true);
        assert.deepEqual(reply.data.structuredContent, original.structuredContent);
        assert.equal(reply.data.structuredContent.ok, false);
        assert.equal(original.content.length, 2);
        assert.deepEqual(reply.data.content.slice(0, 2), original.content);
        assert.match(reply.data.content.at(-1).text, /不要重发.*desktop_status.*desktop_observe/);
        assert.equal((await call('desktop_act_batch', click)).error.code, 'TOOL_DUPLICATE_OPERATION');
        assert.equal((await call('desktop_status', { operation_id: 'once' })).ok, true);
        assert.equal((await call('desktop_observe', { view: 'both' })).ok, true);
        assert.equal((await call('desktop_control', { action: 'release' })).ok, true);
        assert.equal((await call('desktop_act_batch', { ...click, operation_id: 'after' })).error.code, 'TOOL_NOT_ALLOWED');
        assert.deepEqual(calls.map(item => item.name), ['desktop_act_batch', 'desktop_status', 'desktop_observe', 'desktop_control']);
    }
});

test('only a usable business receipt permits inspection after an uncertain action', async testCase => {
    for (const invoke of [() => ({ isError: true, content: [] }), () => null, () => ({ isError: false, content: [frame] }),
        () => ({ structuredContent: [] }), () => { throw new Error('broken pipe'); },
        () => { throw new AgentFault('TOOL_RESULT_UNKNOWN', 'unknown', { reason: 'timeout' }, true); }]) {
        const { load, call, calls } = createFixture(testCase, { invoke });
        await load();
        const { error } = await call('desktop_act_batch', click);
        assert.equal(error.code, 'TOOL_RESULT_UNKNOWN');
        assert.equal(error.details.operation_id, 'once');
        assert.equal(requiresToolOutcomeReconciliation(error), true);
        assert.equal(error.retryable, false);
        assert.equal((await call('desktop_act_batch', click)).ok, false);
        assert.equal((await call('desktop_observe', { view: 'both' })).error.code, 'TOOL_NOT_ALLOWED');
        assert.equal(calls.length, 1);
    }
});

test('cancellation before dispatch stays distinguishable from a lost reply', async testCase => {
    const { load, call, calls } = createFixture(testCase, { invoke: () => { throw new AgentFault('TOOL_CANCELLED', 'not sent'); } });
    await load();
    const { error } = await call('desktop_act_batch', click);
    assert.equal(error.code, 'TOOL_CANCELLED');
    assert.equal(requiresToolOutcomeReconciliation(error), false);
    assert.equal(calls.length, 1);
});

test('explicit release closes this run for new interactions, not for original status queries', async testCase => {
    const { load, call, calls } = createFixture(testCase);
    await load();
    assert.equal((await call('desktop_control', { action: 'release' })).ok, true);
    assert.equal((await call('desktop_observe', { view: 'both' })).ok, false);
    assert.equal((await call('desktop_control', { action: 'resume' })).ok, false);
    assert.equal((await call('desktop_status', { operation_id: 'once' })).ok, true);
    assert.deepEqual(calls.map(item => item.name), ['desktop_control', 'desktop_status']);
});

test('a call racing with handover cannot queue behind it and reacquire control', async testCase => {
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const { load, call, calls } = createFixture(testCase, { invoke() { entered.resolve(); return pending.promise; } });
    await load();
    const releasing = call('desktop_control', { action: 'release' });
    await entered.promise;
    const queued = await call('desktop_act_batch', click);
    assert.equal(queued.error.code, 'TOOL_SERVICE_BUSY');
    pending.resolve(feedback());
    assert.equal((await releasing).ok, true);
    assert.equal((await call('desktop_act_batch', click)).ok, false);
    assert.equal(calls.length, 1);
});

test('MCP errors override a structured unknown receipt and keep its original evidence', async testCase => {
    const receipt = { ...feedback({ ok: false, phase: 'unknown', operation_id: 'once' }, [frame]), isError: true };
    const { load, call, calls } = createFixture(testCase, { invoke: () => receipt });
    await load();
    const reply = await call('desktop_act_batch', click);
    assert.equal(reply.ok, false);
    assert.equal(requiresToolOutcomeReconciliation(reply.error), true);
    assert.deepEqual(reply.data, receipt);
    assert.equal(calls.length, 1);
});
