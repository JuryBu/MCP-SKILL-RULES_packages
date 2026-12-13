import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { decodeResponse, freezeRequest, GeminiAdapter, normalizeChatResponse, ProviderDispatcher } from '../../../src/agent-server/providers/index.ts';
import { runFailureLines } from '../../../src/agent-cli/run-view.ts';
import { usageOverviewLines } from '../../../src/agent-cli/usage-view.ts';
import { ProviderCompressionModelPort } from '../../../src/agent-server/context/server-adapter.ts';
import { validateCompressionResult } from '../../../src/agent-server/context/compaction.ts';
import { isStoppedUnknownWait, reconcileRunCleanup } from '../../../src/agent-server/cleanup-reconciliation.ts';
import { MemoryStore } from '../../../src/agent-server/storage/memory.ts';
import { StoreCompactionPort } from '../../../src/agent-server/storage/context-port.ts';
import { contextStateKey, initialContextState } from '../../../src/agent-server/storage/context-transactions.ts';

const api = 'https://generativelanguage.googleapis.com/v1beta';
const modelId = 'fixture-flash';
const endpoint = api + '/models/' + modelId + ':generateContent';
const busy = { code: 503, status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand. Please try again later.' };
const response = (status, body, headers = {}) => ({ status, body: JSON.stringify(body), headers });
const blocked = response(503, { error: busy });
const success = response(200, { modelVersion: modelId, candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ready' }] } }] });

function scenario(replies, lifetime = 60000, stream = false) {
    const adapter = new GeminiAdapter();
    const profile = { schemaVersion: 1, profileId: 'fixture', revision: 1, label: 'fixture', protocol: 'gemini',
        baseUrl: api, credentialRef: null, credentialGeneration: 0, quotaScopeId: randomUUID(), defaultModel: modelId,
        routePolicy: { version: 'v1', kind: 'direct', allowedModels: [modelId], allowedRoutes: [], allowFallbacks: false, evidenceRef: 'fixture' },
        parameterDefaults: {}, discovery: { enabled: false, pageSize: 20 }, remoteRetention: 'disabled', globalModelRulesRef: null, compressionModelRef: null };
    const versions = { conversationId: randomUUID(), runId: randomUUID(), roundId: randomUUID(), stepId: randomUUID(),
        actionId: randomUUID(), runEpoch: 1, historyEpoch: 1, appendSeq: 1, viewRevision: 1, workspaceRevision: 0,
        catalogVersion: 'v1', capabilityVersion: 'v1', priceVersion: 'v1', toolSchemaHash: 'empty', skillVersions: {},
        attachmentManifestHash: 'empty', nativeReplayHash: 'fixture' };
    const snapshot = freezeRequest({ adapter, profile, versions, modelId, stream, parameters: {},
        view: { protocol: 'gemini', contents: [{ role: 'user', parts: [{ text: 'continue this task' }] }] },
        deadlineAt: new Date(Date.now() + lifetime).toISOString() });
    const trace = { waits: [], attempts: [], failed: [], completed: [], progress: [], sends: 0 };
    const journal = {
        prepareAttempt: async attempt => { trace.attempts.push(attempt); return { status: 'send' }; },
        recordFailure: async (attempt, failure) => { trace.failed.push(failure); },
        commitResponse: async (attempt, result) => { trace.completed.push(result); return { canExecuteTools: false }; },
    };
    const transport = { request: async request => {
        const reply = replies[trace.sends++];
        assert.ok(reply);
        if (typeof reply === 'function') return reply(request);
        return reply;
    } };
    const dispatcher = new ProviderDispatcher({ journal, transport, random: () => 0, sleep: async duration => { trace.waits.push(duration); } });
    const execute = (options = {}) => dispatcher.execute(adapter, snapshot, 'test-budget',
        { currency: 'USD', amountMicros: 0, reliable: true, source: 'fixture', sourceRef: 'loopback' },
        { onRetry: async (waiting, details) => { trace.progress.push([waiting, details.retryNumber]); }, ...options });
    return { execute, trace };
}

test('capacity refusal waits, continues the same message, and commits once', async () => {
    const retry = response(503, { error: { ...busy, message: 'Model at capacity',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3.25s' }] } }, { 'retry-after': '3' });
    const { execute, trace } = scenario([retry, blocked, success]);
    assert.equal((await execute()).blocks[0].text, 'ready');
    assert.deepEqual(trace.waits, [3250, 4000]);
    assert.deepEqual(trace.progress, [[true, 1], [false, 1], [true, 2], [false, 2]]);
    assert.equal(trace.completed.length, 1);
    assert.equal(new Set(trace.attempts.map(attempt => attempt.snapshot.bodyHash)).size, 1);
    assert.equal(new Set(trace.attempts.map(attempt => attempt.attemptId)).size, 3);
    assert.deepEqual(trace.failed.map(failure => failure.acceptance), ['rejected', 'rejected']);
});

test('retries end after two waits; visible message points to the same conversation', async () => {
    const { execute, trace } = scenario([blocked, blocked, blocked], 60000, true);
    await assert.rejects(execute(), error => error.code === 'E_PROVIDER_TEMPORARY');
    assert.equal(trace.sends, 3);
    assert.equal(trace.completed.length, 0);
    const failure = trace.failed.at(-1);
    assert.match(runFailureLines({ state: 'failed', failure }).join(' '), /Alt\+M/);
    failure.error.details.executionProgress = { confirmedToolEffects: [{ kind: 'write' }] };
    assert.match(runFailureLines({ state: 'failed', failure }).join(' '), /已有操作完成/);
});

test('uncertain 503, unrelated origin, or prior generation never authorizes a resend', () => {
    for (const [url, result] of [
        [endpoint, response(503, { error: { ...busy, message: 'proxy reset' } })],
        [endpoint, response(503, { error: { ...busy, message: 'account quota at capacity' } })],
        [endpoint, response(503, { error: busy, usageMetadata: { promptTokenCount: 20 } })],
        [endpoint, response(503, { error: busy, candidates: [{ index: 0 }] })],
        [endpoint, response(503, { error: busy, responseId: 'already-started' })],
        [endpoint.replace('googleapis.com', 'googleapis.com.invalid'), blocked],
        [endpoint.replace(':generateContent', ':countTokens'), blocked],
        [endpoint.replace('https:', 'http:'), blocked],
    ]) assert.throws(() => decodeResponse(result, 'gemini', url), error => !error.retryable && error.acceptance !== 'rejected');
});

test('when cancellation or deadline intervenes no retry goes on the wire', async () => {
    const controller = new AbortController();
    const cancelled = scenario([blocked]);
    await assert.rejects(cancelled.execute({ signal: controller.signal, onRetry: async waiting => { if (waiting) controller.abort(); } }),
        error => error.code === 'E_CANCELLED');
    assert.equal(cancelled.trace.sends, 1);
    const limit = scenario([response(503, { error: busy }, { 'retry-after': '100' })]);
    await assert.rejects(limit.execute(), error => error.code === 'E_RETRY_DEADLINE');
    assert.deepEqual(limit.trace.waits, []);
    assert.equal(limit.trace.sends, 1);
});

test('a partial event followed by an error is never reissued as an empty refusal', async () => {
    const headers = { 'content-type': 'text/event-stream' };
    const { execute, trace } = scenario([async request => {
        const body = 'data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"first"}]}}]}\n\n';
        await request.onChunk(Buffer.from(body), { status: 200, headers });
        throw new Error('stream interrupted');
    }], 60000, true);
    await assert.rejects(execute(), error => error.acceptance === 'accepted' && !error.retryable);
    assert.equal(trace.sends, 1);
    assert.deepEqual(trace.waits, []);
});

test('a length stop after reasoning alone remains a confirmed cutoff, not unknown or success', () => {
    const sample = reason => normalizeChatResponse('attempt', { httpStatus: 200, headers: {}, body: '', json: {
        choices: [{ index: 0, finish_reason: reason, message: { role: 'assistant', content: '' } }],
        usage: { completion_tokens: 2048, completion_tokens_details: { reasoning_tokens: 2048 } } } });
    const result = sample('length');
    assert.equal(result.stop.kind, 'truncated');
    assert.equal(result.canExecuteTools, false);
    assert.equal(sample('stop').stop.kind, 'unknown');
    const request = { attemptId: 'attempt', reason: 'background', inputBodyHash: 'fixed', chunk: { body: '{}', sourceSpans: [] },
        snapshot: { effectiveModelFingerprint: 'model' } };
    const compression = new ProviderCompressionModelPort({});
    const digest = compression.result(request, result, { bodyHash: 'bound' }, true);
    assert.throws(() => validateCompressionResult(request, digest),
        error => error.details?.compressionOutputTruncated === true && error.mayHaveStarted === false);
    const pending = compression.result(request, result, { bodyHash: 'bound' }, false);
    assert.throws(() => validateCompressionResult(request, pending), error => error.mayHaveStarted);
});

test('cancellation, deadline and output limit preserve the previous command warning', () => {
    const lastCommand = { actionId: 'cmd-1', contentId: 'report-1', exitCode: 0 };
    for (const stop of [
        { state: 'cancelled' },
        { state: 'paused', stopReason: 'PROVIDER_TRUNCATED' },
        { state: 'failed', failure: { acceptance: 'rejected', error: { code: 'E_RETRY_DEADLINE', message: '等待超出时限' } } },
    ]) {
        const summary = runFailureLines({ ...stop, lastCommand }).join(' ');
        assert.match(summary, /命令已经执行.*退出码 0.*status/);
    }
    assert.match(runFailureLines({ state: 'paused', stopReason: 'PROVIDER_TRUNCATED' }).join(' '), /输出上限/);
    assert.deepEqual(runFailureLines({ state: 'succeeded', lastCommand }), []);
});

test('a paused, locally released stream requires the original unknown reservation and valid cleanup', async () => {
    const snapshot = { kind: 'task', runId: 'run', conversationId: 'thread', rootRunId: 'run', runEpoch: 2, state: 'paused',
        stopTarget: 'paused', resultStatus: 'unknown', effectState: 'unknown', cleanupState: 'released', internalOwnCleanupState: 'released' };
    const input = { snapshot, preserveUnknownOutcome: true, conversationOptions: {} };
    const reservation = { rootBudgetId: 'run', attemptId: 'attempt', state: 'unknown', dispatched: true, callHeld: false };
    const ports = {
        readBudget: async () => ({ budget: { rootBudgetId: 'run', amountUnknown: true }, reservations: [reservation] }),
        readAttempt: async () => ({ state: 'unknown', attempt: { rootBudgetId: 'run', snapshot: { runId: 'run', conversationId: 'thread', runEpoch: 1 } },
            failure: { acceptance: 'accepted' } }),
        releaseTools: async () => 'released',
        releaseContext: async () => true,
    };
    assert.equal(isStoppedUnknownWait(snapshot), true);
    assert.equal(isStoppedUnknownWait({ ...snapshot, rootRunId: 'another' }), false);
    assert.equal(isStoppedUnknownWait({ ...snapshot, internalOwnCleanupState: 'pending' }), false);
    assert.match(runFailureLines(snapshot).join(' '), /queue/);
    assert.equal(await reconcileRunCleanup(input, ports), 'resources_released');
    assert.equal(await reconcileRunCleanup(input, { ...ports, releaseContext: async () => false }), 'unconfirmed');
    assert.equal(await reconcileRunCleanup(input, { ...ports, readAttempt: async () => undefined }), 'unconfirmed');
    reservation.callHeld = true;
    assert.equal(await reconcileRunCleanup(input, ports), 'unconfirmed');
});

test('interrupt then drain can release the original execution only with its verified attempt and owner', async () => {
    const store = new MemoryStore();
    try {
        const conversationId = randomUUID();
        const runId = randomUUID();
        const attemptId = randomUUID();
        const snapshot = { kind: 'task', runId, conversationId, rootRunId: runId, runEpoch: 3, state: 'cancelled',
            stopTarget: 'cancelled', stopReason: 'SERVER_CLOSED', resultStatus: 'unknown', effectState: 'unknown',
            cleanupState: 'released', internalOwnCleanupState: 'released', failure: { attemptId } };
        const execution = { kind: 'task', conversationId, runId, runEpoch: 1, rootBudgetId: runId };
        const records = [
            { key: { conversationId, kind: 'conversation', id: conversationId }, revision: 1, value: { conversationId, state: 'open', activeRunId: null } },
            { key: { conversationId, kind: 'run', id: runId }, revision: 1, value: snapshot },
            { key: contextStateKey(conversationId), revision: 1, value: { ...initialContextState(), execution } },
        ];
        await store.commitTransition({ expected: records.map(entry => ({ key: entry.key, revision: null })), records });
        const port = new StoreCompactionPort(store);
        const identity = { conversationId, runId, rootBudgetId: runId, runEpoch: 3 };
        const attempt = { attemptId, rootBudgetId: runId, snapshot: { conversationId, runId, runEpoch: 1 } };
        const ports = {
            readBudget: async () => ({ budget: { rootBudgetId: runId, amountUnknown: true },
                reservations: [{ rootBudgetId: runId, attemptId, state: 'unknown', dispatched: true, callHeld: false }] }),
            readAttempt: async () => ({ state: 'unknown', attempt, failure: { acceptance: 'accepted' } }),
            releaseTools: async () => 'released',
            releaseContext: async (cleanup, verifiedAttempt) => port.confirmUnknownExecutionCleanup({ ...identity, verifiedAttempt }),
        };
        const input = { snapshot, preserveUnknownOutcome: true, conversationOptions: {} };
        for (const invalid of [undefined, { attemptId: randomUUID(), runEpoch: 1 }, { attemptId, runEpoch: 0 }, { attemptId, runEpoch: 3 }]) {
            assert.equal(await port.confirmUnknownExecutionCleanup({ ...identity, verifiedAttempt: invalid }), false);
        }
        for (const changed of [{ runId: randomUUID() }, { conversationId: randomUUID() }, { runEpoch: 2 }]) {
            const wrong = { ...attempt, snapshot: { ...attempt.snapshot, ...changed } };
            assert.equal(await reconcileRunCleanup(input, { ...ports, readAttempt: async () => ({
                state: 'unknown', attempt: wrong, failure: { acceptance: 'accepted' } }) }), 'unconfirmed');
        }
        assert.deepEqual(await port.readExecutionForCleanup(conversationId), execution);
        assert.equal(await reconcileRunCleanup(input, ports), 'resources_released');
        assert.equal(await port.readExecutionForCleanup(conversationId), null);
        assert.deepEqual((await store.getRecord(records[1].key)).value, snapshot);
    } finally { await store.close(); }
});

test('known usage remains visible without a provider total or reliable cache denominator', () => {
    const metric = value => ({ value, status: value === null ? 'unknown' : 'known',
        reportedRequests: Number(value !== null), missingRequests: Number(value === null) });
    const conversation = { metrics: { inputTokens: metric(4438), outputTokens: metric(303), cacheReadTokens: metric(0),
        totalTokens: metric(null), cacheRate: metric(null) }, amountStatus: 'unknown', costs: [] };
    const lines = usageOverviewLines({ conversation, account: { status: 'unsupported' } }).join(' ');
    assert.match(lines, /输入 4438.*输出 303/);
    assert.match(lines, /缓存命中 0 token/);
    assert.doesNotMatch(lines, /0\.0%|USD 0|免费/);
});
