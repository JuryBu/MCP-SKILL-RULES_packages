import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { MemoryResourceStore, ResourceRegistry } from '../../../src/agent-server/resources/registry.ts';
import { NativeWebResourceAdapter } from '../../../src/agent-server/resources/web-native-adapter.ts';
import { WebMcpResourceAdapter, ownedWebToolNames } from '../../../src/agent-server/resources/web-mcp-adapter.ts';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const owner = { ownerId: string, requestId: string };
const definitions = [
    { name: 'web_interact', inputSchema: { type: 'object', additionalProperties: false, properties: {
        ...owner, leaseUntil: string, hardLeaseUntil: string, sessionId: string,
        action: { ...string, enum: ['open', 'renew'] }, url: string,
        saveMode: { ...string, enum: ['inline'] }, humanAssistance: { ...string, enum: ['never'] },
    } } },
    { name: 'web_list_sessions', inputSchema: { type: 'object', properties: { ...owner, includeAllOwners: boolean } } },
    { name: 'web_close_sessions', inputSchema: { type: 'object', properties: { ...owner, sessionId: string, closeAllForOwner: boolean } } },
];

async function setup({ outputBudget, invoke, args = { action: 'open', url: 'https://fixture.invalid' }, reference = { kind: 'owned' } } = {}) {
    const context = { principalId: 'fixture-principal', conversationId: 'fixture-conversation', runId: 'fixture-run',
        rootRunId: 'fixture-run', runEpoch: 1, actionId: 'fixture-action', attemptId: 'fixture-attempt', roundId: 'fixture-round',
        policyRevision: 1, retention: { mode: 'archive' }, roots: [], signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 60_000).toISOString() };
    const store = new MemoryResourceStore();
    const registry = new ResourceRegistry(store, 'fixture-issuer');
    const calls = [];
    const client = {
        async listTools() { assert.fail('definitions already provided; no real tool listing'); },
        async invoke(name, parameters) { calls.push({ name, parameters }); return invoke?.(name, parameters); },
        async close() {},
    };
    const adapter = await NativeWebResourceAdapter.connect({ definitions, client, resourceStore: store, coreIssuerId: 'fixture-issuer',
        toolNames: ['web_interact'], outputBudget });
    registry.register(adapter);
    const call = {
        toolName: 'web_interact', args, reference, hardLeaseUntil: context.deadlineAt,
        caller: { source: 'core_bound_caller', principalId: context.principalId, conversationId: context.conversationId,
            runId: context.runId, rootRunId: context.rootRunId, runEpoch: context.runEpoch, actionId: context.actionId },
    };
    return { calls, create: () => registry.create(adapter.adapterId, call.toolName, call, context),
        resources: () => store.list(context.conversationId, context.rootRunId),
        reconcile: resourceId => registry.reconcile(resourceId, context) };
}

test('⑩ missing root output budget settles the local attempt as never sent', async () => {
    const fixture = await setup();
    await assert.rejects(fixture.create(), { code: 'TOOL_CAPABILITY_UNVERIFIED', mayHaveStarted: false });
    const [resource] = await fixture.resources();
    assert.equal(resource.state, 'released');
    assert.equal(resource.cleanupState, 'released');
    assert.equal(resource.receipt.started, false);
    assert.equal(resource.receipt.terminalConfirmed, true);
    await assert.rejects(fixture.create(), { code: 'TOOL_CAPABILITY_UNVERIFIED', mayHaveStarted: false });
    assert.equal((await fixture.reconcile(resource.resourceId)).state, 'released');
    assert.deepEqual(fixture.calls, []);
});

test('⑩ invalid native arguments fail before send without leaving a pending resource', async () => {
    const fixture = await setup({ outputBudget: {}, args: { action: 'not-a-native-action' } });
    await assert.rejects(fixture.create(), { code: 'INVALID_PARAMS', mayHaveStarted: false });
    assert.equal((await fixture.resources())[0].state, 'released');
    assert.deepEqual(fixture.calls, []);
});

test('⑩ an error after entering the transport keeps the original request unresolved even with a local-looking error', async () => {
    const fixture = await setup({ outputBudget: {}, invoke() {
        throw new AgentFault('TOOL_CAPABILITY_UNVERIFIED', 'fixture response disappeared after dispatch');
    } });
    await assert.rejects(fixture.create(), { code: 'RESOURCE_UNRESOLVED', mayHaveStarted: true });
    const [resource] = await fixture.resources();
    assert.equal(resource.state, 'unresolved');
    assert.equal(resource.cleanupState, 'unconfirmed');
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.calls[0].parameters.requestId, resource.requestId);
});

test('⑩ a borrowed page is reconciled by its original backend owner and request after a lost response', async () => {
    const reference = { kind: 'borrowed', backendOwnerId: 'fixture-original-owner', externalId: 'fixture-borrowed-page' };
    let original;
    const fixture = await setup({ reference, outputBudget: {}, invoke(name, parameters) {
        if (name === 'web_interact') {
            original = parameters;
            throw new Error('fixture lost response after send');
        }
        assert.equal(name, 'web_list_sessions');
        assert.equal(parameters.ownerId, reference.backendOwnerId);
        assert.equal(parameters.requestId, original.requestId);
        return { structuredContent: { requests: [{ ownerId: original.ownerId, requestId: original.requestId,
            backendInstanceId: 'fixture-backend', state: 'active', sessionId: reference.externalId,
            started: true, released: false, terminalConfirmed: false, leaseUntil: original.leaseUntil,
            hardLeaseUntil: original.hardLeaseUntil }] } };
    } });
    await assert.rejects(fixture.create(), { code: 'RESOURCE_UNRESOLVED', mayHaveStarted: true });
    const [resource] = await fixture.resources();
    const recovered = await fixture.reconcile(resource.resourceId);
    assert.equal(recovered.state, 'active');
    assert.equal(recovered.externalId, reference.externalId);
    assert.deepEqual(fixture.calls.map(call => call.name), ['web_interact', 'web_list_sessions']);
});

test('⑩ the explicitly configured web adapter also settles native validation failures before send', async () => {
    const lifecycleTool = 'fixture_resource_lifecycle';
    const resourceContext = { type: 'object', required: ['resourceId', 'issuerId', 'principalId', 'conversationId', 'runId',
        'rootRunId', 'runEpoch', 'actionId', 'requestId', 'leaseUntil'] };
    const tools = [...ownedWebToolNames, lifecycleTool].map(name => ({ name, inputSchema: { type: 'object',
        required: ['resourceContext'], properties: { resourceContext,
            action: { ...string, enum: ['find_by_request', 'status', 'renew', 'cancel', 'release'] } } } }));
    const store = new MemoryResourceStore();
    const registry = new ResourceRegistry(store, 'fixture-issuer');
    const adapter = await WebMcpResourceAdapter.connect({
        async listTools() { return { tools }; },
        async invoke() { assert.fail('invalid preflight must not send to the fixture transport'); },
    }, { adapterId: 'fixture-web-resource', lifecycleTool, resourceStore: store,
        verification: { source: 'verified_service', evidenceRef: 'fixture', authenticated: true, finiteLease: true, borrowedReferenceRelease: true } });
    registry.register(adapter);
    const context = { principalId: 'fixture-principal', conversationId: 'fixture-legacy', runId: 'fixture-run',
        rootRunId: 'fixture-run', runEpoch: 1, actionId: 'fixture-action', policyRevision: 1, retention: { mode: 'archive' },
        roots: [], signal: new AbortController().signal };
    const parameters = { toolName: 'web_interact', args: {}, outputRoot: 'relative-path', reference: { kind: 'owned' } };
    await assert.rejects(registry.create(adapter.adapterId, parameters.toolName, parameters, context),
        { code: 'INVALID_PARAMS', mayHaveStarted: false });
    const [resource] = await store.list(context.conversationId, context.rootRunId);
    assert.equal(resource.state, 'released');
    assert.equal(resource.receipt.started, false);
});
