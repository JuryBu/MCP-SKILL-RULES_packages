import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { METHOD_SPECS, describeMethodSpec, validateParams } from '../../../src/agent-server/protocol.ts';
import { renderHistoryExport } from '../../../src/agent-server/rpc-history-export.ts';
import { compactTailEvents, runObservation } from '../../../src/agent-server/rpc-observation.ts';
import {
    formatContextConfigurationLines,
    formatRunCompactionLines,
    formatRunMetricsLines,
    readAttemptArtifactAsync,
    readableRunResult,
} from '../../../src/agent-server/rpc-failure-artifact.ts';
import { presentAgentResult, registerAgent } from '../../../src/tools/agent.ts';
import { agentResultMarkdown, resultReferenceLines } from '../../../src/agent-client/results.ts';
import { modelHistoryText } from '../../../src/agent-cli/history-view.ts';
import { runCompactionStatusBadge, runProgressDetailLines } from '../../../src/agent-cli/run-view.ts';
import { runProcessMetricsLines } from '../../../src/agent-cli/usage-view.ts';
import { interactiveResultLines } from '../../../src/agent-cli/ui-results.ts';
import { conversationExportJsonl, saveConversationExport } from '../../../src/agent-cli/output.ts';

function makeBasePage(items) {
    return {
        items,
        nextCursor: null,
        hasMore: false,
        historyEpoch: 3,
        appendSeq: items.length,
        viewRevision: 1,
    };
}

function makeItem(overrides) {
    return {
        itemId: `item-${overrides.seq}`,
        seq: overrides.seq,
        contentId: `content-${overrides.seq}`,
        kind: overrides.role === 'tool' ? 'tool_step' : overrides.role === 'assistant' ? 'model_step' : 'user_input',
        view: 'raw',
        effective: true,
        role: 'user',
        roundId: 'round-1',
        stepId: overrides.role === 'user' ? null : `step-${overrides.seq}`,
        runId: 'run-1',
        runEpoch: 1,
        objectRef: { hash: 'h'.repeat(64), rawBytes: 64 },
        ...overrides,
    };
}

// =============================================================================
// 1. conversations.export Markdown / JSONL / thoughtMode / toolOutputMode / rawRef
// =============================================================================
test('1. renderHistoryExport supports thoughtMode omit(default)/fold/full, pure toolCalls, tool head-tail folding, JSONL, and hot-projected rawRef without raw.body', () => {
    const longToolOut = 'HEAD_MARKER_' + 'x'.repeat(1400) + '_TAIL_MARKER';
    const items = [
        makeItem({
            seq: 1,
            role: 'user',
            value: { text: '请检查仓库状态并执行测试' },
        }),
        makeItem({
            seq: 2,
            role: 'assistant',
            value: {
                response: {
                    modelId: 'deepseek-reasoner',
                    displayThought: '顶层思考优先内容：准备调用工具检查 git status。',
                    blocks: [
                        { type: 'text', thought: true, text: '块内回退思考内容' },
                    ],
                    toolCalls: [
                        { callId: 'call_1', name: 'sandbox_exec', arguments: { command: 'git status' } },
                    ],
                    // Hot-projected raw: NO raw.body / raw.json / raw.headers, ONLY rawRef
                    raw: {
                        httpStatus: 200,
                        rawRef: {
                            artifactId: 'raw-att-1',
                            objectHash: 'a'.repeat(64),
                            bodySha256: 'b'.repeat(64),
                            bodyBytes: 9000,
                            totalRawBytes: 9200,
                        },
                    },
                },
            },
        }),
        makeItem({
            seq: 3,
            role: 'tool',
            callId: 'call_1',
            value: {
                result: {
                    callId: 'call_1',
                    name: 'sandbox_exec',
                    isError: false,
                    result: longToolOut,
                },
            },
        }),
        makeItem({
            seq: 4,
            role: 'tool',
            callId: 'call_2',
            value: {
                result: {
                    callId: 'call_2',
                    name: 'write_file',
                    isError: true,
                    result: { ok: false, error: { code: 'E_PERMISSION', message: '目录超出批准范围' } },
                },
            },
        }),
        makeItem({
            seq: 5,
            role: 'assistant',
            value: {
                response: {
                    modelId: 'gemini-3-pro',
                    blocks: [{ type: 'text', text: '最终回答：所有检查已完成。' }],
                    toolCalls: [],
                    raw: {
                        httpStatus: 200,
                        stream: { protocol: 'gemini', complete: true, eventCount: 4, displayThought: '流式回退思考内容' },
                    },
                },
            },
        }),
    ];

    const page = makeBasePage(items);
    const common = {
        conversationId: 'conv-export-1',
        snapshotCursor: 'cur-5',
        observedAt: '2026-12-14T23:00:00.000Z',
        truncatedContentIds: [],
    };

    // Default: thoughtMode='omit', toolOutputMode='fold', toolPreviewChars=600
    const defExport = renderHistoryExport(page, common);
    assert.equal(defExport.format, 'markdown');
    assert.doesNotMatch(defExport.markdown, /顶层思考优先内容/);
    assert.doesNotMatch(defExport.markdown, /流式回退思考内容/);
    assert.match(defExport.markdown, /已省略思考过程[\s\S]*thoughtMode="fold"/);
    // Pure toolCalls step is NOT blank and displays tool name + callId + args
    assert.match(defExport.markdown, /工具调用（1 项）[\s\S]*sandbox_exec[\s\S]*call_1[\s\S]*git status/);
    assert.doesNotMatch(defExport.markdown, /该条目保留原生结构/);
    // Tool head-tail fold
    assert.match(defExport.markdown, /HEAD_MARKER_/);
    assert.match(defExport.markdown, /_TAIL_MARKER/);
    assert.match(defExport.markdown, /已折叠中间 \d+ 字符，完整原件见 contentId=content-3/);
    // Tool error status
    assert.match(defExport.markdown, /write_file[\s\S]*失败（E_PERMISSION：目录超出批准范围）/);

    // thoughtMode='fold'
    const foldExport = renderHistoryExport(page, { ...common, thoughtMode: 'fold', toolPreviewChars: 200 });
    assert.match(foldExport.markdown, /<details>\n<summary>思考过程（约 \d+ 字）<\/summary>[\s\S]*顶层思考优先内容/);
    assert.doesNotMatch(foldExport.markdown, /块内回退思考内容/, 'response.displayThought should take priority over blocks.thought');
    assert.match(foldExport.markdown, /流式回退思考内容/);

    // thoughtMode='full' + toolOutputMode='omit'
    const fullThoughtOmitTool = renderHistoryExport(page, { ...common, thoughtMode: 'full', toolOutputMode: 'omit' });
    assert.match(fullThoughtOmitTool.markdown, /#### 思考过程（约 \d+ 字）[\s\S]*顶层思考优先内容/);
    assert.doesNotMatch(fullThoughtOmitTool.markdown, /HEAD_MARKER_/);
    assert.match(fullThoughtOmitTool.markdown, /toolOutputMode=omit 省略[\s\S]*content-3/);

    // toolOutputMode='full'
    const fullTool = renderHistoryExport(page, { ...common, toolOutputMode: 'full' });
    assert.ok(fullTool.markdown.includes(longToolOut));

    // format='jsonl'
    const jsonlExport = renderHistoryExport(page, { ...common, format: 'jsonl', thoughtMode: 'fold', toolPreviewChars: 200 });
    assert.equal(jsonlExport.format, 'jsonl');
    assert.equal(jsonlExport.markdown, '');
    assert.equal(typeof jsonlExport.jsonl, 'string');
    const lines = jsonlExport.jsonl.split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(lines.length, 5);
    assert.equal(lines[1].modelId, 'deepseek-reasoner');
    assert.equal(lines[1].thought, '顶层思考优先内容：准备调用工具检查 git status。');
    assert.equal(lines[1].toolCalls.length, 1);
    assert.equal(lines[1].toolCalls[0].name, 'sandbox_exec');
    assert.equal(lines[2].toolResult.toolName, 'sandbox_exec');
    assert.equal(lines[2].toolResult.ok, true);
    assert.ok(lines[2].toolResult.omittedChars > 0);
    assert.equal(lines[3].toolResult.ok, false);
    assert.equal(lines[3].toolResult.errorCode, 'E_PERMISSION');
    assert.equal(lines[4].thought, '流式回退思考内容');
});

// =============================================================================
// 2. compactTailEvents merges noisy progress and preserves state transitions in order
// =============================================================================
test('2. compactTailEvents coalesces contiguous same-step run.progress, preserves key events and chronological order, and enforces maxBytes/maxEvents', () => {
    const events = [
        { schemaVersion: 1, eventId: 'e0', eventSeq: '1', conversationId: 'c1', runId: 'r1', runEpoch: 1, occurredAt: '2026-12-14T23:00:00.000Z', type: 'run.queued', payload: {} },
        { schemaVersion: 1, eventId: 'e1', eventSeq: '2', conversationId: 'c1', runId: 'r1', runEpoch: 1, occurredAt: '2026-12-14T23:00:01.000Z', type: 'run.running', payload: { phase: 'preparing' } },
    ];
    for (let i = 1; i <= 50; i += 1) {
        events.push({
            schemaVersion: 1,
            eventId: `ep-${i}`,
            eventSeq: String(2 + i),
            conversationId: 'c1',
            runId: 'r1',
            runEpoch: 1,
            occurredAt: new Date(Date.parse('2026-12-14T23:00:02.000Z') + i * 100).toISOString(),
            type: 'run.progress',
            payload: {
                stepId: 'step-1',
                attemptId: 'att-1',
                phase: 'streaming',
                partial: { seq: i, textDelta: `片${i}_`, thoughtDelta: `思${i}_`, receivedAt: new Date(Date.parse('2026-12-14T23:00:02.000Z') + i * 100).toISOString() },
                streamProgress: { keepAliveCount: 0, keepAliveOnlyMs: 0, stalled: false, lastSemanticDeltaAt: '2026-12-14T23:00:07.000Z' },
            },
        });
    }
    events.push(
        { schemaVersion: 1, eventId: 'e53', eventSeq: '53', conversationId: 'c1', runId: 'r1', runEpoch: 1, occurredAt: '2026-12-14T23:00:10.000Z', type: 'executor.stepRecorded', payload: { stepId: 'step-1' } },
        { schemaVersion: 1, eventId: 'e54', eventSeq: '54', conversationId: 'c1', runId: 'r1', runEpoch: 1, occurredAt: '2026-12-14T23:00:11.000Z', type: 'run.succeeded', payload: {} },
    );

    const snapshotBefore = structuredClone(events);
    const compacted = compactTailEvents(events, { maxEvents: 10, maxBytes: 2400, maxDeltaChars: 120 });
    assert.deepEqual(events, snapshotBefore, 'compactTailEvents must not mutate inputs');
    assert.equal(compacted.length, 5);
    assert.deepEqual(compacted.map(e => e.type), ['run.queued', 'run.running', 'run.progress', 'executor.stepRecorded', 'run.succeeded']);
    const mergedProgress = compacted[2];
    assert.equal(mergedProgress.occurredAt, events[2].occurredAt, 'must preserve first occurredAt');
    assert.equal(mergedProgress.eventSeq, '52', 'must preserve latest eventSeq');
    assert.equal(mergedProgress.payload.coalescedCount, 50);
    assert.ok(mergedProgress.payload.partial.textDelta.length <= 120);
    assert.ok(mergedProgress.payload.partial.textDelta.endsWith('片50_'));
    assert.equal(mergedProgress.payload.partial.textTruncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(compacted), 'utf8') <= 2400);
});

// =============================================================================
// 3. readAttemptArtifactAsync resolves cold rawRef without leaking secrets
// =============================================================================
test('3. readAttemptArtifactAsync hydrates cold rawRef from readRawObject or coldRawBody and never leaks request secrets', async () => {
    const rawRef = {
        artifactId: 'raw-resp-1',
        objectHash: 'c'.repeat(64),
        bodySha256: 'd'.repeat(64),
        bodyBytes: 120,
        totalRawBytes: 180,
    };
    const record = {
        state: 'committed',
        attempt: {
            attemptId: 'att-cold-1',
            snapshot: {
                conversationId: 'conv-cold',
                runId: 'run-cold',
                profile: { credentialRef: 'TOP_SECRET_CRED' },
                body: 'TOP_SECRET_REQUEST_BODY',
            },
        },
        response: {
            raw: { httpStatus: 200, rawRef },
        },
    };

    let readRefArg = null;
    const chunk = await readAttemptArtifactAsync(record, {
        conversationId: 'conv-cold',
        attemptId: 'att-cold-1',
        offset: 0,
        maxBytes: 16384,
        readRawObject: async ref => {
            readRefArg = ref;
            return JSON.stringify({ httpStatus: 200, headers: { 'x-req': 'ok' }, body: '{"choices":[{"text":"冷存完整响应"}]}' });
        },
    });
    assert.deepEqual(readRefArg, rawRef);
    const decoded = Buffer.from(chunk.dataBase64, 'base64').toString('utf8');
    assert.doesNotMatch(decoded, /TOP_SECRET_CRED|TOP_SECRET_REQUEST_BODY/);
    const parsed = JSON.parse(decoded);
    assert.equal(parsed.original.body, '{"choices":[{"text":"冷存完整响应"}]}');
    assert.equal(parsed.original.headers['x-req'], 'ok');
    assert.equal(record.response.raw.body, undefined, 'must not mutate original record');

    // Graceful fallback if cold reader throws
    const fallback = await readAttemptArtifactAsync(record, {
        conversationId: 'conv-cold',
        attemptId: 'att-cold-1',
        offset: 0,
        maxBytes: 16384,
        readRawObject: async () => { throw new Error('cold object missing'); },
    });
    const fallbackParsed = JSON.parse(Buffer.from(fallback.dataBase64, 'base64').toString('utf8'));
    assert.equal(fallbackParsed.original.rawRef.artifactId, 'raw-resp-1');
});

// =============================================================================
// 4. readableRunResult & metrics/compaction formatting: null NEVER becomes 0
// =============================================================================
test('4. readableRunResult renders metrics and compaction progress cleanly and NEVER formats null metrics as 0', () => {
    const nullMetricsRun = {
        conversationId: 'conv-m1',
        runId: 'run-m1',
        state: 'running',
        phase: 'awaiting_response',
        resultStatus: null,
        metrics: {
            schemaVersion: 1,
            modelCalls: 1,
            toolCalls: 0,
            ttftFirstEventMs: null,
            ttftFirstVisibleContentMs: null,
            avgTtftFirstEventMs: null,
            avgTtftFirstVisibleContentMs: null,
            preparingMs: 42,
            streamingMs: 0,
            retryBackoffMs: 0,
            toolMs: 0,
            compactionWallMs: 0,
            compactionOverlapWallMs: 0,
            compactionExclusiveWallMs: 0,
            wallMs: 1200,
            effectiveOutputTokens: 0,
            outputTps: null,
            inputTokens: 500,
            outputTokens: 0,
            thoughtTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheReadRate: null,
            compactionCount: 0,
            stepSamples: [],
        },
        compaction: {
            candidateId: 'cand-9',
            runId: 'run-m1',
            runEpoch: 1,
            reason: 'background',
            state: 'running',
            startedAt: '2026-12-14T23:00:00.000Z',
            completedChunks: 2,
            inFlight: 1,
            stopNewChunks: false,
        },
    };

    const rendered = readableRunResult({ ok: true, data: nullMetricsRun });
    assert.ok(rendered.presentation);
    const text = rendered.presentation.text;
    assert.match(text, /压缩进度：压缩进行中（后台自动整理） · 已完成 2 块 \/ 进行中 1 块/);
    assert.match(text, /首事件 未知/);
    assert.match(text, /首可见正文 未知/);
    assert.match(text, /有效吞吐 未知/);
    assert.match(text, /命中率 未知/);
    assert.doesNotMatch(text, /首事件 0ms|首可见正文 0ms|有效吞吐 0(\.0)? tok\/s|命中率 0(\.0)?%/);

    // Populated metrics render accurately
    const richLines = formatRunMetricsLines({
        schemaVersion: 1,
        modelCalls: 3,
        toolCalls: 2,
        ttftFirstEventMs: 320,
        ttftFirstVisibleContentMs: 1450,
        preparingMs: 120,
        streamingMs: 4200,
        toolMs: 850,
        compactionWallMs: 2100,
        wallMs: 7270,
        effectiveOutputTokens: 420,
        outputTps: 100.0,
        inputTokens: 12000,
        outputTokens: 300,
        thoughtTokens: 120,
        cacheReadTokens: 9600,
        cacheWriteTokens: 0,
        cacheReadRate: 0.8,
        compactionCount: 1,
    }).join('\n');
    assert.match(richLines, /首事件 320ms/);
    assert.match(richLines, /首可见正文 1\.45s/);
    assert.match(richLines, /有效吞吐 100\.0 tok\/s/);
    assert.match(richLines, /命中率 80\.0%/);
    assert.match(richLines, /压缩 2\.1s/);

    // Plain succeeded run WITHOUT metrics/compaction stays presentation-free (backwards compatibility)
    const plain = readableRunResult({ ok: true, data: { conversationId: 'c', runId: 'r', state: 'succeeded', resultStatus: 'success' } });
    assert.equal(plain.presentation, undefined);
});

// =============================================================================
// 5. presentAgentResult keeps runs.observe(tail/summary) < 9 KiB, eliminates export doubling, keeps runs.get JSON-parseable
// =============================================================================
test('5. presentAgentResult keeps runs.observe(tail/summary) strictly under 9 KiB, formats conversations.export without JSON doubling, and keeps runs.get JSON.parse compatible', () => {
    const noisyEvents = Array.from({ length: 120 }, (_, idx) => ({
        schemaVersion: 1,
        eventId: `ev-${idx}`,
        eventSeq: String(idx + 1),
        conversationId: 'conv-obs',
        runId: 'run-obs',
        runEpoch: 1,
        occurredAt: new Date(Date.parse('2026-12-14T23:00:00.000Z') + idx * 50).toISOString(),
        type: 'run.progress',
        payload: {
            stepId: 'step-heavy',
            attemptId: 'att-heavy',
            phase: 'streaming',
            partial: { seq: idx + 1, textDelta: `正文块${idx}_`, thoughtDelta: `深度思考片段${idx}_${'z'.repeat(60)}`, receivedAt: '2026-12-14T23:00:05.000Z' },
        },
    }));
    const heavyRun = {
        conversationId: 'conv-obs',
        runId: 'run-obs',
        runEpoch: 1,
        revision: 4,
        state: 'succeeded',
        phase: null,
        resultStatus: 'success',
        stopReason: 'COMPLETED',
        effectState: 'confirmed',
        cleanupState: 'released',
        updatedAt: '2026-12-14T23:01:00.000Z',
        resultContentId: 'res-content-1',
        failure: null,
        metrics: {
            schemaVersion: 1,
            modelCalls: 4,
            toolCalls: 2,
            ttftFirstEventMs: 280,
            ttftFirstVisibleContentMs: 910,
            avgTtftFirstEventMs: 310,
            avgTtftFirstVisibleContentMs: 950,
            preparingMs: 140,
            streamingMs: 5600,
            retryBackoffMs: 0,
            toolMs: 620,
            compactionWallMs: 1800,
            compactionOverlapWallMs: 1200,
            compactionExclusiveWallMs: 600,
            wallMs: 7000,
            effectiveOutputTokens: 840,
            outputTps: 150.0,
            inputTokens: 20000,
            outputTokens: 600,
            thoughtTokens: 240,
            cacheReadTokens: 15000,
            cacheWriteTokens: 0,
            cacheReadRate: 0.75,
            compactionCount: 1,
            stepSamples: Array.from({ length: 30 }, (_, i) => ({
                stepId: `s-${i}`, attemptId: `a-${i}`, modelId: 'deepseek-flash',
                preparingMs: 10, ttftFirstEventMs: 200, ttftFirstVisibleContentMs: 400,
                streamingMs: 500, retryBackoffMs: 0, outputTokens: 50, thoughtTokens: 10, tps: 100,
            })),
        },
        compaction: {
            candidateId: 'cand-obs-1',
            runId: 'run-obs',
            runEpoch: 1,
            reason: 'background',
            state: 'published',
            startedAt: '2026-12-14T23:00:20.000Z',
            completedChunks: 3,
            inFlight: 0,
            stopNewChunks: true,
        },
    };

    const obs = runObservation({
        run: heavyRun,
        events: noisyEvents,
        snapshotCursor: 'snap-120',
        nextCursor: 'snap-120',
        hasMore: false,
        observedAt: '2026-12-14T23:01:01.000Z',
        resultText: '终态核心回答：' + '这里是用于压测 MCP 观察体积的中文可见正文内容。'.repeat(160),
        view: 'tail',
        resultPreviewTruncated: false,
        resultArtifacts: [{ artifactId: 'art-img-1', type: 'image', mime: 'image/png', absolutePath: 'C:/tmp/out.png' }],
    });

    const rpcWithPresentation = {
        ok: true,
        data: obs,
        eventCursor: 'snap-120',
        presentation: readableRunResult({ ok: true, data: heavyRun }).presentation,
    };

    const mcpTail = presentAgentResult(rpcWithPresentation, { action: 'runs.observe', params: { view: 'tail' } });
    const tailBytes = Buffer.byteLength(JSON.stringify(mcpTail), 'utf8');
    assert.equal(mcpTail.isError, false);
    assert.ok(tailBytes < 9 * 1024, `runs.observe(tail) MCP payload must stay < 9 KiB, got ${tailBytes} B`);
    assert.match(mcpTail.content[0].text, /执行观察（tail）/);
    assert.match(mcpTail.content[0].text, /有效吞吐 150\.0 tok\/s/);
    assert.match(mcpTail.content[0].text, /压缩进度：已发布/);
    assert.match(mcpTail.content[0].text, /最近事件/);
    assert.equal(mcpTail.structuredContent.presentation, undefined, 'structuredContent must not duplicate presentation');

    // conversations.export markdown does not double-encode markdown inside JSON
    const mdPayload = '### 用户\n\n你好\n\n### 助手\n\n' + '回复段落。'.repeat(400);
    const exportRpc = {
        ok: true,
        eventCursor: 'cur-10',
        data: {
            format: 'markdown',
            markdown: mdPayload,
            source: 'original_history',
            conversationId: 'conv-exp',
            historyEpoch: 2,
            appendSeq: 10,
            viewRevision: 1,
            snapshotCursor: 'cur-10',
            observedAt: '2026-12-14T23:01:00.000Z',
            items: [],
            nextCursor: null,
            hasMore: false,
            partial: false,
            truncatedContentIds: [],
        },
    };
    const mcpExport = presentAgentResult(exportRpc, { action: 'conversations.export' });
    assert.ok(mcpExport.content[0].text.startsWith('### 用户\n\n你好'));
    assert.match(mcpExport.content[0].text, /导出元信息：format=markdown · conversationId=conv-exp/);
    assert.equal(mcpExport.structuredContent.data.markdown, undefined, 'structuredContent must not duplicate full markdown');
    assert.equal(mcpExport.structuredContent.data.markdownInContent, true);

    // conversations.export format='jsonl' keeps content[0].text pure parseable JSONL (no markdown footer!)
    const jsonlExportRpc = {
        ok: true,
        eventCursor: 'cur-11',
        data: {
            format: 'jsonl',
            markdown: '',
            jsonl: '{"seq":1,"text":"第一条"}\n{"seq":2,"text":"第二条"}',
            source: 'original_history',
            conversationId: 'conv-exp-jsonl',
            historyEpoch: 2,
            appendSeq: 2,
            viewRevision: 0,
            snapshotCursor: 'cur-11',
            observedAt: '2026-12-14T23:01:00.000Z',
            items: [],
            nextCursor: null,
            hasMore: false,
            partial: false,
            truncatedContentIds: [],
        },
    };
    const mcpJsonlExport = presentAgentResult(jsonlExportRpc, { action: 'conversations.export' });
    const parsedJsonlLines = mcpJsonlExport.content[0].text.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(parsedJsonlLines.length, 2);
    assert.equal(parsedJsonlLines[0].text, '第一条');
    assert.equal(parsedJsonlLines[1].text, '第二条');
    assert.equal(mcpJsonlExport.structuredContent.data.jsonl, undefined);
    assert.equal(mcpJsonlExport.structuredContent.data.jsonlInContent, true);

    // runs.observe in alert state without server presentation falls back cleanly to local readableRunResult
    const pausedRunNoPres = {
        ...heavyRun,
        state: 'paused',
        resultStatus: null,
        stopReason: 'PROVIDER_TRUNCATED',
        failure: { code: 'PROVIDER_TRUNCATED', message: '输出已达当前 maxOutputTokens 上限' },
    };
    const obsAlertNoPres = runObservation({
        run: pausedRunNoPres,
        events: [],
        snapshotCursor: 'snap-p1',
        nextCursor: 'snap-p1',
        hasMore: false,
        observedAt: '2026-12-14T23:02:00.000Z',
        view: 'summary',
    });
    const mcpAlertFallback = presentAgentResult({ ok: true, data: obsAlertNoPres, eventCursor: 'snap-p1' }, { action: 'runs.observe', params: { view: 'summary' } });
    assert.match(mcpAlertFallback.content[0].text, /PROVIDER_TRUNCATED|maxOutputTokens|conversations\.update/);

    // Healthy runs.get with metrics+presentation remains JSON.parse compatible for existing MCP clients/tests
    const healthyGetRpc = readableRunResult({ ok: true, data: heavyRun });
    assert.ok(healthyGetRpc.presentation);
    const mcpGet = presentAgentResult(healthyGetRpc, { action: 'runs.get' });
    const parsedGet = JSON.parse(mcpGet.content[0].text);
    assert.equal(parsedGet.ok, true);
    assert.equal(parsedGet.data.state, 'succeeded');
    assert.equal(parsedGet.data.metrics.outputTps, 150);
});

// =============================================================================
// 6. Protocol 84-method invariant, new export params, and event-hook/compaction docs
// =============================================================================
test('6. protocol keeps exactly 84 methods, validates new export params, and documents auto 6-state terminal events & compression options', async () => {
    assert.equal(Object.keys(METHOD_SPECS).length, 84);

    const validExport = validateParams('conversations.export', {
        conversationId: 'c1',
        format: 'jsonl',
        direction: 'backward',
        lastRounds: 5,
        thoughtMode: 'fold',
        toolOutputMode: 'fold',
        toolPreviewChars: 600,
    });
    assert.equal(validExport.lastRounds, 5);
    assert.equal(validExport.format, 'jsonl');

    assert.throws(() => validateParams('conversations.export', { conversationId: 'c1', lastRounds: 0 }), { code: 'INVALID_PARAMS' });
    assert.throws(() => validateParams('conversations.export', { conversationId: 'c1', lastRounds: 201 }), { code: 'INVALID_PARAMS' });
    assert.throws(() => validateParams('conversations.export', { conversationId: 'c1', toolPreviewChars: 50 }), { code: 'INVALID_PARAMS' });

    const runStartSpec = describeMethodSpec('runs.start');
    const runStartNote = String(runStartSpec.usage?.note ?? '');
    assert.match(runStartNote, /event-hooks\.json/);
    assert.match(runStartNote, /6 态|sandbox\.run\.<state>/);
    assert.match(runStartNote, /enabled:\s*false/);
    assert.match(runStartNote, /callerHost/);
    assert.match(runStartNote, /callerConversationId/);
    assert.match(runStartNote, /payload\./);

    const createSpec = describeMethodSpec('conversations.create');
    assert.match(String(createSpec.usage?.note ?? ''), /compressionModelSelection/);
    assert.match(String(createSpec.usage?.note ?? ''), /localContextWindowTokens/);

    const updateSpec = describeMethodSpec('conversations.update');
    assert.match(String(updateSpec.usage?.note ?? ''), /compressionModelSelection/);
    assert.match(String(updateSpec.usage?.note ?? ''), /localContextWindowTokens/);

    const exportSpec = describeMethodSpec('conversations.export');
    assert.match(String(exportSpec.usage?.note ?? ''), /lastRounds=5/);
    assert.match(String(exportSpec.usage?.note ?? ''), /thoughtMode="omit"/);

    // Check MCP tool registration description includes the new guidance
    let registeredDescription = '';
    registerAgent({
        registerTool(_name, cfg) { registeredDescription = cfg.description; },
    });
    assert.match(registeredDescription, /event-hooks\.json/);
    assert.match(registeredDescription, /enabled:false/);
    assert.match(registeredDescription, /payload\./);
    assert.match(registeredDescription, /compressionModelSelection/);
    assert.match(registeredDescription, /localContextWindowTokens/);
    assert.match(registeredDescription, /lastRounds=5/);

    // Verify thoughtPreviewChars param validation & clamping
    const validThoughtFold = validateParams('conversations.export', {
        conversationId: 'c1',
        thoughtMode: 'fold',
        thoughtPreviewChars: 500,
    });
    assert.equal(validThoughtFold.thoughtPreviewChars, 500);
    assert.throws(() => validateParams('conversations.export', { conversationId: 'c1', thoughtPreviewChars: 50 }), { code: 'INVALID_PARAMS' });

    // Verify Rust embedded schema-snapshot.json stays strictly in sync with live sandbox_agent / sandbox_grok
    const { readFileSync } = await import('node:fs');
    const snap = JSON.parse(readFileSync(new URL('../../../rust/assets/schema-snapshot.json', import.meta.url), 'utf8'));
    const snapAgent = snap.tools.find(t => t.name === 'sandbox_agent');
    const snapGrok = snap.tools.find(t => t.name === 'sandbox_grok');
    assert.ok(snapAgent && snapGrok);
    assert.equal(snapAgent.description, registeredDescription, 'rust/assets/schema-snapshot.json sandbox_agent.description must match live registerAgent');
    assert.equal(snapAgent.inputSchema.properties.action.enum.length, 84);
    assert.equal(snapGrok.inputSchema.properties.action.enum.length, 84);
    assert.match(String(snap.guide?.contents?.[0]?.text ?? ''), /自动降思考档并收窄摘要输出/);
    assert.match(String(snap.guide?.contents?.[0]?.text ?? ''), /runs\.observe\(view="summary"或"tail"\)/);
});

// =============================================================================
// 7. CLI & Client views: context configuration, metrics/compaction, cold rawRef, JSONL save
// =============================================================================
test('7. CLI/Client render conversations.context configuration, metrics/compaction, hot-projected rawRef, and save JSONL exports', async () => {
    const contextResult = {
        ok: true,
        data: {
            conversationId: 'conv-ctx',
            history: { historyEpoch: 2, appendSeq: 12, viewRevision: 1 },
            estimate: { totalTokens: 48200 },
            estimateConfidence: 'measured',
            configuration: {
                modelSource: 'current',
                profileId: 'prof-1',
                modelId: 'deepseek-reasoner',
                reasoningEffort: 'low',
                maxOutputTokens: 16384,
                adjustmentHint: '想让整理更快，可单独选整理模型和思考档。',
                policy: { localContextWindowTokens: 131072 },
                limits: { contextWindow: 131072 },
            },
        },
    };
    const ctxMd = agentResultMarkdown('conversations.context', contextResult);
    assert.match(ctxMd, /deepseek-reasoner/);
    assert.match(ctxMd, /自动降思考档/);
    assert.match(ctxMd, /思考档位：low/);
    assert.match(ctxMd, /16384 tokens/);
    assert.match(ctxMd, /调优提示：想让整理更快/);

    const cliCtxLines = interactiveResultLines({ method: 'conversations.context', result: contextResult }).join('\n');
    assert.match(cliCtxLines, /deepseek-reasoner/);
    assert.match(cliCtxLines, /调优提示/);

    assert.ok(formatContextConfigurationLines(contextResult.data.configuration).length >= 3);

    // CLI metrics & compaction helpers: null never becomes 0
    const viewLines = runProcessMetricsLines(
        { modelCalls: 2, toolCalls: 1, ttftFirstEventMs: null, ttftFirstVisibleContentMs: null, outputTps: null, cacheReadRate: null, preparingMs: 20, streamingMs: 300, toolMs: 50, compactionWallMs: 0, wallMs: 400 },
        { candidateId: 'cand-cli', runId: 'r', runEpoch: 1, reason: 'hard', state: 'running', startedAt: '2026-12-14T23:00:00Z', completedChunks: 1, inFlight: 2, stopNewChunks: false },
    ).join('\n');
    assert.match(viewLines, /已完成 1 块 \/ 进行中 2 块/);
    assert.match(viewLines, /首事件 未知/);
    assert.doesNotMatch(viewLines, /首事件 0ms|吞吐 0(\.0)? tok\/s|命中率 0(\.0)?%/);

    assert.match(runCompactionStatusBadge({ candidateId: 'c1', state: 'running', completedChunks: 2, inFlight: 1 }) ?? '', /后台压缩中（已完2块\/在途1块）/);

    const stalledLines = runProgressDetailLines({
        streamProgress: { stalled: true, keepAliveCount: 4, keepAliveOnlyMs: 65000 },
    }).join('\n');
    assert.match(stalledLines, /65 秒[\s\S]*4 次保活心跳/);

    // CLI interactiveResultLines prioritizes runs.get dedicated renderer over generic presentation (keeps stalled & GoUsageLimitError!)
    const cliRunGetStalled = interactiveResultLines({
        method: 'runs.get',
        result: {
            ok: true,
            presentation: { text: '### 通用摘要\n\n仅通用摘要' },
            data: {
                runId: 'run-cli-stalled',
                state: 'failed',
                phase: null,
                streamProgress: { stalled: true, keepAliveCount: 5, keepAliveOnlyMs: 72000 },
                failure: {
                    acceptance: 'rejected',
                    error: {
                        code: 'E_QUOTA',
                        message: 'quota exceeded',
                        details: { nativeCode: 'GoUsageLimitError', retryAfterMs: 1800000 },
                    },
                },
            },
        },
    }).join('\n');
    assert.match(cliRunGetStalled, /72 秒[\s\S]*5 次保活心跳/);
    assert.match(cliRunGetStalled, /OpenCode Go|配额/);

    // CLI COMMAND_SPECS option registration invariant: every declared option MUST exist in OPTION_TYPES, and export flags parse cleanly
    const { OPTION_TYPES, parseArguments } = await import('../../../src/agent-cli/arguments.ts');
    const { COMMAND_SPECS, parseCommand } = await import('../../../src/agent-cli/commands.ts');
    for (const spec of COMMAND_SPECS) {
        for (const [optName, optType] of Object.entries(spec.argsSchema.options)) {
            assert.ok(optName in OPTION_TYPES && typeof optType === 'string',
                `CLI command "${spec.name}" option "--${optName}" missing from OPTION_TYPES`);
        }
    }
    const parsedArgs = parseArguments([
        'export', 'conv-cli-1', '--last-rounds', '5', '--direction', 'backward', '--format', 'jsonl',
        '--thought-mode', 'fold', '--tool-output-mode', 'omit', '--tool-preview-chars', '800', '--thought-preview-chars', '1200',
    ]);
    const parsedExport = parseCommand(parsedArgs);
    assert.equal(parsedExport.spec.name, 'export');
    assert.equal(parsedArgs.options['last-rounds'], 5);
    assert.equal(parsedArgs.options.direction, 'backward');
    assert.equal(parsedArgs.options.format, 'jsonl');
    assert.equal(parsedArgs.options['thought-mode'], 'fold');
    assert.equal(parsedArgs.options['tool-output-mode'], 'omit');
    assert.equal(parsedArgs.options['tool-preview-chars'], 800);
    assert.equal(parsedArgs.options['thought-preview-chars'], 1200);

    // history-view hot-projected rawRef & pure toolCalls safety
    const hotText = modelHistoryText({
        response: {
            complete: true,
            displayThought: '热投影顶层思考',
            blocks: [],
            toolCalls: [{ callId: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }],
            raw: { httpStatus: 200, rawRef: { artifactId: 'raw-1', objectHash: 'x'.repeat(64) } },
        },
    });
    assert.match(hotText ?? '', /热投影顶层思考/);

    const pureToolOnly = modelHistoryText({
        response: {
            complete: true,
            blocks: [],
            toolCalls: [{ callId: 'c2', name: 'sandbox_exec', arguments: {} }],
            raw: { httpStatus: 200, rawRef: { artifactId: 'raw-2', objectHash: 'y'.repeat(64) } },
        },
    });
    assert.match(pureToolOnly ?? '', /调用工具：sandbox_exec/);

    // resultReferenceLines traverses cold rawRef
    const refLines = resultReferenceLines({ response: { raw: { rawRef: { artifactId: 'raw-cold-99' } } } });
    assert.ok(refLines.some(line => line.includes('raw-cold-99')));

    // saveConversationExport supports JSONL
    const dir = await mkdtemp(join(tmpdir(), 'sandbox-export-jsonl-'));
    try {
        const jsonlPage = {
            format: 'jsonl',
            markdown: '',
            jsonl: '{"seq":1,"text":"hello"}\n{"seq":2,"text":"world"}',
            source: 'original_history',
            conversationId: 'conv-j1',
            historyEpoch: 1,
            appendSeq: 2,
            viewRevision: 0,
            snapshotCursor: 'cur-2',
            observedAt: '2026-12-14T23:00:00.000Z',
            items: [],
            nextCursor: null,
            hasMore: false,
            partial: false,
            truncatedContentIds: [],
        };
        assert.equal(conversationExportJsonl(jsonlPage), '{"seq":1,"text":"hello"}\n{"seq":2,"text":"world"}\n');
        const dest = join(dir, 'history.jsonl');
        const saved = await saveConversationExport(dest, jsonlPage);
        assert.equal(await readFile(dest, 'utf8'), '{"seq":1,"text":"hello"}\n{"seq":2,"text":"world"}\n');
        assert.equal(saved.partial, false);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

// =============================================================================
// 10. Every METHOD_USAGE_EXAMPLES entry passes strict METHOD_SPECS.safeParse
// =============================================================================
test('10. All describeMethodSpec usage examples pass strict METHOD_SPECS schema validation', async () => {
    const samplePlaceholders = (value) => {
        if (typeof value === 'string') {
            if (value === '<cid>') return '11111111-1111-4111-8111-111111111111';
            return value;
        }
        if (Array.isArray(value)) return value.map(samplePlaceholders);
        if (value && typeof value === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(value)) out[k] = samplePlaceholders(v);
            return out;
        }
        return value;
    };
    let checked = 0;
    for (const method of Object.keys(METHOD_SPECS)) {
        const desc = describeMethodSpec(method);
        const example = desc?.usage?.example;
        if (!example) continue;
        checked++;
        const parsed = METHOD_SPECS[method].schema.safeParse(samplePlaceholders(example));
        assert.equal(
            parsed.success,
            true,
            `Method example for "${method}" failed METHOD_SPECS.safeParse: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`,
        );
    }
    assert.ok(checked >= 10, `Expected at least 10 method examples checked, got ${checked}`);

    // Verify CLI ergonomic positional conversationId on context/compact/export alongside subcommands
    const { parseArguments } = await import('../../../src/agent-cli/arguments.ts');
    const { parseCommand } = await import('../../../src/agent-cli/commands.ts');
    const pCtx = parseCommand(parseArguments(['context', '11111111-1111-4111-8111-111111111111']));
    assert.equal(pCtx.spec.name, 'context');
    assert.deepEqual(pCtx.positionals, ['11111111-1111-4111-8111-111111111111']);
    const pComp = parseCommand(parseArguments(['compact', '11111111-1111-4111-8111-111111111111', '--preview']));
    assert.equal(pComp.spec.name, 'compact');
    assert.deepEqual(pComp.positionals, ['11111111-1111-4111-8111-111111111111']);
    const pCompStatus = parseCommand(parseArguments(['compact', 'status', 'cand-1']));
    assert.equal(pCompStatus.spec.name, 'compact status');
    assert.deepEqual(pCompStatus.positionals, ['cand-1']);

    // Verify history_read / history_search maxBytes ergonomic bounds & guidance
    const { localArgumentSchemas, MODEL_FUNCTION_SCHEMAS } = await import('../../../src/agent-server/tools/schemas.ts');
    const hrSchema = MODEL_FUNCTION_SCHEMAS.find(s => s.name === 'history_read');
    assert.ok(hrSchema && hrSchema.description.includes('4096..262144') && hrSchema.description.includes('65536') && hrSchema.description.includes('originalRead/nextRead'));
    const smallRes = localArgumentSchemas.history_read.safeParse({ artifactId: 'a1', maxBytes: 1200 });
    assert.equal(smallRes.success, false);
    assert.match(smallRes.error.issues[0].message, /4096\.\.262144.*65536/);
    const defRes = localArgumentSchemas.history_read.safeParse({ artifactId: 'a1' });
    assert.equal(defRes.success, true);
    assert.equal(defRes.data.maxBytes, 65536);
});
