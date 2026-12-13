import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { startAgentServer } from '../../../dist/agent-server/main.js';
import { AgentClient } from '../../../dist/agent-client/client.js';
import { newProfile } from '../../../dist/agent-server/profiles/profile-store.js';

async function withTempDir(fn) {
    const dir = await fs.mkdtemp(join(tmpdir(), 'sandbox-terminal-e2e-1210-'));
    try { return await fn(dir); }
    finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

test('compiled startAgentServer exposes terminalEvents, runtimeInputLimits, server.describeMethod, budgets.listLimits, and server.readBatch', async () => {
    await withTempDir(async dir => {
        const started = await startAgentServer({ dataDir: dir, idleTimeoutMs: 60_000 });
        const client = new AgentClient({ dataDir: dir, clientId: 'test-1210-e2e-client' });
        try {
            const info = await client.request('server.info', {});
            assert.equal(info.ok, true, JSON.stringify(info));
            assert.equal(info.data.capabilities.terminalEventNotify, true);
            assert.equal(info.data.runtimeInputLimits.runCommandStdinMaxBytes, 262144);
            assert.equal(info.data.runtimeInputLimits.writeFileExpectedVersionOptionalForCreate, true);
            assert.ok(typeof info.data.terminalEvents?.logPath === 'string' && info.data.terminalEvents.logPath.endsWith('run-terminal-events.jsonl'));

            const described = await client.request('server.describeMethod', { method: 'runs.startInteractive' });
            assert.equal(described.ok, true, JSON.stringify(described));
            assert.equal(described.data.method, 'runs.startInteractive');
            assert.ok(described.data.fields.onTerminalEvent);

            const limits = await client.request('budgets.listLimits', {});
            assert.equal(limits.ok, true, JSON.stringify(limits));
            assert.deepEqual(limits.data.items, []);
            assert.equal(limits.data.total, 0);

            const batch = await client.request('server.readBatch', {
                requests: [
                    { method: 'server.describeMethod', params: { method: 'models.get' } },
                    { method: 'budgets.listLimits', params: {} },
                ],
            });
            assert.equal(batch.ok, true, JSON.stringify(batch));
            assert.equal(batch.data.results.length, 2);
            assert.equal(batch.data.results[0].result.ok, true);
            assert.equal(batch.data.results[1].result.ok, true);
        } finally {
            await client.close();
            await started.close();
        }
    });
});

async function waitForRunTerminal(client, conversationId, runId, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await client.request('runs.get', { conversationId, runId });
        if (res.ok && ['succeeded', 'failed', 'cancelled', 'paused', 'outcome_unknown'].includes(res.data?.state)) {
            return res.data;
        }
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for terminal run ${runId}`);
}

test('compiled e2e isolates per-run onTerminalEvent, rejects unauthorized CONTROL_REQUIRED without polluting, and closes cleanly', async () => {
    await withTempDir(async dir => {
        const receivedHooks = [];
        const hookServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                receivedHooks.push(JSON.parse(body));
                res.writeHead(200);
                res.end('ok');
            });
        });
        await new Promise(resolveListen => hookServer.listen(0, '127.0.0.1', resolveListen));
        const { port: hookPort } = hookServer.address();
        let started;
        let ownerClient;
        let intruderClient;
        try {
            await fs.writeFile(join(dir, 'event-hooks.json'), JSON.stringify({
                sinks: { default: { type: 'http', url: `http://127.0.0.1:${hookPort}/hook` } },
            }), 'utf8');

            started = await startAgentServer({ dataDir: dir, idleTimeoutMs: 60_000 });
            ownerClient = new AgentClient({ dataDir: dir, clientId: 'e2e-owner-client' });
            intruderClient = new AgentClient({ dataDir: dir, clientId: 'e2e-intruder-client' });

            const globalLease = await ownerClient.request('server.claimControl', {
                clientCommandId: 'claim-global-1',
                scope: 'server',
            });
            assert.equal(globalLease.ok, true, JSON.stringify(globalLease));

            const putProfile = await ownerClient.request('profiles.put', {
                clientCommandId: 'put-profile-1',
                expectedRevision: 0,
                controlLeaseId: globalLease.data.controlLeaseId,
                controlEpoch: globalLease.data.controlEpoch,
                profile: newProfile({
                    profileId: 'prof-e2e-offline',
                    label: 'Offline E2E Profile',
                    protocol: 'compatible_chat',
                    baseUrl: 'http://127.0.0.1:1/v1',
                    modelId: 'mock-model',
                }),
            });
            assert.equal(putProfile.ok, true, JSON.stringify(putProfile));

            const created = await ownerClient.request('conversations.create', {
                clientCommandId: 'create-conv-1',
                retention: { mode: 'archive' },
                callerHost: 'antigravity',
                callerConversationId: 'conv-e2e-owner',
                options: { profileId: 'prof-e2e-offline', modelId: 'mock-model' },
            });
            assert.equal(created.ok, true, JSON.stringify(created));
            const conversationId = created.data.conversationId;
            const convLease = {
                controlLeaseId: created.data.control.controlLeaseId,
                controlEpoch: created.data.control.controlEpoch,
            };

            // Intruder without control lease attempts to start with hijacked notify config -> must fail CONTROL_REQUIRED
            const hijack = await intruderClient.request('runs.startInteractive', {
                conversationId,
                clientCommandId: 'intruder-run-1',
                input: { text: 'hijack' },
                callerHost: 'codex',
                callerConversationId: 'conv-e2e-intruder',
                onTerminalEvent: { enabled: true, topic: 'sandbox.run.hijacked' },
            });
            assert.equal(hijack.ok, false, JSON.stringify(hijack));
            assert.ok(['CONTROL_REQUIRED', 'CONTROL_CONFLICT'].includes(hijack.error?.code), JSON.stringify(hijack.error));

            // Run 1: owner explicitly enables custom topic
            const run1 = await ownerClient.request('runs.startInteractive', {
                conversationId,
                clientCommandId: 'owner-run-1',
                ...convLease,
                input: { text: 'first run' },
                onTerminalEvent: { enabled: true, topic: 'sandbox.run.custom1', traceId: 'trace-e2e-1' },
            });
            assert.equal(run1.ok, true, JSON.stringify(run1));
            const run1Id = run1.data.runId;
            const run1Terminal = await waitForRunTerminal(ownerClient, conversationId, run1Id);
            const hookDeadline = Date.now() + 4000;
            while (receivedHooks.length < 1 && Date.now() < hookDeadline) {
                await new Promise(r => setTimeout(r, 50));
            }
            assert.equal(receivedHooks.length, 1, `Expected 1 hook for run1, got ${JSON.stringify(receivedHooks)}`);
            assert.equal(receivedHooks[0].topic, 'sandbox.run.custom1');
            assert.equal(receivedHooks[0].traceId, 'trace-e2e-1');
            assert.equal(receivedHooks[0].payload.runId, run1Id);
            assert.equal(receivedHooks[0].payload.callerHost, 'antigravity');
            assert.equal(receivedHooks[0].payload.callerConversationId, 'conv-e2e-owner');
            assert.equal(receivedHooks[0].payload.stopReason, run1Terminal.stopReason);
            assert.ok(typeof receivedHooks[0].payload.stopReason === 'string' && receivedHooks[0].payload.stopReason.length > 0,
                `Expected non-empty stopReason in hook envelope, got ${JSON.stringify(receivedHooks[0].payload)}`);

            // Omitting conversationId on server.getReceipt over real IPC must flag scopeMismatch for owner, and stay silent for intruder
            const ownerScopeMiss = await ownerClient.request('server.getReceipt', { targetClientCommandId: 'owner-run-1' });
            assert.equal(ownerScopeMiss.ok, true, JSON.stringify(ownerScopeMiss));
            assert.equal(ownerScopeMiss.data.found, false);
            assert.equal(ownerScopeMiss.data.scopeMismatch, true);
            assert.deepEqual(ownerScopeMiss.data.matchedConversationIds, [conversationId]);
            const intruderScopeMiss = await intruderClient.request('server.getReceipt', { targetClientCommandId: 'owner-run-1' });
            assert.equal(intruderScopeMiss.ok, true, JSON.stringify(intruderScopeMiss));
            assert.equal(intruderScopeMiss.data.found, false);
            assert.equal(intruderScopeMiss.data.scopeMismatch, undefined);
            assert.equal(intruderScopeMiss.data.matchedConversationIds, undefined);

            // Run 2 on same conversation disables hook: must NOT inherit run1 topic or fire hook
            const run2 = await ownerClient.request('runs.startInteractive', {
                conversationId,
                clientCommandId: 'owner-run-2',
                ...convLease,
                input: { text: 'second run' },
                onTerminalEvent: { enabled: false },
            });
            assert.equal(run2.ok, true, JSON.stringify(run2));
            const run2Id = run2.data.runId;
            await waitForRunTerminal(ownerClient, conversationId, run2Id);
            await new Promise(r => setTimeout(r, 250));
            assert.equal(receivedHooks.length, 1, 'Run 2 with enabled=false must not fire external hook or inherit Run 1 config');

            // Verify both runs were written to sanitized JSONL without any hijacked topic
            const jsonlRaw = await fs.readFile(join(dir, 'runtime', 'run-terminal-events.jsonl'), 'utf8');
            const lines = jsonlRaw.trim().split('\n').map(l => JSON.parse(l));
            assert.ok(lines.some(e => e.payload.runId === run1Id && e.topic === 'sandbox.run.custom1'));
            assert.ok(lines.some(e => e.payload.runId === run2Id && e.topic !== 'sandbox.run.custom1'));
            assert.ok(lines.every(e => e.topic !== 'sandbox.run.hijacked'));
        } finally {
            await intruderClient?.close();
            await ownerClient?.close();
            await started?.close();
            await new Promise(resolveClose => hookServer.close(resolveClose));
        }
    });
});
