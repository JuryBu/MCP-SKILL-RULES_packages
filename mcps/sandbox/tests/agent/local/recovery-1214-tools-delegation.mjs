import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.ts';
import { InternalChildren } from '../../../src/agent-server/delegation/runtime-children.ts';
import { MemoryStore } from '../../../src/agent-server/storage/memory.ts';
import { SharedMcpCatalog } from '../../../src/agent-server/tools/catalog.ts';
import { DelegationTools } from '../../../src/agent-server/tools/delegation.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';

test('⑪ normal tool routing verifies an explicitly selected cold schema and persists it in child options without starting a model', async testCase => {
    const store = new MemoryStore();
    const accounting = new MemoryAccountingPort();
    const conversationId = randomUUID();
    const runId = randomUUID();
    const quotaLimitId = randomUUID();
    const quotaScopeId = 'fixture-quota';
    const principalId = 'fixture-principal';
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const budget = { maxModelCalls: 5, maxCostMicros: 1000, maxOutputTokens: 64 };
    const profileId = 'fixture-profile';
    const modelId = 'fixture-model';
    const options = { allowInternalAgents: true, childContextTokens: 4096, tools: ['sandbox.sandbox_status', 'read_file'] };
    const conversationKey = { conversationId, kind: 'conversation', id: conversationId };
    const runKey = { conversationId, kind: 'run', id: runId };
    const conversation = { conversationId, principalId, state: 'open', options,
        retention: { mode: 'temporary', activeRuns: 1, expiresAt: null }, policyRevision: 1 };
    const run = { conversationId, runId, rootRunId: runId, parentRunId: null, runEpoch: 1, state: 'running',
        budget, deadlineAt, initiator: { principalId, clientId: 'fixture' } };
    await store.commitTransition({ expected: [{ key: conversationKey, revision: null }, { key: runKey, revision: null }],
        records: [{ key: conversationKey, revision: 1, value: conversation }, { key: runKey, revision: 1, value: run }] });
    await accounting.execute({ type: 'create_quota_limit', definition: { quotaLimitId, currency: 'USD', maxCostMicros: 1000,
        quotaScopeIds: [quotaScopeId], sourceRef: 'synthetic-no-spend-fixture' } });
    await accounting.execute({ type: 'create_budget', definition: { rootBudgetId: runId, quotaLimitId, mode: 'hard',
        currency: 'USD', ...budget, deadlineAt, sourceRef: 'synthetic-no-spend-fixture' } });
    const scheduled = [];
    const children = new InternalChildren({ ready: async () => {}, serial: callback => callback(), now: Date.now,
        accepting: () => true, executorAvailable: () => true, retentionOwnershipAvailable: () => false,
        getConversation: target => store.getRecord({ conversationId: target, kind: 'conversation', id: target }),
        getRun: (target, targetRun) => store.getRecord({ conversationId: target, kind: 'run', id: targetRun }),
        listRuns: async target => (await store.listRecords({ conversationId: target, kind: 'run', limit: 100 })).items,
        readContent: (target, contentId) => store.readContent(target, contentId), readBudget: target => accounting.read(target),
        createInput: (target, childRunId, value) => {
            const inputId = randomUUID();
            return { record: { key: { conversationId: target, kind: 'input', id: inputId }, revision: 1,
                value: { conversationId: target, runId: childRunId, inputId } },
                content: { conversationId: target, contentId: inputId, kind: 'input', value, indexHistory: false } };
        },
        commit: async (parent, records, events, data, contents) => {
            const expected = [{ key: parent.key, revision: parent.revision }];
            for (const record of records) expected.push({ key: record.key, revision: (await store.getRecord(record.key))?.revision ?? null });
            await store.commitTransition({ expected, records, contents });
            return { ok: true, data };
        },
        schedule: child => scheduled.push(child.runId),
        stop: async () => assert.fail('must not stop a real agent'), cancelExecution: () => assert.fail('must not cancel a real agent'),
        subscribe: () => assert.fail('no event subscription'),
    });
    const schemaReads = [];
    const shared = new SharedMcpCatalog([{ serviceId: 'sandbox', revision: 'fixture', enabled: true,
        endpoint: 'http://127.0.0.1:14588/fixture/mcp' }], async () => ({
        async listTools() {
            schemaReads.push('sandbox');
            return { tools: [{ name: 'sandbox_status', inputSchema: {
                type: 'object', properties: { action: { type: 'string', enum: ['overview', 'envs'] } },
            } }] };
        },
        async invoke() { assert.fail('must not invoke MCP tools'); },
        async close() {},
    }));
    children.setToolSelectionPolicy(() => assert.fail('normal router must supply the cold verification policy'));
    testCase.after(async () => { await shared.close(); await store.close(); });
    const rules = JSON.stringify({ rulesVersion: 1, entries: [{ taskKind: 'fixture-read', profileId, modelId,
        reasoningEffort: 'max', requiredCapabilities: ['tools'], maxOutputTokens: 64 }] });
    const delegation = new DelegationTools({ runtime: children,
        catalog: { resolve: async () => ({ profileRevision: 1, modelId, reasoningEfforts: ['max'], capabilities: ['tools'],
            maxOutputTokens: 64, available: true, quotaLimitId, quotaScopeId, currency: 'USD' }) },
        globalModelRulesRef: async () => null,
        frozenRules: async () => ({ source: 'task', document: {
            sourceId: 'fixture', revision: createHash('sha256').update(rules).digest('hex'), text: rules,
        } }),
    });
    const router = new ToolRouter({ shared, delegation });
    const context = { conversationId, runId, rootRunId: runId, principalId, runEpoch: 1, policyRevision: 1,
        roots: [], retention: { mode: 'temporary' }, actionId: randomUUID(), attemptId: randomUUID(), roundId: randomUUID(),
        allowInternalDelegation: true, signal: new AbortController().signal };
    assert.deepEqual(schemaReads, []);
    const result = await router.execute('child_spawn', { taskKind: 'fixture-read', task: 'Verify synthetic metadata',
        limits: { wallMs: 10000, maxModelCalls: 1, maxCostMicros: 50, maxContextTokens: 4096 } }, context);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.deepEqual(schemaReads, ['sandbox']);
    assert.deepEqual(scheduled, [result.data.childRunId]);
    const child = await store.getRecord({ conversationId: result.data.childConversationId, kind: 'conversation', id: result.data.childConversationId });
    assert.deepEqual(child.value.options.tools, ['mcp_sandbox__sandbox_status', 'read_file']);
    assert.equal(child.value.options.allowInternalAgents, false);
    assert.equal((await accounting.read(runId)).budget.spentCalls, 0);
});
