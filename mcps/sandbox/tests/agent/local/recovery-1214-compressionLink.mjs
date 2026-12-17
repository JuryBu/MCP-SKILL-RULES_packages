import assert from 'node:assert/strict';
import test from 'node:test';
import { revokeDrainedCompaction } from '../../../src/agent-server/context/compaction-drain.ts';
import { derivedContextId, hashBytes } from '../../../src/agent-server/context/config.ts';
import { ProviderCompressionModelPort } from '../../../src/agent-server/context/server-adapter.ts';
import { AgentFault, canonicalJson } from '../../../src/agent-server/protocol.ts';
import { ProviderFault } from '../../../src/agent-server/providers/types.ts';
import { contextCandidateKey, contextStateKey } from '../../../src/agent-server/storage/context-transactions.ts';
import { createFixture, ready } from './context-fixtures.mjs';

test('an unsettled truncation keeps its pending request until the same receipt is settled', async () => {
    const fixture = createFixture({ text: ordinal => ordinal === 2 ? 'retain the original source '.repeat(400) : 'source' });
    let settled = false;
    let failedRequest;
    const normalized = new ProviderCompressionModelPort({});
    const truncation = request => {
        const response = { attemptId: request.attemptId, complete: true, stop: { kind: 'truncated' },
            blocks: [{ type: 'text', text: '{"body":"truncated' }], toolCalls: [], problems: [] };
        const result = normalized.result(request, response, { bodyHash: request.inputBodyHash }, true);
        return { ...result, usage: { ...result.usage, providerSettlementConfirmed: settled } };
    };
    fixture.model.onGenerate = (request, _signal, result) => {
        if (!failedRequest && request.chunk.roundId === 'round-2') {
            failedRequest = request;
            return truncation(request);
        }
        return result;
    };
    const conversationId = fixture.port.capture.conversationId;
    const handle = await fixture.compactor.start({ conversationId, execution: fixture.port.capture.execution,
        config: fixture.config, reason: 'hard' });
    await assert.rejects(handle.completion, { code: 'CONTEXT_SOURCE_GAP', mayHaveStarted: true });
    const stored = await fixture.port.getCandidate(conversationId, handle.candidateId);
    assert.equal(stored.state, 'unknown');
    assert.equal(stored.pendingRequest.attemptId, failedRequest.attemptId);
    assert.equal(stored.failedResult.attemptId, failedRequest.attemptId);
    const submissions = fixture.model.calls.length;
    await assert.rejects(fixture.compactor.recover(conversationId, handle.candidateId), { code: 'CONTEXT_SOURCE_GAP', mayHaveStarted: true });
    assert.equal(fixture.model.calls.length, submissions);
    settled = true;
    fixture.model.results.set(failedRequest.attemptId, truncation(failedRequest));
    const resumed = await fixture.compactor.recover(conversationId, handle.candidateId);
    const recovered = await resumed.completion;
    assert.equal(recovered.truncationRecoveries[0].requestAttemptId, failedRequest.attemptId);
    assert.equal(fixture.model.calls.filter(request => request.chunk.inputBodyHash === failedRequest.chunk.inputBodyHash).length, 1);
});

async function dispatchFixture(bodyMode = 'normal') {
    const fixture = createFixture();
    const { candidate } = await ready(fixture);
    const request = structuredClone(fixture.model.calls[0]);
    if (bodyMode === 'legacy-semantic-tail') {
        const payload = JSON.parse(request.chunk.body);
        payload.semanticTail = { continuesPreviousRequired: true };
        payload.anchors = [];
        payload.references ??= [];
        request.chunk.anchors = [];
        request.chunk.sourceSpans = payload.targets.map(target => target.span);
        request.chunk.body = canonicalJson(payload);
        request.inputBodyHash = request.chunk.inputBodyHash = hashBytes(request.chunk.body);
        request.chunk.chunkId = derivedContextId([candidate.candidateId, request.chunk.roundId, request.chunk.sourceSpans]);
    }
    const { execution, snapshot: frozen, model } = request;
    const conversationId = execution.conversationId;
    const key = { conversationId, kind: 'step', id: `context:dispatch:${request.attemptId}` };
    const records = new Map();
    const contents = new Map();
    const attempts = new Map();
    const readIds = [];
    const sentIds = [];
    const atSend = [];
    const signal = new AbortController().signal;
    const store = {
        async getRecord(recordKey) { return structuredClone(records.get(recordKey.id)); },
        async readContent(_conversationId, contentId) { return structuredClone(contents.get(contentId)); },
        async commitTransition(transition) {
            for (const expected of transition.expected) assert.equal(records.get(expected.key.id)?.revision ?? null, expected.revision);
            for (const record of transition.records) records.set(record.key.id, structuredClone(record));
            for (const content of transition.contents ?? []) contents.set(content.contentId, structuredClone(content.value));
        },
    };
    const stateKey = contextStateKey(conversationId);
    const candidateKey = contextCandidateKey(conversationId, candidate.candidateId);
    records.set(stateKey.id, { value: { kind: 'context_state', schemaVersion: 1, execution, candidateId: candidate.candidateId,
        compressionGeneration: frozen.compressionGeneration, effectiveModelFingerprint: frozen.effectiveModelFingerprint } });
    records.set(candidateKey.id, { value: { candidateId: candidate.candidateId, state: 'generating',
        compressionGeneration: frozen.compressionGeneration, pendingAttemptId: request.attemptId, runId: execution.runId,
        runEpoch: execution.runEpoch, historyEpoch: frozen.historyEpoch, parentViewRevision: frozen.parentViewRevision } });
    const adapter = { version: model.adapterVersion, endpoint: () => model.endpoint };
    const provider = { profiles: { get: async () => ({ revision: model.profileRevision, credentialRef: model.credentialRef,
        credentialGeneration: model.credentialGeneration, protocol: model.protocol, routePolicy: model.routing }) },
        adapterFor: () => adapter,
        prepareRequest: async input => {
            const body = canonicalJson({ payload: request.chunk.body });
            return { adapter, upperBound: {}, snapshot: { ...input.versions, rootBudgetId: execution.rootBudgetId, body,
                bodyHash: hashBytes(body), snapshotHash: hashBytes(body), capabilityVersion: model.capabilityVersion, profileRevision: model.profileRevision } };
        } };
    const journal = { readAttempt: async attemptId => {
        readIds.push(attemptId);
        return structuredClone(attempts.get(attemptId));
    } };
    const reserve = async (attemptId, snapshot, options, state) => {
        const attempt = { attemptId, snapshot, rootBudgetId: execution.rootBudgetId };
        const response = { attemptId, complete: true, stop: { kind: 'completed' },
            blocks: [{ type: 'text', text: '{"body":"known source","skeleton":"index","title":"digest","unresolved":[]}' }],
            toolCalls: [], problems: [] };
        const saved = { attempt, state: 'dispatching', lateResponse: false, toolsAuthorized: false };
        attempts.set(attemptId, saved);
        await options.onAttemptReserved?.(attempt);
        atSend.push({ attemptId, value: (await store.getRecord(key)).value });
        sentIds.push(attemptId);
        saved.state = state;
        if (state === 'committed') saved.response = response;
        if (state === 'rejected') saved.failure = { acceptance: 'not_sent' };
        return response;
    };
    const port = execute => new ProviderCompressionModelPort({ store, provider, journal, dispatcher: {
        execute, lookup: () => assert.fail('no remote calls in local recovery'),
    } });
    const readLink = () => store.getRecord(key);
    return { request, candidate, attempts, records, readIds, sentIds, atSend, reserve, port, readLink, key, signal };
}

test('pack review: maintenance finds a settled A1 behind a rejected A2 and rejects competing receipts', async () => {
    const { request, port, reserve, signal, attempts } = await dispatchFixture();
    const active = port(async (_adapter, snapshot, _root, _bound, options) => {
        await reserve(request.attemptId, snapshot, options, 'committed');
        await reserve('wire-attempt-2', snapshot, options, 'rejected');
        throw new ProviderFault('E_COMMIT_UNKNOWN', 'simulated interruption', { acceptance: 'unknown' });
    });
    await assert.rejects(active.generate(request, signal), { code: 'E_COMMIT_UNKNOWN' });
    const restarted = port(() => assert.fail('must not send again'));
    const read = () => restarted.readMaintenanceReceipt(request.execution.conversationId, request.attemptId);
    assert.equal((await read()).attempt.attemptId, request.attemptId);
    const second = attempts.get('wire-attempt-2');
    second.state = 'committed';
    second.response = { ...attempts.get(request.attemptId).response, attemptId: second.attempt.attemptId };
    await assert.rejects(read(), { code: 'CONTEXT_USAGE_MISMATCH' });
});

test('pack review: a broken dispatch link cannot prove non-acceptance', async () => {
    const { request, port, signal, readLink } = await dispatchFixture();
    const active = port(async () => {
        throw new ProviderFault('E_DISPATCH_LINK', 'link failed', { acceptance: 'not_sent' });
    });
    await assert.rejects(active.generate(request, signal), error => error.mayHaveStarted === true);
    assert.equal((await readLink()).value.state, 'unknown');
    assert.equal((await active.lookup(request)).status, 'unknown');
});

test('a crash after committing retry A2 recovers its persisted receipt without another send', async () => {
    const fixture = await dispatchFixture();
    const { request, port, reserve, signal } = fixture;
    const active = port(async (_adapter, snapshot, _root, _bound, options) => {
        await reserve(request.attemptId, snapshot, options, 'unknown');
        await reserve('wire-attempt-2', snapshot, options, 'committed');
        throw new ProviderFault('E_COMMIT_UNKNOWN', 'simulated interruption before response reached context', { acceptance: 'unknown' });
    });
    await assert.rejects(active.generate(request, signal), { code: 'E_COMMIT_UNKNOWN' });
    const restarted = port(() => assert.fail('must not send again'));
    const result = await restarted.generate(request, signal);
    assert.equal(result.requestAttemptId, request.attemptId);
    assert.equal(result.attemptId, 'wire-attempt-2');
    assert.deepEqual(fixture.sentIds, [request.attemptId, 'wire-attempt-2']);
});

test('A3 is tracked before send; unknown A2 survives the budget deadline and a rejected A3', async () => {
    const fixture = await dispatchFixture();
    const { request, port, reserve, signal } = fixture;
    const active = port(async (_adapter, snapshot, rootBudgetId, _bound, options) => {
        await reserve(request.attemptId, snapshot, options, 'rejected');
        await reserve('wire-attempt-2', snapshot, options, 'unknown');
        await reserve('wire-attempt-3', snapshot, options, 'rejected');
        throw new AgentFault('BUDGET_DEADLINE', 'simulated budget deadline at retry', { budgetReservationRejected: true, rootBudgetId });
    });
    await assert.rejects(active.generate(request, signal), { mayHaveStarted: true });
    assert.deepEqual(fixture.atSend.map(({ value }) => value.providerAttemptIds), [
        [request.attemptId], [request.attemptId, 'wire-attempt-2'], [request.attemptId, 'wire-attempt-2', 'wire-attempt-3'],
    ]);
    assert.deepEqual(fixture.atSend.map(({ attemptId, value }) => value.providerAttemptId === attemptId), [true, true, true]);
    fixture.readIds.length = 0;
    const restarted = port(() => assert.fail('must not send an unresolved attempt'));
    assert.equal((await restarted.lookup(request)).status, 'unknown');
    assert.deepEqual(fixture.readIds, fixture.sentIds);
    await assert.rejects(restarted.generate(request, signal), { code: 'CONTEXT_ATTEMPT_UNKNOWN', mayHaveStarted: true });
});

test('an unlinked retry whose reservation fails cannot erase the original partial or unresolved receipt', async () => {
    const fixture = await dispatchFixture();
    const { request, attempts, port, reserve, signal } = fixture;
    const active = port(async (_adapter, snapshot, rootBudgetId, _bound, options) => {
        await reserve(request.attemptId, snapshot, options, 'unknown');
        attempts.get(request.attemptId).failure = { acceptance: 'accepted', partialResponse: { attemptId: request.attemptId } };
        throw new AgentFault('BUDGET_DEADLINE', 'retry was blocked before reservation completed', { budgetReservationRejected: true, rootBudgetId });
    });
    await assert.rejects(active.generate(request, signal), { code: 'CONTEXT_ATTEMPT_UNKNOWN', mayHaveStarted: true });
    assert.deepEqual(fixture.sentIds, [request.attemptId]);
    assert.deepEqual((await fixture.readLink()).value.providerAttemptIds, [request.attemptId]);
    assert.equal((await port(() => assert.fail('must not send')).lookup(request)).status, 'unknown');
});

test('cold recovery adopts A3 only, ignores a late A2, and rejects a mismatched actual response ID', async () => {
    const fixture = await dispatchFixture();
    const { request, candidate, attempts, port, reserve, signal } = fixture;
    const active = port(async (_adapter, snapshot, _root, _bound, options) => {
        await reserve(request.attemptId, snapshot, options, 'unknown');
        await reserve('wire-attempt-2', snapshot, options, 'unknown');
        await reserve('wire-attempt-3', snapshot, options, 'committed');
        const late = attempts.get('wire-attempt-2');
        Object.assign(late, { state: 'committed', lateResponse: true,
            response: { ...attempts.get('wire-attempt-3').response, attemptId: 'wire-attempt-2' } });
        throw new ProviderFault('E_COMMIT_UNKNOWN', 'simulated interruption before recording the winner in context', { acceptance: 'unknown' });
    });
    await assert.rejects(active.generate(request, signal), { code: 'E_COMMIT_UNKNOWN' });
    const restarted = port(() => assert.fail('cold recovery must not send'));
    const { status, result } = await restarted.lookup(request);
    assert.equal(status, 'found');
    assert.equal(result.attemptId, 'wire-attempt-3');
    assert.equal(result.requestAttemptId, request.attemptId);
    await restarted.verifyCommittedChunks({ ...candidate, chunks: [{ ...request.chunk, ...result }] });
    attempts.get('wire-attempt-3').response.attemptId = request.attemptId;
    await assert.rejects(restarted.lookup(request), { code: 'CONTEXT_USAGE_MISMATCH', mayHaveStarted: true });
});

test('a clean budget rejection before any send remains distinguishable from an older unknown charge', async () => {
    const fixture = await dispatchFixture();
    const { request, port, signal } = fixture;
    const active = port(async (_adapter, _snapshot, rootBudgetId) => {
        throw new AgentFault('E_BACKGROUND_BUDGET_DEFERRED', 'simulated before first reservation', { budgetReservationRejected: true, rootBudgetId });
    });
    await assert.rejects(active.generate(request, signal), { code: 'E_BACKGROUND_BUDGET_DEFERRED', mayHaveStarted: false,
        details: { budgetReservationRejected: true, rootBudgetId: request.execution.rootBudgetId, compressionRequestAttemptId: request.attemptId } });
    assert.deepEqual(fixture.sentIds, []);
    assert.equal((await port(() => assert.fail('must not send')).lookup(request)).status, 'notAccepted');
});

test('cancellation keeps the original request of an unsettled truncation while forbidding publication', async () => {
    const fixture = createFixture();
    const { candidate } = await ready(fixture);
    const request = fixture.model.calls[0];
    const failedResult = { ...fixture.model.result(request), complete: false, usage: {
        providerCommitted: true, providerOutputTruncated: true, providerSettlementConfirmed: false } };
    fixture.model.results.set(request.attemptId, failedResult);
    const revoked = await revokeDrainedCompaction({ candidate: { ...candidate, pendingRequest: request, failedResult },
        port: fixture.port, model: fixture.model, now: Date.now(), settled: true });
    assert.equal(revoked.state, 'unknown');
    assert.equal(revoked.pendingRequest.attemptId, request.attemptId);
    assert.ok(revoked.publicationRevoked);
    assert.equal(revoked.publicationRevoked.resolution, undefined);
});

test('an old link still recovers a semantic-schema failure from a different actual attempt ID', async () => {
    const fixture = await dispatchFixture('legacy-semantic-tail');
    const { request, candidate, port, reserve, key, signal } = fixture;
    const active = port(async (_adapter, snapshot, _root, _bound, options) => {
        await reserve(request.attemptId, snapshot, options, 'unknown');
        return reserve('wire-attempt-2', snapshot, options, 'committed');
    });
    const result = await active.generate(request, signal);
    const { providerAttemptIds: _attemptChain, ...legacy } = (await fixture.readLink()).value;
    fixture.records.get(key.id).value = legacy;
    const failed = { ...candidate, state: 'failed', pendingRequest: null, chunks: [],
        failedResult: { ...result, complete: false, usage: { ...result.usage, digestValidation: 'semantic tail continuation' } },
        error: { code: 'CONTEXT_SOURCE_GAP', mayHaveStarted: false, details: { attemptId: request.attemptId, knownInvalidDigest: true } } };
    const restarted = port(() => assert.fail('legacy recovery must not send'));
    const recovered = await restarted.recoverCommittedFailure(failed);
    assert.equal(recovered.attemptId, 'wire-attempt-2');
    assert.equal(recovered.requestAttemptId, request.attemptId);
    assert.equal(recovered.digest.continuesPrevious, true);
    await assert.rejects(restarted.recoverCommittedFailure({
        ...failed, failedResult: { ...failed.failedResult, attemptId: 'mismatched-provider-attempt' },
    }), { code: 'CONTEXT_USAGE_MISMATCH' });
});
