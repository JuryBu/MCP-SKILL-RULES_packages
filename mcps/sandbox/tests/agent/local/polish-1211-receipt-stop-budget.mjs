import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { AgentClient } from '../../../dist/agent-client/client.js';
import { agentResultMarkdown, rpcFailureLines } from '../../../dist/agent-client/results.js';
import { runFailureLines } from '../../../dist/agent-cli/run-view.js';
import { AgentFault, describeMethodSpec } from '../../../dist/agent-server/protocol.js';
import { createAgentRuntime } from '../../../dist/agent-server/runtime.js';
import { createAgentServices } from '../../../dist/agent-server/server-services.js';
import { openAgentStore } from '../../../dist/agent-server/storage/index.js';
import { MemoryStore } from '../../../dist/agent-server/storage/memory.js';
import { createTerminalEventNotifier } from '../../../dist/agent-server/terminal-notify.js';
import { newProfile } from '../../../dist/agent-server/profiles/profile-store.js';
import { createSqliteConfigurationPorts } from '../../../dist/agent-server/storage/configuration.js';

const ownerClient = { principalId: 'polish-1211-owner', clientId: 'polish-1211-client-a' };
const otherClient = { principalId: 'polish-1211-owner', clientId: 'polish-1211-client-b' };
const otherPrincipal = { principalId: 'polish-1211-stranger', clientId: 'polish-1211-client-a' };

const must = result => {
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
};

async function withTempDir(prefix, fn) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    try { return await fn(dir); }
    finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function waitRun(services, client, conversationId, runId, predicate, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = must(await services.dispatch('runs.get', { conversationId, runId }, client));
        if (predicate(last)) return last;
        await delay(20);
    }
    throw new Error(`Timed out waiting for run ${runId}: ${JSON.stringify(last)}`);
}

test('AgentClient uses 15s default timeout for writes, keeps 3s for reads, respects explicit requestTimeoutMs, and recovers inFlight writes with bounded backoff', async () => {
    const observed = [];
    const client = new AgentClient({ clientId: 'timeout-default-fixture' });
    const fakeConnection = {
        connected: true,
        async request(method, params, options) {
            observed.push({ method, params, options });
            if (method === 'server.info') return { ok: true, data: { serverVersion: '1.20.11' } };
            if (method === 'conversations.create') return { ok: true, data: { conversationId: 'conv-1' }, receiptId: 'rcpt-1' };
            return { ok: true, data: {} };
        },
        close() { this.connected = false; },
        retire() { this.connected = false; },
    };
    client.connect = async () => {};
    client.control = fakeConnection;
    client.server = { serverInstanceId: 'srv-1' };

    try {
        await client.request('server.info', {});
        await client.request('conversations.create', { retention: { mode: 'archive' } }, { clientCommandId: 'cmd-write-1' });
        assert.equal(observed[0].method, 'server.info');
        assert.equal(observed[0].options.timeoutMs, 3_000);
        assert.equal(observed[1].method, 'conversations.create');
        assert.equal(observed[1].options.timeoutMs, 15_000);
    } finally {
        await client.close();
    }

    // Explicit requestTimeoutMs is respected for both reads and writes, and recoverCommand retries boundedly ONLY when server reports inFlight=true
    const calls = [];
    let receiptCalls = 0;
    const fastClient = new AgentClient({ clientId: 'inflight-recover-fixture', requestTimeoutMs: 120 });
    fastClient.connect = async () => {};
    fastClient.server = { serverInstanceId: 'srv-2' };
    fastClient.control = {
        connected: true,
        async request(method, params, options) {
            calls.push({ method, params, options });
            if (method === 'runs.startInteractive') {
                throw new AgentFault('RECEIPT_UNKNOWN', '写命令回执尚未确认', { method, timeoutMs: options.timeoutMs }, true, true);
            }
            if (method === 'server.getReceipt') {
                receiptCalls += 1;
                if (receiptCalls === 1) {
                    return { ok: true, data: { found: false, missing: true, inFlight: true, pending: true, method: 'runs.startInteractive' } };
                }
                return { ok: true, data: { found: true, result: { ok: true, data: { runId: 'run-recovered-1', state: 'queued' }, receiptId: 'rcpt-rec-1' } } };
            }
            return { ok: true, data: {} };
        },
        close() { this.connected = false; },
        retire() { this.connected = false; },
    };
    try {
        const res = await fastClient.request('runs.startInteractive', {
            conversationId: 'conv-inflight-1',
            controlLeaseId: 'lease-1',
            controlEpoch: 1,
            input: { text: 'hello' },
        }, { clientCommandId: 'cmd-inflight-1' });
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.data.runId, 'run-recovered-1');
        assert.equal(receiptCalls, 2);
        assert.equal(calls[0].options.timeoutMs, 120);
    } finally {
        await fastClient.close();
    }

    // Still inFlight past retry budget -> RECEIPT_UNKNOWN with recoveryParams & inFlight=true
    let stuckReceiptCalls = 0;
    const stuckClient = new AgentClient({ clientId: 'inflight-stuck-fixture', requestTimeoutMs: 120 });
    stuckClient.connect = async () => {};
    stuckClient.server = { serverInstanceId: 'srv-3' };
    stuckClient.control = {
        connected: true,
        async request(method) {
            if (method === 'runs.startInteractive') {
                throw new AgentFault('RECEIPT_UNKNOWN', '写命令超时', undefined, true, true);
            }
            if (method === 'server.getReceipt') {
                stuckReceiptCalls += 1;
                return { ok: true, data: { found: false, missing: true, inFlight: true, pending: true } };
            }
            return { ok: true, data: {} };
        },
        close() { this.connected = false; },
        retire() { this.connected = false; },
    };
    try {
        const stuck = await stuckClient.request('runs.startInteractive', {
            conversationId: 'conv-stuck-1',
            controlLeaseId: 'lease-1',
            controlEpoch: 1,
            input: { text: 'slow' },
        }, { clientCommandId: 'cmd-stuck-1' });
        assert.equal(stuck.ok, false);
        assert.equal(stuck.error.code, 'RECEIPT_UNKNOWN');
        assert.equal(stuck.error.details.inFlight, true);
        assert.deepEqual(stuck.error.details.recoveryParams, {
            targetClientCommandId: 'cmd-stuck-1',
            conversationId: 'conv-stuck-1',
        });
        assert.equal(stuckReceiptCalls, 4);
    } finally {
        await stuckClient.close();
    }
});

test('server.getReceipt detects inFlight writes and flags scopeMismatch when conversationId is omitted without leaking across clients/principals', async () => {
    await withTempDir('sandbox-polish-1211-receipt-', async root => {
        const store = await openAgentStore({ dataDir: join(root, 'store') });
        const runtime = createAgentRuntime({ store, cleanupGraceMs: 30 });
        const services = await createAgentServices({
            store, runtime, sharedServices: [],
            authority: {
                dataDir: root, runtimeDir: join(root, 'runtime'), principalId: ownerClient.principalId,
                credentialRef: 'polish-1211-fixture', secret: Buffer.alloc(32), endpoint: 'polish-1211-fixture',
            },
        });
        try {
            const archiveCreated = must(await services.dispatch('conversations.create', {
                clientCommandId: 'create-archive-1', retention: { mode: 'archive' },
            }, ownerClient));
            const tempCreated = must(await services.dispatch('conversations.create', {
                clientCommandId: must(await services.dispatch('conversations.prepareTemporaryCreate', {}, ownerClient)).clientCommandId,
                retention: { mode: 'temporary' },
            }, ownerClient));

            const archiveCmdId = 'conv-update-archive-1';
            must(await services.dispatch('conversations.update', {
                conversationId: archiveCreated.conversationId,
                controlLeaseId: archiveCreated.controlLeaseId,
                controlEpoch: archiveCreated.controlEpoch,
                expectedRevision: archiveCreated.revision,
                clientCommandId: archiveCmdId,
                options: { note: 'archive-saved' },
            }, ownerClient));

            const tempCmdId = 'conv-update-temp-1';
            must(await services.dispatch('conversations.update', {
                conversationId: tempCreated.conversationId,
                controlLeaseId: tempCreated.controlLeaseId,
                controlEpoch: tempCreated.controlEpoch,
                expectedRevision: tempCreated.revision,
                clientCommandId: tempCmdId,
                options: { note: 'temp-saved' },
            }, ownerClient));

            // 1. Omitting conversationId on persistent archive receipt -> found=false + scopeMismatch + matchedConversationIds
            const omittedArchive = must(await services.dispatch('server.getReceipt', { targetClientCommandId: archiveCmdId }, ownerClient));
            assert.equal(omittedArchive.found, false);
            assert.equal(omittedArchive.missing, true);
            assert.equal(omittedArchive.scopeMismatch, true);
            assert.equal(omittedArchive.expectedScope, 'conversation');
            assert.deepEqual(omittedArchive.matchedConversationIds, [archiveCreated.conversationId]);
            assert.match(String(omittedArchive.hint), /conversationId/);

            // 2. Omitting conversationId on temporary memory receipt -> also caught!
            const omittedTemp = must(await services.dispatch('server.getReceipt', { targetClientCommandId: tempCmdId }, ownerClient));
            assert.equal(omittedTemp.found, false);
            assert.equal(omittedTemp.scopeMismatch, true);
            assert.deepEqual(omittedTemp.matchedConversationIds, [tempCreated.conversationId]);

            // 3. Providing conversationId -> exact hit
            const exact = must(await services.dispatch('server.getReceipt', {
                conversationId: archiveCreated.conversationId,
                targetClientCommandId: archiveCmdId,
            }, ownerClient));
            assert.equal(exact.found, true);
            assert.equal(exact.result.ok, true);

            // 4. Security isolation: different clientId or principalId MUST NOT see scopeMismatch or matchedConversationIds
            const byOtherClient = must(await services.dispatch('server.getReceipt', { targetClientCommandId: archiveCmdId }, otherClient));
            assert.equal(byOtherClient.found, false);
            assert.equal(byOtherClient.scopeMismatch, undefined);
            assert.equal(byOtherClient.matchedConversationIds, undefined);

            const byOtherPrincipal = must(await services.dispatch('server.getReceipt', { targetClientCommandId: archiveCmdId }, otherPrincipal));
            assert.equal(byOtherPrincipal.found, false);
            assert.equal(byOtherPrincipal.scopeMismatch, undefined);
            assert.equal(byOtherPrincipal.matchedConversationIds, undefined);

            // 5. In-flight detection while slow write is still before commitTransition
            const origGetRecord = store.getRecord.bind(store);
            let releaseGate;
            const gate = new Promise(resolve => { releaseGate = resolve; });
            let intercepted = false;
            store.getRecord = async key => {
                if (!intercepted && key.kind === 'conversation' && key.id === archiveCreated.conversationId) {
                    intercepted = true;
                    await gate;
                }
                return origGetRecord(key);
            };
            const inFlightCmdId = 'run-inflight-check-1';
            const slowStart = services.dispatch('runs.startInteractive', {
                conversationId: archiveCreated.conversationId,
                controlLeaseId: archiveCreated.controlLeaseId,
                controlEpoch: archiveCreated.controlEpoch,
                clientCommandId: inFlightCmdId,
                input: { text: 'pending' },
            }, ownerClient);
            // Wait a tick for slowStart to enter inFlightWrites & pause at store.getRecord
            await delay(40);
            store.getRecord = origGetRecord;

            // While in-flight: scoped getReceipt reports inFlight=true
            const scopedInFlight = must(await services.dispatch('server.getReceipt', {
                conversationId: archiveCreated.conversationId,
                targetClientCommandId: inFlightCmdId,
            }, ownerClient));
            assert.equal(scopedInFlight.found, false);
            assert.equal(scopedInFlight.inFlight, true);
            assert.equal(scopedInFlight.pending, true);
            assert.equal(scopedInFlight.method, 'runs.startInteractive');

            // While in-flight: omitted conversationId ALSO reports scopeMismatch + inFlightConversationIds
            const omittedInFlight = must(await services.dispatch('server.getReceipt', {
                targetClientCommandId: inFlightCmdId,
            }, ownerClient));
            assert.equal(omittedInFlight.found, false);
            assert.equal(omittedInFlight.scopeMismatch, true);
            assert.equal(omittedInFlight.inFlight, true);
            assert.deepEqual(omittedInFlight.inFlightConversationIds, [archiveCreated.conversationId]);

            // Release gate so slowStart finishes cleanly (fails E_PROFILE_REQUIRED since no profile set)
            releaseGate();
            const finished = await slowStart;
            assert.equal(finished.ok, false);
            assert.equal(finished.error.code, 'E_PROFILE_REQUIRED');
        } finally {
            await services.close();
            await runtime.close();
            await store.close();
        }
    });
});

test('runtime embeds stopReason atomically in terminal/paused events and TerminalEventNotifier surfaces stopReason over generic reason', async () => {
    await withTempDir('sandbox-polish-1211-stopreason-', async root => {
        const store = await openAgentStore({ dataDir: join(root, 'store') });
        const runtime = createAgentRuntime({ store, cleanupGraceMs: 30 });
        const notifier = createTerminalEventNotifier({
            dataDir: root,
            sinks: {},
            resolveMeta: async (conversationId, runId) => ({
                conversationId, runId, callerHost: 'codex', callerConversationId: 'conv-codex-1',
                modelId: 'mock-flash', profileId: 'prof-mock', artifactCount: 0,
            }),
        });
        const observedEvents = [];
        const unsub1 = runtime.subscribe(ev => observedEvents.push(ev));
        const unsub2 = runtime.subscribe(ev => notifier.observe(ev));
        try {
            await runtime.setExecutor({
                capabilities: { hardBudget: true },
                async execute() {
                    return {
                        status: 'paused',
                        stopReason: 'PROVIDER_TRUNCATED',
                        cleanupState: 'released',
                        effectState: 'confirmed',
                    };
                },
            });
            const created = must(await runtime.dispatch('conversations.create', {
                clientCommandId: 'sr-create-1', retention: { mode: 'archive' },
            }, ownerClient));
            const owner = {
                conversationId: created.conversationId,
                controlLeaseId: created.controlLeaseId,
                controlEpoch: created.controlEpoch,
            };
            const started = must(await runtime.dispatch('runs.start', {
                ...owner, clientCommandId: 'sr-start-1',
                input: { text: 'trigger truncation' },
                budget: { wallMs: 60_000, maxModelCalls: 1, currency: 'USD', maxCostMicros: 0 },
            }, ownerClient));

            const deadline = Date.now() + 5000;
            let current;
            while (Date.now() < deadline) {
                current = must(await runtime.dispatch('runs.get', { conversationId: owner.conversationId, runId: started.runId }, ownerClient));
                if (current.state === 'paused') break;
                await delay(15);
            }
            assert.equal(current.state, 'paused');
            assert.equal(current.stopReason, 'PROVIDER_TRUNCATED');

            // 1. Event emitted in the atomic commit MUST contain payload.stopReason === 'PROVIDER_TRUNCATED'
            const pausedEvent = observedEvents.find(ev => ev.type === 'run.paused' && ev.runId === started.runId);
            assert.ok(pausedEvent, `Expected run.paused event, got ${JSON.stringify(observedEvents.map(e => e.type))}`);
            assert.equal(pausedEvent.payload.stopReason, 'PROVIDER_TRUNCATED');

            // 2. finalizeStop cancellation event MUST also carry stopReason
            const cancelled = must(await runtime.dispatch('runs.cancel', {
                ...owner, runId: started.runId, expectedRunEpoch: current.runEpoch,
                clientCommandId: 'sr-cancel-1', reason: 'USER_STOPPED_TEST',
            }, ownerClient));
            assert.ok(cancelled);
            const cancelDeadline = Date.now() + 5000;
            while (Date.now() < cancelDeadline) {
                const runNow = must(await runtime.dispatch('runs.get', { conversationId: owner.conversationId, runId: started.runId }, ownerClient));
                if (runNow.state === 'cancelled') break;
                await delay(15);
            }
            const cancelEvent = observedEvents.find(ev => ev.type === 'run.cancelled' && ev.runId === started.runId);
            assert.ok(cancelEvent, 'Expected run.cancelled event');
            assert.equal(cancelEvent.payload.stopReason, 'USER_STOPPED_TEST');

            // 3. Synthetic RESTART_RESUME_REQUIRED with generic reason='SERVER_CLOSED' -> stopReason wins!
            notifier.observe({
                cursor: '999',
                type: 'run.paused',
                conversationId: owner.conversationId,
                runId: 'run-close-pause-test',
                runEpoch: 2,
                occurredAt: new Date().toISOString(),
                payload: { reason: 'SERVER_CLOSED', stopReason: 'RESTART_RESUME_REQUIRED', resumeRequired: true },
            });

            await notifier.flush();
            const lines = (await readFile(join(root, 'runtime', 'run-terminal-events.jsonl'), 'utf8'))
                .trim().split(/\r?\n/).map(line => JSON.parse(line));
            const truncLine = lines.find(e => e.payload.runId === started.runId && e.payload.state === 'paused');
            assert.ok(truncLine, JSON.stringify(lines));
            assert.equal(truncLine.payload.stopReason, 'PROVIDER_TRUNCATED');
            assert.match(truncLine.summary, /stop=PROVIDER_TRUNCATED/);

            const cancelLine = lines.find(e => e.payload.runId === started.runId && e.payload.state === 'cancelled');
            assert.ok(cancelLine);
            assert.equal(cancelLine.payload.stopReason, 'USER_STOPPED_TEST');

            const closePauseLine = lines.find(e => e.payload.runId === 'run-close-pause-test');
            assert.ok(closePauseLine);
            assert.equal(closePauseLine.payload.stopReason, 'RESTART_RESUME_REQUIRED');
        } finally {
            unsub1();
            unsub2();
            await notifier.close();
            await runtime.close();
            await store.close();
        }
    });
});

test('runs.resume preserves frozen root budget maxOutputTokens after conversations.update while next new run adopts updated maxOutputTokens', async () => {
    await withTempDir('sandbox-polish-1211-resume-budget-', async root => {
        const sentBodies = [];
        let callIndex = 0;
        const mockApi = http.createServer((req, res) => {
            if (req.method === 'GET' && req.url?.includes('/models')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    object: 'list',
                    data: [{
                        id: 'mock-flash', object: 'model', context_window: 128000, max_output_tokens: 32768,
                        input_modalities: ['text'], output_modalities: ['text'],
                        architecture: { input_modalities: ['text'], output_modalities: ['text'], modality: 'text->text' },
                        supported_parameters: ['max_tokens', 'temperature'],
                    }],
                }));
                return;
            }
            if (req.method !== 'POST') {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'not found' } }));
                return;
            }
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                callIndex += 1;
                const parsed = JSON.parse(body);
                sentBodies.push(parsed);
                // Call 1: finish_reason=length -> pauses run with PROVIDER_TRUNCATED
                // Call 2 (runs.resume): finish_reason=stop -> succeeds with original frozen max_tokens=4000
                // Call 3 (next new run): finish_reason=stop -> succeeds with updated max_tokens=24576
                const finishReason = callIndex === 1 ? 'length' : 'stop';
                const content = callIndex === 1 ? '截断前一半内容' : callIndex === 2 ? '续跑完成剩余内容' : '新任务使用24576完成';
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    id: `chatcmpl-mock-${callIndex}`,
                    object: 'chat.completion',
                    model: 'mock-flash',
                    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }],
                    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
                }));
            });
        });
        await new Promise(resolveListen => mockApi.listen(0, '127.0.0.1', resolveListen));
        const { port } = mockApi.address();

        let store;
        let runtime;
        let services;
        try {
            store = await openAgentStore({ dataDir: join(root, 'store') });
            runtime = createAgentRuntime({ store, cleanupGraceMs: 30 });
            const { catalogPort } = createSqliteConfigurationPorts(store.persistent);
            services = await createAgentServices({
                store, runtime, catalogPort, sharedServices: [],
                authority: {
                    dataDir: root, runtimeDir: join(root, 'runtime'), principalId: ownerClient.principalId,
                    credentialRef: 'polish-1211-budget', secret: Buffer.alloc(32), endpoint: 'polish-1211-budget',
                },
            });
            const globalLease = must(await services.dispatch('server.claimControl', {
                scope: 'server', clientCommandId: 'claim-global-budget-1',
            }, ownerClient));
            const profile = newProfile({
                profileId: 'prof-resume-mock',
                label: 'Mock Resume Profile',
                protocol: 'compatible_chat',
                baseUrl: `http://127.0.0.1:${port}/v1`,
                modelId: 'mock-flash',
            });
            must(await services.dispatch('profiles.put', {
                clientCommandId: 'put-prof-resume-1',
                expectedRevision: 0,
                controlLeaseId: globalLease.controlLeaseId,
                controlEpoch: globalLease.controlEpoch,
                profile,
            }, ownerClient));
            // Refresh model catalog from local mock /models so context window + maxOutputTokens are verified offline
            must(await services.dispatch('models.refresh', {
                clientCommandId: 'refresh-mock-flash-1',
                controlLeaseId: globalLease.controlLeaseId,
                controlEpoch: globalLease.controlEpoch,
                profileId: 'prof-resume-mock',
            }, ownerClient));

            const created = must(await services.dispatch('conversations.create', {
                clientCommandId: 'conv-resume-budget-1',
                retention: { mode: 'archive' },
                options: {
                    profileId: 'prof-resume-mock',
                    modelId: 'mock-flash',
                    parameters: { maxOutputTokens: 4000 },
                },
            }, ownerClient));
            const owner = {
                conversationId: created.conversationId,
                controlLeaseId: created.controlLeaseId,
                controlEpoch: created.controlEpoch,
            };

            // 1. Start first run (no explicit budget.maxOutputTokens -> freezes 4000 from conversation parameters)
            const run1 = must(await services.dispatch('runs.startInteractive', {
                ...owner,
                clientCommandId: 'run-resume-1',
                input: { text: '第一次容易截断的请求' },
            }, ownerClient));
            const paused1 = await waitRun(services, ownerClient, owner.conversationId, run1.runId,
                r => r.state === 'paused' || r.state === 'failed' || r.state === 'succeeded');
            assert.equal(paused1.state, 'paused', JSON.stringify(paused1));
            assert.equal(paused1.stopReason, 'PROVIDER_TRUNCATED');
            assert.equal(sentBodies.length, 1);
            assert.equal(sentBodies[0].max_tokens, 4000);

            // 2. Update conversation parameters.maxOutputTokens to 24576 (effectiveFrom: next_request)
            const convBeforeUpdate = must(await services.dispatch('conversations.get', { conversationId: owner.conversationId }, ownerClient));
            must(await services.dispatch('conversations.update', {
                ...owner,
                clientCommandId: 'update-max-out-24576',
                expectedRevision: convBeforeUpdate.revision,
                options: { parameters: { maxOutputTokens: 24576 } },
            }, ownerClient));

            // 3. runs.resume on the paused run MUST NOT hit E_BUDGET_CONFLICT and must stay capped by the frozen root budget ceiling
            //    (implicit metered root reserves 16384 via automaticRootOutputCeiling for compaction while first chat request stayed at 4000)
            must(await services.dispatch('runs.resume', {
                ...owner,
                runId: run1.runId,
                expectedRunEpoch: paused1.runEpoch,
                expectedHistoryEpoch: convBeforeUpdate.historyEpoch,
                clientCommandId: 'resume-run-1',
            }, ownerClient));
            const done1 = await waitRun(services, ownerClient, owner.conversationId, run1.runId,
                r => r.state === 'succeeded' || r.state === 'failed');
            assert.equal(done1.state, 'succeeded', JSON.stringify(done1));
            assert.equal(sentBodies.length, 2);
            assert.equal(sentBodies[1].max_tokens, 16384);

            // Verify frozen root budget stayed intact at 16384 and conflicting create_budget(24576) STILL fails E_BUDGET_CONFLICT
            const frozenView = await services.accountingPort.read(run1.runId);
            assert.equal(frozenView.budget.maxOutputTokens, 16384);
            await assert.rejects(
                () => services.accountingPort.execute({
                    type: 'create_budget',
                    definition: {
                        rootBudgetId: run1.runId,
                        mode: 'metered',
                        currency: frozenView.budget.currency,
                        maxCostMicros: null,
                        maxModelCalls: frozenView.budget.maxModelCalls,
                        maxOutputTokens: 24576,
                        deadlineAt: frozenView.budget.deadlineAt,
                        sourceRef: frozenView.budget.sourceRef,
                    },
                }),
                error => error?.code === 'E_BUDGET_CONFLICT',
            );

            // 4. Starting a NEW run in the same conversation MUST adopt the updated 24576 maxOutputTokens
            const run2 = must(await services.dispatch('runs.startInteractive', {
                ...owner,
                clientCommandId: 'run-next-24576',
                input: { text: '同一会话的下一条新任务' },
            }, ownerClient));
            const done2 = await waitRun(services, ownerClient, owner.conversationId, run2.runId,
                r => r.state === 'succeeded' || r.state === 'failed');
            assert.equal(done2.state, 'succeeded', JSON.stringify(done2));
            assert.equal(sentBodies.length, 3);
            assert.equal(sentBodies[2].max_tokens, 24576);
            const run2View = await services.accountingPort.read(run2.runId);
            assert.equal(run2View.budget.maxOutputTokens, 24576);
        } finally {
            await services?.close();
            await runtime?.close();
            await store?.close();
            await new Promise(resolveClose => mockApi.close(resolveClose));
        }
    });
});

test('server.getReceipt preserves globalCommands contract, prioritizes persisted receipt over slow close cleanup, enforces strict validation, and merges persisted+inFlight scopeMismatch', async () => {
    await withTempDir('sandbox-polish-1211-b2b3m2-', async root => {
        const store = await openAgentStore({ dataDir: join(root, 'store') });
        let releaseCloseHook;
        let closeHookEntered;
        const closeHookReached = new Promise(resolveReached => { closeHookEntered = resolveReached; });
        const closeHookGate = new Promise(resolveGate => { releaseCloseHook = resolveGate; });

        const runtime = createAgentRuntime({
            store,
            cleanupGraceMs: 30,
            onConversationClosed: async () => {
                closeHookEntered();
                await closeHookGate;
            },
        });
        const { catalogPort } = createSqliteConfigurationPorts(store.persistent);
        const services = await createAgentServices({
            store, runtime, catalogPort, sharedServices: [],
            authority: {
                dataDir: root, runtimeDir: join(root, 'runtime'), principalId: ownerClient.principalId,
                credentialRef: 'polish-1211-b2b3', secret: Buffer.alloc(32), endpoint: 'polish-1211-b2b3',
            },
        });
        try {
            // M2: strict schema check + null client/params must NOT leak INTERNAL_ERROR(mayHaveStarted=true)
            const extraField = await services.dispatch('server.getReceipt', {
                targetClientCommandId: 'cmd-extra',
                unexpectedExtraField: 'boom',
            }, ownerClient);
            assert.equal(extraField.ok, false);
            assert.equal(extraField.error.code, 'INVALID_PARAMS');
            assert.equal(extraField.error.mayHaveStarted, false);

            const nullClient = await services.dispatch('server.getReceipt', { targetClientCommandId: 'cmd-null-client' }, null);
            assert.equal(nullClient.ok, false);
            assert.equal(nullClient.error.code, 'AUTH_FAILED');
            assert.equal(nullClient.error.mayHaveStarted, false);

            const nullParams = await services.dispatch('runs.startInteractive', null, ownerClient);
            assert.equal(nullParams.ok, false);
            assert.notEqual(nullParams.error.code, 'INTERNAL_ERROR');
            assert.equal(nullParams.error.mayHaveStarted, false);

            // B2: budgets.configureLimit in-flight must preserve globalCommands.inspect contract (missing=false, accepted=true, state='executing', inFlight=true)
            const globalLease = must(await services.dispatch('server.claimControl', {
                scope: 'server', clientCommandId: 'claim-b2-1',
            }, ownerClient));
            const origAccountingExec = services.accountingPort.execute.bind(services.accountingPort);
            let releaseQuotaGate;
            let quotaGateEntered;
            const quotaReached = new Promise(r => { quotaGateEntered = r; });
            const quotaGate = new Promise(r => { releaseQuotaGate = r; });
            services.accountingPort.execute = async command => {
                if (command.type === 'create_quota_limit') {
                    quotaGateEntered();
                    await quotaGate;
                }
                return origAccountingExec(command);
            };
            const quotaCmdId = 'quota-in-flight-b2';
            const pendingQuota = services.dispatch('budgets.configureLimit', {
                clientCommandId: quotaCmdId,
                controlLeaseId: globalLease.controlLeaseId,
                controlEpoch: globalLease.controlEpoch,
                definition: {
                    quotaLimitId: 'limit-b2-test',
                    currency: 'USD',
                    maxCostMicros: 5_000_000,
                    quotaScopeIds: ['provider:test-b2'],
                    sourceRef: 'test:b2',
                },
            }, ownerClient);
            await quotaReached;
            const quotaInspect = must(await services.dispatch('server.getReceipt', {
                targetClientCommandId: quotaCmdId,
            }, ownerClient));
            assert.equal(quotaInspect.found, false);
            assert.equal(quotaInspect.missing, false);
            assert.equal(quotaInspect.accepted, true);
            assert.equal(quotaInspect.state, 'executing');
            assert.equal(quotaInspect.inFlight, true);
            releaseQuotaGate();
            const quotaDone = await pendingQuota;
            assert.equal(quotaDone.ok, true);
            services.accountingPort.execute = origAccountingExec;

            // B3: conversations.close on temporary conversation persists receipt BEFORE onConversationClosed finishes -> getReceipt MUST return persisted found=true
            const prepA = must(await services.dispatch('conversations.prepareTemporaryCreate', {}, ownerClient));
            const convA = must(await services.dispatch('conversations.create', {
                clientCommandId: prepA.clientCommandId, retention: { mode: 'temporary' },
            }, ownerClient));
            const closeCmdId = 'b3-close-slow-a';
            const closingPromise = services.dispatch('conversations.close', {
                conversationId: convA.conversationId,
                controlLeaseId: convA.controlLeaseId,
                controlEpoch: convA.controlEpoch,
                clientCommandId: closeCmdId,
            }, ownerClient);
            await closeHookReached;
            const closeReceiptDuringHook = must(await services.dispatch('server.getReceipt', {
                conversationId: convA.conversationId,
                targetClientCommandId: closeCmdId,
            }, ownerClient));
            assert.equal(closeReceiptDuringHook.found, true, JSON.stringify(closeReceiptDuringHook));
            assert.equal(closeReceiptDuringHook.result.ok, true);
            releaseCloseHook();
            assert.equal((await closingPromise).ok, true);

            // L2: same clientCommandId persisted in conv1 AND in-flight in conv2 -> omitted conversationId merges both
            const conv1 = must(await services.dispatch('conversations.create', {
                clientCommandId: 'l2-create-1', retention: { mode: 'archive' },
            }, ownerClient));
            const conv2 = must(await services.dispatch('conversations.create', {
                clientCommandId: 'l2-create-2', retention: { mode: 'archive' },
            }, ownerClient));
            const sharedCmdId = 'l2-shared-cmd-id';
            must(await services.dispatch('conversations.update', {
                conversationId: conv1.conversationId,
                controlLeaseId: conv1.controlLeaseId,
                controlEpoch: conv1.controlEpoch,
                expectedRevision: 1,
                clientCommandId: sharedCmdId,
                options: { parameters: { temperature: 0.2 } },
            }, ownerClient));
            const origAuth = runtime.authorizeConversationWrite.bind(runtime);
            let releaseL2;
            let enterL2;
            const reachedL2 = new Promise(r => { enterL2 = r; });
            const gateL2 = new Promise(r => { releaseL2 = r; });
            runtime.authorizeConversationWrite = async (...args) => {
                enterL2();
                await gateL2;
                return origAuth(...args);
            };
            const slowConv2 = services.dispatch('conversations.compact', {
                conversationId: conv2.conversationId,
                controlLeaseId: conv2.controlLeaseId,
                controlEpoch: conv2.controlEpoch,
                clientCommandId: sharedCmdId,
                mode: 'manual',
            }, ownerClient);
            await reachedL2;
            const merged = must(await services.dispatch('server.getReceipt', {
                targetClientCommandId: sharedCmdId,
            }, ownerClient));
            assert.equal(merged.found, false);
            assert.equal(merged.scopeMismatch, true);
            assert.equal(merged.inFlight, true);
            assert.deepEqual(merged.matchedConversationIds, [conv1.conversationId, conv2.conversationId].sort());
            assert.deepEqual(merged.inFlightConversationIds, [conv2.conversationId]);
            releaseL2();
            await slowConv2;
            runtime.authorizeConversationWrite = origAuth;
        } finally {
            await services.close();
            await runtime.close();
            await store.close();
        }
    });
});

test('runs.resume allows lowering maxOutputTokens or switching to smaller model within frozen ceiling, and surfaces E_CURRENCY_MISMATCH (not E_BUDGET_CONFLICT) when pricing is declared mid-run', async () => {
    await withTempDir('sandbox-polish-1211-h1h2-', async root => {
        const sentRequests = [];
        let callNo = 0;
        const mockApi = http.createServer((req, res) => {
            if (req.method === 'GET' && req.url?.includes('/models')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    object: 'list',
                    data: [
                        {
                            id: 'big-model', object: 'model', context_window: 128000, max_output_tokens: 32768,
                            input_modalities: ['text'], output_modalities: ['text'],
                            architecture: { input_modalities: ['text'], output_modalities: ['text'], modality: 'text->text' },
                            supported_parameters: ['max_tokens'],
                        },
                        {
                            id: 'small-model', object: 'model', context_window: 32000, max_output_tokens: 4096,
                            input_modalities: ['text'], output_modalities: ['text'],
                            architecture: { input_modalities: ['text'], output_modalities: ['text'], modality: 'text->text' },
                            supported_parameters: ['max_tokens'],
                        },
                    ],
                }));
                return;
            }
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                callNo += 1;
                const parsed = JSON.parse(body);
                sentRequests.push(parsed);
                // Calls 1 & 2 pause (length); call 3 completes; call 4 pauses for H2 currency test
                const finishReason = (callNo === 1 || callNo === 2 || callNo === 4) ? 'length' : 'stop';
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    id: `chatcmpl-h1h2-${callNo}`,
                    object: 'chat.completion',
                    model: parsed.model,
                    choices: [{ index: 0, message: { role: 'assistant', content: `resp-${callNo}` }, finish_reason: finishReason }],
                    usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
                }));
            });
        });
        await new Promise(r => mockApi.listen(0, '127.0.0.1', r));
        const { port } = mockApi.address();

        let store;
        let runtime;
        let services;
        try {
            store = await openAgentStore({ dataDir: join(root, 'store') });
            runtime = createAgentRuntime({ store, cleanupGraceMs: 30 });
            const { catalogPort } = createSqliteConfigurationPorts(store.persistent);
            services = await createAgentServices({
                store, runtime, catalogPort, sharedServices: [],
                authority: {
                    dataDir: root, runtimeDir: join(root, 'runtime'), principalId: ownerClient.principalId,
                    credentialRef: 'polish-1211-h1h2', secret: Buffer.alloc(32), endpoint: 'polish-1211-h1h2',
                },
            });
            const globalLease = must(await services.dispatch('server.claimControl', {
                scope: 'server', clientCommandId: 'h1h2-claim-1',
            }, ownerClient));
            const baseProfile = newProfile({
                profileId: 'prof-h1h2',
                label: 'H1H2 Profile',
                protocol: 'compatible_chat',
                baseUrl: `http://127.0.0.1:${port}/v1`,
                modelId: 'big-model',
            });
            const profile = {
                ...baseProfile,
                routePolicy: { ...baseProfile.routePolicy, allowedModels: ['big-model', 'small-model'] },
            };
            must(await services.dispatch('profiles.put', {
                clientCommandId: 'h1h2-put-prof', expectedRevision: 0,
                controlLeaseId: globalLease.controlLeaseId, controlEpoch: globalLease.controlEpoch, profile,
            }, ownerClient));
            must(await services.dispatch('models.refresh', {
                clientCommandId: 'h1h2-refresh-1',
                controlLeaseId: globalLease.controlLeaseId, controlEpoch: globalLease.controlEpoch, profileId: 'prof-h1h2',
            }, ownerClient));

            // H1a & H1b: Start with big-model maxOutputTokens=16384 -> pause -> lower to 1024 -> resume sends 1024 -> pause -> switch to small-model (max 4096) with 2048 -> resume succeeds with 2048
            const conv = must(await services.dispatch('conversations.create', {
                clientCommandId: 'h1-conv-1', retention: { mode: 'archive' },
                options: { profileId: 'prof-h1h2', modelId: 'big-model', parameters: { maxOutputTokens: 16384 } },
            }, ownerClient));
            const owner = { conversationId: conv.conversationId, controlLeaseId: conv.controlLeaseId, controlEpoch: conv.controlEpoch };
            const r1 = must(await services.dispatch('runs.startInteractive', {
                ...owner, clientCommandId: 'h1-run-1', input: { text: 'h1 start' },
            }, ownerClient));
            const p1 = await waitRun(services, ownerClient, owner.conversationId, r1.runId, r => r.state === 'paused' || r.state === 'failed');
            assert.equal(p1.state, 'paused');
            assert.equal(sentRequests[0].max_tokens, 16384);

            // Lower to 1024
            const c1 = must(await services.dispatch('conversations.get', { conversationId: owner.conversationId }, ownerClient));
            must(await services.dispatch('conversations.update', {
                ...owner, clientCommandId: 'h1-upd-1024', expectedRevision: c1.revision,
                options: { parameters: { maxOutputTokens: 1024 } },
            }, ownerClient));
            must(await services.dispatch('runs.resume', {
                ...owner, runId: r1.runId, expectedRunEpoch: p1.runEpoch, expectedHistoryEpoch: c1.historyEpoch,
                clientCommandId: 'h1-resume-1024',
            }, ownerClient));
            const p2 = await waitRun(services, ownerClient, owner.conversationId, r1.runId, r => r.runEpoch > p1.runEpoch && (r.state === 'paused' || r.state === 'failed'));
            assert.equal(p2.state, 'paused', JSON.stringify(p2));
            assert.equal(sentRequests[1].max_tokens, 1024);

            // Switch to small-model (max 4096) with 2048 -> must succeed (not E_CONTEXT_LIMIT)
            const c2 = must(await services.dispatch('conversations.get', { conversationId: owner.conversationId }, ownerClient));
            must(await services.dispatch('conversations.update', {
                ...owner, clientCommandId: 'h1-upd-small', expectedRevision: c2.revision,
                options: { modelId: 'small-model', parameters: { maxOutputTokens: 2048 } },
            }, ownerClient));
            must(await services.dispatch('runs.resume', {
                ...owner, runId: r1.runId, expectedRunEpoch: p2.runEpoch, expectedHistoryEpoch: c2.historyEpoch,
                clientCommandId: 'h1-resume-small',
            }, ownerClient));
            const done1 = await waitRun(services, ownerClient, owner.conversationId, r1.runId, r => r.state === 'succeeded' || r.state === 'failed');
            assert.equal(done1.state, 'succeeded', JSON.stringify(done1));
            assert.equal(sentRequests[2].model, 'small-model');
            assert.equal(sentRequests[2].max_tokens, 2048);
            assert.equal((await services.accountingPort.read(r1.runId)).budget.maxOutputTokens, 16384);

            // H2: metered unpriced (XXX) paused -> declare USD pricing -> resume MUST fail cleanly with E_CURRENCY_MISMATCH (NOT E_BUDGET_CONFLICT) with zero outbound call
            const r2 = must(await services.dispatch('runs.startInteractive', {
                ...owner, clientCommandId: 'h2-run-1', input: { text: 'h2 unpriced' },
            }, ownerClient));
            const pH2 = await waitRun(services, ownerClient, owner.conversationId, r2.runId, r => r.state === 'paused' || r.state === 'failed');
            assert.equal(pH2.state, 'paused');
            assert.equal((await services.accountingPort.read(r2.runId)).budget.currency, 'XXX');

            const beforeDeclare = must(await services.dispatch('models.get', {
                profileId: 'prof-h1h2', modelId: 'small-model',
            }, ownerClient));
            const nowIso = new Date().toISOString();
            const expIso = new Date(Date.now() + 3600_000).toISOString();
            const entryWithUsd = {
                ...beforeDeclare.entry,
                pricing: {
                    status: 'supported',
                    source: 'manual',
                    sourceRef: 'test:h2-declared',
                    version: 'v-h2-usd',
                    confidence: 'declared',
                    observedAt: nowIso,
                    expiresAt: expIso,
                    scope: beforeDeclare.entry.maxOutputTokens.scope,
                    value: {
                        priceVersion: 'v-h2-usd',
                        currency: 'USD',
                        unitTokens: 1_000_000,
                        inputUncached: 100_000,
                        inputCacheRead: null,
                        inputCacheWrite: null,
                        output: 200_000,
                        coversAllParameters: true,
                        sourceRef: 'test:h2-declared',
                        validFrom: nowIso,
                        expiresAt: expIso,
                    },
                },
            };
            must(await services.dispatch('models.declare', {
                clientCommandId: 'h2-declare-usd',
                controlLeaseId: globalLease.controlLeaseId,
                controlEpoch: globalLease.controlEpoch,
                profileId: 'prof-h1h2',
                expectedCatalogVersion: beforeDeclare.catalogVersion,
                entry: entryWithUsd,
            }, ownerClient));
            const callsBeforeH2Resume = sentRequests.length;
            const cH2 = must(await services.dispatch('conversations.get', { conversationId: owner.conversationId }, ownerClient));
            must(await services.dispatch('runs.resume', {
                ...owner, runId: r2.runId, expectedRunEpoch: pH2.runEpoch, expectedHistoryEpoch: cH2.historyEpoch,
                clientCommandId: 'h2-resume-after-usd',
            }, ownerClient));
            const failedH2 = await waitRun(services, ownerClient, owner.conversationId, r2.runId, r => r.state === 'failed' || r.state === 'succeeded');
            assert.equal(failedH2.state, 'failed');
            assert.equal(failedH2.failure?.error?.code, 'E_CURRENCY_MISMATCH', JSON.stringify(failedH2));
            assert.equal(failedH2.failure?.acceptance, 'not_sent');
            assert.equal(sentRequests.length, callsBeforeH2Resume);
        } finally {
            await services?.close();
            await runtime?.close();
            await store?.close();
            await new Promise(r => mockApi.close(r));
        }
    });
});

test('MemoryStore.findReceiptConversations sorts before slicing, clamps invalid/NaN limits, and validates query', async () => {
    const mem = new MemoryStore();
    for (const cid of ['c-5', 'c-4', 'c-3', 'c-2', 'c-1']) {
        await mem.commitTransition({
            expected: [],
            receipt: {
                key: { principalId: 'p1', clientId: 'cl1', conversationId: cid, clientCommandId: 'cmd-sort' },
                operationHash: 'h',
                result: { ok: true, data: { cid } },
                createdAt: new Date().toISOString(),
            },
        });
    }
    assert.deepEqual(
        await mem.findReceiptConversations({ principalId: 'p1', clientId: 'cl1', clientCommandId: 'cmd-sort', limit: 2 }),
        ['c-1', 'c-2'],
    );
    const nanLimited = await mem.findReceiptConversations({ principalId: 'p1', clientId: 'cl1', clientCommandId: 'cmd-sort', limit: Number.NaN });
    assert.deepEqual(nanLimited, ['c-1', 'c-2', 'c-3', 'c-4', 'c-5']);
    assert.deepEqual(await mem.findReceiptConversations(null), []);
    await mem.close();
});

test('TerminalEventNotifier falls back to reason on empty/invalid stopReason, and AgentClient preserves inFlight across deadline cutoff and aborts backoff on close()', async () => {
    await withTempDir('sandbox-polish-1211-m3m4-', async root => {
        const notifier = createTerminalEventNotifier({
            dataDir: root,
            sinks: {},
            resolveMeta: async (conversationId, runId) => ({
                conversationId, runId, callerHost: 'antigravity', callerConversationId: 'conv-m3',
                modelId: 'm', profileId: 'p', artifactCount: 0,
            }),
        });
        try {
            notifier.observe({
                cursor: '1', type: 'run.paused', conversationId: 'c-m3', runId: 'run-empty-sr', runEpoch: 1,
                occurredAt: new Date().toISOString(), payload: { stopReason: '   ', reason: 'FALLBACK_EMPTY' },
            });
            notifier.observe({
                cursor: '2', type: 'run.paused', conversationId: 'c-m3', runId: 'run-obj-sr', runEpoch: 1,
                occurredAt: new Date().toISOString(), payload: { stopReason: { bad: true }, reason: 'FALLBACK_OBJ' },
            });
            await notifier.flush();
            const records = (await readFile(join(root, 'runtime', 'run-terminal-events.jsonl'), 'utf8'))
                .trim().split(/\r?\n/).map(line => JSON.parse(line));
            assert.equal(records.find(r => r.payload.runId === 'run-empty-sr')?.payload.stopReason, 'FALLBACK_EMPTY');
            assert.equal(records.find(r => r.payload.runId === 'run-obj-sr')?.payload.stopReason, 'FALLBACK_OBJ');
        } finally {
            await notifier.close();
        }
    });

    // M4a: default recovery read timeout (server.getReceipt / prepareTemporaryCreate = 10s)
    const timeouts = [];
    const clientTimeoutCheck = new AgentClient({ dataDir: tmpdir(), clientId: 'm4-timeout-check' });
    clientTimeoutCheck.connect = async () => clientTimeoutCheck;
    clientTimeoutCheck.control = {
        connected: true,
        async request(method, _params, opts) {
            timeouts.push({ method, timeoutMs: opts.timeoutMs });
            if (method === 'conversations.prepareTemporaryCreate') {
                return { ok: true, data: { clientCommandId: 'tmp-1', expiresAt: new Date(Date.now() + 60_000).toISOString() } };
            }
            return { ok: true, data: { found: false, missing: true } };
        },
        close() {},
    };
    await clientTimeoutCheck.request('server.getReceipt', { targetClientCommandId: 'x' });
    await clientTimeoutCheck.request('conversations.prepareTemporaryCreate');
    await clientTimeoutCheck.request('server.info');
    assert.equal(timeouts.find(t => t.method === 'server.getReceipt')?.timeoutMs, 10_000);
    assert.equal(timeouts.find(t => t.method === 'conversations.prepareTemporaryCreate')?.timeoutMs, 10_000);
    assert.equal(timeouts.find(t => t.method === 'server.info')?.timeoutMs, 3_000);
    await clientTimeoutCheck.close();

    // M4b: deadline cutoff after observing inFlight MUST still report details.inFlight = true
    const clientDeadline = new AgentClient({
        dataDir: tmpdir(), clientId: 'm4-deadline', requestTimeoutMs: 60,
        deadlineAt: new Date(Date.now() + 180).toISOString(),
    });
    clientDeadline.connect = async () => clientDeadline;
    clientDeadline.control = {
        connected: true,
        async request(method) {
            if (method === 'conversations.create') {
                throw new AgentFault('IPC_TIMEOUT', 'timed out', undefined, true, true);
            }
            if (method === 'server.getReceipt') {
                return { ok: true, data: { found: false, missing: false, accepted: true, state: 'executing', inFlight: true } };
            }
            return { ok: true, data: {} };
        },
        close() {},
    };
    const cutoffRes = await clientDeadline.request('conversations.create', {
        clientCommandId: 'm4-cutoff-cmd', retention: { mode: 'archive' },
    });
    assert.equal(cutoffRes.ok, false);
    assert.equal(cutoffRes.error.code, 'RECEIPT_UNKNOWN');
    assert.equal(cutoffRes.error.details.inFlight, true);
    await clientDeadline.close();

    // M4c: close() during inFlight backoff delay must wake immediately (< 200ms)
    const clientAbort = new AgentClient({ dataDir: tmpdir(), clientId: 'm4-abort', requestTimeoutMs: 60 });
    clientAbort.connect = async () => clientAbort;
    let getReceiptCalls = 0;
    clientAbort.control = {
        connected: true,
        async request(method) {
            if (method === 'conversations.create') {
                throw new AgentFault('IPC_TIMEOUT', 'timed out', undefined, true, true);
            }
            if (method === 'server.getReceipt') {
                getReceiptCalls += 1;
                if (getReceiptCalls === 1) {
                    setTimeout(() => { void clientAbort.close(); }, 30);
                }
                return { ok: true, data: { found: false, missing: true, inFlight: true } };
            }
            return { ok: true, data: {} };
        },
        close() {},
    };
    const t0 = Date.now();
    const abortedRes = await clientAbort.request('conversations.create', {
        clientCommandId: 'm4-abort-cmd', retention: { mode: 'archive' },
    });
    const elapsed = Date.now() - t0;
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.error.code, 'RECEIPT_UNKNOWN');
    assert.equal(abortedRes.error.details.inFlight, true);
    assert.ok(elapsed < 220, `Expected close() to abort backoff quickly, took ${elapsed}ms`);
});

test('results.ts, run-view.ts, and protocol.ts surface 1.20.11 RECEIPT_UNKNOWN / scopeMismatch / truncation guidance', () => {
    const failLines = rpcFailureLines({
        ok: false,
        error: {
            code: 'RECEIPT_UNKNOWN',
            message: '原写命令的回执待确认',
            mayHaveStarted: true,
            retryable: true,
            details: {
                inFlight: true,
                reason: '原写命令仍在服务端处理中',
                recoveryMethod: 'server.getReceipt',
                recoveryParams: { targetClientCommandId: 'cmd-r1', conversationId: 'conv-r1' },
            },
        },
    }).join('\n');
    assert.match(failLines, /仍在服务端处理中/);
    assert.match(failLines, /targetClientCommandId/);
    assert.match(failLines, /conv-r1/);

    const receiptMd = agentResultMarkdown('server.getReceipt', {
        ok: true,
        data: {
            found: false,
            missing: true,
            scopeMismatch: true,
            inFlight: true,
            matchedConversationIds: ['conv-a', 'conv-b'],
            inFlightConversationIds: ['conv-b'],
            hint: '请补充 conversationId 重新查询',
        },
    });
    assert.match(receiptMd, /作用域提示.*conv-a、conv-b/);
    assert.match(receiptMd, /进行中会话：conv-b/);
    assert.match(receiptMd, /仍在服务端处理中/);

    const truncLines = runFailureLines({ state: 'paused', stopReason: 'PROVIDER_TRUNCATED' }).join('\n');
    assert.match(truncLines, /下一条新任务生效/);
    assert.match(truncLines, /继续原任务仍沿用原冻结上限/);

    const described = describeMethodSpec('server.getReceipt');
    assert.match(String(described.description), /scopeMismatch/);
    assert.equal(described.usage?.example?.conversationId, '<cid>');
});
