import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { selectChildTools } from '../../../src/agent-server/delegation/tool-policy.ts';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { classifyMcpToolFailure, SharedMcpCatalog } from '../../../src/agent-server/tools/catalog.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';

const sandbox = { serviceId: 'sandbox', revision: 'fixture', enabled: true, endpoint: 'http://127.0.0.1:14588/fixture/mcp' };
const desktop = { serviceId: 'aero-desk', revision: 'fixture', enabled: true };
const search = 'sandbox.smart_search';
const status = 'sandbox.sandbox_status';
const statusModel = 'mcp_sandbox__sandbox_status';
const desktopId = 'aero-desk.desktop_act_batch';
const desktopModel = 'mcp_aero_desk__desktop_act_batch';
const schemas = {
    sandbox_status: { type: 'object', properties: { action: { type: 'string', enum: ['overview', 'envs'] } } },
    smart_search: { type: 'object', properties: { mode: { type: 'string' }, query: { type: 'string' } } },
    desktop_act_batch: { type: 'object', required: ['operation_id', 'steps'], properties: {
        operation_id: { type: 'string' }, steps: { type: 'array' }, caller_label: { type: 'string' },
        client_id: { type: 'string' }, approvalId: { type: 'string' },
    } },
};

function trustedContext(overrides = {}) {
    const runId = randomUUID();
    return { principalId: 'fixture-principal', conversationId: randomUUID(), runId, rootRunId: runId, runEpoch: 1,
        policyRevision: 1, roots: [], retention: { mode: 'temporary' }, signal: new AbortController().signal,
        roundId: randomUUID(), stepId: randomUUID(), actionId: randomUUID(), attemptId: randomUUID(), callId: 'original-call',
        deadlineAt: new Date(Date.now() + 60_000).toISOString(), ...overrides };
}

function sandboxFixture(testCase, listTools) {
    const calls = [];
    const catalog = new SharedMcpCatalog([sandbox], async () => ({
        async listTools(cursor, signal) { calls.push('listTools'); return listTools(cursor, signal); },
        async invoke() { assert.fail('must not dispatch during schema checks'); },
        async close() {},
    }));
    testCase.after(() => catalog.close());
    return { catalog, router: new ToolRouter({ shared: catalog }), calls };
}

function definition(name) {
    return { name, inputSchema: schemas[name] };
}

function load(router, names, context) {
    return router.execute('tool_load', { names }, context);
}

const processTool = { serviceId: 'sandbox', toolName: 'sandbox_exec', toolId: 'sandbox.sandbox_exec', effects: ['process'] };
const admission = { type: 'admission_timeout', commandStarted: false, mayHaveStarted: false,
    retryAfterMs: 1800, admissionDecision: { blockedBy: ['reservation_capacity'] } };

function processFailure(error, envelope = {}) {
    return classifyMcpToolFailure({ isError: true, structuredContent: { error }, ...envelope }, processTool);
}

test('⑦ structured Sandbox admission timeout proves no command start and keeps the retry hint', () => {
    const flat = classifyMcpToolFailure({ isError: true,
        structuredContent: { errorType: 'admission_timeout', commandStarted: false, mayHaveStarted: false } }, processTool);
    assert.equal(flat.mayHaveStarted, false);
    const failure = processFailure(admission, { content: [{ type: 'text', text: 'admission timeout: command was never started' }] });
    assert.equal(failure.mayHaveStarted, false);
    assert.equal(failure.details.remoteErrorCode, 'admission_timeout');
    assert.equal(failure.details.structuredContent.error.retryAfterMs, 1800);
    assert.equal(failure.retryable, true);
    assert.equal(processFailure({ ...admission, retryAfterMs: 0 }).retryable, false);
});

test('⑦ contradictory started/unknown evidence and an unproven timeout remain unresolved', () => {
    for (const failure of [
        processFailure(admission, { commandStarted: true }),
        processFailure({ ...admission, details: { executionState: 'unknown' } }),
        processFailure({ ...admission, details: { code: 'execution_timeout' } }),
        processFailure({ type: 'admission_timeout', retryAfterMs: 1800 }),
        processFailure({ code: 'TIMEOUT', message: 'no reply' }),
    ]) {
        assert.equal(failure.mayHaveStarted, true);
        assert.equal(failure.retryable, false);
    }
});

test('⑧ a failed definition lookup before a good shared definition leaves both per-item outcomes', async testCase => {
    let nextTool = 'smart_search';
    const { router } = sandboxFixture(testCase, () => {
        if (nextTool === 'smart_search') {
            nextTool = 'sandbox_status';
            throw new AgentFault('TOOL_SERVICE_UNAVAILABLE', 'fixture definition lookup refused');
        }
        return { tools: [definition(nextTool)] };
    });
    const context = trustedContext({ retention: { mode: 'archive' } });
    const response = await load(router, [search, status, 'read_file'], context);
    assert.equal(response.ok, true, JSON.stringify(response.error));
    assert.deepEqual(response.data.loaded.map(entry => entry.name), [statusModel, 'read_file']);
    assert.deepEqual(response.data.unavailable.map(entry => entry.toolId), [search]);
    assert.ok(response.data.unavailable[0].reason);
    assert.equal(response.data.effectiveFrom, 'next_model_request');
    assert.ok(router.modelSchemaHashesFor(context)[statusModel]);
});

test('⑧ an unknown name is only unavailable for that item; cancellation publishes no shared definition', async testCase => {
    const controller = new AbortController();
    let abortOnList = false;
    const { router } = sandboxFixture(testCase, () => {
        if (abortOnList) controller.abort();
        return { tools: [definition('sandbox_status')] };
    });
    const base = trustedContext({ signal: controller.signal });
    const mixed = await load(router, ['sandbox.not_configured', 'read_file'], base);
    const other = { ...base, runEpoch: 2 };
    abortOnList = true;
    const cancelled = await load(router, [status, 'read_file'], other);
    assert.equal(cancelled.error.code, 'TOOL_CANCELLED');
    assert.equal(mixed.ok, true, JSON.stringify(mixed.error));
    assert.deepEqual(mixed.data.loaded.map(entry => entry.name), ['read_file']);
    assert.equal(mixed.data.unavailable[0].toolId, 'sandbox.not_configured');
    assert.doesNotMatch(JSON.stringify(mixed.data), /broker endpoint/i);
});

test('⑧ policy invalidation during definition read aborts without publishing', async testCase => {
    let invalid = false;
    const { catalog, router } = sandboxFixture(testCase, () => {
        invalid = true;
        return { tools: [definition('sandbox_status')] };
    });
    const context = trustedContext({ assertCurrent() { if (invalid) throw new AgentFault('POLICY_CHANGED', 'fixture policy changed'); } });
    const response = await load(router, [status], context);
    assert.equal(response.error.code, 'POLICY_CHANGED');
    assert.deepEqual(catalog.modelFunctionSchemas(context), []);
});

function desktopFixture(testCase, options = {}) {
    const calls = [];
    const port = {
        async listTools() { return { tools: [definition('desktop_act_batch')] }; },
        async invoke(name, args) {
            calls.push({ name, args });
            if (options.dropResult) throw new Error('fixture disconnected after accepting operation');
            return { structuredContent: { ok: true, phase: 'completed' } };
        },
        async release() {},
        async forget() {},
        async close() {},
    };
    const shared = new SharedMcpCatalog([desktop], async () => assert.fail('must not dial broker'), undefined, port);
    const router = new ToolRouter({ shared });
    const context = trustedContext({ modelToolNames: [desktopModel], approvalRequiredTools: [desktopId] });
    testCase.after(() => shared.close());
    return { calls, shared, router, context };
}

const desktopArgs = { operation_id: 'fixture-original', steps: [{ action: 'inspect_fixture' }] };

function respond(router, context, waiting, decision) {
    return router.approvals.respond({ approvalId: waiting.approval.approvalId, principalId: context.principalId,
        conversationId: context.conversationId, runId: context.runId, runEpoch: context.runEpoch, policyRevision: context.policyRevision,
        decision, clientId: 'trusted-fixture-caller', clientCommandId: randomUUID() });
}

async function proposeDesktop(router, context) {
    const loaded = await load(router, [desktopId], context);
    assert.deepEqual(loaded.data?.loaded.map(entry => entry.name), [desktopModel]);
    const schemaHash = router.modelSchemaHashesFor(context)[desktopModel];
    const bound = { ...context, toolSchemaHash: schemaHash };
    const waiting = await router.execute(desktopModel, desktopArgs, bound);
    assert.equal(waiting.disposition, 'awaiting_approval', JSON.stringify(waiting.error));
    return { waiting, bound };
}

test('⑨ a selected desktop tool awaits approval and resumes the original call once across a new generation', async testCase => {
    const { router, shared, context, calls } = desktopFixture(testCase);
    const { waiting, bound } = await proposeDesktop(router, context);
    assert.deepEqual(calls, []);
    const fields = (await shared.describe(desktopId)).function.parameters.properties;
    for (const field of ['client_id', 'approvalId', 'caller_label']) assert.equal(Object.hasOwn(fields, field), false);
    await router.suspendForApproval(bound);
    await respond(router, context, waiting, 'approve');
    const current = { ...bound, runEpoch: 2, actionId: randomUUID(), callId: 'resume-control-call' };
    const pendingId = waiting.pendingTool.pendingToolId;
    const [first, duplicate] = await Promise.all([router.resumePending(pendingId, current), router.resumePending(pendingId, current)]);
    assert.equal(first.toolResult.result.ok, true, JSON.stringify(first.toolResult.result.error));
    assert.equal(first.toolResult.callId, 'original-call');
    assert.equal(duplicate.operationId, first.operationId);
    assert.deepEqual(calls, [{ name: 'desktop_act_batch', args: { ...desktopArgs, caller_label: 'SandboxAgent' } }]);
    assert.equal((await router.approvals.get(waiting.approval.approvalId, current)).uses, 1);
    assert.equal(router.modelSchemaHashesFor(current)[desktopModel], undefined);
});

test('⑨ denying a selected desktop action and revoking selection after approval never dispatch', async testCase => {
    const { router, context, calls } = desktopFixture(testCase);
    const denied = await proposeDesktop(router, context);
    await respond(router, context, denied.waiting, 'deny');
    const denial = await router.resumePending(denied.waiting.pendingTool.pendingToolId, denied.bound);
    assert.equal(denial.toolResult.result.error.code, 'TOOL_APPROVAL_DENIED');
    const approved = await proposeDesktop(router, { ...context, actionId: randomUUID(), attemptId: randomUUID() });
    await respond(router, approved.bound, approved.waiting, 'approve');
    const revoked = await router.resumePending(approved.waiting.pendingTool.pendingToolId, { ...approved.bound, modelToolNames: [] });
    assert.equal(revoked.toolResult.result.error.code, 'TOOL_NOT_ALLOWED');
    assert.deepEqual(calls, []);
});

test('⑨ approved desktop action with an unknown result is not resubmitted after generation changes', async testCase => {
    const { router, context, calls } = desktopFixture(testCase, { dropResult: true });
    const { waiting, bound } = await proposeDesktop(router, context);
    await respond(router, context, waiting, 'approve');
    const pendingId = waiting.pendingTool.pendingToolId;
    const first = await router.resumePending(pendingId, bound);
    assert.equal(first.pending.state, 'unknown');
    assert.equal(first.ready, false);
    const reopened = await router.resumePending(pendingId, { ...bound, runEpoch: 2 });
    assert.equal(reopened.pending.state, 'unknown');
    assert.equal(calls.length, 1);
});

test('⑪ cold and warm selections agree and verify only explicitly selected compatible tools', async testCase => {
    const { catalog, calls } = sandboxFixture(testCase, () => ({ tools: [definition('sandbox_status'), definition('smart_search')] }));
    const input = { parentTools: [status, statusModel, search], childRetentionMode: 'temporary' };
    const cold = selectChildTools(input, await catalog.childToolFacts(input));
    const warm = selectChildTools(input, await catalog.childToolFacts(input));
    assert.deepEqual(cold, warm);
    assert.deepEqual(cold.tools, [statusModel]);
    assert.deepEqual(cold.decisions.map(item => item.inherited), [true, false, false]);
    assert.deepEqual(calls, ['listTools']);
    assert.equal(catalog.list().entries.find(entry => entry.toolId === search).schemaHash, null);
});

test('⑪ an unverified native schema is not converted into inherited authority', async testCase => {
    const { catalog, calls } = sandboxFixture(testCase, () => ({ tools: [] }));
    const input = { parentTools: [status], childRetentionMode: 'temporary' };
    const result = selectChildTools(input, await catalog.childToolFacts(input));
    assert.deepEqual(calls, ['listTools']);
    assert.deepEqual(result.tools, []);
    assert.equal(result.decisions[0].code, 'catalog_unavailable');
});

test('⑪ a tool still requiring parent approval is not treated as already authorized', async testCase => {
    const { catalog } = sandboxFixture(testCase, () => ({ tools: [definition('sandbox_status')] }));
    await catalog.describe(status);
    const input = { parentTools: [status], parentApprovalRequiredTools: [statusModel], childRetentionMode: 'temporary' };
    const result = selectChildTools(input, await catalog.childToolFacts(input));
    assert.deepEqual(result.tools, []);
});
