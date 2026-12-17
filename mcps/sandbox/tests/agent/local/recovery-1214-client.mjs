import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { main } from '../../../src/agent-cli/main.ts';
import { InteractiveCli } from '../../../src/agent-cli/ui.ts';
import { ConversationMonitor, cancelExecution, waitForExecution } from '../../../src/agent-cli/watch.ts';
import { AgentClient } from '../../../src/agent-client/client.ts';
import { AppliedEventCursor } from '../../../src/agent-client/events.ts';
import { compactTailEvents } from '../../../src/agent-server/rpc-observation.ts';

test('pack review: tail text and thought keep complete emoji at a clipping boundary', () => {
    const suffix = 'x'.repeat(14);
    const [event] = compactTailEvents([{ type: 'run.progress', payload: { partial: {
        textDelta: 'start😺' + suffix, thoughtDelta: 'start😺' + suffix.slice(1),
    } } }], { maxDeltaChars: 16 });
    assert.equal(event.payload.partial.textDelta, '…' + suffix);
    assert.equal(event.payload.partial.thoughtDelta, '…😺' + suffix.slice(1));
});
import { eventCursor } from '../../../src/agent-server/event-log.ts';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { presentAgentResult } from '../../../src/tools/agent.ts';

const conversationId = 'fixture-conversation';
const runId = 'fixture-run';
const runEpoch = 4;
const startReceiptId = 'fixture-start-receipt';
const unavailable = { ok: false, error: { code: 'CONNECTION_LOST', message: '只读连接断开', retryable: true, mayHaveStarted: false } };
const run = { conversationId, runId, runEpoch, state: 'running', cleanupState: 'pending' };
const cursor = (sequence, conv = conversationId) => eventCursor({ conversationId: conv, eventGeneration: 'fixture-generation', eventSeq: String(sequence) });
const eventAt = (sequence, payload = {}, conv = conversationId) => ({
    schemaVersion: 1, eventId: `fixture-event-${sequence}`, eventSeq: String(sequence), conversationId: conv,
    runId, runEpoch, occurredAt: '2026-12-17T07:25:00.000Z', type: 'run.progress', payload,
});
const page = (events, nextCursor, hasMore = false) => ({ ok: true, data: { events, nextCursor, hasMore } });
const unknownRetry = { phase: 'retry_backoff', provider: 'gemini', retryAfterMs: 1300, retryNumber: 1, maxRetries: 2,
    operation: 'resubmit', previousAcceptanceUnknown: true };

class MonitorFixture extends EventEmitter {
    eventCursor = new AppliedEventCursor();
    subscriptions = [];
    acks = [];
    unsubscribed = [];
    async subscribeEvents(id, afterCursor) {
        assert.equal(id, conversationId);
        this.subscriptions.push(afterCursor ?? this.eventCursor.get(id));
        return { ok: true, data: { subscriptionId: `fixture-subscription-${this.subscriptions.length}` } };
    }
    async ackEvents(id, appliedCursor, subscriptionId) {
        assert.equal(id, conversationId);
        this.acks.push({ appliedCursor, subscriptionId });
        return { ok: true };
    }
    async unsubscribeEvents(subscriptionId) {
        this.unsubscribed.push(subscriptionId);
        this.emit('unsubscribed', subscriptionId);
        return { ok: true };
    }
}

function cliFixture(context, mode) {
    const source = new MonitorFixture();
    const methods = [];
    let runReads = 0;
    let eventReads = 0;
    let eventApplied;
    const application = new Promise(resolve => { eventApplied = resolve; });
    context.mock.method(AgentClient.prototype, 'request', async (method, params) => {
        methods.push({ method, params });
        if (method === 'conversations.get') return { ok: true, data: { conversationId }, eventCursor: cursor(1) };
        if (method === 'runs.startInteractive') return { ok: true, receiptId: startReceiptId, data: { ...run, runEpoch: 3, state: 'accepted' }, eventCursor: cursor(1) };
        if (method === 'runs.get') {
            if (mode === 'retry') {
                await application;
                return { ok: true, data: { ...run, state: 'succeeded', cleanupState: 'released', resultStatus: 'success' } };
            }
            if (mode === 'disconnect' && ++runReads === 1) return { ok: true, data: run, eventCursor: cursor(2) };
            return unavailable;
        }
        assert.fail(`意外 RPC: ${method}`);
    });
    context.mock.method(AgentClient.prototype, 'subscribeEvents', source.subscribeEvents.bind(source));
    context.mock.method(AgentClient.prototype, 'unsubscribeEvents', source.unsubscribeEvents.bind(source));
    context.mock.method(AgentClient.prototype, 'ackEvents', async (...args) => {
        eventApplied();
        return source.ackEvents(...args);
    });
    context.mock.method(AgentClient.prototype, 'readEvents', async () => mode === 'retry' && eventReads++ === 0
        ? page([eventAt(2, unknownRetry)], cursor(2))
        : page([], cursor(mode === 'retry' ? 2 : 1)));
    return { methods };
}

async function runCli(extra = []) {
    let output = '';
    let errors = '';
    const sink = append => new Writable({ write(chunk, _encoding, callback) { append(String(chunk)); callback(); } });
    const code = await main(['exec', '--client-id', 'offline-cli-fixture', '--conversation', conversationId, '--text', '合成输入', ...extra], {
        stdin: Readable.from([]), stdout: sink(value => { output += value; }), stderr: sink(value => { errors += value; }),
    });
    return { code, output, errors };
}

test('⑳ exec JSONL preserves start identity and latest confirmed run after a read disconnect', async context => {
    const { methods } = cliFixture(context, 'disconnect');
    const result = await runCli(['--format', 'jsonl']);
    const record = JSON.parse(result.output.trim());
    assert.equal(record.type, 'cli.result');
    assert.equal(record.ok, false);
    assert.equal(record.error.code, 'CONNECTION_LOST');
    assert.equal(record.data.conversationId, conversationId);
    assert.equal(record.data.runId, runId);
    assert.equal(record.data.startReceiptId, startReceiptId);
    assert.equal(record.data.run.runEpoch, runEpoch);
    assert.equal(record.data.run.state, 'running');
    assert.equal(methods.filter(item => item.method === 'runs.startInteractive').length, 1);
    assert.equal(methods.some(item => item.method === 'runs.cancel'), false);
});

test('⑳ failed first read leaves the original run recoverable in plain CLI output', async context => {
    const { methods } = cliFixture(context, 'first-read');
    const result = await runCli();
    assert.match(result.errors, /fixture-conversation/);
    assert.match(result.errors, /fixture-run/);
    assert.match(result.errors, /fixture-start-receipt/);
    assert.match(result.errors, /上次确认/);
    assert.equal(methods.filter(item => item.method === 'runs.startInteractive').length, 1);
});

test('⑳ wait failure or detach retains the requested run; cancellation never guesses an epoch', async () => {
    const client = new MonitorFixture();
    const calls = [];
    client.request = async (method, params) => {
        calls.push({ method, params });
        return method === 'conversations.get' ? { ok: true, data: { conversationId }, eventCursor: cursor(1) } : unavailable;
    };
    client.readEvents = async () => page([], cursor(1));
    const result = await waitForExecution(client, conversationId, runId);
    assert.equal(result.ok, false);
    assert.equal(result.data?.runId, runId);
    assert.equal(result.data?.conversationId, conversationId);
    const cancelled = await cancelExecution(client, conversationId, runId);
    assert.equal(cancelled.error.code, 'STALE_RUN_EPOCH');
    assert.equal(calls.some(item => item.method === 'runs.cancel'), false);
});

test('⑳ detached wait reports the original run without guessing its terminal state', async () => {
    const client = new MonitorFixture();
    const abort = new AbortController();
    client.request = async method => {
        assert.equal(method, 'conversations.get');
        abort.abort();
        return { ok: true, data: { conversationId }, eventCursor: cursor(1) };
    };
    client.readEvents = async () => page([], cursor(1));
    const result = await waitForExecution(client, conversationId, runId, { signal: abort.signal });
    assert.equal(result.error.code, 'FRONTEND_DETACHED');
    assert.equal(result.data?.runId, runId);
    assert.equal(result.data?.run?.state, undefined);
});

test('⑳ cancel sends the already confirmed epoch once and retains the accepted cancellation state on read failure', async () => {
    const client = new MonitorFixture();
    const calls = [];
    client.request = async (method, params) => {
        calls.push({ method, params });
        if (method === 'runs.cancel') return { ok: true, data: { ...run, state: 'stopping', cleanupState: 'running' } };
        assert.equal(method, 'runs.get');
        return unavailable;
    };
    const result = await cancelExecution(client, conversationId, runId, 100, { expectedRunEpoch: 3 });
    assert.equal(result.error.code, 'CONNECTION_LOST');
    assert.equal(result.data?.runId, runId);
    assert.equal(result.data?.run?.state, 'stopping');
    assert.equal(result.data?.run?.cleanupState, 'running');
    assert.deepEqual(calls.map(item => item.method), ['runs.cancel', 'runs.get']);
    assert.equal(calls[0].params.expectedRunEpoch, 3);
});

test('㉑ after an event gap and a failed snapshot, observation resumes on the same conversation without acknowledging the gap', async () => {
    const client = new MonitorFixture();
    const seen = [];
    const reads = [];
    const errors = [];
    const snapshots = [];
    let snapshotReads = 0;
    client.eventCursor.reset(conversationId, cursor(10), '10');
    client.request = async method => {
        assert.equal(method, 'conversations.get');
        snapshotReads += 1;
        if (snapshotReads === 2) {
            assert.equal(client.eventCursor.get(conversationId), cursor(10));
            return unavailable;
        }
        const sequence = snapshotReads === 1 ? 10 : 20;
        return { ok: true, data: { conversationId, eventSeq: String(sequence) }, eventCursor: cursor(sequence) };
    };
    client.readEvents = async () => {
        const observedCursor = client.eventCursor.get(conversationId);
        reads.push(observedCursor);
        if (reads.length === 1) return page([eventAt(11), eventAt(13)], cursor(13));
        if (reads.length === 2) return page([eventAt(21)], cursor(21));
        return page([], cursor(21));
    };
    const monitor = new ConversationMonitor(client, conversationId, {
        event: event => { seen.push(event.eventSeq); if (event.eventSeq === '21') client.emit('recovered'); },
        error: result => { errors.push(result.error?.code); },
        snapshot: snapshot => { snapshots.push(snapshot.eventSeq); },
    });
    try {
        const recovered = once(client, 'recovered', { signal: AbortSignal.timeout(2200) });
        await monitor.start();
        await recovered;
        assert.deepEqual(reads.slice(0, 2), [cursor(10), cursor(20)]);
        assert.deepEqual(seen.slice(0, 2), ['11', '21']);
        assert.deepEqual(snapshots.slice(0, 2), ['10', '20']);
        assert.ok(errors.includes('EVENT_GAP'));
        assert.ok(errors.includes('CONNECTION_LOST'));
        assert.ok(client.acks.every(entry => entry.appliedCursor !== cursor(13)));
    } finally { await monitor.stop(); }
    assert.equal(client.listenerCount('notification'), 0);
    assert.equal(client.listenerCount('eventsDisconnected'), 0);
});

test('㉑ exhausted snapshot retries stop the monitor, keep the original cursor and permit start again', async () => {
    const client = new MonitorFixture();
    const stopped = [];
    let reads = 0;
    let saves = 0;
    let serviceBack = false;
    client.eventCursor.reset(conversationId, cursor(10), '10');
    client.request = async () => {
        saves += 1;
        if (saves === 1 || serviceBack) return { ok: true, data: { conversationId, eventSeq: '10' }, eventCursor: cursor(10) };
        return unavailable;
    };
    client.readEvents = async () => {
        reads += 1;
        if (serviceBack) return page([eventAt(11)], cursor(11));
        return { ok: false, error: { ...unavailable.error, code: 'CURSOR_EXPIRED' } };
    };
    const monitor = new ConversationMonitor(client, conversationId, {
        event: event => client.emit('resumed', event.eventSeq),
        error: result => {
            if (result.error?.code === 'EVENT_RECOVERY_EXHAUSTED') {
                stopped.push(result.error);
                client.emit('exhausted');
            }
        },
    });
    try {
        const exhausted = once(client, 'exhausted', { signal: AbortSignal.timeout(2400) });
        const unsubscribed = once(client, 'unsubscribed', { signal: AbortSignal.timeout(2400) });
        await monitor.start();
        await exhausted;
        await unsubscribed;
        await nextTurn();
        assert.equal(reads, 1);
        assert.equal(saves, 4);
        assert.equal(stopped.length, 1);
        assert.equal(client.eventCursor.get(conversationId), cursor(10));
        assert.deepEqual(client.unsubscribed, ['fixture-subscription-1']);
        assert.equal(client.listenerCount('notification'), 0);
        serviceBack = true;
        const resumed = once(client, 'resumed', { signal: AbortSignal.timeout(1800) });
        await monitor.start();
        assert.deepEqual(await resumed, ['11']);
    } finally { await monitor.stop(); }
});

test('㉑ a successful but unchanged snapshot does not cause a hot loop on the same gap', async () => {
    const client = new MonitorFixture();
    let reads = 0;
    let snapshots = 0;
    client.request = async () => {
        snapshots += 1;
        return { ok: true, data: { conversationId, eventSeq: '10' }, eventCursor: cursor(10) };
    };
    client.readEvents = async () => {
        reads += 1;
        if (reads > 12) throw new Error('事件缺口在无进展的游标上反复请求');
        return page([eventAt(12)], cursor(12));
    };
    const monitor = new ConversationMonitor(client, conversationId, {
        error: result => {
            if (result.error?.code === 'EVENT_RECOVERY_EXHAUSTED') client.emit('exhausted');
            if (result.error?.message?.includes('反复请求')) client.emit('repeated');
        },
    });
    try {
        const outcome = Promise.race([
            once(client, 'exhausted', { signal: AbortSignal.timeout(2400) }).then(() => 'exhausted'),
            once(client, 'repeated', { signal: AbortSignal.timeout(2400) }).then(() => 'repeated'),
        ]);
        await monitor.start();
        assert.equal(await outcome, 'exhausted');
        assert.equal(reads, 1);
        assert.equal(snapshots, 4);
        assert.equal(client.eventCursor.get(conversationId), cursor(10));
        assert.equal(client.acks.length, 0);
    } finally { await monitor.stop(); }
});

test('㉑ snapshot cursor already establishes the first expected event sequence', async () => {
    const applied = new AppliedEventCursor();
    applied.reset(conversationId, cursor(10));
    await assert.rejects(applied.apply(conversationId, page([eventAt(12)], cursor(12)).data, () => {
        assert.fail('不能应用越过 11 的事件');
    }), { code: 'EVENT_GAP' });
    assert.equal(applied.get(conversationId), cursor(10));
});

function receiptFixture() {
    const client = new AgentClient({ clientId: 'fixture-client', dataDir: '.' });
    let response = { ok: true, data: { found: false } };
    const writes = [];
    const receiptQueries = [];
    client.connect = async () => client;
    client.control = {
        connected: true, close() {},
        async request(method, params) {
            if (method === 'server.getReceipt') { receiptQueries.push(params); return response; }
            assert.ok(['runs.interrupt', 'server.claimControl'].includes(method));
            writes.push(params);
            return { ok: false, error: { ...unavailable.error, code: 'RECEIPT_UNKNOWN', mayHaveStarted: true } };
        },
    };
    return { client, writes, receiptQueries, respond: value => { response = value; } };
}

test('㉒ only a final receipt in the same command scope settles the client record, without replay', async () => {
    const { client, writes, receiptQueries, respond } = receiptFixture();
    const writeOptions = { clientCommandId: 'shared-command-id', acquireControl: false, recoverReceipt: false };
    const params = { conversationId, runId, expectedRunEpoch: runEpoch };
    const other = { ...params, conversationId: 'another-conversation' };
    const final = { ok: false, receiptId: 'known-final-receipt', error: { ...unavailable.error, code: 'STALE_RUN_EPOCH' } };
    const original = { ok: true, data: { found: true, result: final } };
    try {
        assert.equal((await client.request('runs.interrupt', params, writeOptions)).error.code, 'RECEIPT_UNKNOWN');
        assert.equal((await client.request('runs.interrupt', other, writeOptions)).error.code, 'RECEIPT_UNKNOWN');
        respond({ ok: true, data: { found: false, inFlight: true } });
        await client.getReceipt(writeOptions.clientCommandId, conversationId);
        assert.equal((await client.request('runs.interrupt', params, writeOptions)).error.code, 'RECEIPT_UNKNOWN');
        respond({ ok: true, data: { found: false, scopeMismatch: true, matchedConversationIds: [conversationId] } });
        await client.getReceipt(writeOptions.clientCommandId);
        assert.equal((await client.request('runs.interrupt', params, writeOptions)).error.code, 'RECEIPT_UNKNOWN');
        respond(original);
        assert.deepEqual(await client.request('server.getReceipt', { targetClientCommandId: writeOptions.clientCommandId, conversationId }), original);
        assert.deepEqual(await client.request('runs.interrupt', params, writeOptions), final);
        assert.equal((await client.request('runs.interrupt', other, writeOptions)).error.code, 'RECEIPT_UNKNOWN');
        assert.equal(writes.length, 2);
        assert.equal(receiptQueries.length, 3);
    } finally { await client.close(); }
    assert.deepEqual(client.closeReport.pendingCommands.map(entry => entry.conversationId), [other.conversationId]);
});

test('㉒ conversation id "server" does not share the server-level command cache key', async () => {
    const { client, writes, respond } = receiptFixture();
    const options = { clientCommandId: 'same-id-across-scopes', acquireControl: false, recoverReceipt: false };
    const conversationParams = { conversationId: 'server', runId, expectedRunEpoch: runEpoch };
    const serverParams = { scope: 'server' };
    try {
        assert.equal((await client.request('runs.interrupt', conversationParams, options)).error.code, 'RECEIPT_UNKNOWN');
        assert.equal((await client.request('server.claimControl', serverParams, options)).error.code, 'RECEIPT_UNKNOWN');
        const final = { ok: true, receiptId: 'server-receipt', data: {} };
        respond({ ok: true, data: { found: true, state: 'completed', result: final } });
        await client.getReceipt(options.clientCommandId);
        assert.deepEqual(await client.request('server.claimControl', serverParams, options), final);
        assert.equal((await client.request('runs.interrupt', conversationParams, options)).error.code, 'RECEIPT_UNKNOWN');
        assert.equal(writes.length, 2);
    } finally { await client.close(); }
    assert.deepEqual(client.closeReport.pendingCommands.map(entry => entry.conversationId), ['server']);
});

test('㉒ confirming one original receipt frees a blocked slot in the same client', async () => {
    const { client, writes, respond } = receiptFixture();
    const params = { conversationId, runId, expectedRunEpoch: runEpoch };
    const send = index => client.request('runs.interrupt', params, { clientCommandId: `fixture-command-${index}`,
        acquireControl: false, recoverReceipt: false });
    try {
        for (let index = 0; index < 1024; index += 1) assert.equal((await send(index)).error.code, 'RECEIPT_UNKNOWN');
        assert.equal((await send(1024)).error.code, 'BACKPRESSURE');
        assert.equal(writes.length, 1024);
        respond({ ok: true, data: { found: true, result: { ok: true, receiptId: 'fixture-final-receipt', data: {} } } });
        await client.getReceipt('fixture-command-0', conversationId);
        assert.equal((await send(1024)).error.code, 'RECEIPT_UNKNOWN');
        assert.equal(writes.length, 1025);
        assert.equal(writes.filter(command => command.clientCommandId === 'fixture-command-0').length, 1);
    } finally { await client.close(); }
});

test('㉒ automatic recovery still reads through in-flight to final on the original ID without another write', async () => {
    const { client } = receiptFixture();
    const params = { conversationId, runId, expectedRunEpoch: runEpoch };
    const clientCommandId = 'automatic-recovery-id';
    const final = { ok: true, receiptId: 'automatically-recovered', data: run };
    const lookups = [];
    let writes = 0;
    client.control.request = async (method, outgoing) => {
        if (method === 'server.getReceipt') {
            lookups.push(outgoing);
            return { ok: true, data: lookups.length === 1 ? { found: false, inFlight: true } : { found: true, result: final } };
        }
        assert.equal(method, 'runs.interrupt');
        writes += 1;
        throw new AgentFault('RECEIPT_UNKNOWN', '合成断连', undefined, true, true);
    };
    try {
        const options = { clientCommandId, acquireControl: false };
        assert.deepEqual(await client.request('runs.interrupt', params, options), final);
        assert.deepEqual(await client.request('runs.interrupt', params, options), final);
        assert.deepEqual(lookups, Array.from({ length: 2 }, () => ({ conversationId, targetClientCommandId: clientCommandId })));
        assert.equal(writes, 1);
    } finally { await client.close(); }
    assert.deepEqual(client.closeReport.pendingCommands, []);
});

test('㉓ compact tail byte limit includes text, events and long artifact descriptions, while keeping original references', context => {
    const resultRef = { method: 'conversations.readArtifact', conversationId, artifactId: 'original-result' };
    const failureArtifact = { ...resultRef, artifactId: 'attempt:original-provider-attempt' };
    const response = presentAgentResult({
        ok: true, eventCursor: cursor(2), data: {
            source: 'runtime_event_log', view: 'tail', run, final: false, partial: true, hasMore: true,
            nextCursor: cursor(2), snapshotCursor: cursor(2), visibleText: '合成多字节😀'.repeat(1200),
            events: [eventAt(2, { phase: 'streaming', partial: { textDelta: '本地事件'.repeat(50) } })],
            resultRef, failureArtifact,
            resultArtifacts: [{ artifactId: 'download-original', mime: 'image/png', absolutePath: '测\\试"😀'.repeat(1700) }],
        },
    }, { action: 'runs.observe' });
    const bytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
    context.diagnostic(`最终 MCP JSON 整包：${bytes} 字节，限制 8800`);
    assert.ok(bytes <= 8800, `MCP envelope ${bytes} bytes`);
    assert.deepEqual(response.structuredContent.data.events, []);
    assert.deepEqual(response.structuredContent.data.resultRef, resultRef);
    assert.deepEqual(response.structuredContent.data.failureArtifact, failureArtifact);
    assert.equal(response.structuredContent.data.nextCursor, cursor(2));
    assert.match(JSON.stringify(response), /download-original/);
});

test('㉓ tail previews do not split emoji at the visible-text or event boundary', () => {
    const data = { view: 'tail', run, visibleText: 'X' + '😀'.repeat(7000), nextCursor: cursor(2),
        events: [eventAt(2, { phase: 'streaming', partial: { textDelta: 'Y' + '😺'.repeat(70) } })] };
    const envelope = presentAgentResult({ ok: true, data }, { action: 'runs.observe' });
    const text = envelope.content[0].text;
    assert.match(text, /😀/u);
    assert.doesNotMatch(text, /[\uD800-\uDFFF]/u);
});

test('㉓ short tail and explicit full keep the existing body, latest events and artifact structure', () => {
    const data = { view: 'tail', run, visibleText: '原正文', nextCursor: cursor(2), events: [eventAt(2, { phase: 'streaming' })],
        resultArtifacts: [{ artifactId: 'original', mime: 'image/png', absolutePath: 'fixture.png' }] };
    const tail = presentAgentResult({ ok: true, data }, { action: 'runs.observe' });
    assert.equal(tail.structuredContent.data.visibleText, data.visibleText);
    assert.deepEqual(tail.structuredContent.data.resultArtifacts, data.resultArtifacts);
    assert.equal(tail.structuredContent.data.events[0].eventSeq, '2');
    const full = { ok: true, data: { ...data, view: 'full' } };
    assert.deepEqual(presentAgentResult(full, { action: 'runs.observe' }).structuredContent, full);
});

test('方案 A：普通 CLI 退避提示区分服务暂忙与已发送但可能额外收费', async context => {
    const { methods } = cliFixture(context, 'retry');
    const result = await runCli();
    assert.equal(result.code, 0);
    assert.match(result.errors, /等 2 秒再试/);
    assert.match(result.errors, /可能.*收费/);
    assert.equal(methods.filter(item => item.method === 'runs.startInteractive').length, 1);
});

test('方案 A：JSONL 保留原通知与单一结果，警告走 stderr', async context => {
    cliFixture(context, 'retry');
    const result = await runCli(['--format', 'jsonl']);
    const frames = result.output.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(result.code, 0);
    assert.equal(frames.filter(frame => frame.type === 'cli.result').length, 1);
    assert.equal(frames.find(frame => frame.type === 'run.progress').payload.previousAcceptanceUnknown, true);
    assert.match(result.errors, /可能.*收费/);
});

test('方案 A：交互前台保留费用提醒，查原单和普通退避不复用上次的费用提示', async () => {
    const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const client = Object.assign(new EventEmitter(), { dataDir: '.', request: async () => ({ ok: true, data: {} }) });
    const ui = new InteractiveCli({ words: [], options: { plain: true } }, client,
        { stdin: Readable.from([]), stdout: sink, stderr: sink });
    ui.scheduleRender = () => {};
    ui.animate = () => {};
    ui.conversation = { conversationId };
    ui.run = { ...run };
    await ui.onEvent(eventAt(2, unknownRetry));
    assert.match(ui.status, /可能.*收费/);
    assert.match(ui.logs.at(-1), /可能.*收费/);
    await ui.onEvent(eventAt(3, { phase: 'retry_backoff', operation: 'lookup', provider: 'gemini', retryAfterMs: 1300, retryNumber: 2, maxRetries: 2 }));
    assert.match(ui.status, /正在查原请求.*再查询/);
    assert.doesNotMatch(ui.status, /收费/);
    await ui.onEvent(eventAt(4, { phase: 'retry_backoff', operation: 'resubmit', provider: 'gemini', retryAfterMs: 1300, retryNumber: 2, maxRetries: 2 }));
    assert.match(ui.status, /Gemini 正忙.*等 2 秒再试/);
    assert.doesNotMatch(ui.status, /收费/);
});
