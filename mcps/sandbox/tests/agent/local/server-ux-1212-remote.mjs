import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { createProviderExecutor } from '../../../src/agent-server/execution.ts';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.ts';
import { SharedMcpCatalog } from '../../../src/agent-server/tools/catalog.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';
import { executeToolFixture } from './tools-execution-fixture-20261113.mjs';

const statusCall = { name: 'mcp_sandbox__sandbox_status', args: { action: 'envs' } };
const searchCall = { name: 'mcp_sandbox__smart_search', args: { query: 'fixture', searchPath: os.tmpdir() } };
const exaCall = { name: 'mcp_exa__web_search_exa', args: { query: 'fixture' } };
const alternative = { name: 'tool_catalog' };
const timeout = () => new McpError(ErrorCode.RequestTimeout, 'Request timed out', { timeout: 45000 });
const timeoutReply = (error = {}) => ({ isError: true, structuredContent: { ok: false, error: { code: 'TIMEOUT', ...error } } });

const sandboxSchemas = [
    { name: 'sandbox_status', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['overview', 'envs', 'gpu', 'gc'] } } } },
    { name: 'smart_search', inputSchema: { type: 'object', properties: {
        query: { type: 'string' }, searchPath: { type: 'string' }, mode: { type: 'string' }, background: { type: 'boolean' },
        taskId: { type: 'string' }, cancel: { type: 'boolean' }, ownerId: { type: 'string' },
    } } },
];
const exaSchemas = [{ name: 'web_search_exa', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }];

async function runNativeFixture(router, script) {
    const runId = randomUUID(), conversationId = randomUUID(), roundId = randomUUID();
    const signal = new AbortController().signal;
    const binding = { runId, rootRunId: runId, conversationId, roundId, runEpoch: 1, policyRevision: 1,
        roots: [os.tmpdir()], principalId: 'offline-fixture', retention: { mode: 'archive' }, signal };
    const adapter = new CompatibleChatAdapter();
    const plan = { adapter, profile: { profileId: 'fixture', revision: 1 }, modelId: 'fixture', rootBudgetId: runId,
        maxModelCalls: script.length, maxOutputTokens: 256, deadlineAt: new Date(Date.now() + 30000).toISOString(),
        toolNames: null, parameters: {}, catalogVersion: 'fixture', capabilityVersion: 'fixture', priceVersion: null };
    const steps = [], requests = [];
    const item = (role, stepId, contentId, value) => ({ role, stepId, roundId, providerProtocol: adapter.protocol,
        contentId, effective: true, view: 'raw', objectRef: { rawBytes: Buffer.byteLength(JSON.stringify(value)) }, value });
    const history = [item('user', 'fixture-user', randomUUID(), { text: 'Use the offline test tools.' })];
    const context = { snapshot: { ...binding, activeRoundId: roundId, workspaceRevision: 0 }, conversationOptions: {}, signal,
        async checkpoint() {}, async takeSteering() { return []; },
        async readHistory() { return { historyEpoch: 1, viewRevision: 1, appendSeq: history.length, hasMore: false, items: history }; },
        async recordStep(step) {
            const contentId = randomUUID();
            steps.push(structuredClone(step));
            history.push(step.kind === 'model' ? item('assistant', step.stepId, contentId, { response: step.response })
                : item('tool', step.stepId, contentId, { result: step.result }));
            return { contentId };
        } };
    const executor = createProviderExecutor({ tools: router, async plan() { return plan; },
        async toolContext(_context, identity) { return { ...binding, ...identity }; },
        async prepareRequest(_context, _plan, request) {
            requests.push(structuredClone(request));
            return { adapter, snapshot: request, upperBound: { currency: 'USD', amountMicros: 0, reliable: true } };
        },
        dispatcher: { async execute() {
            const calls = script[requests.length - 1].map((call, index) => ({ id: `fixture-${requests.length}-${index}`, type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }));
            const json = { id: randomUUID(), model: plan.modelId, choices: [{ index: 0,
                message: { role: 'assistant', content: calls.length ? null : 'Done', ...(calls.length ? { tool_calls: calls } : {}) },
                finish_reason: calls.length ? 'tool_calls' : 'stop' }] };
            return normalizeChatResponse(randomUUID(), { httpStatus: 200, headers: {}, body: JSON.stringify(json), json });
        } },
        async publish() { return []; }, async release() { return router.release(binding); } });
    try { return { outcome: await executor.execute(context), requests, steps }; }
    finally { await router.cleanup(binding); }
}

async function runRemote(call, respond) {
    const invokes = [];
    const serviceId = call.name === exaCall.name ? 'exa' : 'sandbox';
    const nativeName = call.name.split('__')[1];
    const shared = new SharedMcpCatalog([{ serviceId, revision: 'offline-fixture', enabled: true,
        endpoint: `http://127.0.0.1:14588/${serviceId}/mcp` }], async () => ({
        async listTools() { return { tools: serviceId === 'exa' ? exaSchemas : sandboxSchemas }; },
        async invoke(name, args) { invokes.push({ name, args }); return respond(); },
        async close() {},
    }));
    try {
        const router = new ToolRouter({ shared });
        const result = await runNativeFixture(router, [
            [{ name: 'tool_load', args: { names: [`${serviceId}.${nativeName}`] } }],
            [call],
            [alternative],
            [],
        ]);
        const resultStep = result.steps.find(step => step.kind === 'tool' && step.result.name === call.name);
        assert.ok(resultStep, JSON.stringify(result.outcome));
        assert.equal(invokes.length, 1);
        return { ...result, invokes, reply: resultStep.result.result, callId: resultStep.result.callId };
    } finally { await shared.close(); }
}

for (const [label, call, respond] of [
    ['SDK timeout', statusCall, () => { throw timeout(); }],
    ['structured timeout', statusCall, () => timeoutReply()],
    ['legacy status timeout', statusCall, () => ({ content: [{ type: 'text', text: '❌ 异常: 查询超时' }] })],
    ['exact foreground search timeout', searchCall, () => { throw timeout(); }],
]) {
    test(`${label}: verified query delivers a tool error and model can switch tools without reissuing it`, async () => {
        const result = await runRemote(call, respond);
        assert.equal(result.outcome.status, 'succeeded');
        assert.equal(result.requests.length, 4);
        assert.equal(result.reply.ok, false);
        assert.equal(result.reply.error.code, 'TOOL_READ_TIMEOUT');
        assert.equal(result.reply.error.mayHaveStarted, true);
        assert.equal(result.reply.error.retryable, false);
        assert.match(result.reply.error.message, /超时.*换用/);
        const replayed = result.requests[2].view.messages.find(message => message.role === 'tool' && message.tool_call_id === result.callId);
        assert.ok(replayed);
        assert.match(replayed.content, /TOOL_READ_TIMEOUT/);
        assert.ok(result.steps.some(step => step.kind === 'tool' && step.result.name === alternative.name));
    });
}

for (const [label, call, respond] of [
    ['network lookup does not establish absence of fees', exaCall, () => { throw timeout(); }],
    ['search cancellation is not an independent query', { ...searchCall, args: { ...searchCall.args, taskId: 'offline-task', cancel: true } }, () => { throw timeout(); }],
    ['server explicitly reports unknown outcome', statusCall, () => timeoutReply({ outcome: 'unknown', mayHaveStarted: false })],
    ['server explicitly reports unknown code', statusCall, () => timeoutReply({ code: 'E_RESULT_UNKNOWN', retryable: true })],
    ['unknown result without an isError flag', statusCall, () => ({ structuredContent: { outcome: 'unknown' } })],
    ['server reports an unsettled fee', statusCall, () => timeoutReply({ code: 'INVALID_PARAMS', mayHaveStarted: false,
        details: { costState: 'pending', reservationId: 'offline-reservation' } })],
    ['server reports an unsettled owned resource', statusCall, () => timeoutReply({ details: { ownedResource: { resourceId: 'offline-resource', state: 'running' } } })],
    ['RPC error includes unsettled lifecycle data', statusCall, () => { throw new McpError(ErrorCode.RequestTimeout, 'Request timed out',
        { timeout: 45000, error: { details: { cleanupState: 'unconfirmed', mayHaveStarted: false } } }); }],
    ['arbitrary disconnect is not a timeout', statusCall, () => { throw new Error('socket hang up'); }],
]) {
    test(`${label}: preserves outcome_unknown and never auto-replays`, async () => {
        const result = await runRemote(call, respond);
        assert.equal(result.outcome.status, 'outcome_unknown');
        assert.equal(result.requests.length, 2);
        assert.equal(result.reply.ok, false);
        assert.equal(result.reply.error.mayHaveStarted, true);
        assert.equal(result.reply.error.retryable, false);
    });
}

const protectedRoot = path.join(os.tmpdir(), 'offline-only-policy-fixture');
const denied = { name: 'read_file', args: { path: path.join(protectedRoot, 'synthetic-never-read.txt') } };

test('one confirmed protected-path denial withholds the path and allows a fresh safe choice', async () => {
    const result = await executeToolFixture({ trustedOverrides: { protectedPaths: [protectedRoot] },
        script: [[denied, { name: 'tool_describe', args: { name: 'read_file' } }], [alternative], []] });
    assert.equal(result.outcome.status, 'succeeded');
    assert.equal(result.requests.length, 3);
    const steps = result.steps.filter(step => step.kind === 'tool').map(step => step.result.result);
    assert.equal(steps[0].error.code, 'TOOL_NOT_ALLOWED');
    assert.equal(steps[0].error.mayHaveStarted, false);
    assert.equal(steps[0].error.retryable, false);
    assert.equal(steps[0].error.details.policy, 'protected_path');
    assert.doesNotMatch(JSON.stringify(steps[0]), /synthetic-never-read|offline-only-policy-fixture/);
    assert.match(steps[0].error.message, /未执行/);
    assert.equal(steps[1].error.code, 'TOOL_NOT_EXECUTED');
    assert.equal(steps[2].ok, true);
});

test('two consecutive protected-path denials pause before another model request', async () => {
    const result = await executeToolFixture({ trustedOverrides: { protectedPaths: [protectedRoot] }, script: [[denied], [denied], []] });
    assert.equal(result.outcome.status, 'paused');
    assert.equal(result.outcome.stopReason, 'LOCAL_POLICY_REVIEW_REQUIRED');
    assert.equal(result.requests.length, 2);
    assert.doesNotMatch(JSON.stringify(result.outcome.result), /synthetic-never-read|offline-only-policy-fixture/);
});

test('a successful alternative cannot reset the protected-path refusal in the same run', async () => {
    const result = await executeToolFixture({ trustedOverrides: { protectedPaths: [protectedRoot] },
        script: [[denied], [alternative], [denied], []] });
    assert.equal(result.outcome.status, 'paused');
    assert.equal(result.outcome.stopReason, 'LOCAL_POLICY_REVIEW_REQUIRED');
    assert.equal(result.requests.length, 3);
});

test('a successful read between two concurrent denials does not buy another attempt', async () => {
    const ordinary = { name: 'list_files', args: { path: os.tmpdir() } };
    const other = { name: 'read_file', args: { path: path.join(protectedRoot, 'second-never-read.txt') } };
    const result = await executeToolFixture({
        trustedOverrides: { protectedPaths: [protectedRoot] }, script: [[denied, ordinary, other], []],
        async execute(name, args, binding, run) {
            return name === ordinary.name ? { ok: true, data: [] } : run(name, args, binding);
        },
    });
    assert.equal(result.outcome.status, 'paused');
    assert.equal(result.outcome.stopReason, 'LOCAL_POLICY_REVIEW_REQUIRED');
    assert.equal(result.requests.length, 1);
    assert.deepEqual(result.steps.filter(step => step.kind === 'tool').map(step => step.result.result.ok), [false,true,false]);
    assert.doesNotMatch(JSON.stringify(result.outcome.result), /second-never-read|offline-only-policy-fixture/);
});

test('a protected-path refusal cannot mask a sibling tool result that is actually unknown', async () => {
    const unresolved = { name: 'list_files', args: { path: os.tmpdir() } };
    const result = await executeToolFixture({
        trustedOverrides: { protectedPaths: [protectedRoot] }, script: [[denied, unresolved], []],
        async execute(name, args, binding, run) {
            if (name !== unresolved.name) return run(name, args, binding);
            return { ok: false, error: { code: 'RESOURCE_UNRESOLVED', message: 'Fixture has an unconfirmed receipt',
                mayHaveStarted: true, retryable: false } };
        },
    });
    assert.equal(result.outcome.status, 'outcome_unknown');
    assert.equal(result.outcome.stopReason, 'RESOURCE_UNRESOLVED');
    assert.equal(result.requests.length, 1);
    assert.equal(result.steps.filter(step => step.kind === 'tool').length, 2);
});
