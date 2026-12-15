import assert from 'node:assert/strict';
import test from 'node:test';
import { describeMethodSpec, validateParams } from '../../../src/agent-server/protocol.js';
import { AgentClient, defaultReadTimeoutMs, defaultWriteTimeoutMs } from '../../../src/agent-client/client.js';
import { validateAgentCallParams } from '../../../src/tools/agent.js';

test('conversations.create accepts top-level title and normalizes into options.title', () => {
    const parsed = validateParams('conversations.create', {
        clientCommandId: 'cmd-title-1',
        retention: { mode: 'archive' },
        title: '顶层标题',
        options: { profileId: 'p1', modelId: 'm1' },
    });
    assert.equal('title' in parsed, false);
    assert.deepEqual(parsed.options, { profileId: 'p1', modelId: 'm1', title: '顶层标题' });

    const same = validateParams('conversations.create', {
        clientCommandId: 'cmd-title-2',
        retention: { mode: 'archive' },
        title: '一致标题',
        options: { title: '一致标题' },
    });
    assert.equal(same.options.title, '一致标题');

    assert.throws(() => validateParams('conversations.create', {
        clientCommandId: 'cmd-title-3',
        retention: { mode: 'archive' },
        title: '标题A',
        options: { title: '标题B' },
    }), (error) => error?.code === 'INVALID_PARAMS');

    const desc = describeMethodSpec('conversations.create');
    assert.equal(desc.fields.title?.type, 'string');
    assert.equal(desc.fields.title?.required, false);

    const mcpParsed = validateAgentCallParams('conversations.create', {
        retention: { mode: 'temporary' },
        title: '临时顶层标题',
    });
    assert.equal(mcpParsed.options.title, '临时顶层标题');
    assert.equal('clientCommandId' in mcpParsed, false);
});

test('AgentClient tiered default read/write timeouts avoid self-timeout while respecting explicit requestTimeoutMs', () => {
    assert.equal(defaultReadTimeoutMs('server.info', {}), 10_000);
    assert.equal(defaultReadTimeoutMs('usage.overview', {}), 20_000);
    assert.equal(defaultReadTimeoutMs('server.readBatch', {}), 20_000);
    assert.equal(defaultReadTimeoutMs('conversations.export', {}), 20_000);
    assert.equal(defaultReadTimeoutMs('models.list', {}), 20_000);
    assert.equal(defaultReadTimeoutMs('events.read', { waitMs: 30_000 }), 35_000);
    assert.equal(defaultReadTimeoutMs('conversations.countTokens', { timeoutMs: 40_000 }), 45_000);
    assert.equal(defaultReadTimeoutMs('conversations.countTokens', {}, 500), 500);
    assert.equal(defaultReadTimeoutMs('events.read', {}, 500), 500);
    assert.equal(defaultReadTimeoutMs('usage.overview', {}, 80), 80);

    assert.equal(defaultWriteTimeoutMs('conversations.update', {}), 15_000);
    assert.equal(defaultWriteTimeoutMs('models.refresh', {}), 60_000);
    assert.equal(defaultWriteTimeoutMs('conversations.references.prepare', {}), 60_000);
    assert.equal(defaultWriteTimeoutMs('conversations.compact', {}), 60_000);
    assert.equal(defaultWriteTimeoutMs('server.shutdown', { graceMs: 30_000 }), 40_000);
    assert.equal(defaultWriteTimeoutMs('server.shutdown', { graceMs: 0 }), 15_000);
    assert.equal(defaultWriteTimeoutMs('models.refresh', {}, 120), 120);
});

test('AgentClient caches observed runEpoch from responses/notifications and injects it into runs.cancel/interrupt without fetching fresh epoch', async () => {
    const client = new AgentClient({ dataDir: 'C:/tmp/non-existent-dir-epoch-test', clientId: 'test-epoch-client' });
    const captured = [];
    client.sendCommand = async (record, params) => {
        captured.push({ method: record.method, params: structuredClone(params) });
        if (record.method === 'runs.startInteractive') {
            return { ok: true, data: { conversationId: 'conv-1', runId: 'run-1', runEpoch: 3, state: 'running' } };
        }
        return { ok: true, data: { state: 'cancelled', runEpoch: params.expectedRunEpoch } };
    };

    const started = await client.request('runs.startInteractive', {
        conversationId: 'conv-1',
        clientCommandId: 'cmd-start-1',
        input: { text: 'hello' },
    });
    assert.equal(started.ok, true);
    assert.equal(client.getObservedRunEpoch('conv-1', 'run-1'), 3);

    await client.request('runs.cancel', {
        conversationId: 'conv-1',
        runId: 'run-1',
        clientCommandId: 'cmd-cancel-1',
    });
    assert.equal(captured.at(-1)?.method, 'runs.cancel');
    assert.equal(captured.at(-1)?.params.expectedRunEpoch, 3);

    await client.request('runs.interrupt', {
        conversationId: 'conv-1',
        runId: 'run-1',
        expectedRunEpoch: 2,
        clientCommandId: 'cmd-int-1',
    });
    assert.equal(captured.at(-1)?.params.expectedRunEpoch, 2);

    await client.request('runs.cancel', {
        conversationId: 'conv-1',
        runId: 'run-unseen',
        clientCommandId: 'cmd-cancel-2',
    });
    assert.equal(captured.at(-1)?.params.expectedRunEpoch, undefined);

    await client.close();
    assert.equal(client.getObservedRunEpoch('conv-1', 'run-1'), undefined);
});

test('AgentClient preserves first effective expectedRunEpoch on idempotent cancel/interrupt replay and still rejects explicit conflicts', async () => {
    const client = new AgentClient({ dataDir: 'C:/tmp/non-existent-dir-epoch-replay', clientId: 'test-epoch-replay' });
    const captured = [];
    client.sendCommand = async (record, params) => {
        record.submitted = true;
        captured.push({ method: record.method, params: structuredClone(params) });
        if (record.method === 'runs.startInteractive') {
            return { ok: true, receiptId: 'rcpt-start', data: { conversationId: 'conv-r1', runId: 'run-r1', runEpoch: 2, state: 'running' } };
        }
        if (record.method === 'runs.cancel') {
            // Simulates server advancing epoch from 2 -> 3 upon entering stopping
            return { ok: true, receiptId: 'rcpt-cancel-1', data: { conversationId: 'conv-r1', runId: 'run-r1', runEpoch: 3, state: 'stopping' } };
        }
        if (record.method === 'runs.interrupt') {
            return { ok: true, receiptId: 'rcpt-int-1', data: { conversationId: 'conv-r1', runId: 'run-r1', runEpoch: 4, state: 'paused' } };
        }
        return { ok: true, data: {} };
    };

    await client.request('runs.startInteractive', { conversationId: 'conv-r1', clientCommandId: 'cmd-s1', input: { text: 'hi' } });
    assert.equal(client.getObservedRunEpoch('conv-r1', 'run-r1'), 2);

    // 1. First cancel omits expectedRunEpoch -> uses 2, response advances observed epoch to 3
    const firstCancel = await client.request('runs.cancel', { conversationId: 'conv-r1', runId: 'run-r1', clientCommandId: 'cmd-c-same' });
    assert.equal(firstCancel.ok, true);
    assert.equal(firstCancel.receiptId, 'rcpt-cancel-1');
    assert.equal(captured.at(-1).params.expectedRunEpoch, 2);
    assert.equal(client.getObservedRunEpoch('conv-r1', 'run-r1'), 3);

    // 2. Identical replay with omitted expectedRunEpoch MUST reuse original epoch 2 and return cached receipt (NOT COMMAND_CONFLICT!)
    const replayCancel = await client.request('runs.cancel', { conversationId: 'conv-r1', runId: 'run-r1', clientCommandId: 'cmd-c-same' });
    assert.equal(replayCancel.ok, true);
    assert.equal(replayCancel.receiptId, 'rcpt-cancel-1');
    assert.equal(captured.filter(c => c.method === 'runs.cancel').length, 1);

    // 3. Explicit different expectedRunEpoch or different method or changed reason with same clientCommandId MUST still reject COMMAND_CONFLICT
    const explicitConflict = await client.request('runs.cancel', { conversationId: 'conv-r1', runId: 'run-r1', expectedRunEpoch: 3, clientCommandId: 'cmd-c-same' });
    assert.equal(explicitConflict.ok, false);
    assert.equal(explicitConflict.error.code, 'COMMAND_CONFLICT');

    const methodConflict = await client.request('runs.interrupt', { conversationId: 'conv-r1', runId: 'run-r1', clientCommandId: 'cmd-c-same' });
    assert.equal(methodConflict.ok, false);
    assert.equal(methodConflict.error.code, 'COMMAND_CONFLICT');

    const reasonConflict = await client.request('runs.cancel', { conversationId: 'conv-r1', runId: 'run-r1', reason: 'other', clientCommandId: 'cmd-c-same' });
    assert.equal(reasonConflict.ok, false);
    assert.equal(reasonConflict.error.code, 'COMMAND_CONFLICT');

    // 4. Same idempotent replay protection covers runs.interrupt (3 -> 4)
    const firstInt = await client.request('runs.interrupt', { conversationId: 'conv-r1', runId: 'run-r1', clientCommandId: 'cmd-i-same' });
    assert.equal(firstInt.ok, true);
    assert.equal(captured.at(-1).params.expectedRunEpoch, 3);
    assert.equal(client.getObservedRunEpoch('conv-r1', 'run-r1'), 4);
    const replayInt = await client.request('runs.interrupt', { conversationId: 'conv-r1', runId: 'run-r1', clientCommandId: 'cmd-i-same' });
    assert.equal(replayInt.ok, true);
    assert.equal(replayInt.receiptId, 'rcpt-int-1');

    // 5. First cancel submitted with unseen epoch (undefined) stays undefined on replay even after epoch is observed later
    const unseenFirst = await client.request('runs.cancel', { conversationId: 'conv-r1', runId: 'run-unseen-2', clientCommandId: 'cmd-unseen-same' });
    assert.equal(unseenFirst.ok, true);
    assert.equal(captured.at(-1).params.expectedRunEpoch, undefined);
    // Simulate later observation via runs.startInteractive
    await client.request('runs.startInteractive', { conversationId: 'conv-r1', clientCommandId: 'cmd-s2', input: { text: 'later' } });
    const unseenReplay = await client.request('runs.cancel', { conversationId: 'conv-r1', runId: 'run-unseen-2', clientCommandId: 'cmd-unseen-same' });
    assert.equal(unseenReplay.ok, true);
    assert.equal(unseenReplay.receiptId, 'rcpt-cancel-1');

    await client.close();
});
