import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { backgroundTriggerTokens, computeContextLimits } from '../../../src/agent-server/context/budget.ts';
import { createFixture, estimate, execution, fixtureConfig, ready } from './context-fixtures.mjs';
import { sealSummaryNode } from '../../../src/agent-server/context/view.ts';
import { generateCompaction, prepareCompaction } from '../../../src/agent-server/context/compaction.ts';

function gate() {
    let open;
    const entered = new Promise(resolve => { open = resolve; });
    return { entered, open };
}

function setup(options) {
    const fixture = createFixture({ rounds: 7, ...options });
    const { compactor, port, config } = fixture;
    const conversationId = port.capture.conversationId;
    const limits = computeContextLimits(config.model.contextWindow, config.model.maxOutputTokens, config.policy);
    const runInput = () => ({ conversationId, execution: port.capture.execution, config, stepSeq: port.capture.stepSeq, limits });
    const start = () => compactor.start({ ...runInput(), reason: 'background' });
    const progress = () => compactor.getCompactionProgress(conversationId);
    const finish = (lease = port.capture.execution, signal) => compactor.finishExecution(conversationId, lease, port.capture.stepSeq,
        { drainMode: 'fail_fast_soft_drain', signal });
    return { ...fixture, conversationId, limits, runInput, start, progress, finish };
}

function revocationPort(port) {
    port.revokeCandidatePublication = async candidate => {
        const previous = port.candidates.get(candidate.candidateId);
        assert.ok(previous);
        assert.equal(previous.snapshot.compressionGeneration, candidate.snapshot.compressionGeneration);
        if (previous.state === 'published') return;
        if (previous.pendingRequest && !candidate.pendingRequest) {
            assert.equal(candidate.publicationRevoked.resolution?.attemptId, previous.pendingRequest.attemptId);
        }
        port.candidates.set(candidate.candidateId, structuredClone(candidate));
        if (port.capture.candidateId === candidate.candidateId) port.capture.candidateId = null;
    };
}

test('a blocking compaction is timed even between observations, without billing the idle ready interval', async () => {
    let clock = Date.now();
    const { compactor, conversationId, runInput, port } = setup({ now: () => clock });
    const begin = clock;
    const handle = await compactor.start({ ...runInput(), reason: 'hard' });
    clock += 200;
    await handle.completion;
    clock += 1800;
    const publish = port.publishCandidate.bind(port);
    port.publishCandidate = async args => {
        clock += 100;
        return publish(args);
    };
    await compactor.publish(conversationId, 12);
    const { runId, runEpoch } = handle.execution;
    assert.equal(compactor.getCompactionProgress(conversationId), null);
    assert.deepEqual(compactor.takeCompactionIntervals(conversationId, runId, runEpoch + 1), []);
    assert.deepEqual(compactor.takeCompactionIntervals('another', runId, runEpoch), []);
    assert.deepEqual(compactor.takeCompactionIntervals(conversationId, 'another', runEpoch), []);
    const intervals = compactor.takeCompactionIntervals(conversationId, runId, runEpoch);
    assert.deepEqual(intervals.map(entry => [entry.candidateId, Date.parse(entry.startedAt) - begin, Date.parse(entry.endedAt) - begin]),
        [[handle.candidateId, 0, 200], [handle.candidateId, 2000, 2100]]);
    assert.deepEqual(compactor.takeCompactionIntervals(conversationId, runId, runEpoch), []);
});

test('normal foreground request does not wait for soft background; normal release still publishes', { timeout: 4000 }, async () => {
    const fixture = setup();
    const { compactor, port, model, progress, conversationId, limits, config, runInput } = fixture;
    const sent = gate();
    const reply = gate();
    model.onGenerate = async (request, signal, result) => {
        if (model.calls.length === 1) {
            sent.open({ request, signal });
            await reply.entered;
        }
        return result;
    };
    try {
        const foreground = await compactor.beforeRequest({ ...runInput(), estimate: async () => estimate(backgroundTriggerTokens(limits, config.policy)) });
        assert.ok(foreground.backgroundCandidateId);
        const inFlight = await sent.entered;
        assert.deepEqual(progress(), { candidateId: foreground.backgroundCandidateId,
            runId: port.capture.execution.runId, runEpoch: port.capture.execution.runEpoch, reason: 'background', state: 'generating',
            startedAt: inFlight.request.snapshot.createdAt, completedChunks: 0, inFlight: true, stopNewChunks: false });
        assert.equal(compactor.getCompactionProgress('no-such-conversation'), null);
        const done = compactor.finishExecution(conversationId, port.capture.execution, port.capture.stepSeq);
        assert.equal(port.commits, 0);
        assert.equal(inFlight.signal.aborted, false);
        reply.open();
        assert.deepEqual(await done, { state: 'released', candidateId: foreground.backgroundCandidateId });
        assert.ok(model.calls.length > 1);
        assert.equal(port.commits, 1);
        assert.equal(progress(), null);
    } finally { reply.open(); }
});

test('failure stops after the current handoff without re-entering pagination or repairing a known invalid reply', { timeout: 4000 }, async () => {
    const fixture = setup();
    const { port, model, progress, finish, start } = fixture;
    const sent = gate();
    const reply = gate();
    let stopNewRequests;
    const originalGenerate = model.generate.bind(model);
    model.generate = (request, signal, stopSignal) => {
        stopNewRequests = stopSignal;
        return originalGenerate(request, signal);
    };
    model.onGenerate = async (request, signal, result) => {
        if (model.calls.length !== 2) return result;
        sent.open({ request, signal });
        await reply.entered;
        return { ...result, requestAttemptId: request.attemptId, complete: false,
            usage: { providerComplete: true, providerStop: 'completed', validationRepairEligible: true,
                requestAttemptId: request.attemptId, providerAttemptId: result.attemptId, digestValidation: 'fixture invalid digest' } };
    };
    try {
        const handle = await start();
        const held = await sent.entered;
        assert.equal(progress().completedChunks, 1);
        port.inspect = async () => { throw new AgentFault('HISTORY_PAGE_LIMIT', 'synthetic reproduction: history paging is unavailable'); };
        const done = finish();
        assert.equal(progress().stopNewChunks, true);
        assert.equal(progress().inFlight, true);
        assert.equal(stopNewRequests.aborted, true);
        assert.equal(held.signal.aborted, false);
        assert.equal(port.candidates.get(handle.candidateId).state, 'generating');
        reply.open();
        assert.deepEqual(await done, { state: 'released', candidateId: handle.candidateId });
        const stored = port.candidates.get(handle.candidateId);
        assert.equal(stored.state, 'discarded');
        assert.equal(stored.failedResult.attemptId, held.request.attemptId);
        assert.equal(stored.failedResult.usage.digestValidation, 'fixture invalid digest');
        assert.equal(stored.pendingRequest, null);
        assert.equal(stored.chunks.length, 1);
        assert.equal(model.calls.length, 2);
        assert.deepEqual(model.cancellations, []);
        assert.equal(port.commits, 0);
        assert.equal(progress(), null);
    } finally { reply.open(); }
});

test('saved but unhanded request is revoked as not accepted without a model call', { timeout: 4000 }, async () => {
    const fixture = setup();
    const { port, model, progress, start, finish } = fixture;
    revocationPort(port);
    const staged = gate();
    const persist = gate();
    port.beforeSave = async candidate => {
        if (candidate.state === 'generating' && candidate.pendingRequest) {
            staged.open(candidate.pendingRequest);
            await persist.entered;
        }
    };
    try {
        const handle = await start();
        const request = await staged.entered;
        const done = finish();
        assert.equal(progress().inFlight, false);
        assert.equal(progress().stopNewChunks, true);
        persist.open();
        assert.deepEqual(await done, { state: 'released', candidateId: handle.candidateId });
        const stored = port.candidates.get(handle.candidateId);
        assert.deepEqual(stored.publicationRevoked.resolution, { attemptId: request.attemptId, status: 'notAccepted' });
        assert.equal(stored.pendingRequest, null);
        assert.deepEqual(model.calls, []);
        assert.deepEqual(model.lookups, []);
    } finally { persist.open(); }
});

test('an already ready background view is discarded on failure without publishing', { timeout: 4000 }, async () => {
    const fixture = setup();
    const { port, model, progress, start, finish } = fixture;
    const handle = await start();
    const ready = await handle.completion;
    const chunks = structuredClone(ready.chunks);
    const callCount = model.calls.length;
    assert.equal(progress().state, 'ready');
    assert.deepEqual(await finish(), { state: 'released', candidateId: handle.candidateId });
    assert.deepEqual(port.candidates.get(handle.candidateId).chunks, chunks);
    assert.equal(port.candidates.get(handle.candidateId).state, 'discarded');
    assert.equal(model.calls.length, callCount);
    assert.deepEqual(model.cancellations, []);
    assert.equal(port.commits, 0);
    assert.equal(progress(), null);
});

test('failed snapshot stops before dispatch and keeps its progress identity', { timeout: 4000 }, async () => {
    const fixture = setup();
    const { port, model, progress, start, finish } = fixture;
    const snapshotting = gate();
    const permit = gate();
    port.ensureCommunicationWindow = async ({ signal }) => {
        snapshotting.open(signal);
        await permit.entered;
    };
    try {
        const starting = start();
        void starting.catch(() => {});
        const signal = await snapshotting.entered;
        const candidate = progress();
        assert.equal(candidate.state, 'snapshotting');
        assert.equal(candidate.inFlight, false);
        const done = finish();
        assert.equal(signal.aborted, true);
        assert.deepEqual(progress(), { ...candidate, stopNewChunks: true });
        permit.open();
        await assert.rejects(starting, { code: 'CONTEXT_CANCELLED' });
        assert.deepEqual(await done, { state: 'released', candidateId: null });
        assert.equal(port.claims, 0);
        assert.deepEqual(model.calls, []);
        assert.equal(progress(), null);
    } finally { permit.open(); }
});

test('sent unknown retains the original attempt and requires lookup, never retry', { timeout: 4000 }, async () => {
    const fixture = setup();
    const { port, model, progress, start, finish, compactor, conversationId } = fixture;
    revocationPort(port);
    const sent = gate();
    const fail = gate();
    model.onGenerate = async (request, signal) => {
        sent.open({ request, signal });
        await fail.entered;
        throw new AgentFault('E_RESULT_UNKNOWN', 'synthetic receipt unavailable', { attemptId: request.attemptId }, true);
    };
    try {
        const handle = await start();
        const held = await sent.entered;
        const done = finish();
        assert.equal(progress().inFlight, true);
        assert.equal(held.signal.aborted, false);
        fail.open();
        assert.deepEqual(await done, { state: 'unconfirmed', candidateId: handle.candidateId });
        const stored = port.candidates.get(handle.candidateId);
        assert.equal(stored.state, 'unknown');
        assert.equal(stored.error.code, 'E_RESULT_UNKNOWN');
        assert.equal(stored.error.mayHaveStarted, true);
        assert.deepEqual(stored.pendingRequest, held.request);
        assert.equal(stored.publicationRevoked.pendingAttemptId, held.request.attemptId);
        assert.equal((await compactor.recover(conversationId, handle.candidateId)).state, 'unknown');
        assert.deepEqual(model.lookups, [held.request.attemptId, held.request.attemptId]);
        assert.equal(model.calls.length, 1);
        assert.deepEqual(model.cancellations, []);
        assert.equal(port.commits, 0);
    } finally { fail.open(); }
});

test('a timed-out drain fences the original candidate before the next hard request; late result stays on its own attempt', { timeout: 4000 }, async () => {
    let now = Date.now();
    const fixture = setup({ now: () => now });
    const { port, model, start, finish, progress, compactor, runInput, limits, conversationId } = fixture;
    revocationPort(port);
    const sent = gate();
    const reply = gate();
    const oldExecution = { ...port.capture.execution, deadlineAt: new Date(now + 10_000).toISOString() };
    port.capture.execution = oldExecution;
    model.onGenerate = async (request, signal, result) => {
        if (request.execution.runEpoch === oldExecution.runEpoch) {
            sent.open({ request, signal, result });
            await reply.entered;
        }
        return result;
    };
    try {
        const old = await start();
        const held = await sent.entered;
        now += 11_000;
        assert.deepEqual(await finish(oldExecution), { state: 'unconfirmed', candidateId: old.candidateId });
        assert.equal(held.signal.aborted, false);
        assert.equal(port.candidates.get(old.candidateId).state, 'unknown');
        assert.equal(progress(), null);
        port.capture.execution = execution('task', 2);
        const hardSent = gate();
        const hardReply = gate();
        const previousGenerate = model.onGenerate;
        model.onGenerate = async (request, signal, result) => {
            if (request.reason === 'hard') { hardSent.open(request); await hardReply.entered; }
            return previousGenerate(request, signal, result);
        };
        const next = compactor.beforeRequest({ ...runInput(), estimate: async () => estimate(port.commits === 0 ? limits.inputBudget : 100) });
        try {
            const hard = await hardSent.entered;
            assert.equal(progress().runEpoch, 2);
            assert.equal(progress().reason, 'hard');
            assert.equal((await finish(oldExecution)).state, 'not_needed');
            assert.equal(progress().stopNewChunks, false);
            reply.open();
            await old.completion;
            assert.equal(progress().candidateId, hard.snapshot.candidateId);
            assert.equal(port.candidates.get(old.candidateId).state, 'unknown');
        } finally { hardReply.open(); }
        assert.equal((await next).inputTokens, 100);
        assert.equal(port.commits, 1);
        const late = await compactor.recover(conversationId, old.candidateId);
        assert.equal(late.state, 'discarded');
        assert.deepEqual(late.failedResult, held.result);
        assert.equal(late.pendingRequest, null);
        assert.deepEqual(model.cancellations, []);
        assert.equal(model.calls.filter(request => request.execution.runEpoch === oldExecution.runEpoch).length, 1);
    } finally { reply.open(); }
});

test('a calibrated count affects only the soft threshold; full upper bound still forces hard compression', { timeout: 4000 }, async () => {
    const fixture = setup();
    const { port, model, config, compactor, limits, runInput } = fixture;
    const trigger = backgroundTriggerTokens(limits, config.policy);
    const calibrated = upper => ({ ...estimate(upper), confidence: 'conservative', backgroundInputTokens: trigger - 1 });
    const safe = await compactor.beforeRequest({ ...runInput(), estimate: async () => calibrated(trigger) });
    assert.equal(safe.inputTokens, trigger);
    assert.equal(safe.backgroundCandidateId, null);
    assert.equal(model.calls.length, 0);
    const hard = await compactor.beforeRequest({ ...runInput(), estimate: async () => calibrated(port.commits ? 100 : limits.inputBudget) });
    assert.equal(hard.inputTokens, 100);
    assert.ok(model.calls.length > 0);
    assert.ok(model.calls.every(request => request.reason === 'hard'));
});

test('a full retained tail without compressible input must not spend the next background retry', async () => {
    const { compactor, port, config, limits, runInput, conversationId, model } = setup();
    const handle = await compactor.start({ ...runInput(), reason: 'hard' });
    await handle.completion;
    await compactor.publish(conversationId, port.capture.stepSeq);
    const before = structuredClone(port.checkpoints.get(conversationId));
    const calls = model.calls.length;
    assert.equal((await compactor.preview(conversationId, config)).roundIds.length, 0);
    for (let count = 0; count < 3; count++) {
        const decision = await compactor.postStep({ ...runInput(), estimate: estimate(backgroundTriggerTokens(limits, config.policy)) });
        assert.equal(decision.backgroundCandidateId, null);
    }
    assert.equal(model.calls.length, calls);
    assert.deepEqual(port.checkpoints.get(conversationId), before);
});

test('separate user turns crossing the threshold do not trip the same-run immediate retry breaker', async () => {
    const { compactor, config, port, conversationId, limits, runInput } = setup();
    const handle = await compactor.start({ ...runInput(), reason: 'hard' });
    await handle.completion;
    await compactor.publish(conversationId, port.capture.stepSeq);
    let revision = port.capture.viewRevision;
    for (const number of [2, 3, 4]) {
        port.capture.rounds.at(-1).complete = true;
        port.capture.execution = execution('task', number);
        port.capture.execution.roundId = port.appendRound('new request ' + number, { active: true });
        const result = await compactor.postStep({ ...runInput(), estimate: estimate(backgroundTriggerTokens(limits, config.policy)) });
        assert.ok(result.backgroundCandidateId);
        await compactor.finishExecution(conversationId, port.capture.execution, port.capture.stepSeq);
        assert.equal(port.capture.viewRevision, ++revision);
        assert.equal(port.checkpoints.get(conversationId).state, 'idle');
    }
});

test('a calibrated prefix cannot consume the last safety margin before the conservative hard gate', { timeout: 4000 }, async () => {
    const { compactor, config, limits, runInput, finish } = setup();
    const threshold = Math.max(backgroundTriggerTokens(limits, config.policy), limits.inputBudget - limits.margin);
    const measure = upper => ({ ...estimate(upper), confidence: 'conservative', backgroundInputTokens: 123 });
    assert.equal((await compactor.postStep({ ...runInput(), estimate: measure(threshold - 1) })).backgroundCandidateId, null);
    assert.equal((await compactor.postStep({ ...runInput(), estimate: measure(limits.inputBudget) })).backgroundCandidateId, null);
    assert.ok((await compactor.postStep({ ...runInput(), estimate: measure(threshold) })).backgroundCandidateId);
    await finish();
});

async function publishedButFull() {
    const fixture = setup();
    const { compactor, runInput, config, port } = fixture;
    const limits = computeContextLimits(32768, 8192, config.policy);
    const request = { ...runInput(), limits, estimate: async () => estimate(limits.inputBudget + 388),
        estimateCompaction: async (_snapshot, summary) => ({ estimate: estimate(summary.text ? 9000 : 6000),
            modelId: config.model.model, adapterVersion: config.model.adapterVersion }) };
    await assert.rejects(compactor.beforeRequest(request), { code: 'CONTEXT_SUMMARY_BUDGET' });
    assert.equal(port.commits, 1);
    assert.equal(port.checkpoints.get(fixture.conversationId).state, 'hardPaused');
    return { ...fixture, request };
}

test('after publication a larger window or a smaller input recovers without a second compression', async () => {
    for (const widen of [false, true]) {
        const { model, port, compactor, request, config, conversationId } = await publishedButFull();
        const calls = model.calls.length;
        await assert.rejects(compactor.beforeRequest(request), { code: 'CONTEXT_SUMMARY_BUDGET' });
        port.capture.execution = execution('task', 2);
        const result = await compactor.beforeRequest({ ...request, execution: port.capture.execution,
            ...(widen ? { limits: computeContextLimits(65536, 8192, config.policy) } : { estimate: async () => estimate(2400) }) });
        assert.equal(result.inputTokens, widen ? 23940 : 2400);
        assert.equal(result.backgroundCandidateId, null);
        assert.equal(port.checkpoints.get(conversationId).state, 'idle');
        assert.equal(model.calls.length, calls);
        assert.equal(port.commits, 1);
    }
});

test('a stale recheck cannot unlock an unknown attempt or a replacement generation', async () => {
    const { compactor, port, request, model, conversationId } = await publishedButFull();
    const calls = model.calls.length;
    const candidate = port.candidates.get(port.capture.candidateId);
    assert.equal(candidate.state, 'published');
    candidate.state = 'unknown';
    await assert.rejects(compactor.beforeRequest({ ...request, estimate: async () => estimate(2400) }), { code: 'CONTEXT_SUMMARY_BUDGET' });
    candidate.state = 'published';
    await assert.rejects(compactor.beforeRequest({ ...request, estimate: async () => {
        port.capture.compressionGeneration = 'replacement';
        return estimate(2400);
    } }), { code: 'CONTEXT_HISTORY_STALE' });
    assert.equal(port.checkpoints.get(conversationId).state, 'hardPaused');
    assert.equal(model.calls.length, calls);
});

test('a preview already awaiting history cannot start old soft work after release, but the next epoch can', { timeout: 4000 }, async () => {
    const fixture = setup();
    const { port, model, compactor, limits, config, progress, runInput, finish } = fixture;
    const originalPreview = compactor.preview.bind(compactor);
    const previewing = gate();
    const permit = gate();
    const oldInput = runInput();
    const nearSoftLimit = estimate(backgroundTriggerTokens(limits, config.policy));
    compactor.preview = async (...args) => { previewing.open(); await permit.entered; return originalPreview(...args); };
    try {
        const oldStep = compactor.postStep({ ...oldInput, estimate: nearSoftLimit });
        await previewing.entered;
        assert.equal((await finish()).state, 'not_needed');
        permit.open();
        assert.deepEqual(await oldStep, { backgroundCandidateId: null });
        assert.equal(port.claims, 0);
        assert.deepEqual(model.calls, []);
        port.capture.execution = execution('task', 2);
        port.capture.execution.roundId = port.capture.activeRoundId;
        const nextStep = await compactor.postStep({ ...runInput(), estimate: nearSoftLimit });
        assert.ok(nextStep.backgroundCandidateId);
        assert.equal(progress().runEpoch, 2);
        assert.equal(progress().stopNewChunks, false);
        assert.equal((await compactor.finishExecution(runInput().conversationId, port.capture.execution, port.capture.stepSeq)).state, 'released');
        assert.equal(port.commits, 1);
    } finally { permit.open(); }
});

function foldFixture(chunkInputTokens = 16000, readFrameBytes = 256 * 1024) {
    const fixture = setup({ rounds: 30, active: false, config: fixtureConfig({ policy: { chunkInputTokens, readFrameBytes } }) });
    const nodes = Array.from({ length: 25 }, (_, index) => sealSummaryNode({
        kind: 'batch', nodeId: 'source-' + index, firstSeq: index * 2 + 1, lastSeq: index * 2 + 2,
        roundIds: ['round-' + (index + 1)], sourceSpans: [], chunkIds: [], parentBatchIds: [], modelFingerprint: 'old',
        anchors: [], body: '核验原文😀' + index, skeleton: '第' + index + '条', title: '材料' + index, unresolved: [],
        ...(index === 5 ? { historyFeedback: { hitCount: 1, level: 'skeleton', lastHitStep: 4, publishedAtStep: 5 } } : {}),
    }));
    fixture.port.capture.view = { revision: 1, historyEpoch: 1, coveredEndSeq: 50, nodes };
    fixture.port.capture.viewRevision = 1;
    return { ...fixture, nodes };
}

test('fold packs adjacent summaries within the measured limit without dropping child identities or useful hits', async () => {
    const fixture = foldFixture();
    const { candidate } = await ready(fixture);
    const fold = candidate.folds[0];
    assert.ok(fold && fold.children.length >= 17);
    const calls = fixture.model.calls.filter(request => request.reason === 'fold');
    assert.ok(calls.length < fold.children.length / 2, 'small neighbours must share a fold request');
    const targets = calls.flatMap(request => {
        assert.ok(request.chunk.inputTokens <= fixture.config.policy.chunkInputTokens);
        return JSON.parse(request.chunk.body).targets;
    });
    const documents = targets.map(target => JSON.parse(target.text));
    assert.deepEqual(documents.map(entry => entry.sourceNodeId), fold.children.map(child => child.nodeId));
    assert.deepEqual(documents.map(entry => entry.sourceHash), fold.children.map(child => child.hash));
    assert.equal(documents.find(entry => entry.sourceNodeId === 'source-5').historyFeedback.hitCount, 1);
    assert.ok(documents.every(entry => !('sourceSpans' in entry) && !('anchors' in entry)));
    assert.ok(candidate.nextView.nodes.length <= fixture.config.policy.maxActiveNodes);
    assert.deepEqual(fold.children.map(child => child.nodeId), targets.map(target => target.span.itemId));
    const oldCalls = fixture.model.calls.length;
    await generateCompaction({ ...fixture, candidate: structuredClone(candidate), priorView: fixture.port.capture.view,
        signal: new AbortController().signal });
    assert.equal(fixture.model.calls.length, oldCalls);
});

async function prepareFold(fixture) {
    const capture = await fixture.port.claim({ conversationId: fixture.conversationId, expectedHistoryEpoch: 1,
        expectedViewRevision: 1, expectedGeneration: fixture.port.capture.compressionGeneration,
        compressionGeneration: 'old-generation', execution: fixture.port.capture.execution });
    const candidate = await prepareCompaction({ ...fixture, capture, execution: capture.execution,
        reason: 'hard', signal: new AbortController().signal });
    return { candidate, capture };
}

test('fold packing skips a paid fold for an unreachable optimization target, but not for a real input limit', async () => {
    for (const fixedInputTokens of [163821, 120000]) {
        const fixture = foldFixture();
        fixture.config = fixtureConfig({ policy: { foldAfterBatches: 35 } });
        const { candidate, capture } = await prepareFold(fixture);
        const budget = { target: 157286, inputBudget: 222822, fixedInputTokens, summaryBudget: 59000,
            modelId: 'model', nativeViewHash: 'fixture', adapterVersion: 'test' };
        candidate.snapshot = { ...candidate.snapshot, requestBudget: budget };
        const measure = async (snapshot, summary) => ({ ...budget, estimate: estimate(fixedInputTokens === 120000 &&
            summary.text.includes('read=summary:source-5]') ? budget.inputBudget : fixedInputTokens + summary.tokens) });
        await generateCompaction({ ...fixture, candidate, priorView: capture.view, estimateCompaction: measure,
            signal: new AbortController().signal });
        assert.equal(candidate.folds.length, fixedInputTokens === 163821 ? 0 : 1);
        assert.ok(candidate.nextView.fitEvidence.inputTokens < budget.inputBudget);
    }
});

test('fold split honors UTF-8 and the input limit for a single oversized child', async () => {
    const fixture = foldFixture(8192);
    const entry = fixture.nodes[5];
    const { hash, ...source } = entry;
    fixture.nodes[5] = sealSummaryNode({ ...source, body: '保留截断点及其后内容🐱'.repeat(800) + 'end-marker' });
    const { candidate } = await ready(fixture);
    const pieces = fixture.model.calls.filter(call => call.reason === 'fold').flatMap(call => {
        assert.ok(call.chunk.inputTokens <= 8192);
        return JSON.parse(call.chunk.body).targets.filter(part => part.span.itemId === entry.nodeId);
    });
    assert.ok(pieces.length > 1);
    let offset = 0;
    for (const part of pieces) {
        assert.equal(part.span.startByte, offset);
        offset += Buffer.byteLength(part.text);
        assert.equal(part.span.endByte, offset);
    }
    assert.equal(JSON.parse(pieces.map(part => part.text).join('')).body, fixture.nodes[5].body);
    assert.equal(candidate.coverage.gaps.length, 0);
});

test('fold packing never resends a completed prefix when a restored estimator changes the grouping', async () => {
    const fixture = foldFixture(8192);
    const { candidate } = await ready(fixture);
    const frozen = structuredClone(candidate);
    const first = frozen.chunks.findIndex(entry => entry.roundId.startsWith('fold:'));
    assert.ok(first > 0 && first + 1 < frozen.chunks.length);
    const prefix = frozen.chunks.slice(0, first + 1);
    const expected = candidate.chunks.slice(first + 1).map(chunk => chunk.inputBodyHash);
    Object.assign(frozen, { state: 'generating', chunks: prefix, nextView: null, folds: [], batch: null, coverage: null });
    const resumed = subject => ({ ...fixture, candidate: structuredClone(subject), priorView: fixture.port.capture.view,
        signal: new AbortController().signal });
    const attempts = fixture.model.calls.length;
    await assert.rejects(generateCompaction({ ...resumed(frozen), countTokens: text => Math.ceil(Buffer.byteLength(text) * 1.25) }),
        error => error.code === 'CONTEXT_SOURCE_GAP');
    assert.equal(fixture.model.calls.length, attempts);
    const recovered = await generateCompaction(resumed(frozen));
    assert.deepEqual(fixture.model.calls.slice(attempts).map(request => request.inputBodyHash), expected);
    assert.equal(recovered.nextView.coveredEndSeq, candidate.nextView.coveredEndSeq);
});

test('old frozen candidates retain one child per fold request with legacy provenance', async () => {
    const fixture = foldFixture();
    const { candidate, capture } = await prepareFold(fixture);
    const { foldLayout, ...legacy } = candidate.snapshot;
    candidate.snapshot = legacy;
    await generateCompaction({ ...fixture, candidate, priorView: capture.view, signal: new AbortController().signal });
    const calls = fixture.model.calls.filter(request => request.reason === 'fold');
    assert.equal(calls.length, candidate.folds[0].children.length);
    assert.ok(calls.every(request => JSON.parse(request.chunk.body).targets.length === 1));
    assert.ok(calls.every(request => JSON.parse(JSON.parse(request.chunk.body).targets[0].text).sourceSpans));
});

test('draining an already sent fold does not issue a second fold or replace the published view', { timeout: 4000 }, async () => {
    const fixture = setup({ config: fixtureConfig({ policy: { foldAfterBatches: 4, maxActiveNodes: 4 } }) });
    const { port, model, finish, progress, start, compactor, conversationId } = fixture;
    const folding = gate();
    const reply = gate();
    model.onGenerate = async (request, signal, result) => {
        if (request.reason === 'fold') { folding.open({ request, signal }); await reply.entered; }
        return result;
    };
    try {
        for (let ordinal = 0; ordinal < 6; ordinal++) {
            const priorView = structuredClone(port.capture.view);
            const handle = await start();
            const work = await Promise.race([folding.entered, handle.completion]);
            if (work.request) {
                const callCount = model.calls.length;
                const drained = finish();
                assert.equal(progress().stopNewChunks, true);
                assert.equal(work.signal.aborted, false);
                reply.open();
                assert.deepEqual(await drained, { state: 'released', candidateId: handle.candidateId });
                assert.equal(model.calls.length, callCount);
                assert.equal(port.candidates.get(handle.candidateId).failedResult.attemptId, work.request.attemptId);
                assert.deepEqual(port.capture.view, priorView);
                assert.deepEqual(model.cancellations, []);
                return;
            }
            await compactor.publish(conversationId, port.capture.stepSeq);
            port.capture.rounds.at(-1).complete = true;
            port.capture.execution.roundId = port.appendRound('synthetic new history', { active: true });
        }
        assert.fail('fixture must enter a real fold');
    } finally { reply.open(); }
});
