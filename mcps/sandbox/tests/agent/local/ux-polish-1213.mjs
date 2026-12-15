import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { defaultOutputBudget, entryFromMetadata } from '../../../dist/agent-server/models/catalog.js';
import { describeEntry } from '../../../dist/agent-server/models/presentation.js';
import {
    estimateUnknownChargesWithOfficialReference,
    getOfficialReferencePricing,
    isDeepSeekPeakWindow,
} from '../../../dist/agent-server/models/official-pricing-reference.js';
import { describeMethodSpec } from '../../../dist/agent-server/protocol.js';
import { readableRunResult } from '../../../dist/agent-server/rpc-failure-artifact.js';
import { observationBytes, readBatch } from '../../../dist/agent-server/rpc-observation.js';
import { createAgentRuntime } from '../../../dist/agent-server/runtime.js';
import { createAgentServices } from '../../../dist/agent-server/server-services.js';
import { createContextServerAdapter } from '../../../dist/agent-server/context/server-adapter.js';
import { createExecutionProgress } from '../../../dist/agent-server/execution-progress.js';
import { requestProviderResponse } from '../../../dist/agent-server/providers/streaming.js';
import { normalizeChatResponse } from '../../../dist/agent-server/providers/compatible-chat.js';
import { normalizeAnthropicResponse } from '../../../dist/agent-server/providers/anthropic.js';
import { MemoryStore } from '../../../dist/agent-server/storage/memory.js';
import { openAgentStore } from '../../../dist/agent-server/storage/index.js';
import { indexProfileAttempt } from '../../../dist/agent-server/storage/profile-spend.js';
import { newProfile } from '../../../dist/agent-server/profiles/profile-store.js';
import { agentResultMarkdown } from '../../../dist/agent-client/results.js';
import { presentAgentResult } from '../../../dist/tools/agent.js';
import { interactiveResultLines } from '../../../dist/agent-cli/ui-results.js';
import { usageOverviewLines } from '../../../dist/agent-cli/usage-view.js';

const must = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data; };

// =============================================================================
// 1. Long-thinking large-output defaultOutputBudget + PROVIDER_TRUNCATED guidance
// =============================================================================
test('1. defaultOutputBudget expands ceiling to 131072 for long-thinking 128K+ models while keeping normal and bounded ceilings unchanged', () => {
    const nowIso = '2026-12-14T14:00:00.000Z';
    const expIso = '2026-12-15T14:00:00.000Z';
    const dsProfile = newProfile({
        profileId: 'ds-official', label: 'DeepSeek', protocol: 'compatible_chat',
        baseUrl: 'https://api.deepseek.com', modelId: 'deepseek-flash',
    });
    const dsEntry = entryFromMetadata(dsProfile, {
        id: 'deepseek-flash', context_window: 1_048_576, max_output_tokens: 393_216,
    }, nowIso, expIso);
    assert.equal(defaultOutputBudget(dsEntry, true), 131_072);
    assert.equal(defaultOutputBudget(dsEntry, true, { localContextWindowTokens: 524_288 }), 65_536);
    assert.equal(defaultOutputBudget(dsEntry, true, { localContextWindowTokens: 262_144 }), 32_768);
    assert.equal(defaultOutputBudget(dsEntry, false), 4096);

    // Non-thinking 1M model with 64K or 200K output retains legacy 32768 cap
    const normalProfile = { baseUrl: 'https://example.invalid/v1', protocol: 'compatible_chat', routePolicy: { kind: 'direct' } };
    const normalEntry = entryFromMetadata(normalProfile, {
        id: 'plain-1m', context_window: 1_000_000, max_output_tokens: 64_000,
    }, nowIso, expIso);
    assert.equal(defaultOutputBudget(normalEntry, true), 32_768);
    const plainLarge = entryFromMetadata(normalProfile, {
        id: 'plain-large-out', context_window: 1_048_576, max_output_tokens: 200_000,
    }, nowIso, expIso);
    assert.equal(defaultOutputBudget(plainLarge, true), 32_768);
});

test('1b. PROVIDER_TRUNCATED surfaces actionable guidance, models.get ceiling, command safety warning, and zero CLI double-rendering', () => {
    const pausedRun = {
        conversationId: 'conv-trunc-1',
        runId: 'run-trunc-1',
        state: 'paused',
        stopReason: 'PROVIDER_TRUNCATED',
        resultStatus: null,
        failure: null,
        resultContentId: 'content-partial-1',
        budget: { maxOutputTokens: 32768, costMode: 'metered' },
        lastCommand: { exitCode: 0, command: 'npm test' },
        recordedToolCount: 3,
    };
    const rpc = readableRunResult({ ok: true, data: pausedRun });
    assert.ok(rpc.presentation, 'PROVIDER_TRUNCATED must generate readable presentation');
    assert.match(rpc.presentation.text, /32768/);
    assert.match(rpc.presentation.text, /conversations\.update/);
    assert.match(rpc.presentation.text, /maxOutputTokens/);
    assert.match(rpc.presentation.text, /models\.get/);
    assert.match(rpc.presentation.text, /runs\.startInteractive/);
    assert.match(rpc.presentation.text, /runs\.resume/);
    assert.match(rpc.presentation.text, /退出码 0|重复执行/);

    const mcp = presentAgentResult(rpc);
    assert.equal(mcp.isError, false);
    assert.match(mcp.content[0].text, /PROVIDER_TRUNCATED/);
    assert.match(mcp.content[0].text, /conversations\.update/);
    assert.deepEqual(mcp.structuredContent, rpc);

    // SDK fallback even when presentation is absent
    const md = agentResultMarkdown('runs.get', { ok: true, data: pausedRun });
    assert.match(md, /PROVIDER_TRUNCATED/);
    assert.match(md, /conversations\.update/);
    assert.match(md, /models\.get/);
    assert.match(md, /退出码 0|重复执行/);

    // CLI runs.get must NOT be hijacked by RPC presentation and lose command safety warning
    const cliGetLines = interactiveResultLines({ method: 'runs.get', result: rpc });
    assert.ok(cliGetLines.some(l => l.includes('输出上限')), JSON.stringify(cliGetLines));
    assert.ok(cliGetLines.some(l => l.includes('别重复执行') || l.includes('不要重复执行') || l.includes('已有工具返回')), JSON.stringify(cliGetLines));

    // CLI runs.observe must NOT double-render truncation hint when RPC presentation is also present
    const cliObsLines = interactiveResultLines({
        method: 'runs.observe',
        result: {
            ok: true,
            data: { run: pausedRun, visibleText: '部分可见回答' },
            presentation: rpc.presentation,
        },
    });
    const truncHintCount = cliObsLines.filter(l => l.includes('PROVIDER_TRUNCATED') || l.includes('输出上限')).length;
    assert.ok(cliObsLines.includes('部分可见回答'));
    assert.ok(truncHintCount <= 2, `CLI runs.observe must not double-render truncation hints: ${JSON.stringify(cliObsLines)}`);

    // describeMethod documentation covers all four methods clearly
    for (const [method, pattern] of [
        ['runs.observe', /summary|tail/],
        ['conversations.update', /maxOutputTokens[\s\S]*models\.get|models\.get[\s\S]*maxOutputTokens/],
        ['runs.start', /metered|runs\.startInteractive/],
        ['runs.startInteractive', /maxOutputTokens|budget/],
    ]) {
        const spec = describeMethodSpec(method);
        assert.match(String(spec.usage?.note ?? ''), pattern, `describeMethod(${method}) missing guidance`);
    }
});

test('1c. ContextServerAdapter clamps 131072 root output ceiling to floor(effectiveWindow / 2) for smaller compression model or localContextWindowTokens', async () => {
    const nowIso = '2026-12-14T14:00:00.000Z';
    const expIso = '2026-12-15T14:00:00.000Z';
    const dsProfile = newProfile({
        profileId: 'ds-official', label: 'DeepSeek', protocol: 'compatible_chat',
        baseUrl: 'https://api.deepseek.com', modelId: 'deepseek-flash',
    });
    const mainEntry = entryFromMetadata(dsProfile, {
        id: 'deepseek-flash', context_window: 1_048_576, max_output_tokens: 393_216,
    }, nowIso, expIso);
    const smallCompEntry = entryFromMetadata(dsProfile, {
        id: 'small-comp-128k', context_window: 131_072, max_output_tokens: 131_072,
    }, nowIso, expIso);

    const store = new MemoryStore();
    let explicitCompressionMax = undefined;
    const adapter = createContextServerAdapter({
        store,
        provider: {
            profiles: { get: async () => dsProfile },
            models: {
                get: async (_pid, modelId) => ({ entry: modelId === 'small-comp-128k' ? smallCompEntry : mainEntry, stale: false }),
            },
            ledger: {
                read: async () => ({ budget: { mode: 'metered', maxOutputTokens: 131_072 }, quotaLimit: null }),
            },
            adapterFor: () => ({ version: 'compatible-chat-v1', endpoint: () => 'https://api.deepseek.com/chat/completions' }),
        },
        dispatcher: { async execute() { throw new Error('unused'); }, async lookup() { return { status: 'not_found' }; } },
        journal: { async readAttempt() { return undefined; } },
        resolveSelection: async (_ctx, plan) => ({
            conversation: {
                profileId: dsProfile.profileId,
                modelId: 'small-comp-128k',
                ...(explicitCompressionMax !== undefined ? { maxOutputTokens: explicitCompressionMax } : {}),
            },
            policy: plan.contextPolicy,
        }),
    });

    const makeExec = async (convId, localWin) => {
        const convKey = { conversationId: convId, kind: 'conversation', id: convId };
        const runKey = { conversationId: convId, kind: 'run', id: 'run-1' };
        await store.commitTransition({
            records: [
                {
                    key: convKey,
                    revision: 1,
                    value: { conversationId: convId, state: 'open', activeRunId: 'run-1', historyEpoch: 1, appendSeq: 0, viewRevision: 0 },
                },
                {
                    key: runKey,
                    revision: 1,
                    value: { conversationId: convId, runId: 'run-1', rootRunId: 'run-1', runEpoch: 1, state: 'running', kind: 'main' },
                },
            ],
            expected: [{ key: convKey, revision: null }, { key: runKey, revision: null }],
        });
        return {
            context: {
                snapshot: {
                    conversationId: convId,
                    runId: 'run-1',
                    rootRunId: 'run-1',
                    runEpoch: 1,
                    kind: 'main',
                    activeRoundId: 'round-1',
                    activeStepId: 'step-1',
                    parentRunId: null,
                },
                conversationOptions: localWin ? { contextPolicy: { localContextWindowTokens: localWin } } : {},
                signal: new AbortController().signal,
                assertCurrent: async () => {},
            },
            plan: {
                profile: dsProfile,
                modelId: 'deepseek-flash',
                entry: mainEntry,
                routeId: null,
                parameters: {},
                rootBudgetId: 'run-1',
                deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
                maxOutputTokens: localWin ? defaultOutputBudget(mainEntry, true, { localContextWindowTokens: localWin }) : 131_072,
                budgetMaxOutputTokens: 131_072,
                contextPolicy: localWin ? { localContextWindowTokens: localWin } : undefined,
            },
        };
    };

    // 1.21.0 default: automatic compression output ceiling moderates to 16384 without CONTEXT_CONFIG_INVALID
    const { context: ctxDefault, plan: planDefault } = await makeExec('conv-comp-default', undefined);
    const boundDefault = await adapter.bind(ctxDefault, planDefault);
    assert.equal(boundDefault.config.model.maxOutputTokens, 16_384);

    // Explicit large compression ceiling still clamps to floor(effectiveWindow / 2)
    explicitCompressionMax = 131_072;
    const { context: ctx1, plan: plan1 } = await makeExec('conv-comp-1', undefined);
    const bound1 = await adapter.bind(ctx1, plan1);
    assert.equal(bound1.config.model.maxOutputTokens, 65_536);

    // Local context window capped at 65536 -> clamped to 32768
    const { context: ctx2, plan: plan2 } = await makeExec('conv-comp-2', 65_536);
    const bound2 = await adapter.bind(ctx2, plan2);
    assert.equal(bound2.config.model.maxOutputTokens, 32_768);
});

// =============================================================================
// 2. runs.observe summary / tail / full terminal fast-read & strict boundaries
// =============================================================================
test('2. runs.observe summary/tail/full return terminal visibleText even after 150 thoughtDelta events and keep summary well below 10 KiB', async () => {
    const client = { principalId: 'obs-owner', clientId: 'obs-client' };
    const store = new MemoryStore();
    const longAnswer = '终态可见正文开始。' + '这是一段验证超长正文安全预览截断的中文内容。'.repeat(400) + '终态正文结尾。';
    const fakeArtifacts = [
        { artifactId: 'art-1', type: 'image', mime: 'image/png', byteLength: 204800, absolutePath: 'C:/tmp/a.png', extraSecretBase64: 'SHOULD_NOT_APPEAR' },
    ];
    const runtime = createAgentRuntime({
        store,
        executor: {
            capabilities: { hardBudget: true },
            async execute(context) {
                for (let i = 1; i <= 150; i++) {
                    await context.checkpoint('streaming', {
                        partial: { seq: i, textDelta: '', thoughtDelta: `第${i}步深度思考内容_${'x'.repeat(80)}`, receivedAt: new Date().toISOString() },
                    });
                }
                return {
                    status: 'succeeded',
                    effectState: 'confirmed',
                    cleanupState: 'released',
                    result: { text: longAnswer, artifacts: fakeArtifacts },
                };
            },
        },
    });
    const call = (method, params = {}) => runtime.dispatch(method, params, client);
    try {
        const issued = must(await call('conversations.prepareTemporaryCreate'));
        const conv = must(await call('conversations.create', { clientCommandId: issued.clientCommandId, retention: { mode: 'temporary' } }));
        const run = must(await call('runs.start', {
            conversationId: conv.conversationId, controlLeaseId: conv.controlLeaseId, controlEpoch: conv.controlEpoch,
            clientCommandId: randomUUID(), input: { text: 'heavy thinking' },
            budget: { wallMs: 60000, maxModelCalls: 1, currency: 'USD', maxCostMicros: 0 },
        }));
        for (let i = 0; i < 100; i++) {
            const cur = must(await call('runs.get', { conversationId: conv.conversationId, runId: run.runId }));
            if (cur.state === 'succeeded') break;
            await delay(10);
        }

        const summaryRes = await call('runs.observe', {
            conversationId: conv.conversationId, runId: run.runId, view: 'summary', maxPreviewChars: 500,
        });
        const summary = must(summaryRes);
        assert.equal(summary.view, 'summary');
        assert.deepEqual(summary.events, []);
        assert.equal(summary.hasMore, false);
        assert.equal(summary.final, true);
        assert.equal(summary.textMode, 'result');
        assert.equal(summary.textSource, 'executor_result');
        assert.equal(summary.resultPreviewTruncated, true);
        assert.equal(summary.resultTotalChars, longAnswer.length);
        assert.equal(summary.visibleText.length, 500);
        assert.ok(summary.visibleText.startsWith('终态可见正文开始。'));
        assert.equal(summary.resultArtifacts?.length, 1);
        assert.equal(summary.resultArtifacts[0].artifactId, 'art-1');
        assert.equal(summary.resultArtifacts[0].extraSecretBase64, undefined);
        const summaryBytes = Buffer.byteLength(JSON.stringify(summaryRes));
        assert.ok(summaryBytes < 8192, `summary payload should be well under 10 KiB, got ${summaryBytes} B`);

        const tailRes = await call('runs.observe', {
            conversationId: conv.conversationId, runId: run.runId, view: 'tail', limit: 5, maxPreviewChars: 300,
        });
        const tail = must(tailRes);
        assert.equal(tail.view, 'tail');
        assert.ok(tail.events.length <= 5 && tail.events.length > 0);
        assert.equal(tail.textMode, 'result');
        assert.equal(tail.visibleText.length, 300);

        const fullNoCursor = must(await call('runs.observe', {
            conversationId: conv.conversationId, runId: run.runId, limit: 30,
        }));
        assert.equal(fullNoCursor.hasMore, true);
        assert.equal(fullNoCursor.textMode, 'result');
        assert.equal(fullNoCursor.textSource, 'executor_result');
        assert.ok(fullNoCursor.visibleText.startsWith('终态可见正文开始。'));
        assert.equal(fullNoCursor.resultPreviewTruncated, true);

        const bad = await call('runs.observe', {
            conversationId: conv.conversationId, runId: run.runId, view: 'invalid_mode',
        });
        assert.equal(bad.ok, false);
        assert.equal(bad.error.code, 'INVALID_PARAMS');
    } finally {
        await runtime.close();
        await store.close();
    }
});

test('2b. runs.observe handles >600KiB results, corrupted/missing artifacts, summary cursor/running semantics, tail filtering & readBatch tight budgets', async () => {
    const client = { principalId: 'obs-edge-owner', clientId: 'obs-edge-client' };
    const store = new MemoryStore();
    const hugeText = '超长600KB起点_' + 'A'.repeat(620_000) + '_终点';
    const manyArtifacts = Array.from({ length: 32 }, (_, idx) => ({
        artifactId: `art-${idx}`,
        type: 'file',
        mime: 'text/plain',
        byteLength: 1024,
        absolutePath: `C:/very/long/path/${'segment/'.repeat(12)}item-${idx}.txt`,
    }));
    let releaseSecondRun;
    const secondRunStarted = new Promise(resolve => { releaseSecondRun = resolve; });
    let allowSecondRunFinish;
    const secondRunGate = new Promise(resolve => { allowSecondRunFinish = resolve; });
    let runCounter = 0;

    const runtime = createAgentRuntime({
        store,
        executor: {
            capabilities: { hardBudget: true },
            async execute(context) {
                runCounter++;
                if (runCounter === 1) {
                    // Run 1: >600 KiB result + 32 long-path artifacts
                    await context.checkpoint('streaming', { partial: { seq: 1, textDelta: 'run1-chunk', receivedAt: new Date().toISOString() } });
                    return { status: 'succeeded', effectState: 'confirmed', cleanupState: 'released',
                        result: { text: hugeText, artifacts: manyArtifacts } };
                }
                if (runCounter === 2) {
                    // Run 2: paused with PROVIDER_TRUNCATED & partial result
                    for (let i = 1; i <= 15; i++) {
                        await context.checkpoint('streaming', {
                            partial: { seq: i, textDelta: `run2-event-${i}-${'y'.repeat(140)}`, receivedAt: new Date().toISOString() },
                        });
                    }
                    return { status: 'paused', stopReason: 'PROVIDER_TRUNCATED', effectState: 'none', cleanupState: 'released',
                        result: { text: '暂停部分正文' } };
                }
                // Run 3: stays running until gate released
                await context.checkpoint('streaming', { partial: { seq: 1, textDelta: 'run3-live', receivedAt: new Date().toISOString() } });
                releaseSecondRun();
                await secondRunGate;
                return { status: 'succeeded', effectState: 'confirmed', cleanupState: 'released', result: { text: 'run3-done' } };
            },
        },
    });
    const call = (method, params = {}) => runtime.dispatch(method, params, client);
    const waitState = async (cid, rid, states) => {
        for (let i = 0; i < 150; i++) {
            const cur = must(await call('runs.get', { conversationId: cid, runId: rid }));
            if (states.includes(cur.state)) return cur;
            await delay(10);
        }
        throw new Error(`timeout waiting ${rid} for ${states}`);
    };

    try {
        const issued = must(await call('conversations.prepareTemporaryCreate'));
        const conv = must(await call('conversations.create', { clientCommandId: issued.clientCommandId, retention: { mode: 'temporary' } }));
        const owner = { conversationId: conv.conversationId, controlLeaseId: conv.controlLeaseId, controlEpoch: conv.controlEpoch };

        // Run 1: >600 KiB chunked read + 32 artifacts auto-trimmed at maxBytes=4096 + readBatch tight 16384 budget
        const r1 = must(await call('runs.start', {
            ...owner, clientCommandId: randomUUID(), input: { text: 'run 1' },
            budget: { wallMs: 60000, maxModelCalls: 1, currency: 'USD', maxCostMicros: 0 },
        }));
        const r1Done = await waitState(conv.conversationId, r1.runId, ['succeeded']);

        const r1Summary = must(await call('runs.observe', {
            conversationId: conv.conversationId, runId: r1.runId, view: 'summary', maxPreviewChars: 200,
        }));
        assert.equal(r1Summary.resultPreviewTruncated, true);
        assert.equal(r1Summary.resultTotalChars, hugeText.length);
        assert.ok(r1Summary.visibleText.startsWith('超长600KB起点_'), 'chunked >512KiB read must populate visibleText');
        assert.equal(r1Summary.visibleText.length, 200);

        // Tight maxBytes=4096 trims 32 long-path artifacts without crashing FRAME_TOO_LARGE
        const r1Tight = await call('runs.observe', {
            conversationId: conv.conversationId, runId: r1.runId, view: 'summary', maxPreviewChars: 3000, maxBytes: 4096,
        });
        assert.equal(r1Tight.ok, true, JSON.stringify(r1Tight));
        assert.ok(observationBytes(r1Tight) <= 4096);

        // server.readBatch tight boundary (16384) never throws READ_BATCH_ITEM_TOO_LARGE
        const batchRes = must(await runtime.dispatch('server.readBatch', {
            requests: [
                { method: 'runs.observe', params: { conversationId: conv.conversationId, runId: r1.runId, view: 'summary', maxPreviewChars: 60000 } },
            ],
            maxBytes: 16384,
        }, client));
        assert.equal(batchRes.results[0].result.ok, true, JSON.stringify(batchRes));
        assert.ok(observationBytes({ ok: true, data: batchRes }) <= 16384);

        // Invalid afterCursor rejected even in view='summary' (A-B2)
        const badCursor = await call('runs.observe', {
            conversationId: conv.conversationId, runId: r1.runId, view: 'summary', afterCursor: 'garbage-cursor',
        });
        assert.equal(badCursor.ok, false);
        assert.equal(badCursor.error.code, 'CURSOR_EXPIRED');

        // Run 2: paused + PROVIDER_TRUNCATED consistent across full/summary/tail; tail filters ONLY r2 events & keeps newest under tight budget
        const r2 = must(await call('runs.start', {
            ...owner, clientCommandId: randomUUID(), input: { text: 'run 2' },
            budget: { wallMs: 60000, maxModelCalls: 1, currency: 'USD', maxCostMicros: 0 },
        }));
        const r2Paused = await waitState(conv.conversationId, r2.runId, ['paused']);

        const r2Full = must(await call('runs.observe', { conversationId: conv.conversationId, runId: r2.runId, limit: 2 }));
        assert.equal(r2Full.visibleText, '暂停部分正文', 'full view without cursor must return paused partial result');
        const r2Summary = must(await call('runs.observe', { conversationId: conv.conversationId, runId: r2.runId, view: 'summary' }));
        assert.equal(r2Summary.visibleText, '暂停部分正文');
        assert.equal(r2Summary.hasMore, true, 'non-terminal paused summary must preserve hasMore for event tailing');

        const r2Tail = must(await call('runs.observe', {
            conversationId: conv.conversationId, runId: r2.runId, view: 'tail', limit: 3, maxBytes: 6144,
        }));
        assert.ok(r2Tail.events.length > 0 && r2Tail.events.length <= 3);
        assert.ok(r2Tail.events.every(ev => ev.runId === r2.runId), 'tail must only include events of target runId');
        assert.equal(r2Tail.hasMore, false);

        // Cancel paused r2 so we can start live running r3 on the same conversation
        must(await call('runs.cancel', { ...owner, runId: r2.runId, expectedRunEpoch: r2Paused.runEpoch, clientCommandId: randomUUID() }));
        await waitState(conv.conversationId, r2.runId, ['cancelled']);

        // Run 3: non-terminal running summary does NOT advance nextCursor to snapshotCursor (A-B2)
        const r3 = must(await call('runs.start', {
            ...owner, clientCommandId: randomUUID(), input: { text: 'run 3' },
            budget: { wallMs: 60000, maxModelCalls: 1, currency: 'USD', maxCostMicros: 0 },
        }));
        await secondRunStarted;
        const r3RunningSummary = must(await call('runs.observe', {
            conversationId: conv.conversationId, runId: r3.runId, view: 'summary',
        }));
        assert.equal(r3RunningSummary.final, false);
        assert.notEqual(r3RunningSummary.nextCursor, r3RunningSummary.snapshotCursor, 'running summary must not advance nextCursor');
        assert.equal(r3RunningSummary.hasMore, true);
        allowSecondRunFinish();
        await waitState(conv.conversationId, r3.runId, ['succeeded']);

        // Corrupted / missing resultContentId degrades cleanly without throwing (A-B1)
        const origReadArtifact = store.readArtifact.bind(store);
        store.readArtifact = async args => {
            if (args.artifactId === r1Done.resultContentId) {
                return { artifactId: args.artifactId, dataBase64: Buffer.from('{corrupted-json').toString('base64'), complete: true, totalBytes: 15, nextOffset: null };
            }
            return origReadArtifact(args);
        };
        const degradedCorrupt = must(await call('runs.observe', { conversationId: conv.conversationId, runId: r1.runId, view: 'summary' }));
        assert.equal(degradedCorrupt.resultPreviewTruncated, true);

        store.readArtifact = async args => {
            if (args.artifactId === r1Done.resultContentId) throw new Error('ENOENT missing artifact');
            return origReadArtifact(args);
        };
        const degradedMissing = must(await call('runs.observe', { conversationId: conv.conversationId, runId: r1.runId, view: 'summary' }));
        assert.equal(degradedMissing.resultPreviewTruncated, true);
    } finally {
        await runtime.close();
        await store.close();
    }
});

// =============================================================================
// 3. SSE : keep-alive stall tracking, TCP chunk splits, Anthropic ping, recovery & runtime cleanup
// =============================================================================
test('3. pure SSE : keep-alive stream stays awaiting_response, records keepAliveCount/keepAliveOnlyMs/stalled warning, and recovers on semantic delta', async () => {
    const baseMs = Date.parse('2026-12-14T14:00:00.000Z');
    const chunks = [
        { offsetMs: 0, text: ': keep-alive\n\n' },
        { offsetMs: 12_000, text: ': keep-alive\n\n' },
        { offsetMs: 24_000, text: ': keep-alive\n\n' },
        { offsetMs: 36_000, text: ': keep-alive\n\n' },
        { offsetMs: 48_000, text: ': keep-alive\n\n' },
        { offsetMs: 65_000, text: ': keep-alive\n\n' },
        { offsetMs: 70_000, text: 'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]},"finish_reason":null}]}\n\n' },
        { offsetMs: 72_000, text: 'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"content":"已恢复输出"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' },
    ];

    const checkpoints = [];
    const controller = new AbortController();
    const progress = createExecutionProgress(
        {
            signal: controller.signal,
            async assertCurrent() {},
            async checkpoint(phase, payload) { checkpoints.push({ phase, payload: structuredClone(payload) }); },
        },
        { stepId: 'step-ka', actionId: 'act-ka' },
        { stallThresholdMs: 60_000 },
    );
    const attempt = {
        attemptId: 'att-ka-1',
        snapshot: {
            actionId: 'act-ka',
            conversationId: 'conv-ka',
            streaming: true,
            profile: { protocol: 'compatible_chat', baseUrl: 'https://api.deepseek.com', routePolicy: { kind: 'direct' } },
        },
    };
    const partials = [];
    let currentOffset = 0;
    try {
        const raw = await requestProviderResponse(
            attempt,
            {
                transport: {
                    async request(req) {
                        const full = [];
                        for (const item of chunks) {
                            currentOffset = item.offsetMs;
                            full.push(item.text);
                            await req.onChunk?.(Buffer.from(item.text, 'utf8'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
                        }
                        return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: full.join('') };
                    },
                },
                async onPartial(partial) {
                    const stamped = { ...partial, receivedAt: new Date(baseMs + currentOffset).toISOString() };
                    partials.push(stamped);
                    await progress.onPartial(attempt, stamped);
                    if (currentOffset === 65_000) await progress.flush();
                },
            },
            { method: 'POST', url: 'https://api.deepseek.com/chat/completions', headers: {}, body: '{}', timeoutMs: 30_000 },
            normalizeChatResponse,
        );
        await progress.flush();
        assert.equal(raw.stream.complete, true);

        const kaTransports = partials.filter(p => p.kind === 'transport' && p.keepAliveOnly === true);
        assert.equal(kaTransports.length, 6);
        const toolEvent = partials.find(p => p.kind === 'event' && p.native?.choices?.[0]?.delta?.tool_calls);
        assert.equal(toolEvent?.semantic, true);

        assert.equal(checkpoints[0].phase, 'awaiting_response');
        assert.equal(checkpoints[0].payload.streamProgress.lastSemanticDeltaAt, null);
        assert.ok(checkpoints[0].payload.streamProgress.keepAliveCount >= 1);
        assert.deepEqual(Object.keys(checkpoints[0].payload.partial).sort(), ['receivedAt', 'seq', 'textDelta']);

        const stallCheckpoints = checkpoints.filter(c => c.payload.streamStallWarning);
        assert.equal(stallCheckpoints.length, 1);
        assert.equal(stallCheckpoints[0].payload.streamProgress.stalled, true);
        assert.ok(stallCheckpoints[0].payload.streamProgress.keepAliveOnlyMs >= 60_000);
        assert.match(stallCheckpoints[0].payload.streamStallWarning.message, /保活心跳|keep-alive/);

        const lastCp = checkpoints.at(-1);
        assert.equal(lastCp.phase, 'streaming');
        assert.equal(lastCp.payload.streamProgress.stalled, false);
        assert.equal(lastCp.payload.streamProgress.keepAliveOnlyMs, 0);
        assert.equal(lastCp.payload.streamProgress.lastSemanticDeltaAt, new Date(baseMs + 72_000).toISOString());
    } finally {
        progress.close();
    }
});

test('3b. SSE handles TCP split comments/UTF-8/blank/Anthropic ping, pure tool_calls recovery without textDelta, second stall count reset, and runtime clears streamProgress on phase/terminal transitions', async () => {
    const baseMs = Date.parse('2026-12-14T15:00:00.000Z');
    const utf8Comment = Buffer.from(': 保活心跳\r\n\r\n', 'utf8');
    // Split ': ke' + 'ep-alive\r' + '\n\n' + byte-by-byte UTF-8 comment + pure '\n\n' + pure tool_calls recovery (no textDelta!)
    const splitSteps = [
        { offsetMs: 0, buf: Buffer.from(': ke', 'utf8') },
        { offsetMs: 5_000, buf: Buffer.from('ep-alive\r', 'utf8') },
        { offsetMs: 10_000, buf: Buffer.from('\n\n', 'utf8') },
        { offsetMs: 20_000, buf: utf8Comment.subarray(0, 4) },
        { offsetMs: 30_000, buf: utf8Comment.subarray(4) },
        { offsetMs: 65_000, buf: Buffer.from('\n\n', 'utf8') },
        // Pure tool_calls recovery with zero textDelta/thoughtDelta
        { offsetMs: 70_000, buf: Buffer.from('data: {"id":"c2","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_only","type":"function","function":{"name":"ls","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n', 'utf8') },
    ];
    const cps1 = [];
    const prog1 = createExecutionProgress(
        { signal: new AbortController().signal, async assertCurrent() {}, async checkpoint(phase, payload) { cps1.push({ phase, payload: structuredClone(payload) }); } },
        { stepId: 's-split', actionId: 'a-split' },
        { stallThresholdMs: 60_000 },
    );
    const attempt1 = {
        attemptId: 'att-split',
        snapshot: { actionId: 'a-split', conversationId: 'conv-split', streaming: true,
            profile: { protocol: 'compatible_chat', baseUrl: 'https://api.deepseek.com', routePolicy: { kind: 'direct' } } },
    };
    const partials1 = [];
    let curOff = 0;
    try {
        await requestProviderResponse(attempt1, {
            transport: {
                async request(req) {
                    const chunks = [];
                    for (const step of splitSteps) {
                        curOff = step.offsetMs;
                        chunks.push(step.buf);
                        await req.onChunk?.(step.buf, { status: 200, headers: { 'content-type': 'text/event-stream' } });
                    }
                    return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: Buffer.concat(chunks).toString('utf8') };
                },
            },
            async onPartial(partial) {
                const stamped = { ...partial, receivedAt: new Date(baseMs + curOff).toISOString() };
                partials1.push(stamped);
                await prog1.onPartial(attempt1, stamped);
                if (curOff === 65_000) await prog1.flush();
            },
        }, { method: 'POST', url: 'https://api.deepseek.com/chat/completions', headers: {}, body: '{}', timeoutMs: 30_000 }, normalizeChatResponse);
        await prog1.flush();
        const countAfterFirstFlush = cps1.length;
        await prog1.flush();
        assert.equal(cps1.length, countAfterFirstFlush, 'second flush must not emit duplicate recovery checkpoint');

        // All 6 pre-event transport chunks must be classified keepAliveOnly=true, never false streaming
        const preTransports = partials1.filter(p => p.kind === 'transport').slice(0, 6);
        assert.ok(preTransports.every(p => p.keepAliveOnly === true), JSON.stringify(preTransports));
        // Sticky final chunk must mark transport coalesceWithEvent=true and keep seq < event seq
        const stickyTransport = partials1.filter(p => p.kind === 'transport')[6];
        const firstEvent = partials1.find(p => p.kind === 'event');
        assert.equal(stickyTransport.coalesceWithEvent, true);
        assert.ok(stickyTransport.seq < firstEvent.seq);
        // Must have stalled at 65s and recovered at 70s even with ZERO textDelta/thoughtDelta
        assert.ok(cps1.some(c => c.payload.streamProgress?.stalled === true));
        const finalCp = cps1.at(-1);
        assert.equal(finalCp.phase, 'streaming');
        assert.equal(finalCp.payload.streamProgress.stalled, false);
        assert.equal(finalCp.payload.streamProgress.keepAliveCount, 0);
        assert.equal(finalCp.payload.streamProgress.lastSemanticDeltaAt, new Date(baseMs + 70_000).toISOString());
    } finally {
        prog1.close();
    }

    // Anthropic event: ping stays awaiting_response, stalls at 65s, and second stall resets per-segment keepAliveCount
    const anthCps = [];
    const anthProg = createExecutionProgress(
        { signal: new AbortController().signal, async assertCurrent() {}, async checkpoint(phase, payload) { anthCps.push({ phase, payload: structuredClone(payload) }); } },
        { stepId: 's-anth', actionId: 'a-anth' },
        { stallThresholdMs: 60_000 },
    );
    const anthAttempt = {
        attemptId: 'att-anth',
        snapshot: { actionId: 'a-anth', conversationId: 'conv-anth', streaming: true,
            profile: { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', routePolicy: { kind: 'direct' } } },
    };
    const anthSteps = [
        { offsetMs: 0, text: 'event: ping\ndata: {"type":"ping"}\n\n' },
        { offsetMs: 65_000, text: 'event: ping\ndata: {"type":"ping"}\n\n' },
        { offsetMs: 70_000, text: 'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"claude","content":[]}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n' },
        // Second stall: 2 fresh pings after recovery (keepAliveCount must be 2, NOT 4!)
        { offsetMs: 90_000, text: 'event: ping\ndata: {"type":"ping"}\n\n' },
        { offsetMs: 135_000, text: 'event: ping\ndata: {"type":"ping"}\n\n' },
        { offsetMs: 140_000, text: 'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n' },
    ];
    let anthOff = 0;
    try {
        await requestProviderResponse(anthAttempt, {
            transport: {
                async request(req) {
                    const out = [];
                    for (const step of anthSteps) {
                        anthOff = step.offsetMs;
                        out.push(step.text);
                        await req.onChunk?.(Buffer.from(step.text, 'utf8'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
                    }
                    return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: out.join('') };
                },
            },
            async onPartial(partial) {
                const stamped = { ...partial, receivedAt: new Date(baseMs + anthOff).toISOString() };
                await anthProg.onPartial(anthAttempt, stamped);
                if (anthOff === 65_000 || anthOff === 135_000) await anthProg.flush();
            },
        }, { method: 'POST', url: 'https://api.anthropic.com/v1/messages', headers: {}, body: '{}', timeoutMs: 30_000 }, normalizeAnthropicResponse);
        await anthProg.flush();
        assert.equal(anthCps[0].phase, 'awaiting_response', 'Anthropic ping must stay awaiting_response');
        const warnings = anthCps.filter(c => c.payload.streamStallWarning);
        assert.equal(warnings.length, 2, `Expected 2 distinct stall warnings, got ${warnings.length}`);
        assert.equal(warnings[1].payload.streamProgress.keepAliveCount, 2, 'second stall must count only pings in second segment');
        assert.equal(Number.isFinite(warnings[1].payload.streamProgress.keepAliveOnlyMs), true);
    } finally {
        anthProg.close();
    }

    // Runtime clears run.streamProgress when transitioning to executing_tools and when reaching terminal succeeded (B-B2)
    const store = new MemoryStore();
    const client = { principalId: 'sp-owner', clientId: 'sp-client' };
    let midStateInTool = null;
    const runtime = createAgentRuntime({
        store,
        executor: {
            capabilities: { hardBudget: true },
            async execute(context) {
                await context.checkpoint('awaiting_response', {
                    streamProgress: {
                        streamStartedAt: '2026-12-14T15:00:00.000Z',
                        lastTransportAt: '2026-12-14T15:01:05.000Z',
                        lastSemanticDeltaAt: null,
                        keepAliveCount: 5,
                        keepAliveOnlyMs: 65_000,
                        stalled: true,
                        stallThresholdMs: 60_000,
                    },
                });
                await context.checkpoint('executing_tools', { toolCount: 1 });
                midStateInTool = (await runtime.dispatch('runs.get', { conversationId: context.snapshot.conversationId, runId: context.snapshot.runId }, client)).data;
                return { status: 'succeeded', effectState: 'confirmed', cleanupState: 'released', result: { text: 'done' } };
            },
        },
    });
    try {
        const issued = must(await runtime.dispatch('conversations.prepareTemporaryCreate', {}, client));
        const conv = must(await runtime.dispatch('conversations.create', { clientCommandId: issued.clientCommandId, retention: { mode: 'temporary' } }, client));
        const run = must(await runtime.dispatch('runs.start', {
            conversationId: conv.conversationId, controlLeaseId: conv.controlLeaseId, controlEpoch: conv.controlEpoch,
            clientCommandId: randomUUID(), input: { text: 'clear progress' },
            budget: { wallMs: 60000, maxModelCalls: 1, currency: 'USD', maxCostMicros: 0 },
        }, client));
        for (let i = 0; i < 100; i++) {
            const cur = must(await runtime.dispatch('runs.get', { conversationId: conv.conversationId, runId: run.runId }, client));
            if (cur.state === 'succeeded') {
                assert.equal(cur.streamProgress, undefined, 'terminal succeeded run must clear streamProgress');
                break;
            }
            await delay(10);
        }
        assert.equal(midStateInTool?.phase, 'executing_tools');
        assert.equal(midStateInTool?.streamProgress, undefined, 'executing_tools phase must clear stale streamProgress');
    } finally {
        await runtime.close();
        await store.close();
    }
});

// =============================================================================
// 4. DeepSeek official reference pricing fallback, end-to-end usage.overview & strict ledger isolation
// =============================================================================
test('4. official DeepSeek reference pricing handles peak/off-peak windows, CNY/USD currencies, advertised display, and strict ledger isolation', async () => {
    assert.equal(isDeepSeekPeakWindow(Date.parse('2026-12-14T02:30:00.000Z')), true);
    assert.equal(isDeepSeekPeakWindow(Date.parse('2026-12-14T07:30:00.000Z')), true);
    assert.equal(isDeepSeekPeakWindow(Date.parse('2026-12-14T04:30:00.000Z')), false);
    assert.equal(isDeepSeekPeakWindow(Date.parse('2026-12-14T13:50:00.000Z')), false);
    assert.equal(isDeepSeekPeakWindow(Date.parse('2026-12-13T02:30:00.000Z')), false);
    // Out-of-range Date timestamp conservatively treated as peak (B-M2)
    assert.equal(isDeepSeekPeakWindow(1e16), true);

    const dsProfile = newProfile({
        profileId: 'ds-official-test', label: 'DeepSeek', protocol: 'compatible_chat',
        baseUrl: 'https://api.deepseek.com', modelId: 'deepseek-flash',
    });
    const nowMs = Date.parse('2026-12-14T14:30:00.000Z');
    assert.ok(getOfficialReferencePricing(dsProfile, 'deepseek-flash', nowMs));
    assert.ok(getOfficialReferencePricing(dsProfile, 'deepseek-v4-flash', nowMs));
    assert.ok(getOfficialReferencePricing(dsProfile, 'deepseek-v4-pro', nowMs));

    assert.equal(getOfficialReferencePricing({ ...dsProfile, baseUrl: 'https://mirror.invalid/v1' }, 'deepseek-flash', nowMs), null);
    assert.equal(getOfficialReferencePricing(dsProfile, 'deepseek-flash', Date.parse('2028-01-01T00:00:00.000Z')), null);
    assert.equal(getOfficialReferencePricing({ ...dsProfile, routePolicy: { kind: 'pool' } }, 'deepseek-flash', nowMs), null);

    const entry = entryFromMetadata(dsProfile, { id: 'deepseek-flash', context_window: 1_048_576, max_output_tokens: 393_216 },
        '2026-12-14T13:00:00.000Z', '2026-12-15T13:00:00.000Z');
    assert.equal(entry.pricing.status, 'unknown');
    assert.equal(entry.pricing.value, null);
    const described = describeEntry(entry, dsProfile, dsProfile.revision, nowMs);
    assert.equal(described.pricing.status, 'unknown');
    assert.equal(described.advertised?.referenceRates?.forBilling, false);
    assert.equal(described.advertised?.referenceRates?.currencies?.CNY?.peak?.output, 8_000_000);

    const sampleCharges = [
        {
            attemptId: 'a1', modelId: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', protocol: 'compatible_chat', routePolicyKind: 'direct',
            recordedAt: '2026-12-14T13:50:00.000Z',
            usage: { inputTokens: 2_000_000, inputUncachedTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: null,
                outputTokens: 1_000_000, reasoningTokens: null, totalTokens: 3_000_000, inputIncludesCache: true, outputIncludesReasoning: true, issues: [] },
        },
        {
            attemptId: 'a2', modelId: 'deepseek-v4-flash', baseUrl: 'https://api.deepseek.com', protocol: 'compatible_chat', routePolicyKind: 'direct',
            recordedAt: '2026-12-14T02:30:00.000Z',
            usage: { inputTokens: 2_000_000, inputUncachedTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: null,
                outputTokens: 1_000_000, reasoningTokens: null, totalTokens: 3_000_000, inputIncludesCache: true, outputIncludesReasoning: true, issues: [] },
        },
        // Disqualified anti-cases (must be skipped, never estimated):
        // wrong protocol, non-direct route, mirror baseUrl, missing baseUrl, cacheRead > input, disqualifying usage issue
        {
            attemptId: 'bad-proto', modelId: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', protocol: 'gemini', routePolicyKind: 'direct',
            recordedAt: '2026-12-14T13:50:00.000Z', usage: { inputTokens: 1000, outputTokens: 1000, inputIncludesCache: true, issues: [] },
        },
        {
            attemptId: 'bad-route', modelId: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', protocol: 'compatible_chat', routePolicyKind: 'pool',
            recordedAt: '2026-12-14T13:50:00.000Z', usage: { inputTokens: 1000, outputTokens: 1000, inputIncludesCache: true, issues: [] },
        },
        {
            attemptId: 'bad-mirror', modelId: 'deepseek-flash', baseUrl: 'https://mirror.invalid/v1', protocol: 'compatible_chat', routePolicyKind: 'direct',
            recordedAt: '2026-12-14T13:50:00.000Z', usage: { inputTokens: 1000, outputTokens: 1000, inputIncludesCache: true, issues: [] },
        },
        {
            attemptId: 'bad-nobase', modelId: 'deepseek-flash', baseUrl: null, protocol: 'compatible_chat', routePolicyKind: 'direct',
            recordedAt: '2026-12-14T13:50:00.000Z', usage: { inputTokens: 1000, outputTokens: 1000, inputIncludesCache: true, issues: [] },
        },
        {
            attemptId: 'bad-cache', modelId: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', protocol: 'compatible_chat', routePolicyKind: 'direct',
            recordedAt: '2026-12-14T13:50:00.000Z', usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 500, inputIncludesCache: true, issues: [] },
        },
        {
            attemptId: 'bad-issue', modelId: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', protocol: 'compatible_chat', routePolicyKind: 'direct',
            recordedAt: '2026-12-14T13:50:00.000Z', usage: { inputTokens: 1000, outputTokens: 500, inputIncludesCache: true, issues: ['partial_stream_usage'] },
        },
    ];
    const estCny = estimateUnknownChargesWithOfficialReference({ profile: dsProfile, preferredCurrency: 'CNY', charges: sampleCharges, nowMs });
    assert.equal(estCny?.currency, 'CNY');
    assert.equal(estCny?.amountMicros, 15_060_000);
    assert.equal(estCny?.coveredRequests, 2);
    assert.equal(estCny?.skippedRequests, 6);
    assert.equal(estCny?.peakRequests, 1);
    assert.equal(estCny?.offPeakRequests, 1);

    // Deleted profile (profile=null) still estimates frozen direct official records accurately
    const estDeletedProfile = estimateUnknownChargesWithOfficialReference({ profile: null, preferredCurrency: 'USD', charges: sampleCharges.slice(0, 2), nowMs });
    assert.equal(estDeletedProfile?.currency, 'USD');
    assert.equal(estDeletedProfile?.amountMicros, 2_259_000);

    // CLI usage-view renders mixed conservative (Banana 3) + official reference (DeepSeek) separately without mislabeling (B-H1 & A-M2)
    const mixedLines = usageOverviewLines({
        asOf: '2026-12-14T14:30:00.000Z',
        account: { status: 'reported', source: 'https://api.deepseek.com/user/balance', balances: [{ currency: 'CNY', available: '12.50' }] },
        conversation: {
            inputTokens: 4_000_000, outputTokens: 2_000_000, cachedInputTokens: 2_000_000, totalTokens: 6_000_000,
            tokensStatus: 'known', costs: [],
            estimatedCosts: [{ currency: 'USD', amountMicros: 139_718 }, { currency: 'CNY', amountMicros: 15_060_000 }],
            conservativeEstimatedCosts: [{ currency: 'USD', amountMicros: 139_718 }],
            estimateDetails: estCny,
            amountStatus: 'unknown',
        },
        providerUsage: { scope: 'local_tool', costs: [], amountStatus: 'unknown' },
    }, '', { details: true });
    assert.ok(mixedLines.some(l => l.includes('最高单价估算') && l.includes('USD 0.139718')), JSON.stringify(mixedLines));
    assert.ok(mixedLines.some(l => l.includes('官方参考价估算') && l.includes('CNY 15.06') && l.includes('非已扣')), JSON.stringify(mixedLines));
});

test('4b. end-to-end createAgentServices usage.overview enforces frozen attribution, reconcile退场, positive-currency preference, and TemporaryFeeUsage 50x-double-charge fix', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sandbox-1213-e2e-usage-'));
    const client = { principalId: 'e2e-usage-owner', clientId: 'e2e-usage-client' };
    const store = await openAgentStore({ dataDir: join(root, 'store') });
    const runtime = createAgentRuntime({
        store, cleanupGraceMs: 30,
        executor: {
            capabilities: { hardBudget: true },
            async execute() {
                return { status: 'succeeded', effectState: 'confirmed', cleanupState: 'released', result: { text: 'ok' } };
            },
        },
    });
    const services = await createAgentServices({
        store,
        runtime,
        sharedServices: [],
        authority: {
            dataDir: root, runtimeDir: join(root, 'runtime'),
            principalId: client.principalId, credentialRef: 'e2e-usage-ref',
            secret: Buffer.alloc(32), endpoint: 'e2e-usage-ep',
        },
    });
    const nowIso = '2026-12-14T13:50:00.000Z'; // Off-peak UTC+8 21:50
    try {
        const dsProfile = newProfile({
            profileId: 'ds-e2e', label: 'DeepSeek', protocol: 'compatible_chat',
            baseUrl: 'https://api.deepseek.com', modelId: 'deepseek-flash',
        });
        const conv = must(await services.dispatch('conversations.create', {
            clientCommandId: randomUUID(), retention: { mode: 'archive' },
            options: { profileId: dsProfile.profileId, modelId: 'deepseek-flash' },
        }, client));
        const startedRun = must(await runtime.dispatch('runs.start', {
            conversationId: conv.conversationId, controlLeaseId: conv.controlLeaseId, controlEpoch: conv.controlEpoch,
            clientCommandId: randomUUID(), input: { text: 'real run binding' },
            budget: { wallMs: 60000, maxModelCalls: 1, currency: 'USD', maxCostMicros: 0 },
        }, client));
        for (let i = 0; i < 100; i++) {
            const cur = must(await runtime.dispatch('runs.get', { conversationId: conv.conversationId, runId: startedRun.runId }, client));
            if (cur.state === 'succeeded') break;
            await delay(10);
        }
        const rootBudgetId = startedRun.runId;
        await store.persistent.executeAccounting({
            type: 'create_budget',
            definition: {
                rootBudgetId, mode: 'metered', currency: 'XXX', maxCostMicros: null,
                maxModelCalls: 10, maxOutputTokens: 131072,
                deadlineAt: new Date(Date.now() + 60_000).toISOString(), sourceRef: `run:${rootBudgetId}`,
            },
        });

        await store.persistent.executeAccounting({
            type: 'reserve', rootBudgetId, attemptId: 'att-official', actionId: 'act-1',
            quotaScopeId: 'experience-provider:ds-e2e', snapshotHash: 'snap-official',
            upperBound: { currency: 'XXX', amountMicros: null, reliable: false, source: 'estimated', sourceRef: 'local_no_price' },
        });
        await store.persistent.executeAccounting({ type: 'dispatch', attemptId: 'att-official' });
        await store.persistent.executeAccounting({
            type: 'settle', attemptId: 'att-official', complete: false, usageRevision: 1,
            charges: [{
                quotaScopeId: 'experience-provider:ds-e2e', executionKey: 'exec:off', component: 'model_usage',
                attemptId: 'att-official', usageRevision: 1, rootBudgetId, currency: 'XXX', kind: 'calculated',
                amountMicros: null,
                usage: {
                    basis: 'frozen_price_reported_usage', frozenAt: nowIso, modelId: 'deepseek-flash',
                    settlement: {
                        conservativeEstimate: null, estimate: null,
                        normalized: {
                            inputTokens: 2_000_000, inputUncachedTokens: 1_000_000, cacheReadTokens: 1_000_000,
                            cacheWriteTokens: null, outputTokens: 1_000_000, reasoningTokens: null, totalTokens: 3_000_000,
                            inputIncludesCache: true, outputIncludesReasoning: true, issues: [],
                        },
                    },
                },
            }],
        });

        // Second attempt was historically sent to a non-official mirror BEFORE profile edit (must be skipped!)
        await store.persistent.executeAccounting({
            type: 'reserve', rootBudgetId, attemptId: 'att-mirror', actionId: 'act-2',
            quotaScopeId: 'experience-provider:ds-e2e', snapshotHash: 'snap-mirror',
            upperBound: { currency: 'XXX', amountMicros: null, reliable: false, source: 'estimated', sourceRef: 'local_no_price' },
        });
        await store.persistent.executeAccounting({ type: 'dispatch', attemptId: 'att-mirror' });
        await store.persistent.executeAccounting({
            type: 'settle', attemptId: 'att-mirror', complete: false, usageRevision: 1,
            charges: [{
                quotaScopeId: 'experience-provider:ds-e2e', executionKey: 'exec:mir', component: 'model_usage',
                attemptId: 'att-mirror', usageRevision: 1, rootBudgetId, currency: 'XXX', kind: 'calculated',
                amountMicros: null,
                usage: {
                    basis: 'frozen_price_reported_usage', frozenAt: nowIso, modelId: 'deepseek-flash',
                    settlement: {
                        conservativeEstimate: null, estimate: null,
                        normalized: {
                            inputTokens: 1_000_000, inputUncachedTokens: 1_000_000, cacheReadTokens: 0,
                            cacheWriteTokens: null, outputTokens: 1_000_000, reasoningTokens: null, totalTokens: 2_000_000,
                            inputIncludesCache: true, outputIncludesReasoning: true, issues: [],
                        },
                    },
                },
            }],
        });

        // Index both attempts with their frozen URLs/protocols/routePolicyKind
        const db = new DatabaseSync(join(root, 'store', 'catalog.sqlite'));
        try {
            indexProfileAttempt(db, {
                attemptId: 'att-official', createdAt: nowIso,
                snapshot: { modelId: 'deepseek-flash', snapshotHash: 'snap-official', profile: dsProfile },
            }, 'XXX');
            indexProfileAttempt(db, {
                attemptId: 'att-mirror', createdAt: nowIso,
                snapshot: { modelId: 'deepseek-flash', snapshotHash: 'snap-mirror',
                    profile: { ...dsProfile, baseUrl: 'https://mirror.invalid/v1' } },
            }, 'XXX');
        } finally {
            db.close();
        }

        // Verify readUsage & real services.dispatch('usage.overview') preserve frozen baseUrl/protocol/routePolicyKind!
        const read1 = await store.persistent.readUsage({ rootBudgetIds: [rootBudgetId], includeUnknownModelCharges: true });
        assert.deepEqual(read1.costs, []);
        assert.equal(read1.amountStatus, 'unknown');
        assert.equal(read1.unknownModelCharges.length, 2);

        const overviewBeforeReconcile = must(await services.dispatch('usage.overview', { conversationId: conv.conversationId }, client));
        assert.deepEqual(overviewBeforeReconcile.conversation.costs, []);
        assert.equal(overviewBeforeReconcile.conversation.amountStatus, 'unknown');
        assert.deepEqual(overviewBeforeReconcile.conversation.estimatedCosts, [{ currency: 'CNY', amountMicros: 5_020_000 }]);
        assert.equal(overviewBeforeReconcile.conversation.estimateDetails?.coveredRequests, 1);
        assert.equal(overviewBeforeReconcile.conversation.estimateDetails?.skippedRequests, 1);

        // TemporaryFeeUsage (has priceFingerprint, omits inputIncludesCache) must treat inputTokens as including cache (prevent 50x double-billing!)
        await store.persistent.executeAccounting({
            type: 'create_budget',
            definition: {
                rootBudgetId: 'root-temp-fee', mode: 'metered', currency: 'XXX', maxCostMicros: null,
                maxModelCalls: 5, maxOutputTokens: 131072,
                deadlineAt: new Date(Date.now() + 60_000).toISOString(), sourceRef: 'run:root-temp-fee',
            },
        });
        await store.persistent.executeAccounting({
            type: 'reserve', rootBudgetId: 'root-temp-fee', attemptId: 'att-temp-fee', actionId: 'act-tf',
            quotaScopeId: 'experience-provider:ds-e2e', snapshotHash: 'snap-tf',
            upperBound: { currency: 'XXX', amountMicros: null, reliable: false, source: 'estimated', sourceRef: 'local_no_price' },
        });
        await store.persistent.executeAccounting({ type: 'dispatch', attemptId: 'att-temp-fee' });
        await store.persistent.executeAccounting({
            type: 'settle', attemptId: 'att-temp-fee', complete: false, usageRevision: 1,
            charges: [{
                quotaScopeId: 'experience-provider:ds-e2e', executionKey: 'exec:tf', component: 'model_usage',
                attemptId: 'att-temp-fee', usageRevision: 1, rootBudgetId: 'root-temp-fee', currency: 'XXX', kind: 'calculated',
                amountMicros: null,
                // Matches exact TemporaryFeeUsage schema written by storage/temporary-finance.ts (has priceFingerprint, omits inputIncludesCache & modelId)
                usage: {
                    priceFingerprint: 'fp-temp-1',
                    inputTokens: 1_000_000,
                    cacheReadTokens: 960_000,
                    outputTokens: 105_000,
                    totalTokens: 1_105_000,
                },
            }],
        });
        const tempRead = await store.persistent.readUsage({ rootBudgetIds: ['root-temp-fee'], includeUnknownModelCharges: true });
        assert.equal(tempRead.unknownModelCharges.length, 1);
        assert.equal(tempRead.unknownModelCharges[0].usage.inputIncludesCache, true, 'TemporaryFeeUsage must set inputIncludesCache=true');
        const tempEst = estimateUnknownChargesWithOfficialReference({
            profile: dsProfile,
            preferredCurrency: 'CNY',
            charges: [{
                ...tempRead.unknownModelCharges[0],
                modelId: 'deepseek-flash',
                baseUrl: 'https://api.deepseek.com',
                protocol: 'compatible_chat',
                routePolicyKind: 'direct',
                recordedAt: nowIso,
            }],
            nowMs: Date.parse('2026-12-14T14:30:00.000Z'),
        });
        // Off-peak CNY: 960k * 0.02 + 40k * 1.0 + 105k * 4.0 = 19,200 + 40,000 + 420,000 = 479,200 micros (NOT 1,439,200!)
        assert.equal(tempEst?.amountMicros, 479_200);

        // Reconcile overwrites amount_micros -> unknownModelCharges drops the reconciled attempt so official estimate exits cleanly
        await store.persistent.executeAccounting({
            type: 'settle', attemptId: 'att-official', complete: true, usageRevision: 2,
            charges: [{
                quotaScopeId: 'experience-provider:ds-e2e', executionKey: 'exec:off', component: 'model_usage',
                attemptId: 'att-official', usageRevision: 2, rootBudgetId, currency: 'CNY', kind: 'reconciled',
                amountMicros: 4_980_000,
                usage: { basis: 'provider_reconciled', frozenAt: nowIso, modelId: 'deepseek-flash' },
            }],
        });
        const readAfterReconcile = await store.persistent.readUsage({ rootBudgetIds: [rootBudgetId], includeUnknownModelCharges: true });
        assert.deepEqual(readAfterReconcile.costs, [{ currency: 'CNY', amountMicros: 4_980_000 }]);
        assert.equal(readAfterReconcile.unknownModelCharges.some(c => c.attemptId === 'att-official'), false,
            'reconciled attempt must exit unknownModelCharges');
        // Verify usage.overview RPC reflects reconciled cost and drops official estimate cleanly
        const overviewAfterReconcile = must(await services.dispatch('usage.overview', { conversationId: conv.conversationId }, client));
        assert.deepEqual(overviewAfterReconcile.conversation.costs, [{ currency: 'CNY', amountMicros: 4_980_000 }]);
        assert.equal(overviewAfterReconcile.conversation.estimateDetails, undefined);
        assert.equal(overviewAfterReconcile.providerUsage.scope, 'local_tool');
    } finally {
        await services.close();
        await runtime.close();
        await store.close();
        rmSync(root, { recursive: true, force: true });
    }
});
