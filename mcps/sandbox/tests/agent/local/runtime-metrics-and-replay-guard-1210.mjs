import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunMetricsCollector, intersectIntervalsMs, mergeIntervalsMs } from '../../../src/agent-server/run-metrics.js';
import { buildFormatCorrectionFeedback, isRepairableModelFormatMistake, isReplayableModelResponse } from '../../../src/agent-server/replay-guard.js';
import { createExecutionProgress } from '../../../src/agent-server/execution-progress.js';
import { createProviderExecutor } from '../../../src/agent-server/execution.js';
import { createAgentRuntime } from '../../../src/agent-server/runtime.js';
import { AgentFault, canonicalJson, operationHash } from '../../../src/agent-server/protocol.js';
import { MemoryStore } from '../../../src/agent-server/storage/memory.js';
import { createHash } from 'node:crypto';

function baseUsage(overrides = {}) {
    return {
        inputTokens: 1000,
        inputUncachedTokens: 200,
        outputTokens: 250,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        reasoningTokens: 150,
        totalTokens: 1250,
        inputIncludesCache: true,
        outputIncludesReasoning: true,
        providerCostMicros: null,
        providerCostCurrency: null,
        raw: {},
        issues: [],
        outputTokenDetails: null,
        ...overrides,
    };
}

function baseResponse(overrides = {}) {
    return {
        attemptId: 'att-1',
        providerRequestId: null,
        providerResponseId: 'resp-1',
        modelId: 'deepseek-flash',
        routeId: null,
        blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: 'ok', nativeRef: '0', native: { type: 'text', text: 'ok' } }],
        toolCalls: [],
        stop: { kind: 'completed', native: 'stop' },
        usage: baseUsage(),
        raw: { httpStatus: 200, headers: {}, body: '{"ok":true}', json: { ok: true } },
        complete: true,
        canExecuteTools: false,
        replayMessages: [{ role: 'assistant', content: 'ok' }],
        problems: [],
        ...overrides,
    };
}

test('RunMetricsCollector merges overlapping compaction intervals, preserves null TTFT, and computes TPS & cache rate accurately', () => {
    assert.equal(mergeIntervalsMs([[100, 300], [200, 500], [600, 800]]), 600);
    assert.equal(intersectIntervalsMs([[100, 500], [600, 800]], [[200, 300], [450, 700]]), 250);

    const collector = new RunMetricsCollector({ runId: 'run-1', runEpoch: 2 }, { nowWallMs: 10_000, nowMonoMs: 1_000 });
    // Step 1: non-streaming -> TTFT must remain null (never 0)
    collector.recordModelStep({
        stepId: 's1',
        attemptId: 'a1',
        modelId: 'deepseek-flash',
        preparingMs: 18,
        streamingMs: 2_500,
        retryBackoffMs: 500,
        ttftFirstEventMs: null,
        ttftFirstVisibleContentMs: null,
        usage: baseUsage({ inputTokens: 1000, cacheReadTokens: 800, outputTokens: 200, reasoningTokens: 120, inputIncludesCache: true, outputIncludesReasoning: true }),
        prepStartMonoMs: 1_000,
        prepEndMonoMs: 1_018,
        streamStartMonoMs: 1_020,
        streamEndMonoMs: 3_520,
    });
    // Step 2: streaming with Anthropic-style inputIncludesCache=false and outputIncludesReasoning=false
    collector.recordModelStep({
        stepId: 's2',
        attemptId: 'a2',
        modelId: 'progrok-x',
        preparingMs: 12,
        streamingMs: 2_000,
        retryBackoffMs: 0,
        ttftFirstEventMs: 180,
        ttftFirstVisibleContentMs: 620,
        usage: baseUsage({ inputTokens: 200, cacheReadTokens: 600, cacheWriteTokens: 200, outputTokens: 100, reasoningTokens: 300, inputIncludesCache: false, outputIncludesReasoning: false }),
        prepStartMonoMs: 3_600,
        prepEndMonoMs: 3_612,
        streamStartMonoMs: 3_620,
        streamEndMonoMs: 5_620,
    });
    collector.recordToolExecution(400, 2, 5_630, 6_030);

    // Wrong run/epoch compaction must be ignored
    collector.observeCompaction({
        candidateId: 'cand-other',
        runId: 'run-1',
        runEpoch: 1,
        reason: 'background',
        state: 'generating',
        startedAt: new Date(10_500).toISOString(),
        completedChunks: 1,
        inFlight: 1,
        stopNewChunks: false,
    }, 15_000);

    // Own compaction runs [11_000, 15_500] (overlaps foreground [10_020..12_520] and [12_620..14_620] and [14_630..15_030])
    collector.observeCompaction({
        candidateId: 'cand-own',
        runId: 'run-1',
        runEpoch: 2,
        reason: 'background',
        state: 'generating',
        startedAt: new Date(11_000).toISOString(),
        completedChunks: 2,
        inFlight: 1,
        stopNewChunks: false,
    }, 15_500);

    const snap = collector.snapshot(6_500);
    assert.equal(snap.modelCalls, 2);
    assert.equal(snap.toolCalls, 2);
    assert.equal(snap.preparingMs, 30);
    assert.equal(snap.streamingMs, 4_000); // (2500 - 500) + 2000
    assert.equal(snap.retryBackoffMs, 500);
    assert.equal(snap.toolMs, 400);
    assert.equal(snap.ttftFirstEventMs, 180);
    assert.equal(snap.ttftFirstVisibleContentMs, 620);
    assert.equal(snap.stepSamples[0].ttftFirstEventMs, null);
    assert.equal(snap.stepSamples[0].ttftFirstVisibleContentMs, null);
    assert.equal(snap.effectiveOutputTokens, 600); // 200 + (100 + 300)
    assert.equal(snap.outputTps, 150); // 600 / 4s
    assert.equal(snap.inputTokens, 2000); // 1000 + (200+600+200)
    assert.equal(snap.cacheReadTokens, 1400);
    assert.equal(snap.cacheReadRate, 0.7); // 1400 / 2000
    assert.equal(snap.compactionCount, 1);
    assert.equal(snap.compactionWallMs, 4_500);
    assert.ok(snap.compactionOverlapWallMs > 0);
    assert.equal(snap.compactionExclusiveWallMs, snap.compactionWallMs - snap.compactionOverlapWallMs);
});

test('isReplayableModelResponse blocks malformed tool_calls while preserving normal truncated responses', () => {
    // 7bd4727b seq=20 reproduction: E_TOOL_ARGUMENTS + replayMessages contains malformed tool_calls + toolCalls=[]
    const malformed = baseResponse({
        stop: { kind: 'unknown', native: 'tool_calls' },
        problems: ['E_TOOL_ARGUMENTS'],
        toolCalls: [],
        canExecuteTools: false,
        replayMessages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{"cmd":"\\.png"}' } }] }],
    });
    assert.equal(isReplayableModelResponse(malformed), false);
    assert.equal(isRepairableModelFormatMistake(malformed), true);
    assert.match(buildFormatCorrectionFeedback(malformed, 1), /E_TOOL_ARGUMENTS/);

    // Even if problems were somehow empty, replayMessages containing tool_calls with toolCalls=[] must still be rejected
    const sneakyMalformed = baseResponse({
        stop: { kind: 'completed', native: 'stop' },
        problems: [],
        toolCalls: [],
        canExecuteTools: false,
        replayMessages: [{ role: 'assistant', tool_calls: [{ id: 'c1' }] }],
    });
    assert.equal(isReplayableModelResponse(sneakyMalformed), false);

    // Normal truncated text response must remain replayable (supports 1.20.9 continuation)
    const truncated = baseResponse({
        stop: { kind: 'truncated', native: 'length' },
        problems: [],
        toolCalls: [],
        canExecuteTools: false,
    });
    assert.equal(isReplayableModelResponse(truncated), true);
    assert.equal(isRepairableModelFormatMistake(truncated), false);
});

test('createExecutionProgress tracks distinct first-event vs first-visible-content TTFT and keeps null when unmeasured', async () => {
    const checkpoints = [];
    const controller = new AbortController();
    const progress = createExecutionProgress({
        signal: controller.signal,
        checkpoint: async (phase, payload) => { checkpoints.push({ phase, payload }); },
    }, { stepId: 's1', actionId: 'a1' }, { requestStartedMonoMs: performance.now() - 50 });

    const attempt = { attemptId: 'att-1', snapshot: { actionId: 'a1' } };
    // Keep-alive only must not trigger TTFT
    await progress.onPartial(attempt, {
        attemptId: 'att-1', seq: 0, receivedAt: new Date().toISOString(),
        kind: 'event', eventType: 'keep_alive', native: null, providerResponseId: null, keepAliveOnly: true,
    });
    assert.equal(progress.telemetry().ttftFirstEventMs, null);
    assert.equal(progress.telemetry().ttftFirstVisibleContentMs, null);
    assert.equal(progress.telemetry().keepAliveCount, 1);

    // Thought delta triggers firstEventMs but NOT firstVisibleContentMs
    await progress.onPartial(attempt, {
        attemptId: 'att-1', seq: 1, receivedAt: new Date().toISOString(),
        kind: 'event', eventType: 'thought', native: null, providerResponseId: null, thoughtDelta: 'thinking...', semantic: true,
    });
    const t1 = progress.telemetry();
    assert.ok(typeof t1.ttftFirstEventMs === 'number' && t1.ttftFirstEventMs >= 40);
    assert.equal(t1.ttftFirstVisibleContentMs, null);

    // Text delta triggers firstVisibleContentMs
    await progress.onPartial(attempt, {
        attemptId: 'att-1', seq: 2, receivedAt: new Date().toISOString(),
        kind: 'event', eventType: 'text', native: null, providerResponseId: null, textDelta: 'hello', semantic: true,
    });
    const t2 = progress.telemetry();
    assert.ok(typeof t2.ttftFirstVisibleContentMs === 'number' && t2.ttftFirstVisibleContentMs >= t1.ttftFirstEventMs);
    progress.close();
});

test('createProviderExecutor auto-repairs malformed tool call within budget, calls recordCommittedInput, and passes fail_fast_soft_drain on error', async () => {
    const runtime = createAgentRuntime();
    const client = { principalId: 'p1', clientId: 'c1' };
    const prepTemp = await runtime.dispatch('conversations.prepareTemporaryCreate', {}, client);
    assert.equal(prepTemp.ok, true);
    const created = await runtime.dispatch('conversations.create', {
        clientCommandId: prepTemp.data.clientCommandId, retention: { mode: 'temporary' }, options: { profileId: 'prof-1', modelId: 'deepseek-flash' },
    }, client);
    assert.equal(created.ok, true);
    const cid = created.data.conversationId;
    const lease = created.data.control;

    let callIndex = 0;
    const recordedCommitted = [];
    const releaseModes = [];
    const seenViews = [];

    const executor = createProviderExecutor({
        plan: async () => ({
            profile: { profileId: 'prof-1', revision: 1, protocol: 'compatible_chat' },
            adapter: { protocol: 'compatible_chat', version: '1', continueView: (v) => v },
            modelId: 'deepseek-flash',
            rootBudgetId: 'rb-1',
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            parameters: {},
            catalogVersion: '1',
            capabilityVersion: '1',
            priceVersion: null,
            maxModelCalls: 5,
            maxOutputTokens: 4096,
            toolNames: [],
        }),
        prepareRequest: async (_ctx, _plan, input) => {
            seenViews.push(structuredClone(input.view));
            return {
                adapter: { protocol: 'compatible_chat', version: '1' },
                snapshot: { bodyHash: `bh-${seenViews.length}`, modelId: 'deepseek-flash', endpoint: 'https://api.deepseek.com' },
                upperBound: { currency: 'USD', maxCostMicros: 1000 },
            };
        },
        dispatcher: {
            execute: async () => {
                callIndex++;
                if (callIndex === 1) {
                    return baseResponse({
                        attemptId: 'att-bad-1',
                        stop: { kind: 'unknown', native: 'tool_calls' },
                        problems: ['E_TOOL_ARGUMENTS'],
                        toolCalls: [],
                        canExecuteTools: false,
                        replayMessages: [{ role: 'assistant', tool_calls: [{ id: 'bad', function: { name: 'run_command', arguments: '{bad' } }] }],
                    });
                }
                return baseResponse({
                    attemptId: 'att-good-2',
                    blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: 'fixed reply', nativeRef: '0', native: { type: 'text', text: 'fixed reply' } }],
                    replayMessages: [{ role: 'assistant', content: 'fixed reply' }],
                });
            },
        },
        tools: {
            modelFunctionSchemasFor: () => [],
            modelSchemaHashesFor: () => ({}),
            execute: async () => ({ ok: true, data: {} }),
            suspendForApproval: async () => 'released',
            resumePending: async () => ({ ready: false }),
        },
        toolContext: async (ctx) => ({
            conversationId: ctx.snapshot.conversationId,
            runId: ctx.snapshot.runId,
            principalId: 'p1',
            policyRevision: 1,
            retention: { mode: 'temporary' },
            roots: [],
            signal: ctx.signal,
        }),
        publish: async () => [],
        recordCommittedInput: (input) => { recordedCommitted.push(input); },
        release: async (_ctx, drainMode) => { releaseModes.push(drainMode); return 'released'; },
    });

    await runtime.setExecutor(executor);
    const started = await runtime.dispatch('runs.startInteractive', {
        conversationId: cid,
        controlLeaseId: lease.controlLeaseId,
        controlEpoch: lease.controlEpoch,
        clientCommandId: 'run-1',
        input: { text: 'test auto repair' },
    }, client);
    assert.equal(started.ok, true);
    const runId = started.data.runId;

    // Wait for completion
    let run;
    for (let i = 0; i < 100; i++) {
        const res = await runtime.dispatch('runs.get', { conversationId: cid, runId }, client);
        run = res.data;
        if (['succeeded', 'failed', 'paused', 'outcome_unknown'].includes(run.state)) break;
        await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(run.state, 'succeeded');
    assert.equal(callIndex, 2);
    assert.equal(recordedCommitted.length, 2);
    assert.equal(recordedCommitted[1].bodyHash, 'bh-2');
    // Second view must include transient format correction feedback
    assert.ok(seenViews[1].messages.some(m => typeof m.content === 'string' && m.content.includes('System format correction #1')));
    // History check: malformed step must be effective=false, repaired step effective=true
    const history = await runtime.dispatch('conversations.readHistory', { conversationId: cid, limit: 20 }, client);
    const modelItems = history.data.items.filter(it => it.role === 'assistant');
    assert.equal(modelItems.length, 2);
    assert.equal(modelItems[0].effective, false);
    assert.equal(modelItems[1].effective, true);
    assert.equal(releaseModes[0], 'normal');
    assert.equal(run.metrics.modelCalls, 2);

    // Test fail_fast_soft_drain on error
    const failReleaseModes = [];
    const failingExecutor = createProviderExecutor({
        plan: async () => { throw new AgentFault('CONTEXT_SOURCE_GAP', 'simulated failure'); },
        prepareRequest: async () => { throw new Error('unreachable'); },
        dispatcher: { execute: async () => { throw new Error('unreachable'); } },
        tools: { modelFunctionSchemasFor: () => [], modelSchemaHashesFor: () => ({}), execute: async () => ({ ok: true }), suspendForApproval: async () => 'released', resumePending: async () => ({ ready: false }) },
        toolContext: async (ctx) => ({ conversationId: ctx.snapshot.conversationId, runId: ctx.snapshot.runId, principalId: 'p1', policyRevision: 1, retention: { mode: 'temporary' }, roots: [], signal: ctx.signal }),
        publish: async () => [],
        release: async (_ctx, drainMode) => { failReleaseModes.push(drainMode); return 'released'; },
    });
    await runtime.setExecutor(failingExecutor);
    const started2 = await runtime.dispatch('runs.startInteractive', {
        conversationId: cid,
        controlLeaseId: lease.controlLeaseId,
        controlEpoch: lease.controlEpoch,
        clientCommandId: 'run-2',
        input: { text: 'test fail fast soft drain' },
    }, client);
    for (let i = 0; i < 100; i++) {
        const res = await runtime.dispatch('runs.get', { conversationId: cid, runId: started2.data.runId }, client);
        if (['succeeded', 'failed', 'paused', 'outcome_unknown'].includes(res.data.state)) break;
        await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(failReleaseModes[0], 'fail_fast_soft_drain');
    await runtime.close();
});

test('runs.observe(tail) uses backward event scan, compacts bursty run.progress deltas, and stays well under 9 KiB', async () => {
    const runtime = createAgentRuntime();
    const client = { principalId: 'p1', clientId: 'c1' };
    const prepTemp = await runtime.dispatch('conversations.prepareTemporaryCreate', {}, client);
    const created = await runtime.dispatch('conversations.create', {
        clientCommandId: prepTemp.data.clientCommandId, retention: { mode: 'temporary' }, options: { profileId: 'prof-1', modelId: 'deepseek-flash' },
    }, client);
    const cid = created.data.conversationId;
    const lease = created.data.control;

    await runtime.setExecutor({
        execute: async (ctx) => {
            for (let i = 0; i < 40; i++) {
                await ctx.checkpoint('streaming', {
                    stepId: 'step-burst',
                    attemptId: 'att-burst',
                    partial: { seq: i, textDelta: `chunk-${i}-${'x'.repeat(80)} `, receivedAt: new Date().toISOString() },
                });
            }
            return {
                status: 'succeeded',
                cleanupState: 'not_needed',
                effectState: 'confirmed',
                result: { text: `final answer ${'y'.repeat(3000)}` },
            };
        },
    });

    const started = await runtime.dispatch('runs.startInteractive', {
        conversationId: cid,
        controlLeaseId: lease.controlLeaseId,
        controlEpoch: lease.controlEpoch,
        clientCommandId: 'run-tail-1',
        input: { text: 'burst stream' },
    }, client);
    const runId = started.data.runId;
    for (let i = 0; i < 100; i++) {
        const res = await runtime.dispatch('runs.get', { conversationId: cid, runId }, client);
        if (res.data.state === 'succeeded') break;
        await new Promise(r => setTimeout(r, 20));
    }

    const obs = await runtime.dispatch('runs.observe', { conversationId: cid, runId, view: 'tail' }, client);
    assert.equal(obs.ok, true);
    const payloadBytes = Buffer.byteLength(JSON.stringify(obs));
    assert.ok(payloadBytes <= 9216, `expected tail observation <= 9216 bytes, got ${payloadBytes}`);
    // 40 consecutive streaming run.progress events should be compacted down drastically
    const progressEvents = obs.data.events.filter(e => e.type === 'run.progress');
    assert.ok(progressEvents.length <= 2, `expected <= 2 compacted progress events, got ${progressEvents.length}`);
    assert.equal(obs.data.resultPreviewTruncated, true);
    assert.ok(obs.data.visibleText.startsWith('final answer '));
    await runtime.close();
});

test('conversations.export supports lastRounds and reads >64KiB legacy model_step with huge raw.body without dropping content', async () => {
    const runtime = createAgentRuntime();
    const client = { principalId: 'p1', clientId: 'c1' };
    const prepTemp = await runtime.dispatch('conversations.prepareTemporaryCreate', {}, client);
    const created = await runtime.dispatch('conversations.create', {
        clientCommandId: prepTemp.data.clientCommandId, retention: { mode: 'temporary' }, options: { profileId: 'prof-1', modelId: 'deepseek-flash' },
    }, client);
    const cid = created.data.conversationId;
    const lease = created.data.control;

    let roundCounter = 0;
    await runtime.setExecutor({
        execute: async (ctx) => {
            roundCounter++;
            // Simulate a huge legacy raw.body (300 KiB > old 64 KiB cap) alongside real visible answer
            const hugeRawBody = 'S'.repeat(300 * 1024);
            const answer = `round-${roundCounter}-answer-token`;
            await ctx.recordStep({
                kind: 'model',
                operationId: `m-${roundCounter}`,
                stepId: `step-${roundCounter}`,
                actionId: `act-${roundCounter}`,
                protocol: 'compatible_chat',
                response: baseResponse({
                    attemptId: `att-${roundCounter}`,
                    blocks: [
                        { index: 0, candidateIndex: 0, type: 'text', text: `secret-thought-${roundCounter}`, thought: true, nativeRef: '0', native: { type: 'thought' } },
                        { index: 1, candidateIndex: 0, type: 'text', text: answer, nativeRef: '1', native: { type: 'text', text: answer } },
                    ],
                    raw: { httpStatus: 200, headers: {}, body: hugeRawBody, json: { ok: true } },
                    replayMessages: [{ role: 'assistant', content: answer }],
                }),
            });
            return { status: 'succeeded', cleanupState: 'not_needed', effectState: 'confirmed', result: { text: answer } };
        },
    });

    for (let r = 1; r <= 3; r++) {
        const started = await runtime.dispatch('runs.startInteractive', {
            conversationId: cid,
            controlLeaseId: lease.controlLeaseId,
            controlEpoch: lease.controlEpoch,
            clientCommandId: `run-exp-${r}`,
            input: { text: `prompt-${r}` },
        }, client);
        for (let i = 0; i < 100; i++) {
            const res = await runtime.dispatch('runs.get', { conversationId: cid, runId: started.data.runId }, client);
            if (res.data.state === 'succeeded') break;
            await new Promise(r2 => setTimeout(r2, 15));
        }
    }

    const exported = await runtime.dispatch('conversations.export', { conversationId: cid, lastRounds: 1 }, client);
    assert.equal(exported.ok, true);
    assert.equal(exported.data.truncatedContentIds.length, 0);
    assert.match(exported.data.markdown, /round-3-answer-token/);
    assert.doesNotMatch(exported.data.markdown, /round-1-answer-token/);
    await runtime.close();
});

test('recordExecutorStep replays legacy full-step operationHash receipt on durable stores while rejecting altered payload with COMMAND_CONFLICT', async () => {
    // Wrap MemoryStore to simulate durable store capabilities so hotProviderResponse runs on recordStep
    const backing = new MemoryStore();
    const durableLikeStore = Object.create(backing, {
        capabilities: {
            value: { ...backing.capabilities, persistent: true, retentionModes: ['temporary', 'ttl', 'archive'] },
            enumerable: true,
        },
    });
    const runtime = createAgentRuntime({ store: durableLikeStore });
    const client = { principalId: 'p1', clientId: 'c1' };
    const created = await runtime.dispatch('conversations.create', {
        clientCommandId: 'create-durable-1',
        retention: { mode: 'archive' },
        options: { profileId: 'prof-1', modelId: 'deepseek-flash' },
    }, client);
    assert.equal(created.ok, true);
    const cid = created.data.conversationId;
    const lease = created.data.control;

    const fullResponse = baseResponse({
        attemptId: 'att-legacy-1',
        raw: { httpStatus: 200, headers: { 'x-test': '1' }, body: 'RAW_SSE_BODY_LEGACY', json: { ok: true } },
    });
    const stepPayload = {
        kind: 'model',
        operationId: 'model:att-legacy-1',
        stepId: 'step-legacy-1',
        actionId: 'act-legacy-1',
        protocol: 'compatible_chat',
        response: fullResponse,
    };

    let replayResult = null;
    let conflictCode = null;
    await runtime.setExecutor({
        execute: async (ctx) => {
            // Pre-seed a legacy 1.20.13 receipt whose operationHash was computed on the full unstripped step
            const opId = createHash('sha256').update(canonicalJson([ctx.snapshot.runId, ctx.snapshot.runEpoch, stepPayload.operationId])).digest('hex');
            const legacyHash = operationHash('executor.recordStep', stepPayload);
            await durableLikeStore.commitTransition({
                expected: [],
                receipt: {
                    key: { principalId: 'sandbox-agent-runtime', clientId: 'executor', conversationId: cid, clientCommandId: opId },
                    operationHash: legacyHash,
                    result: { ok: true, data: { contentId: 'legacy-cid-1', stepId: stepPayload.stepId, appendSeq: 99 }, eventCursor: 'legacy-cur' },
                    createdAt: new Date().toISOString(),
                },
            });
            // 1. Exact same full step must replay the legacy receipt cleanly
            replayResult = await ctx.recordStep(stepPayload);
            // 2. Different content on the same operationId must still be rejected with COMMAND_CONFLICT
            try {
                await ctx.recordStep({
                    ...stepPayload,
                    response: { ...fullResponse, replayMessages: [{ role: 'assistant', content: 'tampered' }] },
                });
            } catch (err) {
                conflictCode = err?.code ?? null;
            }
            return { status: 'succeeded', cleanupState: 'not_needed', effectState: 'confirmed', result: { text: 'done' } };
        },
    });

    const started = await runtime.dispatch('runs.startInteractive', {
        conversationId: cid,
        controlLeaseId: lease.controlLeaseId,
        controlEpoch: lease.controlEpoch,
        clientCommandId: 'run-legacy-1',
        input: { text: 'test legacy receipt' },
    }, client);
    assert.equal(started.ok, true);
    for (let i = 0; i < 100; i++) {
        const res = await runtime.dispatch('runs.get', { conversationId: cid, runId: started.data.runId }, client);
        if (res.data.state === 'succeeded') break;
        await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(replayResult?.contentId, 'legacy-cid-1');
    assert.equal(conflictCode, 'COMMAND_CONFLICT');
    await runtime.close();
});

test('conversations.export(lastRounds) auto-trims tail items to fit maxBytes with hasMore instead of throwing FRAME_TOO_LARGE', async () => {
    const store = new MemoryStore();
    const runtime = createAgentRuntime({ store });
    const client = { principalId: 'p1', clientId: 'c1' };
    const prep = await runtime.dispatch('conversations.prepareTemporaryCreate', {}, client);
    assert.equal(prep.ok, true);
    const created = await runtime.dispatch('conversations.create', {
        clientCommandId: prep.data.clientCommandId,
        retention: { mode: 'temporary' },
    }, client);
    const cid = created.data.conversationId;
    const lease = created.data.control;
    // Append 12 medium items in a single round so lastRounds=1 exceeds maxBytes=16384
    let counter = 0;
    await runtime.setExecutor({
        execute: async (ctx) => {
            for (let i = 1; i <= 12; i++) {
                counter++;
                const payloadText = `ITEM_${String(i).padStart(2, '0')}_` + 'Z'.repeat(2400);
                await ctx.recordStep({
                    kind: 'model',
                    operationId: `${ctx.snapshot.runId}-m-${i}`,
                    stepId: `${ctx.snapshot.runId}-s-${i}`,
                    actionId: `${ctx.snapshot.runId}-a-${i}`,
                    protocol: 'compatible_chat',
                    response: baseResponse({
                        attemptId: `${ctx.snapshot.runId}-att-trim-${i}`,
                        blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: payloadText, nativeRef: '0', native: { type: 'text', text: payloadText } }],
                        replayMessages: [{ role: 'assistant', content: payloadText }],
                    }),
                });
            }
            return { status: 'succeeded', cleanupState: 'not_needed', effectState: 'confirmed', result: { text: 'ok' } };
        },
    });
    const started = await runtime.dispatch('runs.startInteractive', {
        conversationId: cid,
        controlLeaseId: lease.controlLeaseId,
        controlEpoch: lease.controlEpoch,
        clientCommandId: 'run-trim-1',
        input: { text: 'seed long single round' },
    }, client);
    assert.equal(started.ok, true);
    for (let i = 0; i < 100; i++) {
        const r = await runtime.dispatch('runs.get', { conversationId: cid, runId: started.data.runId }, client);
        if (r.data.state === 'succeeded') break;
        await new Promise(res => setTimeout(res, 15));
    }
    assert.equal(counter, 12);

    const exp = await runtime.dispatch('conversations.export', {
        conversationId: cid,
        lastRounds: 1,
        maxBytes: 16 * 1024,
    }, client);
    assert.equal(exp.ok, true, JSON.stringify(exp));
    assert.equal(exp.data.hasMore, true);
    assert.equal(exp.data.partial, true);
    assert.ok(typeof exp.data.nextCursor === 'string' && exp.data.nextCursor.length > 0);
    assert.ok(exp.data.items.length >= 1 && exp.data.items.length < 13);
    assert.match(exp.data.markdown, /ITEM_12_/);
    assert.ok(Buffer.byteLength(JSON.stringify(exp)) <= 16 * 1024);

    // Append a new round AFTER page 1 to verify continuation stays frozen to throughSeq and never leaks new items
    const run2 = await runtime.dispatch('runs.startInteractive', {
        conversationId: cid,
        controlLeaseId: lease.controlLeaseId,
        controlEpoch: lease.controlEpoch,
        clientCommandId: 'run-trim-2',
        input: { text: 'append after export page 1' },
    }, client);
    assert.equal(run2.ok, true);
    for (let i = 0; i < 100; i++) {
        const r = await runtime.dispatch('runs.get', { conversationId: cid, runId: run2.data.runId }, client);
        if (r.data.state === 'succeeded') break;
        await new Promise(res => setTimeout(res, 15));
    }

    // Paginate all remaining items from lastRounds=1 via nextCursor — must recover ALL 13 items with 0 dupes & 0 leaks
    const seenSeqs = new Set(exp.data.items.map(it => it.seq));
    let cur = exp.data.nextCursor;
    let guard = 0;
    while (cur && guard++ < 20) {
        const next = await runtime.dispatch('conversations.export', {
            conversationId: cid,
            cursor: cur,
            maxBytes: 16 * 1024,
        }, client);
        assert.equal(next.ok, true, JSON.stringify(next));
        assert.ok(Buffer.byteLength(JSON.stringify(next)) <= 16 * 1024);
        for (const it of next.data.items) {
            assert.equal(seenSeqs.has(it.seq), false, `duplicate seq ${it.seq}`);
            assert.ok(it.seq <= 13, `leaked post-snapshot seq ${it.seq}`);
            seenSeqs.add(it.seq);
        }
        cur = next.data.hasMore ? next.data.nextCursor : null;
    }
    assert.equal(seenSeqs.size, 13, `expected all 13 items of round 1, got ${seenSeqs.size}`);

    // Also verify standard forward direction continuation with maxBytes clipping recovers all 26 items in ASC order
    const fwdSeqs = [];
    let fCur = undefined;
    guard = 0;
    while (guard++ < 30) {
        const page = await runtime.dispatch('conversations.export', {
            conversationId: cid,
            direction: 'forward',
            ...(fCur ? { cursor: fCur } : {}),
            maxBytes: 16 * 1024,
        }, client);
        assert.equal(page.ok, true, JSON.stringify(page));
        for (const it of page.data.items) fwdSeqs.push(it.seq);
        if (!page.data.hasMore) break;
        fCur = page.data.nextCursor;
        assert.ok(typeof fCur === 'string' && fCur.length > 0);
    }
    assert.equal(fwdSeqs.length, 26);
    assert.deepEqual(fwdSeqs, [...fwdSeqs].sort((a, b) => a - b));

    // Also verify standard backward direction continuation with maxBytes clipping recovers all 26 items in DESC order
    const bwdSeqs = [];
    let bCur = undefined;
    guard = 0;
    while (guard++ < 30) {
        const page = await runtime.dispatch('conversations.export', {
            conversationId: cid,
            direction: 'backward',
            ...(bCur ? { cursor: bCur } : {}),
            maxBytes: 16 * 1024,
        }, client);
        assert.equal(page.ok, true, JSON.stringify(page));
        for (const it of page.data.items) bwdSeqs.push(it.seq);
        if (!page.data.hasMore) break;
        bCur = page.data.nextCursor;
        assert.ok(typeof bCur === 'string' && bCur.length > 0);
    }
    assert.equal(bwdSeqs.length, 26);
    assert.deepEqual(bwdSeqs, [...bwdSeqs].sort((a, b) => b - a));

    // Also verify lastRounds=1 + small limit=4 stays strictly bounded to the latest round (13 items, seq 14..26) and NEVER leaks earlier round 1..13!
    const boundedSeqs = [];
    let limCur = undefined;
    guard = 0;
    while (guard++ < 20) {
        const page = await runtime.dispatch('conversations.export', {
            conversationId: cid,
            ...(limCur ? { cursor: limCur } : { lastRounds: 1, limit: 4 }),
            maxBytes: 256 * 1024,
        }, client);
        assert.equal(page.ok, true, JSON.stringify(page));
        for (const it of page.data.items) boundedSeqs.push(it.seq);
        if (!page.data.hasMore) break;
        limCur = page.data.nextCursor;
        assert.ok(typeof limCur === 'string' && limCur.length > 0);
    }
    assert.equal(boundedSeqs.length, 13, `lastRounds=1 with limit=4 must yield exactly 13 items of round 2, got ${boundedSeqs.length}`);
    assert.ok(boundedSeqs.every(seq => seq >= 14 && seq <= 26), `must never leak earlier round seqs: ${JSON.stringify(boundedSeqs)}`);
    await runtime.close();
});

test('RunMetricsCollector distinguishes missing cacheReadTokens from 0 and avoids diluting mixed samples', () => {
    const mkUsage = (cacheReadTokens) => ({
        inputTokens: 100,
        inputUncachedTokens: null,
        outputTokens: 20,
        cacheReadTokens,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: 120,
        inputIncludesCache: true,
        outputIncludesReasoning: true,
        providerCostMicros: null,
        providerCostCurrency: null,
        raw: null,
        issues: [],
        outputTokenDetails: null,
    });
    const runCase = (samples) => {
        const c = new RunMetricsCollector({ runId: 'r-cache', runEpoch: 1 }, { nowWallMs: 1000, nowMonoMs: 100 });
        samples.forEach((cr, i) => {
            c.recordModelStep({
                stepId: `s-${i}`, attemptId: `a-${i}`, modelId: 'm',
                preparingMs: 5, streamingMs: 100, ttftFirstEventMs: 10, ttftFirstVisibleContentMs: 20,
                usage: mkUsage(cr),
            });
        });
        return c.snapshot(300);
    };

    const allNull = runCase([null]);
    assert.equal(allNull.cacheReadRate, null);
    assert.equal(allNull.cacheReadKnownRate, null);
    assert.equal(allNull.cacheReadKnownSteps, 0);
    assert.equal(allNull.cacheReadTotalSteps, 1);

    const allZero = runCase([0]);
    assert.equal(allZero.cacheReadRate, 0);
    assert.equal(allZero.cacheReadKnownRate, 0);
    assert.equal(allZero.cacheReadKnownSteps, 1);
    assert.equal(allZero.cacheReadTotalSteps, 1);

    const mixed = runCase([30, null]);
    assert.equal(mixed.cacheReadRate, null);
    assert.equal(mixed.cacheReadKnownRate, 0.3);
    assert.equal(mixed.cacheReadKnownSteps, 1);
    assert.equal(mixed.cacheReadTotalSteps, 2);

    const bothKnown = runCase([30, 0]);
    assert.equal(bothKnown.cacheReadRate, 0.15);
    assert.equal(bothKnown.cacheReadKnownRate, 0.15);
    assert.equal(bothKnown.cacheReadKnownSteps, 2);
    assert.equal(bothKnown.cacheReadTotalSteps, 2);
});

test('Audit B regressions: real ContextServerAdapter transientUserFeedback self-repair, replay-guard E_ROUTE_MISMATCH/E_TOOL_UNDECLARED, TTFT queue isolation, retry TPS accuracy, settled compaction & cache clamping', async () => {
    const { createContextServerAdapter } = await import('../../../src/agent-server/context/server-adapter.ts');
    const { estimateNativeTextView } = await import('../../../src/agent-server/context/input-estimate.ts');
    const { CompatibleChatAdapter } = await import('../../../src/agent-server/providers/compatible-chat.ts');
    const { newProfile } = await import('../../../src/agent-server/profiles/profile-store.ts');
    const { entryFromMetadata } = await import('../../../src/agent-server/models/catalog.ts');

    // 1. replay-guard: E_TOOL_UNDECLARED & partial malformed multi-tool are repairable; E_ROUTE_MISMATCH is NEVER repairable
    assert.equal(isRepairableModelFormatMistake(baseResponse({
        complete: true, canExecuteTools: false,
        toolCalls: [{ callId: 'c1', providerCallId: 'c1', name: 'undeclared_tool', arguments: {}, rawArguments: '{}' }],
        problems: ['E_TOOL_UNDECLARED'],
        stop: { kind: 'unknown', native: ['tool_calls'] },
    })), true, 'E_TOOL_UNDECLARED with non-empty toolCalls & canExecuteTools=false must be repairable');

    assert.equal(isRepairableModelFormatMistake(baseResponse({
        complete: true, canExecuteTools: false,
        toolCalls: [{ callId: 'c1', providerCallId: 'c1', name: 'read_file', arguments: { path: 'a.ts' }, rawArguments: '{"path":"a.ts"}' }],
        problems: ['E_TOOL_ARGUMENTS'],
        stop: { kind: 'unknown', native: ['tool_calls'] },
    })), true, 'partial valid + malformed multi tool_calls must be repairable');

    assert.equal(isRepairableModelFormatMistake(baseResponse({
        complete: true, canExecuteTools: false,
        blocks: [{ index: 0, candidateIndex: 0, type: 'text', thought: true, text: 'thinking', nativeRef: '0', native: {} }],
        toolCalls: [],
        problems: ['E_ROUTE_MISMATCH'],
        stop: { kind: 'unknown', native: ['stop'] },
    })), false, 'E_ROUTE_MISMATCH must NEVER be treated as a repairable model format mistake');

    assert.equal(isRepairableModelFormatMistake(baseResponse({
        complete: true, canExecuteTools: false,
        toolCalls: [],
        problems: ['E_ROUTE_MISMATCH', 'E_TOOL_ARGUMENTS'],
        stop: { kind: 'unknown', native: ['tool_calls'] },
    })), false, 'mixed E_ROUTE_MISMATCH + E_TOOL_ARGUMENTS must NEVER trigger format repair');

    // 2. Real ContextServerAdapter + readPreparedEstimate end-to-end format self-repair (Block 1 regression!)
    const store = new MemoryStore();
    const runtime = createAgentRuntime({ store });
    const client = { principalId: 'p-b1', clientId: 'c-b1' };
    const prepB1 = await runtime.dispatch('conversations.prepareTemporaryCreate', {}, client);
    assert.equal(prepB1.ok, true);
    const created = await runtime.dispatch('conversations.create', {
        clientCommandId: prepB1.data.clientCommandId,
        retention: { mode: 'temporary' },
        options: { profileId: 'prof-b1', modelId: 'model-b1' },
    }, client);
    assert.equal(created.ok, true, JSON.stringify(created));
    const cid = created.data.conversationId;
    const lease = created.data.control;

    const adapter = new CompatibleChatAdapter();
    const profile = newProfile({
        profileId: 'prof-b1',
        label: 'B1',
        protocol: 'compatible_chat',
        baseUrl: 'https://example.invalid/v1',
        modelId: 'model-b1',
    });
    const modelEntry = entryFromMetadata(
        profile,
        { id: 'model-b1', context_window: 65536, max_output_tokens: 4096 },
        new Date().toISOString(),
        new Date(Date.now() + 3600_000).toISOString(),
    );
    const ctxAdapter = createContextServerAdapter({
        store,
        provider: {
            profiles: { get: async () => profile },
            models: { get: async () => ({ entry: modelEntry, stale: false }) },
            ledger: {
                read: async () => ({ budget: { mode: 'metered', maxOutputTokens: 4096 }, quotaLimit: null }),
            },
            adapterFor: () => adapter,
        },
        resolveView: async () => ({
            baseInstructions: 'sys',
            estimateView: async (view, details) => estimateNativeTextView(view, details),
            renderToolResults: async (_view, results) => results,
            appendUserInput: async (_cid, view, input) => ({
                ...view,
                messages: [...(view.messages ?? []), { role: 'user', content: String(input?.text ?? '') }],
            }),
        }),
        readTaskPlan: async () => null,
        authorizeControlWrite: async () => {},
        maintenance: {
            runMaintenance: async () => { throw new Error('unused'); },
            resumeMaintenance: async () => { throw new Error('unused'); },
            finishRun: async () => {},
        },
    });

    let callCount = 0;
    const seenFeedbackViews = [];
    const executor = createProviderExecutor({
        plan: async (ctx) => ({
            profile,
            modelId: 'model-b1',
            adapter,
            parameters: {},
            rootBudgetId: String(ctx.snapshot.rootRunId ?? ctx.snapshot.runId),
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            maxOutputTokens: 4096,
            maxModelCalls: 4,
            toolNames: null,
            catalogVersion: 'v1',
            capabilityVersion: 'v1',
            priceVersion: null,
        }),
        prepareView: (ctx, plan, input) => ctxAdapter.prepareView(ctx, plan, input),
        prepareRequest: async (ctx, plan, input) => {
            // Real production check: readPreparedEstimate MUST match hashContext(input.view)!
            const est = ctxAdapter.readPreparedEstimate({
                conversationId: ctx.snapshot.conversationId,
                view: input.view,
                modelId: plan.modelId,
            });
            assert.ok(est, 'readPreparedEstimate must match viewHash including transientUserFeedback');
            seenFeedbackViews.push(input.view);
            return {
                adapter,
                snapshot: {
                    conversationId: ctx.snapshot.conversationId,
                    runId: ctx.snapshot.runId,
                    actionId: input.versions.actionId,
                    modelId: plan.modelId,
                    profile,
                    body: JSON.stringify(input.view),
                    bodyHash: `bh-${callCount}`,
                    snapshotHash: `sh-${callCount}`,
                    endpoint: 'https://example.invalid/v1/chat/completions',
                    deadlineAt: plan.deadlineAt,
                },
                upperBound: { amountMicros: 0, currency: 'USD', reliable: true, source: 'test', sourceRef: 'test' },
            };
        },
        dispatcher: {
            async execute() {
                callCount++;
                if (callCount === 1) {
                    return baseResponse({
                        attemptId: 'att-b1-malformed',
                        complete: true,
                        canExecuteTools: false,
                        toolCalls: [],
                        blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: 'partial text preserved', nativeRef: '0', native: {} }],
                        problems: ['E_TOOL_ARGUMENTS'],
                        stop: { kind: 'unknown', native: ['tool_calls'] },
                        replayMessages: [{ role: 'assistant', content: 'bad' }],
                    });
                }
                return baseResponse({
                    attemptId: 'att-b1-fixed',
                    complete: true,
                    canExecuteTools: false,
                    toolCalls: [],
                    blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: 'REPAIRED_OK', nativeRef: '0', native: {} }],
                    problems: [],
                    stop: { kind: 'completed', native: ['stop'] },
                    replayMessages: [{ role: 'assistant', content: 'REPAIRED_OK' }],
                });
            },
        },
        tools: {
            modelFunctionSchemasFor: () => [],
            modelSchemaHashesFor: () => ({}),
            execute: async () => { throw new Error('unused'); },
            release: async () => 'not_needed',
        },
        toolContext: async (ctx) => ({
            principalId: 'p-b1', conversationId: ctx.snapshot.conversationId, runId: ctx.snapshot.runId,
            rootRunId: ctx.snapshot.runId, runEpoch: ctx.snapshot.runEpoch, policyRevision: 1,
            roots: [], retention: { mode: 'archive' }, signal: ctx.signal,
        }),
        publish: async () => [],
        release: async () => 'released',
    });
    await runtime.setExecutor(executor);
    const runStart = await runtime.dispatch('runs.startInteractive', {
        conversationId: cid,
        controlLeaseId: lease.controlLeaseId,
        controlEpoch: lease.controlEpoch,
        clientCommandId: 'run-b1-1',
        input: { text: 'hello trigger format repair' },
    }, client);
    assert.equal(runStart.ok, true);
    let finalRun = null;
    for (let i = 0; i < 100; i++) {
        const g = await runtime.dispatch('runs.get', { conversationId: cid, runId: runStart.data.runId }, client);
        finalRun = g.data;
        if (['succeeded', 'failed', 'paused'].includes(finalRun.state)) break;
        await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(finalRun.state, 'succeeded', JSON.stringify(finalRun));
    assert.equal(callCount, 2);
    assert.equal(seenFeedbackViews.length, 2);
    const msgs2 = seenFeedbackViews[1].messages ?? [];
    assert.ok(msgs2.some(m => typeof m.content === 'string' && m.content.includes('System format correction #1')));
    await runtime.close();

    // 3. TTFT queue isolation: slow checkpoint on keep-alive MUST NOT inflate TTFT of immediate semantic delta
    let releaseSlowCheckpoint;
    const slowGate = new Promise(r => { releaseSlowCheckpoint = r; });
    const reqStartMono = performance.now();
    const prog = createExecutionProgress({
        signal: new AbortController().signal,
        checkpoint: async () => { await slowGate; },
    }, { stepId: 's-ttft', actionId: 'a-ttft' }, { requestStartedMonoMs: reqStartMono });
    const attemptStub = { attemptId: 'att-q', snapshot: { actionId: 'a-ttft' } };
    const p1 = prog.onPartial(attemptStub, { attemptId: 'att-q', seq: 0, kind: 'event', keepAliveOnly: true, receivedAt: new Date().toISOString() });
    await new Promise(r => setTimeout(r, 15));
    const p2 = prog.onPartial(attemptStub, { attemptId: 'att-q', seq: 1, kind: 'event', textDelta: 'hi', semantic: true, receivedAt: new Date().toISOString() });
    // Delay the checkpoint completion by 140ms AFTER semantic delta already arrived!
    await new Promise(r => setTimeout(r, 140));
    releaseSlowCheckpoint();
    await Promise.all([p1, p2]);
    const tel = prog.telemetry();
    prog.close();
    assert.ok(tel.ttftFirstEventMs !== null && tel.ttftFirstEventMs < 110, `TTFT should reflect arrival (~15ms), not queue delay (155ms); got ${tel.ttftFirstEventMs}ms`);

    // 4. RunMetricsCollector: settled compaction freezes interval, cacheRead clamps <= effIn, missing inputTokens counts in totalSteps, initialMetrics accumulates
    const col = new RunMetricsCollector({ runId: 'r-m', runEpoch: 1 }, { nowWallMs: 1000, nowMonoMs: 100 });
    col.observeCompaction({ candidateId: 'c-1', runId: 'r-m', runEpoch: 1, reason: 'background', state: 'running', startedAt: new Date(1000).toISOString(), completedChunks: 1, inFlight: true, stopNewChunks: false }, 1200);
    // Settled state observed 8 seconds later MUST NOT stretch interval from 200ms to 8000ms!
    col.observeCompaction({ candidateId: 'c-1', runId: 'r-m', runEpoch: 1, reason: 'background', state: 'ready', startedAt: new Date(1000).toISOString(), completedChunks: 2, inFlight: false, stopNewChunks: true }, 9000);
    col.recordModelStep({
        stepId: 's1', attemptId: 'a1', modelId: 'm', preparingMs: 10, streamingMs: 500, activeStreamingMs: 100, retryBackoffMs: 400,
        ttftFirstEventMs: 20, ttftFirstVisibleContentMs: 40,
        usage: { inputTokens: 100, inputUncachedTokens: null, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 200, inputIncludesCache: true, outputIncludesReasoning: true, providerCostMicros: null, providerCostCurrency: null, raw: null, issues: [], outputTokenDetails: null },
    });
    col.recordModelStep({
        stepId: 's2', attemptId: 'a2', modelId: 'm', preparingMs: 10, streamingMs: 100, activeStreamingMs: 100, retryBackoffMs: 0,
        ttftFirstEventMs: 30, ttftFirstVisibleContentMs: 50,
        usage: { inputTokens: 1000, inputUncachedTokens: null, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 1000, inputIncludesCache: true, outputIncludesReasoning: true, providerCostMicros: null, providerCostCurrency: null, raw: null, issues: [], outputTokenDetails: null },
    });
    const snap1 = col.snapshot(300);
    assert.equal(snap1.compactionWallMs, 200, 'settled compaction must not stretch to 8000ms');
    assert.equal(snap1.streamingMs, 200, 'activeStreamingMs must exclude failed retry wait');
    assert.equal(snap1.outputTps, 1000, 'TPS must be based on activeStreamingMs of output-bearing steps (100 tok / 0.1s = 1000)');
    assert.equal(snap1.cacheReadTokens, 100, 'dirty cacheReadTokens=500 must be clamped to effIn=100');
    assert.equal(snap1.cacheReadRate, 0.0909, 'clamped 100 / 1100 = 0.0909');

    // Step with missing inputTokens (null) must count toward totalSteps -> cacheReadRate becomes null, and orphan cacheReadTokens not added
    const colMissing = new RunMetricsCollector({ runId: 'r-m2', runEpoch: 1 }, { nowWallMs: 1000, nowMonoMs: 100, initialMetrics: snap1 });
    colMissing.recordModelStep({
        stepId: 's3', attemptId: 'a3', modelId: 'm', preparingMs: 5, streamingMs: 50, activeStreamingMs: 50,
        ttftFirstEventMs: 15, ttftFirstVisibleContentMs: 25,
        usage: { inputTokens: null, inputUncachedTokens: null, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: null, reasoningTokens: null, totalTokens: null, inputIncludesCache: true, outputIncludesReasoning: true, providerCostMicros: null, providerCostCurrency: null, raw: null, issues: [], outputTokenDetails: null },
    });
    const snap2 = colMissing.snapshot(200);
    assert.equal(snap2.modelCalls, 3, 'initialMetrics must carry over prior modelCalls on resume');
    assert.equal(snap2.cacheReadTotalSteps, 3);
    assert.equal(snap2.cacheReadKnownSteps, 2);
    assert.equal(snap2.cacheReadRate, null, 'missing inputTokens step must make overall cacheReadRate null');
    assert.equal(snap2.cacheReadTokens, 100, 'orphan cacheReadTokens with inputTokens=null must not inflate cacheReadTokens');

    // 5. Same candidateId split across two active intervals [1000,1200] & [3000,3100] -> exact union 300ms, count=1, ignores later publish startedAt stretch!
    const colSplit = new RunMetricsCollector({ runId: 'r-split', runEpoch: 1 }, { nowWallMs: 1000, nowMonoMs: 0 });
    colSplit.recordCompletedCompactionInterval({ candidateId: 'cand-x', startedAt: new Date(1000).toISOString(), endedAt: new Date(1200).toISOString() });
    colSplit.recordCompletedCompactionInterval({ candidateId: 'cand-x', startedAt: new Date(3000).toISOString(), endedAt: new Date(3100).toISOString() });
    colSplit.observeCompaction({ candidateId: 'cand-x', runId: 'r-split', runEpoch: 1, reason: 'background', state: 'publishing', startedAt: new Date(1000).toISOString(), completedChunks: 2, inFlight: true, stopNewChunks: true }, 4500);
    const snapSplit = colSplit.snapshot(5000);
    assert.equal(snapSplit.compactionWallMs, 300);
    assert.equal(snapSplit.compactionCount, 1);

    // 6. Multi-step initialMetrics exact preservation across pause/resume (zero-output + cacheRead=0 + null-cache mixed steps)
    const mkUsage = (inputTokens, outputTokens, cacheReadTokens) => ({
        inputTokens, inputUncachedTokens: null, outputTokens, cacheReadTokens, cacheWriteTokens: null,
        reasoningTokens: null, totalTokens: inputTokens + outputTokens, inputIncludesCache: true,
        outputIncludesReasoning: true, providerCostMicros: null, providerCostCurrency: null, raw: null, issues: [], outputTokenDetails: null,
    });
    const colBefore = new RunMetricsCollector({ runId: 'r-res', runEpoch: 1 }, { nowWallMs: 1000, nowMonoMs: 0 });
    colBefore.recordModelStep({ stepId: 's1', attemptId: 'a1', modelId: 'm', preparingMs: 10, streamingMs: 5000, activeStreamingMs: 5000, ttftFirstEventMs: 100, ttftFirstVisibleContentMs: 120, usage: mkUsage(1000, 0, 0) });
    colBefore.recordModelStep({ stepId: 's2', attemptId: 'a2', modelId: 'm', preparingMs: 10, streamingMs: 1000, activeStreamingMs: 1000, ttftFirstEventMs: 500, ttftFirstVisibleContentMs: 520, usage: mkUsage(1000, 100, null) });
    colBefore.recordModelStep({ stepId: 's3', attemptId: 'a3', modelId: 'm', preparingMs: 10, streamingMs: 1000, activeStreamingMs: 1000, ttftFirstEventMs: 900, ttftFirstVisibleContentMs: 920, usage: mkUsage(1000, 100, null) });
    const snapBefore = colBefore.snapshot(7000);
    assert.equal(snapBefore.avgTtftFirstEventMs, 500);
    assert.equal(snapBefore.outputTps, 100);
    assert.equal(snapBefore.cacheReadKnownRate, 0);

    const colAfter = new RunMetricsCollector({ runId: 'r-res', runEpoch: 2 }, { nowWallMs: 8000, nowMonoMs: 0, initialMetrics: snapBefore });
    const rightAfter = colAfter.snapshot(0);
    assert.equal(rightAfter.ttftFirstEventMs, 100);
    assert.equal(rightAfter.avgTtftFirstEventMs, 500, 'avgTtft must not jump immediately on resume');
    assert.equal(rightAfter.outputTps, 100, 'outputTps must not be diluted by zero-output step on resume');
    assert.equal(rightAfter.cacheReadKnownRate, 0);
    colAfter.recordModelStep({ stepId: 's4', attemptId: 'a4', modelId: 'm', preparingMs: 10, streamingMs: 1000, activeStreamingMs: 1000, ttftFirstEventMs: 300, ttftFirstVisibleContentMs: 320, usage: mkUsage(1000, 100, 500) });
    const snapAfter4 = colAfter.snapshot(1000);
    assert.equal(snapAfter4.avgTtftFirstEventMs, 450);
    assert.equal(snapAfter4.outputTps, 100);
    assert.equal(snapAfter4.cacheReadKnownRate, 0.25);

    // 7. Non-approval runs.resume (e.g. after PROVIDER_TRUNCATED pause) preserves prior segment metrics
    const runtimeResume = createAgentRuntime();
    const prepRes = await runtimeResume.dispatch('conversations.prepareTemporaryCreate', {}, client);
    const convRes = await runtimeResume.dispatch('conversations.create', {
        clientCommandId: prepRes.data.clientCommandId,
        retention: { mode: 'temporary' },
        options: { profileId: 'prof-b1', modelId: 'model-b1' },
    }, client);
    const cidRes = convRes.data.conversationId;
    const leaseRes = convRes.data.control;
    let execAttempt = 0;
    await runtimeResume.setExecutor(createProviderExecutor({
        plan: async (ctx) => ({
            profile,
            modelId: 'model-b1',
            adapter,
            parameters: {},
            rootBudgetId: String(ctx.snapshot.rootRunId ?? ctx.snapshot.runId),
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            maxOutputTokens: 4096,
            maxModelCalls: 4,
            toolNames: null,
            catalogVersion: 'v1',
            capabilityVersion: 'v1',
            priceVersion: null,
        }),
        prepareRequest: async (ctx, plan, input) => ({
            adapter,
            snapshot: {
                conversationId: ctx.snapshot.conversationId,
                runId: ctx.snapshot.runId,
                actionId: input.versions.actionId,
                modelId: plan.modelId,
                profile,
                body: JSON.stringify(input.view),
                bodyHash: `bh-res-${execAttempt}`,
                snapshotHash: `sh-res-${execAttempt}`,
                endpoint: 'https://example.invalid/v1/chat/completions',
                deadlineAt: plan.deadlineAt,
            },
            upperBound: { amountMicros: 0, currency: 'USD', reliable: true, source: 'test', sourceRef: 'test' },
        }),
        dispatcher: {
            async execute() {
                execAttempt++;
                if (execAttempt === 1) {
                    return baseResponse({
                        attemptId: 'att-res-1',
                        complete: true,
                        canExecuteTools: false,
                        toolCalls: [],
                        problems: [],
                        stop: { kind: 'truncated', native: ['length'] },
                        blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: 'part-1', nativeRef: '0', native: { type: 'text', text: 'part-1' } }],
                        usage: mkUsage(1000, 80, 200),
                        replayMessages: [{ role: 'assistant', content: 'part-1' }],
                    });
                }
                return baseResponse({
                    attemptId: 'att-res-2',
                    complete: true,
                    canExecuteTools: false,
                    toolCalls: [],
                    problems: [],
                    stop: { kind: 'completed', native: ['stop'] },
                    blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: 'part-2-done', nativeRef: '0', native: { type: 'text', text: 'part-2-done' } }],
                    usage: mkUsage(1200, 90, 400),
                    replayMessages: [{ role: 'assistant', content: 'part-2-done' }],
                });
            },
        },
        tools: {
            modelFunctionSchemasFor: () => [],
            modelSchemaHashesFor: () => ({}),
            execute: async () => { throw new Error('unused'); },
            release: async () => 'not_needed',
        },
        toolContext: async (ctx) => ({
            principalId: 'p-b1', conversationId: ctx.snapshot.conversationId, runId: ctx.snapshot.runId,
            rootRunId: ctx.snapshot.runId, runEpoch: ctx.snapshot.runEpoch, policyRevision: 1,
            roots: [], retention: { mode: 'temporary' }, signal: ctx.signal,
        }),
        publish: async () => [],
        release: async () => 'released',
    }));
    const startRes = await runtimeResume.dispatch('runs.startInteractive', {
        conversationId: cidRes,
        controlLeaseId: leaseRes.controlLeaseId,
        controlEpoch: leaseRes.controlEpoch,
        clientCommandId: 'run-trunc-res-1',
        input: { text: 'test non-approval resume metrics' },
    }, client);
    let pausedRun = null;
    for (let i = 0; i < 100; i++) {
        const g = await runtimeResume.dispatch('runs.get', { conversationId: cidRes, runId: startRes.data.runId }, client);
        pausedRun = g.data;
        if (['paused', 'succeeded', 'failed'].includes(pausedRun.state)) break;
        await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(pausedRun.state, 'paused', JSON.stringify(pausedRun));
    assert.equal(pausedRun.metrics?.modelCalls, 1);
    assert.equal(pausedRun.metrics?.inputTokens, 1000);
    const resumed = await runtimeResume.dispatch('runs.resume', {
        conversationId: cidRes,
        runId: startRes.data.runId,
        expectedRunEpoch: pausedRun.runEpoch,
        expectedHistoryEpoch: 1,
        clientCommandId: 'run-trunc-res-2',
        controlLeaseId: leaseRes.controlLeaseId,
        controlEpoch: leaseRes.controlEpoch,
    }, client);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    let doneRun = null;
    for (let i = 0; i < 100; i++) {
        const g = await runtimeResume.dispatch('runs.get', { conversationId: cidRes, runId: startRes.data.runId }, client);
        doneRun = g.data;
        if (doneRun.state === 'succeeded' || doneRun.state === 'failed') break;
        await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(doneRun.state, 'succeeded', JSON.stringify(doneRun));
    assert.equal(doneRun.metrics?.modelCalls, 2, 'non-approval runs.resume must accumulate prior modelCalls');
    assert.equal(doneRun.metrics?.inputTokens, 2200, 'non-approval runs.resume must accumulate prior inputTokens');
    assert.equal(doneRun.metrics?.cacheReadTokens, 600);
    await runtimeResume.close();
});

test('formal server entry separates implicit metered root output ceiling (16384 for compaction) from chat maxOutputTokens (4096) while keeping explicit hard budgets strictly capped', async () => {
    const { createServer } = await import('node:http');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { startAgentServer } = await import('../../../src/agent-server/main.js');
    const { AgentClient } = await import('../../../src/agent-client/index.js');

    const observedRequests = [];
    const upstream = createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            observedRequests.push(parsed);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                id: `dual-cap-${observedRequests.length}`,
                model: 'dual-cap-model',
                choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
                usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            }));
        });
    });
    await new Promise(r => upstream.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-dual-cap-'));
    const srv = await startAgentServer({ dataDir: dir });
    const client = new AgentClient({ dataDir: dir, clientId: 'dual-cap-test' });
    try {
        const pid = 'dual-cap-prof';
        const mid = 'dual-cap-model';
        const qid = 'dual-cap-quota';
        const sref = 'dual-cap-test';
        const now = new Date().toISOString();
        const exp = new Date(Date.now() + 600_000).toISOString();
        const proof = value => ({
            value, status: 'supported', source: 'verified_fixture', sourceRef: sref, observedAt: now, expiresAt: exp,
            scope: { endpoint: baseUrl, modelId: mid, routeId: null }, version: pid, confidence: 'contract_checked',
        });
        assert.equal((await client.request('profiles.put', {
            clientCommandId: 'dc-p1', expectedRevision: 0,
            profile: {
                schemaVersion: 1, profileId: pid, revision: 0, label: 'DualCap', protocol: 'compatible_chat', baseUrl,
                credentialRef: null, credentialGeneration: 0, quotaScopeId: pid, quotaLimitId: qid, defaultModel: mid,
                routePolicy: { version: pid, kind: 'direct', allowedModels: [mid], allowedRoutes: [], allowFallbacks: false, evidenceRef: sref },
                parameterDefaults: {}, discovery: { enabled: false, pageSize: 100 }, remoteRetention: 'disabled',
                globalModelRulesRef: null, compressionModelRef: null,
            },
        })).ok, true);
        assert.equal((await client.request('profiles.setSecret', { clientCommandId: 'dc-s1', profileId: pid, expectedRevision: 1, secret: 'sk-dual-cap' })).ok, true);
        assert.equal((await client.request('models.declare', {
            clientCommandId: 'dc-m1', profileId: pid, expectedCatalogVersion: null,
            entry: {
                modelId: mid, displayName: mid, protocol: 'compatible_chat', routeId: null,
                contextWindow: proof(131072), maxOutputTokens: proof(65536),
                inputModalities: proof(['text']), outputModalities: proof(['text']),
                tools: proof(false), streaming: proof(false),
                parameters: { maxOutputTokens: proof({ type: 'integer', min: 1, max: 65536, wirePath: 'max_tokens' }) },
                pricing: proof({
                    priceVersion: pid, currency: 'USD', unitTokens: 1_000_000,
                    inputUncached: 1, inputCacheRead: 0, inputCacheWrite: 0, output: 1,
                    reasoningBilledSeparately: false, media: 'included_in_tokens', serverTools: 'disabled',
                    sourceRef: sref, validFrom: now, expiresAt: exp, coversAllParameters: true,
                }),
                rawMetadata: {}, retired: false,
            },
        })).ok, true);
        assert.equal((await client.request('budgets.configureLimit', {
            clientCommandId: 'dc-l1',
            definition: { quotaLimitId: qid, currency: 'USD', maxCostMicros: 1_000_000, quotaScopeIds: [pid], sourceRef: sref },
        })).ok, true);

        // 1) Interactive (implicit metered) with chat maxOutputTokens=4096:
        //    - Wire chat request MUST strictly stay capped at 4096!
        //    - Compaction configuration ceiling MUST be 16384 (not crushed down to 4096)!
        const c1 = await client.request('conversations.create', {
            clientCommandId: 'dc-c1', retention: { mode: 'archive' },
            options: { profileId: pid, modelId: mid, parameters: { maxOutputTokens: 4096 } },
        });
        assert.equal(c1.ok, true);
        const start1 = await client.request('runs.startInteractive', {
            conversationId: c1.data.conversationId,
            controlLeaseId: c1.data.control.controlLeaseId,
            controlEpoch: c1.data.control.controlEpoch,
            clientCommandId: 'dc-r1',
            input: { text: 'hello implicit metered' },
        });
        assert.equal(start1.ok, true);
        let run1 = null;
        for (let i = 0; i < 80; i++) {
            const g = await client.request('runs.get', { conversationId: c1.data.conversationId, runId: start1.data.runId });
            if (['succeeded', 'failed'].includes(g.data.state)) { run1 = g.data; break; }
            await new Promise(r => setTimeout(r, 30));
        }
        assert.equal(run1?.state, 'succeeded', JSON.stringify(run1));
        assert.equal(observedRequests.length, 1);
        assert.equal(observedRequests[0].max_tokens, 4096, 'chat wire max_tokens must honor user chat setting 4096');
        const ctx1 = await client.request('conversations.context', { conversationId: c1.data.conversationId });
        assert.equal(ctx1.data?.configuration?.maxOutputTokens, 16384, 'compaction maxOutputTokens must stay at 16384 ceiling for implicit metered chat');

        // 2) Explicit hard budget with maxOutputTokens=4096 MUST NOT raise root budget above 4096
        const c2 = await client.request('conversations.create', {
            clientCommandId: 'dc-c2', retention: { mode: 'archive' },
            options: { profileId: pid, modelId: mid, parameters: { maxOutputTokens: 4096 } },
        });
        assert.equal(c2.ok, true);
        const start2 = await client.request('runs.start', {
            conversationId: c2.data.conversationId,
            controlLeaseId: c2.data.control.controlLeaseId,
            controlEpoch: c2.data.control.controlEpoch,
            clientCommandId: 'dc-r2',
            input: { text: 'hello explicit hard budget' },
            budget: { wallMs: 60_000, maxModelCalls: 4, currency: 'USD', maxCostMicros: 500_000, quotaLimitId: qid, costMode: 'hard', maxOutputTokens: 4096 },
        });
        assert.equal(start2.ok, true);
        let run2 = null;
        for (let i = 0; i < 80; i++) {
            const g = await client.request('runs.get', { conversationId: c2.data.conversationId, runId: start2.data.runId });
            if (['succeeded', 'failed'].includes(g.data.state)) { run2 = g.data; break; }
            await new Promise(r => setTimeout(r, 30));
        }
        assert.equal(run2?.state, 'succeeded', JSON.stringify(run2));
        assert.equal(observedRequests.length, 2);
        assert.equal(observedRequests[1].max_tokens, 4096);
        assert.equal(run2.budget?.maxOutputTokens, 4096, 'explicit hard budget must never be raised above 4096');
    } finally {
        await client.close().catch(() => {});
        await srv.close().catch(() => {});
        await new Promise(r => upstream.close(r));
        rmSync(dir, { recursive: true, force: true });
    }
});

test('RunMetricsCollector never emits NaN on sparse/missing usage objects (temporary MemoryStore canonicalJson guard)', async () => {
    const { measureCanonicalJsonBytes } = await import('../../../src/agent-server/media/temporary-budget.ts');
    const col = new RunMetricsCollector({ runId: 'r-sparse', runEpoch: 1 }, { nowWallMs: 1000, nowMonoMs: 100 });
    col.recordModelStep({
        stepId: 's-sparse',
        attemptId: 'att-sparse',
        modelId: 'fixture-model',
        preparingMs: 2,
        streamingMs: 5,
        ttftFirstEventMs: null,
        ttftFirstVisibleContentMs: null,
        usage: { raw: null },
    });
    const snap = col.snapshot(120);
    for (const [k, v] of Object.entries(snap)) {
        if (typeof v === 'number') assert.equal(Number.isFinite(v), true, `metric field ${k} must be finite, got ${v}`);
    }
    for (const sample of snap.stepSamples) {
        for (const [k, v] of Object.entries(sample)) {
            if (typeof v === 'number') assert.equal(Number.isFinite(v), true, `stepSample field ${k} must be finite, got ${v}`);
        }
    }
    assert.ok(measureCanonicalJsonBytes(snap) > 0, 'snapshot must pass strict temporary-budget finite canonicalJson check');
});
