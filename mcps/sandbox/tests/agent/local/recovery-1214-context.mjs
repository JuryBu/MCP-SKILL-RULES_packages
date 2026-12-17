import assert from 'node:assert/strict';
import test from 'node:test';
import { BudgetLedger, MemoryAccountingPort } from '../../../src/agent-server/accounting/budget-ledger.ts';
import { computeConversationContextLimits, ContextCompactor, ContextService, hashContext, sealSummaryNode } from '../../../src/agent-server/context/index.ts';
import { ProviderCompressionModelPort } from '../../../src/agent-server/context/server-adapter.ts';
import { AgentFault } from '../../../src/agent-server/protocol.ts';
import { CompatibleChatAdapter, normalizeChatResponse } from '../../../src/agent-server/providers/compatible-chat.ts';
import { createFixture, estimate, fixtureConfig, fixtureModel, ready } from './context-fixtures.mjs';

const outputLimit = 16_384;
const windowLimit = 131_072;
const compressionAdapter = new ProviderCompressionModelPort({});
const config = fixtureConfig({
    currentModel: { ...fixtureModel, contextWindow: windowLimit, maxOutputTokens: outputLimit },
    policy: { localContextWindowTokens: windowLimit, keepCompleteRounds: 1 },
});
const limits = computeConversationContextLimits(windowLimit, outputLimit, config.policy);

function normalizedFixture(request, truncated) {
    const content = truncated ? '{"body":"截断前的已知片段' : JSON.stringify({
        body: `fixture digest ${request.chunk.roundId}`, skeleton: 'source retained', title: 'fixture',
        unresolved: [], continuesPrevious: Boolean(JSON.parse(request.chunk.body).semanticTail),
    });
    return {
        attemptId: request.attemptId, complete: true, stop: { kind: truncated ? 'truncated' : 'completed' },
        usage: { inputTokens: request.chunk.inputTokens, outputTokens: truncated ? outputLimit : 50 },
        toolCalls: [], problems: [], blocks: [{ type: 'text', text: content }],
    };
}

function responseFor(request, { committed = true, settled = committed, truncated = false } = {}) {
    const result = compressionAdapter.result(request, normalizedFixture(request, truncated), { bodyHash: request.inputBodyHash }, committed);
    return { ...result, usage: { ...result.usage, providerSettlementConfirmed: settled } };
}

function stepInput(fixture, inputTokens) {
    return { conversationId: fixture.port.capture.conversationId, execution: fixture.port.capture.execution, config: fixture.config,
        stepSeq: fixture.port.capture.stepSeq, limits, estimate: async () => estimate(inputTokens) };
}

function longFixture() {
    return createFixture({ config, rounds: 5, text: ordinal => ordinal === 2 ? '原文可查回。'.repeat(4800) : `raw history ${ordinal}` });
}

const targetSize = request => JSON.parse(request.chunk.body).targets
    .reduce((total, part) => total + Buffer.byteLength(part.text), 0);

async function billFixture(fixture, { calls, settleSecond }) {
    const rootBudgetId = fixture.port.capture.execution.rootBudgetId;
    const ledger = new BudgetLedger(new MemoryAccountingPort());
    const sourceRef = 'offline-context-truncation-fixture';
    const adapter = new ProviderCompressionModelPort({ provider: { ledger } });
    await ledger.create({ rootBudgetId, currency: 'USD', maxCostMicros: 200, maxModelCalls: calls, maxOutputTokens: outputLimit,
        deadlineAt: fixture.port.capture.execution.deadlineAt, sourceRef });
    fixture.model.onGenerate = async request => {
        const snapshot = { bodyHash: request.inputBodyHash, snapshotHash: request.inputBodyHash };
        const upperBound = { amountMicros: 40, currency: 'USD', reliable: true, source: 'fixture', sourceRef };
        try {
            await ledger.reserve({ rootBudgetId, attemptId: request.attemptId, actionId: request.actionId,
                snapshotHash: snapshot.snapshotHash, quotaScopeId: sourceRef, upperBound });
        } catch (error) {
            assert.ok(error instanceof AgentFault);
            throw new AgentFault(error.code, error.message, { ...error.details, compressionRequestAttemptId: request.attemptId });
        }
        await ledger.dispatched(request.attemptId);
        const truncated = request.chunk.roundId === 'round-2';
        const complete = !truncated || settleSecond;
        await ledger.settle({ attemptId: request.attemptId, usageRevision: 1, providerExecutionId: request.attemptId, complete,
            charges: [{ component: 'model_usage', amountMicros: complete ? 30 : null, currency: 'USD', kind: 'calculated', usage: {} }] });
        return adapter.committedResult(request, normalizedFixture(request, truncated), snapshot);
    };
    return () => ledger.read(rootBudgetId);
}

test('128K/16K: settled truncation shrinks the failed source without repeating a verified round', async () => {
    const fixture = longFixture();
    const originalHistory = hashContext(fixture.port.items);
    const durableFailures = new Set();
    fixture.port.beforeSave = candidate => {
        if (candidate.failedResult?.usage.providerOutputTruncated) durableFailures.add(candidate.failedResult.attemptId);
    };
    fixture.model.onGenerate = request => responseFor(request, {
        truncated: request.chunk.roundId === 'round-2' && targetSize(request) > 9000,
    });
    const { candidate } = await ready(fixture, 'hard');
    const secondRound = fixture.model.calls.filter(request => request.chunk.roundId === 'round-2');
    assert.ok(secondRound.length > 1);
    assert.ok(targetSize(secondRound[1]) < targetSize(secondRound[0]));
    assert.notEqual(secondRound[1].inputBodyHash, secondRound[0].inputBodyHash);
    assert.ok(durableFailures.has(secondRound[0].attemptId));
    assert.equal(fixture.model.calls.filter(request => request.chunk.roundId === 'round-1').length, 1);
    for (const field of ['attemptId', 'actionId', 'stepId']) {
        assert.equal(new Set(fixture.model.calls.map(request => request[field])).size, fixture.model.calls.length);
    }
    assert.ok(fixture.model.calls.every(request => request.maxOutputTokens === outputLimit
        && request.snapshot.config.policy.localContextWindowTokens === windowLimit
        && request.execution.rootBudgetId === fixture.port.capture.execution.rootBudgetId));
    assert.equal(candidate.pendingRequest, null);
    assert.equal(candidate.chunks.some(chunk => durableFailures.has(chunk.attemptId)), false);
    assert.equal(await fixture.compactor.publish(candidate.conversationId, fixture.port.capture.stepSeq).then(Boolean), true);
    assert.deepEqual(candidate.coverage.completeRoundIds, ['round-1', 'round-2', 'round-3']);
    assert.equal(hashContext(fixture.port.items), originalHistory);
});

test('128K/16K: one uncommitted truncation is not submitted as a second compression', async () => {
    const fixture = longFixture();
    fixture.model.onGenerate = request => responseFor(request, {
        committed: request.chunk.roundId !== 'round-2', truncated: request.chunk.roundId === 'round-2',
    });
    await assert.rejects(ready(fixture, 'hard'), error => error.mayHaveStarted === true);
    assert.equal(fixture.model.calls.length, 2);
    let estimated = false;
    await assert.rejects(fixture.compactor.beforeRequest({ ...stepInput(fixture, 100),
        estimate: async () => { estimated = true; return estimate(100); } }), { code: 'CONTEXT_ATTEMPT_UNKNOWN' });
    assert.equal(estimated, false);
    assert.equal(fixture.port.commits, 0);
});

test('committed truncation with unsettled cost does not reserve another compression', async () => {
    const fixture = longFixture();
    const readLedger = await billFixture(fixture, { calls: 5, settleSecond: false });
    await assert.rejects(ready(fixture, 'hard'), error => error.code === 'CONTEXT_SOURCE_GAP' && /费用尚未确认结清/.test(error.message));
    assert.equal(fixture.model.calls.length, 2);
    const state = await readLedger();
    assert.equal(state.reservations.length, 2);
    assert.equal(state.reservations.find(reservation => reservation.attemptId === fixture.model.calls[1].attemptId).state, 'unsettled');
    assert.equal(state.budget.heldMicros, 40);
    assert.equal(fixture.port.commits, 0);
});

test('recovering a persisted request uses its settled truncation and does not regenerate its original input', async () => {
    const fixture = longFixture();
    fixture.model.onGenerate = request => responseFor(request, {
        truncated: request.chunk.roundId === 'round-2' && targetSize(request) > 9000,
    });
    fixture.port.beforeSave = candidate => {
        if (candidate.state === 'generating' && candidate.pendingRequest && candidate.failedResult?.usage.providerOutputTruncated) {
            fixture.port.beforeSave = null;
            throw new Error('fixture interrupted before saving the known-failure transition');
        }
    };
    await assert.rejects(ready(fixture, 'hard'), /fixture interrupted/);
    const { conversationId, candidateId } = fixture.port.capture;
    const previous = await fixture.port.getCandidate(conversationId, candidateId);
    assert.equal(previous.pendingRequest.attemptId, fixture.model.calls[1].attemptId);
    const compactor = new ContextCompactor({ port: fixture.port, sources: fixture.sources, model: fixture.model });
    const resumed = await compactor.recover(conversationId, candidateId);
    const candidate = await resumed.completion;
    assert.equal(candidate.state, 'ready');
    assert.equal(candidate.pendingRequest, null);
    assert.deepEqual(fixture.model.lookups, [previous.pendingRequest.attemptId]);
    assert.equal(fixture.model.calls.filter(request => request.inputBodyHash === previous.pendingRequest.inputBodyHash).length, 1);
    assert.equal(fixture.model.calls.filter(request => request.chunk.roundId === 'round-1').length, 1);
    assert.equal(await compactor.publish(conversationId, fixture.port.capture.stepSeq).then(Boolean), true);
});

test('a cap-hitting chunk is reduced at most twice when both smaller outputs still truncate', async () => {
    const fixture = longFixture();
    fixture.model.onGenerate = request => responseFor(request, { truncated: request.chunk.roundId === 'round-2' });
    await assert.rejects(ready(fixture, 'hard'), { code: 'CONTEXT_SOURCE_GAP' });
    assert.equal(fixture.model.calls.filter(request => request.chunk.roundId === 'round-2').length, 3);
    const candidate = [...fixture.port.candidates.values()].at(-1);
    assert.equal(candidate.truncationRecoveries.length, 2);
    assert.ok(candidate.truncationRecoveries[0].maxTargetBytes > candidate.truncationRecoveries[1].maxTargetBytes);
    assert.equal(candidate.chunks.length, 1);
    assert.equal(fixture.port.commits, 0);
});

test('settled truncation uses the remaining root budget; the real local ledger refuses a third dispatch', async () => {
    const fixture = longFixture();
    const readLedger = await billFixture(fixture, { calls: 2, settleSecond: true });
    await assert.rejects(ready(fixture, 'hard'), { code: 'E_BUDGET_EXCEEDED' });
    const state = await readLedger();
    assert.equal(state.budget.spentCalls, 2);
    assert.equal(state.budget.spentMicros, 60);
    assert.equal(state.reservations.length, 2);
    assert.ok(state.reservations.every(reservation => reservation.state === 'settled' && reservation.heldMicros === 0));
    assert.equal(fixture.model.calls.length, 3);
    assert.equal(fixture.port.commits, 0);
});

test('settled truncation can split a fold while preserving its saved child and history hit identities', async () => {
    const foldConfig = fixtureConfig({ currentModel: config.model, policy: { ...config.policy, stableHeadBatches: 1, stableTailBatches: 1,
        foldAfterBatches: 3, maxActiveNodes: 3 } });
    const fixture = createFixture({ config: foldConfig, rounds: 6 });
    const nodes = Array.from({ length: 3 }, (_, index) => {
        const ordinal = index + 1;
        return sealSummaryNode({ kind: 'batch', nodeId: `prior-${ordinal}`, firstSeq: ordinal * 2 - 1, lastSeq: ordinal * 2,
            roundIds: [`round-${ordinal}`], sourceSpans: [], chunkIds: [], parentBatchIds: [], modelFingerprint: foldConfig.modelFingerprint,
            body: ordinal === 3 ? '可定位的原摘要。'.repeat(1000) : `old summary ${ordinal}`, skeleton: 'stable outline', title: `prior ${ordinal}`,
            anchors: [], unresolved: [], ...(ordinal >= 2 ? { historyFeedback: { hitCount: 3, lastHitStep: 8, publishedAtStep: 4, level: 'body' } } : {}) });
    });
    fixture.port.capture.view = { revision: 1, historyEpoch: 1, coveredEndSeq: 6, nodes };
    fixture.port.capture.viewRevision = 1;
    fixture.model.onGenerate = request => responseFor(request, { truncated: request.reason === 'fold' && targetSize(request) > 9000 });
    const { candidate } = await ready(fixture, 'hard');
    const foldCalls = fixture.model.calls.filter(request => request.reason === 'fold');
    assert.ok(foldCalls.length >= 3 && targetSize(foldCalls[2]) < targetSize(foldCalls[1]));
    assert.equal(foldCalls.filter(request => request.inputBodyHash === foldCalls[0].inputBodyHash).length, 1);
    assert.equal(fixture.model.calls.filter(request => request.reason === 'hard').length, 1);
    assert.deepEqual(candidate.folds[0].children.map(child => child.hash), nodes.slice(1).map(node => node.hash));
    assert.ok(candidate.folds[0].feedbackSourceNodeIds.includes('prior-2'));
});

test('known hard pause keeps its reason, then allows a smaller input without resubmitting the failed compression', async () => {
    const fixture = createFixture({ config, rounds: 5 });
    fixture.model.onGenerate = request => responseFor(request, { truncated: true });
    await assert.rejects(ready(fixture, 'hard'), { code: 'CONTEXT_SOURCE_GAP' });
    assert.equal((await fixture.compactor.context(fixture.port.capture.conversationId)).scheduler.state, 'hardPaused');
    await assert.rejects(fixture.compactor.beforeRequest(stepInput(fixture, limits.inputBudget)),
        error => error.code === 'CONTEXT_SOURCE_GAP' && error.mayHaveStarted === false && error.details.compressionOutputTruncated === true);
    const next = await fixture.compactor.beforeRequest(stepInput(fixture, 100));
    assert.equal(next.inputTokens, 100);
    assert.equal(next.backgroundCandidateId, null);
    assert.equal(fixture.model.calls.length, 1);
    assert.equal(fixture.port.commits, 0);
});

function historyBuildFixture(keepCompleteRounds = 1) {
    const localConfig = fixtureConfig({ currentModel: config.model, policy: { ...config.policy, keepCompleteRounds } });
    const fixture = createFixture({ config: localConfig, rounds: 0 });
    const native = { role: 'assistant', content: 'keep original assistant message', native_extension: { exact: true } };
    for (let ordinal = 1; ordinal <= 6; ordinal++) {
        const json = { choices: [{ message: native, finish_reason: 'stop' }] };
        const response = normalizeChatResponse(`fixture-native-${ordinal}`, { httpStatus: 200, headers: {}, body: JSON.stringify(json), json });
        const text = ordinal <= 4 ? `original ${ordinal}: ${'old raw text '.repeat(300)}` : `keep raw user ${ordinal}`;
        fixture.port.appendRound(text, { active: ordinal === 6, modelValue: { kind: 'model', protocol: 'compatible_chat', response } });
    }
    fixture.port.capture.execution.roundId = fixture.port.capture.activeRoundId;
    const service = new ContextService({ compactor: fixture.compactor, maxReadBytes: 1024, maxViewBytes: 8192, pageSize: 2 });
    const materialReads = [];
    const input = { conversationId: fixture.port.capture.conversationId, adapter: new CompatibleChatAdapter(),
        modelId: config.model.model, baseView: { protocol: 'compatible_chat', messages: [] },
        context: { signal: new AbortController().signal,
            readHistory: query => fixture.port.readHistory({ ...query, view: 'raw', effectiveOnly: true }),
            readContent: contentId => fixture.port.readContent(fixture.port.capture.conversationId, contentId) },
        readItem: item => { materialReads.push(item.seq); return fixture.port.readContent(fixture.port.capture.conversationId, item.contentId); },
        compression: { config: localConfig, execution: fixture.port.capture.execution, limits, stepSeq: fixture.port.capture.stepSeq } };
    return { fixture, service, input, materialReads, native };
}

test('oversized ordinary history triggers bounded compaction from references without dropping or changing the native tail', async () => {
    const { fixture, service, input, materialReads, native } = historyBuildFixture();
    const original = hashContext(fixture.port.items);
    const built = await service.buildView(input);
    assert.equal(fixture.port.commits, 1);
    assert.equal(built.summary.coveredEndSeq, 8);
    assert.equal(built.history.completeTail, true);
    assert.equal(built.history.loadedItems, 4);
    assert.deepEqual(built.view.messages.at(-1), native);
    assert.equal(built.view.messages.at(-2).content, 'keep raw user 6');
    assert.ok(materialReads.length > 0 && materialReads.every(seq => seq > 8));
    assert.equal(hashContext(fixture.port.items), original);
    assert.ok(fixture.port.capture.view.nodes.some(node => node.sourceSpans.some(span => span.itemId === 'user-1')));
});

test('oversized retained history without a legal prefix still stops before any compression charge', async () => {
    const { fixture, service, input } = historyBuildFixture(8);
    await assert.rejects(service.buildView(input), { code: 'CONTEXT_INPUT_BUDGET' });
    assert.equal(fixture.model.calls.length, 0);
    assert.equal(fixture.port.commits, 0);
});

test('the real 32 MiB ordinary-history limit is recognized using references only', async () => {
    const { fixture, input, materialReads } = historyBuildFixture(8);
    for (const item of fixture.port.items.filter(entry => entry.itemId === 'user-1' || entry.itemId === 'user-2')) {
        item.objectRef.rawBytes = 17 * 1024 * 1024;
    }
    const service = new ContextService({ compactor: fixture.compactor, maxReadBytes: 1024, maxViewBytes: 64 * 1024 * 1024, pageSize: 2 });
    await assert.rejects(service.buildView(input), error => error.code === 'CONTEXT_INPUT_BUDGET' && /32MiB/.test(error.message));
    assert.equal(materialReads.length, 0);
    assert.equal(fixture.model.calls.length, 0);
});
