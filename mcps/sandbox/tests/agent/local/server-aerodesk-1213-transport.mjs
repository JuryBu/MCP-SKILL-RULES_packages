import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { AeroDeskSessions, aeroDeskExecutable } from '../../../src/agent-server/tools/aerodesk-client.ts';

const fixture = fileURLToPath(new URL('./server-aerodesk-1213-transport-fixture.mjs', import.meta.url));
const fakeExecutable = join(process.cwd(), 'fake-aerodesk-not-an-executable');

function context(overrides = {}) {
    return { principalId: 'virtual-principal', conversationId: 'virtual-conversation', runId: 'virtual-run',
        rootRunId: 'virtual-root', roundId: 'virtual-round', actionId: 'virtual-action', attemptId: 'virtual-attempt',
        runEpoch: 1, policyRevision: 1, retention: { mode: 'archive' }, roots: [],
        signal: new AbortController().signal, assertCurrent: async () => {}, ...overrides };
}

function harness(testContext, options = {}) {
    const children = [];
    const sessions = new AeroDeskSessions({
        executable: () => fakeExecutable,
        probeTimeoutMs: 4000,
        spawnBridge(exe, args, spawnOptions) {
            assert.equal(exe, fakeExecutable);
            assert.deepEqual(args.slice(0, 5), ['mcp', '--host', 'sandbox-agent', '--display-name', 'SandboxAgent']);
            assert.equal(spawnOptions.windowsHide, true);
            assert.equal(spawnOptions.shell, false);
            assert.deepEqual(spawnOptions.stdio, ['pipe', 'pipe', 'ignore']);
            assert.ok(Object.keys(spawnOptions.env).every(name => ['LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'].includes(name)));
            const child = spawn(process.execPath, [fixture, ...args], spawnOptions);
            const record = { args, child, writes: [], received: 0, closed: false };
            children.push(record);
            const write = child.stdin.write.bind(child.stdin);
            child.stdin.write = (wire, ...rest) => {
                record.writes.push(JSON.parse(wire));
                return write(wire, ...rest);
            };
            child.stdout.on('data', chunk => {
                if (chunk.includes('notifications/fake-received')) record.received++;
            });
            child.on('close', () => { record.closed = true; });
            return child;
        },
        ...options,
    });
    testContext.after(async () => { await sessions.close(); });
    return { sessions, children };
}

const toolCalls = record => record.writes.filter(message => message.method === 'tools/call');
const isFault = (code, mayHaveStarted, reason) => error => error instanceof AgentFault && error.code === code
    && error.mayHaveStarted === mayHaveStarted && !error.retryable && (reason === undefined || error.details?.reason === reason);

async function until(predicate) {
    const limit = Date.now() + 4000;
    while (!predicate()) {
        assert.ok(Date.now() < limit, '等待纯假 stdio 事件超时');
        await delay(5);
    }
}

test('固定路径缺文件时不可用；无效上下文不能启动桥', async testContext => {
    const original = process.env.LOCALAPPDATA;
    try {
        process.env.LOCALAPPDATA = fakeExecutable;
        assert.equal(aeroDeskExecutable(), undefined);
        process.env.LOCALAPPDATA = '.';
        assert.equal(aeroDeskExecutable(), undefined);
    } finally {
        if (original === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = original;
    }
    const { sessions, children } = harness(testContext, { executable: () => undefined });
    await assert.rejects(sessions.invoke('fake', {}, context({ assertCurrent: undefined })), isFault('TOOL_CONTEXT_REQUIRED', false));
    await assert.rejects(sessions.invoke('fake', {}, context()), isFault('TOOL_SERVICE_UNAVAILABLE', false));
    await assert.rejects(sessions.listTools(), isFault('TOOL_SERVICE_UNAVAILABLE', false));
    assert.equal(children.length, 0);
});

test('目录探测为临时只读桥，转交分页游标，不发 tools/call', async testContext => {
    const { sessions, children } = harness(testContext);
    const first = await sessions.listTools();
    const second = await sessions.listTools(first.nextCursor);
    assert.equal(first.tools[0].name, 'fake_first');
    assert.equal(second.tools[0].name, 'fake_second');
    assert.equal(second.nextCursor, undefined);
    assert.equal(children.length, 2);
    for (const record of children) {
        assert.deepEqual(record.args.slice(5), ['--read-only']);
        assert.deepEqual(record.writes.map(message => message.method), ['initialize', 'notifications/initialized', 'tools/list']);
        assert.equal(record.closed, true);
    }
    assert.deepEqual(children[1].writes.at(-1).params, { cursor: 'page-two' });
});

test('主体和会话分别隔离，临时会话同样可用；回执完整透传', async testContext => {
    const { sessions, children } = harness(testContext);
    const firstContext = context();
    const secondContext = context({ principalId: 'another-principal', retention: { mode: 'ttl', ttlDurationMs: 60000 } });
    const tempContext = context({ conversationId: 'new-conversation', retention: { mode: 'temporary' } });
    const [first, second, temporary] = await Promise.all([
        sessions.invoke('fake_call', { mode: 'fragment', operation_id: 'opaque-original' }, firstContext),
        sessions.invoke('fake_call', {}, secondContext),
        sessions.invoke('fake_call', {}, tempContext),
    ]);
    assert.equal(children.length, 3);
    const identities = [first, second, temporary].map(result => result.structuredContent.clientId);
    assert.equal(new Set(identities).size, 3);
    assert.ok(identities.slice(0, 2).every(identity => /^[0-9a-f]{64}$/.test(identity)));
    assert.match(identities[2], /^ephemeral-/);
    assert.ok(identities.slice(0, 2).every(identity => children.some(record =>
        record.args.at(-2) === '--client-id' && record.args.at(-1) === identity)));
    assert.deepEqual(first.content, [{ type: 'text', text: '假回执' }, { type: 'image', mimeType: 'image/png', data: 'ZmFrZQ==' }]);
    assert.equal(first.structuredContent.operation_id, 'opaque-original');
    assert.deepEqual(first.custom, { untouched: true });
    const tempProcess = children.find(record => record.args.length === 5);
    assert.ok(tempProcess);
    await sessions.forget(tempContext);
    assert.equal(tempProcess.closed, true);
    assert.ok(children.filter(record => record !== tempProcess).every(record => !record.closed));
});

test('临时观察可带复制请求，探测桥只读，退出后临时身份不继承', async testContext => {
    const { sessions, children } = harness(testContext);
    let closed = false;
    const temporary = context({ retention: { mode: 'temporary' }, assertCurrent: async () => {
        if (closed) throw new AgentFault('TEMPORARY_GONE', 'virtual temporary conversation has ended');
    } });
    await sessions.listTools();
    const observed = await sessions.invoke('desktop_observe', { view: 'image', copy_to_clipboard: true }, temporary);
    assert.equal(observed.structuredContent.copied_to_clipboard, true);
    assert.equal(toolCalls(children[0]).length, 0);
    assert.deepEqual(children[0].args.slice(5), ['--read-only']);
    assert.deepEqual(children[1].args.slice(5), []);
    assert.deepEqual(toolCalls(children[1])[0].params.arguments, { view: 'image', copy_to_clipboard: true });
    await assert.rejects(sessions.invoke('wrong_retention', {}, { ...temporary, retention: { mode: 'archive' } }),
        isFault('TOOL_CONTEXT_REQUIRED', false));
    closed = true;
    await sessions.forget(temporary);
    assert.equal(children[1].closed, true);
    await assert.rejects(sessions.invoke('after_temporary_close', {}, temporary), isFault('TEMPORARY_GONE', false));
    assert.equal(children.length, 2);
    const another = context({ conversationId: 'new-temp', retention: { mode: 'temporary' } });
    const next = await sessions.invoke('fake_next_temporary', {}, another);
    assert.notEqual(next.structuredContent.clientId, observed.structuredContent.clientId);
    assert.deepEqual(children[2].args.slice(5), []);
});

test('同一执行串行，队列取消不让后续请求越过在途动作', async testContext => {
    const { sessions, children } = harness(testContext);
    const current = context();
    const first = sessions.invoke('first', { delayMs: 120 }, current);
    await until(() => children[0]?.received === 1);
    const cancel = new AbortController();
    const queued = sessions.invoke('cancelled', {}, { ...current, signal: cancel.signal });
    const successor = sessions.invoke('successor', {}, current);
    cancel.abort(new AgentFault('TOOL_CANCELLED', 'virtual cancellation', undefined, true));
    await assert.rejects(queued, isFault('TOOL_CANCELLED', false));
    await assert.rejects(sessions.invoke('other_epoch', {}, { ...current, runEpoch: 2 }), isFault('TOOL_SERVICE_BUSY', false));
    await sessions.release({ ...current, runEpoch: 2 });
    const replies = await Promise.all([first, successor]);
    assert.deepEqual(replies.map(result => result.structuredContent.parallel), [1, 1]);
    assert.deepEqual(toolCalls(children[0]).map(message => message.params.name), ['first', 'successor']);
    assert.equal(children.length, 1);
    await sessions.release(current);
    assert.equal(children[0].closed, true);
    const next = { ...current, runEpoch: 2 };
    await sessions.invoke('next_epoch', {}, next);
    await sessions.release(current);
    assert.equal(children[1].closed, false);
    await assert.rejects(sessions.invoke('old_epoch', {}, current), isFault('STALE_RUN_EPOCH', false));
    assert.equal(children[0].args.at(-1), children[1].args.at(-1));
});

test('握手后发前重新核验；取消验证时不得发调用或留下子进程', async testContext => {
    const { sessions, children } = harness(testContext);
    let checks = 0;
    await assert.rejects(sessions.invoke('stale', {}, context({
        assertCurrent: async () => {
            if (++checks === 2) throw new AgentFault('STALE_RUN_EPOCH', 'fake expired run', undefined, true);
        },
    })), isFault('STALE_RUN_EPOCH', false));
    assert.equal(checks, 2);
    assert.equal(toolCalls(children[0]).length, 0);
    await sessions.release(context());
    assert.equal(children[0].closed, true);

    const controller = new AbortController();
    let entered = false;
    const pending = sessions.invoke('abort_before_spawn', {}, context({ conversationId: 'before-spawn', signal: controller.signal,
        assertCurrent: () => { entered = true; return new Promise(() => {}); } }));
    await until(() => entered);
    controller.abort();
    await assert.rejects(pending, isFault('TOOL_CANCELLED', false));
    assert.equal(children.length, 1);
});

test('新代次发前就取消，不会丢失旧代次关闭记录或挡住后续代次', async testContext => {
    const { sessions, children } = harness(testContext);
    const original = context();
    await sessions.invoke('original', {}, original);
    await sessions.release(original);
    const controller = new AbortController();
    const cancelled = sessions.invoke('cancel_before_spawn', {}, { ...original, runEpoch: 2, signal: controller.signal });
    controller.abort();
    await assert.rejects(cancelled, isFault('TOOL_CANCELLED', false));
    await assert.rejects(sessions.invoke('do_not_revive', {}, original), isFault('TOOL_CANCELLED', false));
    assert.equal(children.length, 1);
    await sessions.invoke('next_valid', {}, { ...original, runEpoch: 3 });
    assert.equal(children.length, 2);
});

test('接管回执不由桥分流；同连接状态和显式释放请求仍可用', async testContext => {
    const { sessions, children } = harness(testContext);
    const current = context();
    const original = await sessions.invoke('fake_call', { takeover: true, operation_id: 'keep-this-id' }, current);
    assert.equal(original.isError, true);
    assert.equal(original.structuredContent.status, 'user_control');
    const status = await sessions.invoke('desktop_status', {}, current);
    const release = await sessions.invoke('desktop_control', { action: 'release' }, current);
    assert.equal(original.structuredContent.clientId, status.structuredContent.clientId);
    assert.equal(status.structuredContent.clientId, release.structuredContent.clientId);
    assert.deepEqual(toolCalls(children[0]).map(message => message.params.name), ['fake_call', 'desktop_status', 'desktop_control']);
    await sessions.release(current);
    assert.equal(toolCalls(children[0]).length, 3);
});

test('发出后取消及排队请求均结束，原代次不重开或重投', async testContext => {
    const { sessions, children } = harness(testContext);
    const controller = new AbortController();
    const current = context();
    const pending = sessions.invoke('will_cancel', { mode: 'hold' }, { ...current, signal: controller.signal });
    await until(() => children[0]?.received === 1);
    const queued = sessions.invoke('must_not_send', {}, current);
    controller.abort();
    await Promise.all([
        assert.rejects(pending, isFault('TOOL_RESULT_UNKNOWN', true, 'cancelled')),
        assert.rejects(queued, isFault('TOOL_SERVICE_UNAVAILABLE', false)),
    ]);
    await sessions.release(current);
    assert.ok(children[0].closed);
    await assert.rejects(sessions.invoke('no_auto_reopen', {}, current), isFault('TOOL_SERVICE_UNAVAILABLE', false));
    assert.equal(children.length, 1);
    assert.equal(toolCalls(children[0]).length, 1);
});

test('断连、截断回执、本客户端超时和协议错误不重投', async testContext => {
    const { sessions, children } = harness(testContext, { callTimeoutMs: 180 });
    for (const [mode, reason] of [['drop', 'disconnected'], ['hold', 'timeout'], ['rpc-error', 'rpc_error']]) {
        const current = context({ conversationId: mode });
        await assert.rejects(sessions.invoke('original', { mode }, current), isFault('TOOL_RESULT_UNKNOWN', true, reason));
        await sessions.release(current);
        await assert.rejects(sessions.invoke('do_not_retry', { mode }, current), isFault('TOOL_SERVICE_UNAVAILABLE', false));
    }
    assert.equal(children.length, 3);
    assert.ok(children.every(record => record.closed && toolCalls(record).length === 1));
});

test('a late exit confirms cleanup without reopening the expired execution', async testCase => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null, kill: () => false,
    });
    let opens = 0;
    const { sessions } = harness(testCase, { spawnBridge() { opens++; return child; } });
    child.stdin.on('data', data => {
        const request = JSON.parse(data.toString());
        if (!request.id) return;
        const result = request.method === 'initialize'
            ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } } : { content: [] };
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    });
    const bound = context();
    await sessions.invoke('slow_close', {}, bound);
    await assert.rejects(sessions.release(bound), /未确认/);
    await assert.rejects(sessions.release(bound), /未确认/);
    child.emit('close', 0);
    await delay(0);
    await sessions.release(bound);
    await assert.rejects(sessions.invoke('stale', {}, bound), isFault('TOOL_CANCELLED', false));
    assert.equal(opens, 1);
});

test('空闲只回收所属桥；忘记/关闭会中断在途工具及探测', async testContext => {
    const { sessions, children } = harness(testContext, { idleTimeoutMs: 70 });
    const idle = context({ conversationId: 'idle' });
    await sessions.invoke('idle_later', {}, idle);
    const temporary = context({ conversationId: 'active-temporary', retention: { mode: 'temporary' } });
    const active = sessions.invoke('hold_while_forgetting', { mode: 'hold' }, temporary);
    await until(() => children[1]?.received === 1 && children[0].closed);
    assert.equal(children[1].closed, false);
    await assert.rejects(sessions.invoke('never_reopen_idle', {}, idle), isFault('TOOL_SERVICE_UNAVAILABLE', false));
    const verifyUnknown = assert.rejects(active, isFault('TOOL_RESULT_UNKNOWN', true, 'cancelled'));
    await sessions.forget(temporary);
    await verifyUnknown;
    assert.ok(children[1].closed);
    const catalog = sessions.listTools('hold-probe');
    const verifyCancelled = assert.rejects(catalog, isFault('TOOL_CANCELLED', false));
    await until(() => children[2]?.writes.at(-1)?.method === 'tools/list');
    await sessions.close();
    await verifyCancelled;
    assert.ok(children.every(record => record.closed));
    await assert.rejects(sessions.invoke('after_close', {}, context()), isFault('TOOL_CANCELLED', false));
});
