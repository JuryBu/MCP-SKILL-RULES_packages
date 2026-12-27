import test from 'node:test';
import assert from 'node:assert/strict';
import { presentAgentResult } from '../../src/tools/agent.ts';
import { runObservation } from '../../src/agent-server/rpc-observation.ts';

const COMPACT_MCP_LIMIT = 8800;

function makeRun(overrides = {}) {
    return {
        conversationId: 'conv-trunc-220',
        runId: 'run-trunc-220',
        runEpoch: 1,
        revision: 4,
        state: 'succeeded',
        phase: null,
        resultStatus: 'success',
        stopReason: 'COMPLETED',
        effectState: 'confirmed',
        cleanupState: 'released',
        updatedAt: '2026-12-27T06:10:00.000Z',
        resultContentId: 'art-result-2095',
        failure: null,
        metrics: {
            schemaVersion: 1,
            modelCalls: 3,
            toolCalls: 1,
            ttftFirstEventMs: 260,
            ttftFirstVisibleContentMs: 640,
            avgTtftFirstEventMs: 290,
            avgTtftFirstVisibleContentMs: 700,
            preparingMs: 120,
            streamingMs: 4200,
            retryBackoffMs: 0,
            toolMs: 310,
            compactionWallMs: 0,
            compactionOverlapWallMs: 0,
            compactionExclusiveWallMs: 0,
            wallMs: 4700,
            effectiveOutputTokens: 980,
            outputTps: 145.5,
            inputTokens: 12000,
            outputTokens: 980,
            thoughtTokens: 0,
            cacheReadTokens: 8000,
            cacheWriteTokens: 0,
            cacheReadRate: 0.667,
            compactionCount: 0,
            stepSamples: Array.from({ length: 12 }, (_, idx) => ({
                stepId: `step-${idx}`,
                attemptId: `att-${idx}`,
                modelId: 'deepseek-flash',
                preparingMs: 10,
                ttftFirstEventMs: 220,
                ttftFirstVisibleContentMs: 480,
                streamingMs: 400,
                retryBackoffMs: 0,
                outputTokens: 80,
                thoughtTokens: 0,
                tps: 140,
            })),
        },
        ...overrides,
    };
}

function makeTailEvents(count = 6) {
    return Array.from({ length: count }, (_, idx) => ({
        schemaVersion: 1,
        eventId: `ev-${idx + 1}`,
        eventSeq: String(idx + 1),
        conversationId: 'conv-trunc-220',
        runId: 'run-trunc-220',
        runEpoch: 1,
        occurredAt: new Date(Date.parse('2026-12-27T06:10:00.000Z') + idx * 100).toISOString(),
        type: 'run.progress',
        payload: {
            stepId: 'step-final',
            attemptId: 'att-final',
            phase: 'streaming',
            partial: {
                seq: idx + 1,
                textDelta: `进度片段${idx + 1}：合成验证内容。`.repeat(6),
                thoughtDelta: '',
                receivedAt: '2026-12-27T06:10:01.000Z',
            },
        },
    }));
}

/**
 * 精确构造 2095 UTF-16 码元的中文+emoji 合成正文，可选让 emoji 恰好跨过指定裁剪边界（如 1600）。
 */
function makeSynthetic2095({ emojiAcrossBoundary = 1600 } = {}) {
    const emoji = '😺'; // UTF-16 length = 2
    const prefixLen = emojiAcrossBoundary - 1;
    const base = '合成中文段落用于验证外层截断语义与长度核对。';
    let head = '';
    while (head.length < prefixLen) head += base;
    head = head.slice(0, prefixLen);
    const tailLen = 2095 - head.length - emoji.length;
    assert.ok(tailLen > 0);
    let tail = '';
    while (tail.length < tailLen) tail += '尾段中文核验字符。';
    tail = tail.slice(0, tailLen);
    const text = head + emoji + tail;
    assert.equal(text.length, 2095);
    return text;
}

function extractRenderedVisibleSnippet(markdownText) {
    const marker = '#### 可见正文\n';
    const start = markdownText.indexOf(marker);
    assert.ok(start >= 0, 'expected 可见正文 section in content[0].text');
    const after = markdownText.slice(start + marker.length);
    const noteMatch = after.match(/\n\.\.\.（(?:可见正文已裁剪至|服务端预览已裁剪至)/);
    if (noteMatch && noteMatch.index !== undefined) {
        return after.slice(0, noteMatch.index);
    }
    const nextSection = after.indexOf('\n\n');
    return nextSection >= 0 ? after.slice(0, nextSection) : after;
}

test('1. tail 视图：合成 2095 中文+emoji 被外层裁至 <=1600 时，绝不伪报 resultPreviewTruncated:false 且精确标注实际呈现长度', () => {
    const text2095 = makeSynthetic2095({ emojiAcrossBoundary: 1600 });
    const run = makeRun();
    const obs = runObservation({
        run,
        events: makeTailEvents(6),
        snapshotCursor: 'snap-2095',
        nextCursor: 'snap-2095',
        hasMore: false,
        observedAt: '2026-12-27T06:10:02.000Z',
        resultText: text2095,
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 2095,
    });

    const envelope = presentAgentResult({ ok: true, data: obs, eventCursor: 'snap-2095' }, { action: 'runs.observe', params: { view: 'tail' } });
    const totalBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    const data = envelope.structuredContent.data;
    const rendered = extractRenderedVisibleSnippet(envelope.content[0].text);

    assert.equal(envelope.isError, false);
    assert.ok(totalBytes <= COMPACT_MCP_LIMIT, `MCP payload ${totalBytes} B must be <= ${COMPACT_MCP_LIMIT} B`);
    assert.doesNotMatch(envelope.content[0].text, /[\uD800-\uDFFF]/u, 'must not leave lone UTF-16 surrogates');
    assert.equal(data.visibleText, undefined, 'oversized visibleText stays out of structuredContent');
    assert.equal(data.visibleTextInContent, true);
    assert.equal(data.resultPreviewTruncated, true, 'must not claim resultPreviewTruncated:false when outer MCP truncated visibleText');
    assert.equal(data.mcpPreviewTruncated, true);
    assert.equal(data.partial, true, 'partial must reflect outer truncation');
    assert.equal(data.visibleTextChars, 2095);
    assert.equal(data.resultTotalChars, 2095);
    assert.equal(data.visibleTextRenderedChars, rendered.length);
    assert.ok(rendered.length < 2095, `expected outer truncation below 2095, got ${rendered.length}`);
    assert.equal(rendered, text2095.slice(0, rendered.length));
    assert.deepEqual(data.resultRef, {
        method: 'conversations.readArtifact',
        conversationId: 'conv-trunc-220',
        artifactId: 'art-result-2095',
    });
    assert.match(envelope.content[0].text, new RegExp(`可见正文已裁剪至 ${rendered.length}/2095 字符.*art-result-2095`));
});

test('2. summary 视图：合成 2095 中文+emoji 跨边界裁剪时，精准对齐退位后实呈长度与截断标志', () => {
    const text2095 = makeSynthetic2095({ emojiAcrossBoundary: 1600 });
    const run = makeRun();
    // summary 视图补入 2 条中等产物摘要使 2095 完整版超出 8800 B，精确落入 1600 裁剪档
    const artifacts = Array.from({ length: 2 }, (_, i) => ({
        artifactId: `art-attach-${i + 1}`,
        type: 'file',
        mime: 'text/plain',
        absolutePath: `C:/synthetic/path/for/summary/test/artifact-record-number-${i + 1}-${'x'.repeat(70)}.txt`,
    }));
    const obs = runObservation({
        run,
        events: [],
        snapshotCursor: 'snap-sum-2095',
        nextCursor: 'snap-sum-2095',
        hasMore: false,
        observedAt: '2026-12-27T06:10:03.000Z',
        resultText: text2095,
        resultPartial: false,
        view: 'summary',
        resultPreviewTruncated: false,
        resultTotalChars: 2095,
        resultArtifacts: artifacts,
    });

    const envelope = presentAgentResult({ ok: true, data: obs, eventCursor: 'snap-sum-2095' }, { action: 'runs.observe', params: { view: 'summary' } });
    const totalBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    const data = envelope.structuredContent.data;
    const rendered = extractRenderedVisibleSnippet(envelope.content[0].text);

    assert.ok(totalBytes <= COMPACT_MCP_LIMIT, `summary payload ${totalBytes} B must be <= ${COMPACT_MCP_LIMIT} B`);
    assert.doesNotMatch(envelope.content[0].text, /[\uD800-\uDFFF]/u);
    assert.equal(rendered.length, 1599, 'summary 1600 plan with emoji across 1599..1600 must back off to 1599');
    assert.equal(data.visibleTextRenderedChars, 1599);
    assert.equal(data.visibleTextChars, 2095);
    assert.equal(data.resultTotalChars, 2095);
    assert.equal(data.resultPreviewTruncated, true);
    assert.equal(data.mcpPreviewTruncated, true);
    assert.equal(data.partial, true);
    assert.equal(data.resultRef?.artifactId, 'art-result-2095');
});

test('3. fallback（600 档）与 minimalObserveEnvelope：极端大元数据时仍保持 <=8800 B、原长度、原件引用与明确截断标志', () => {
    const text2095 = makeSynthetic2095({ emojiAcrossBoundary: 600 });

    // 3a. 精确压入 fallback (maxVisible: 600, structEvents: 0)
    // 8 条产物各 ~230B，在 content+structured 共占 ~4500B；900 中文 (~2700B) + 1 事件 + 骨架超 8800B，600 中文 (~1800B) + 0 事件 <= 8800B
    const runFallback = makeRun();
    const mediumArtifacts = Array.from({ length: 8 }, (_, i) => ({
        artifactId: `art-fb-${i + 1}`,
        type: 'file',
        mime: 'application/json',
        absolutePath: `C:/fallback/dir/sub-${i + 1}/${'pathseg_'.repeat(17)}file.json`,
    }));
    const obsFallback = runObservation({
        run: runFallback,
        events: makeTailEvents(4),
        snapshotCursor: 'snap-fb',
        nextCursor: 'snap-fb',
        hasMore: false,
        observedAt: '2026-12-27T06:10:04.000Z',
        resultText: text2095,
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 2095,
        resultArtifacts: mediumArtifacts,
    });
    const envFallback = presentAgentResult({ ok: true, data: obsFallback, eventCursor: 'snap-fb' }, { action: 'runs.observe', params: { view: 'tail' } });
    const fbBytes = Buffer.byteLength(JSON.stringify(envFallback), 'utf8');
    const fbData = envFallback.structuredContent.data;
    assert.ok(fbBytes <= COMPACT_MCP_LIMIT, `fallback payload ${fbBytes} B must be <= ${COMPACT_MCP_LIMIT} B`);
    assert.doesNotMatch(envFallback.content[0].text, /[\uD800-\uDFFF]/u);
    assert.equal(fbData.visibleTextOmitted, undefined, '3a must hit 600-char fallback, not minimalObserveEnvelope');
    const fbRendered = extractRenderedVisibleSnippet(envFallback.content[0].text);
    assert.equal(fbRendered.length, 599, 'fallback 600 plan with emoji crossing 599..600 must back off to 599');
    assert.equal(fbData.visibleTextRenderedChars, 599);
    assert.equal(fbData.resultTotalChars, 2095);
    assert.equal(fbData.visibleTextChars, 2095);
    assert.equal(fbData.resultPreviewTruncated, true);
    assert.equal(fbData.mcpPreviewTruncated, true);
    assert.equal(fbData.partial, true);
    assert.deepEqual(fbData.events, []);
    assert.equal(fbData.resultRef?.artifactId, 'art-result-2095');

    // 3b. 超大单条 artifact 路径迫使退到 minimalObserveEnvelope
    const hugeArtifacts = [{
        artifactId: 'art-huge-1',
        type: 'image',
        mime: 'image/png',
        absolutePath: '超长路径😀'.repeat(1800),
    }];
    const obsMin = runObservation({
        run: makeRun(),
        events: makeTailEvents(3),
        snapshotCursor: 'snap-min',
        nextCursor: 'snap-min',
        hasMore: false,
        observedAt: '2026-12-27T06:10:05.000Z',
        resultText: text2095,
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 2095,
        resultArtifacts: hugeArtifacts,
    });
    const envMin = presentAgentResult({ ok: true, data: obsMin, eventCursor: 'snap-min' }, { action: 'runs.observe', params: { view: 'tail' } });
    const minBytes = Buffer.byteLength(JSON.stringify(envMin), 'utf8');
    const minData = envMin.structuredContent.data;
    assert.ok(minBytes <= COMPACT_MCP_LIMIT, `minimal payload ${minBytes} B must be <= ${COMPACT_MCP_LIMIT} B`);
    assert.equal(minData.mcpPreviewTruncated, true);
    assert.equal(minData.resultPreviewTruncated, true);
    assert.equal(minData.partial, true);
    assert.equal(minData.visibleTextOmitted, true);
    assert.equal(minData.visibleTextChars, 2095);
    assert.equal(minData.visibleTextRenderedChars, 0);
    assert.equal(minData.resultTotalChars, 2095);
    assert.equal(minData.resultRef?.artifactId, 'art-result-2095');
});

test('4. 原服务已截短 + 外层未再截短：resultPreviewTruncated 绝不被覆盖成 false，保留原总长与原件引用', () => {
    const serverClipped = '原服务已裁切正文😺'.repeat(30); // (8 + 2) * 30 = 300 UTF-16 code units
    assert.equal(serverClipped.length, 300);
    const obs = runObservation({
        run: makeRun(),
        events: [],
        snapshotCursor: 'snap-srv-cut',
        nextCursor: 'snap-srv-cut',
        hasMore: false,
        observedAt: '2026-12-27T06:10:06.000Z',
        resultText: serverClipped,
        resultPartial: true,
        view: 'summary',
        resultPreviewTruncated: true,
        resultTotalChars: 4200,
    });

    const envelope = presentAgentResult({ ok: true, data: obs, eventCursor: 'snap-srv-cut' }, { action: 'runs.observe', params: { view: 'summary' } });
    const data = envelope.structuredContent.data;
    const totalBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');

    assert.ok(totalBytes <= COMPACT_MCP_LIMIT);
    assert.equal(data.resultPreviewTruncated, true, 'server-side resultPreviewTruncated:true must NEVER be overwritten to false');
    assert.equal(data.mcpPreviewTruncated, false);
    assert.equal(data.partial, true);
    assert.equal(data.resultTotalChars, 4200);
    assert.equal(data.visibleTextRenderedChars, 300);
    assert.equal(data.visibleText, serverClipped);
    assert.equal(data.resultRef?.artifactId, 'art-result-2095');
    assert.match(envelope.content[0].text, /服务端预览已裁剪至 300\/4200 字符.*art-result-2095/);
});

test('5. 原服务已截短 + 外层二次截短：同时保留原件总长 4200、服务端预览长 2095 与实际呈现长度', () => {
    const serverClipped2095 = makeSynthetic2095({ emojiAcrossBoundary: 1600 });
    const obs = runObservation({
        run: makeRun(),
        events: makeTailEvents(6),
        snapshotCursor: 'snap-double-cut',
        nextCursor: 'snap-double-cut',
        hasMore: false,
        observedAt: '2026-12-27T06:10:07.000Z',
        resultText: serverClipped2095,
        resultPartial: true,
        view: 'tail',
        resultPreviewTruncated: true,
        resultTotalChars: 4200,
    });

    const envelope = presentAgentResult({ ok: true, data: obs, eventCursor: 'snap-double-cut' }, { action: 'runs.observe', params: { view: 'tail' } });
    const data = envelope.structuredContent.data;
    const rendered = extractRenderedVisibleSnippet(envelope.content[0].text);

    assert.ok(Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.doesNotMatch(envelope.content[0].text, /[\uD800-\uDFFF]/u);
    assert.ok(rendered.length < 2095);
    assert.equal(data.resultTotalChars, 4200);
    assert.equal(data.visibleTextChars, 2095);
    assert.equal(data.visibleTextRenderedChars, rendered.length);
    assert.equal(data.resultPreviewTruncated, true);
    assert.equal(data.mcpPreviewTruncated, true);
    assert.equal(data.partial, true);
    assert.equal(data.resultRef?.artifactId, 'art-result-2095');
    assert.match(envelope.content[0].text, new RegExp(`可见正文已裁剪至 ${rendered.length}/2095 字符，原件共 4200 字符.*art-result-2095`));
});

test('6. 原服务已截短且正文为空（resultText omitted）：无论常规或 minimal 均保留 resultPreviewTruncated:true 与 resultTotalChars', () => {
    const obsEmpty = runObservation({
        run: makeRun(),
        events: [],
        snapshotCursor: 'snap-empty-cut',
        nextCursor: 'snap-empty-cut',
        hasMore: false,
        observedAt: '2026-12-27T06:10:08.000Z',
        resultPartial: true,
        view: 'summary',
        resultPreviewTruncated: true,
        resultTotalChars: 1200000,
    });

    const envRegular = presentAgentResult({ ok: true, data: obsEmpty, eventCursor: 'snap-empty-cut' }, { action: 'runs.observe', params: { view: 'summary' } });
    assert.equal(envRegular.structuredContent.data.resultPreviewTruncated, true);
    assert.equal(envRegular.structuredContent.data.mcpPreviewTruncated, false);
    assert.equal(envRegular.structuredContent.data.resultTotalChars, 1200000);
    assert.equal(envRegular.structuredContent.data.partial, true);
    assert.match(envRegular.content[0].text, /art-result-2095/);

    const obsEmptyHuge = runObservation({
        run: makeRun(),
        events: [],
        snapshotCursor: 'snap-empty-min',
        nextCursor: 'snap-empty-min',
        hasMore: false,
        observedAt: '2026-12-27T06:10:08.000Z',
        resultPartial: true,
        view: 'summary',
        resultPreviewTruncated: true,
        resultTotalChars: 1200000,
        resultArtifacts: [{ artifactId: 'art-huge', mime: 'text/plain', absolutePath: '超长'.repeat(3000) }],
    });
    const envMin = presentAgentResult({ ok: true, data: obsEmptyHuge, eventCursor: 'snap-empty-min' }, { action: 'runs.observe', params: { view: 'summary' } });
    assert.ok(Buffer.byteLength(JSON.stringify(envMin), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.equal(envMin.structuredContent.data.resultPreviewTruncated, true);
    assert.equal(envMin.structuredContent.data.mcpPreviewTruncated, true);
    assert.equal(envMin.structuredContent.data.resultTotalChars, 1200000);
});

test('7. 中等正文仅移入 content 未截断（omitVisibleText:true 但 100% 完整渲染）：不误报截断', () => {
    // 1050 个中文字符：双份 ~6300B + 元数据 > 8800B（跳过 Plan 0），单份在 content ~3150B + 元数据 <= 8800B（命中 Plan 1，不截断）
    const midText = '中等中文正文测试不截断。'.repeat(87) + '尾字测试。';
    assert.equal(midText.length, 1049);
    const obs = runObservation({
        run: makeRun(),
        events: makeTailEvents(2),
        snapshotCursor: 'snap-mid',
        nextCursor: 'snap-mid',
        hasMore: false,
        observedAt: '2026-12-27T06:10:09.000Z',
        resultText: midText,
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 1049,
    });

    const envelope = presentAgentResult({ ok: true, data: obs, eventCursor: 'snap-mid' }, { action: 'runs.observe', params: { view: 'tail' } });
    const data = envelope.structuredContent.data;
    assert.ok(Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.equal(data.visibleText, undefined);
    assert.equal(data.visibleTextInContent, true);
    assert.equal(data.visibleTextChars, 1049);
    assert.equal(data.visibleTextRenderedChars, 1049);
    assert.equal(data.resultTotalChars, 1049);
    assert.equal(data.resultPreviewTruncated, false);
    assert.equal(data.mcpPreviewTruncated, false);
    assert.equal(data.partial, false);
    assert.ok(envelope.content[0].text.includes(midText));
});

test('8. 短正文与 full 视图旧契约兼容：短正文不截断，full 视图完全透传不改结构', () => {
    const shortObs = runObservation({
        run: makeRun({ metrics: undefined }),
        events: [],
        snapshotCursor: 'snap-short',
        nextCursor: 'snap-short',
        hasMore: false,
        observedAt: '2026-12-27T06:10:10.000Z',
        resultText: '简短完整回答。',
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 7,
    });
    const envShort = presentAgentResult({ ok: true, data: shortObs, eventCursor: 'snap-short' }, { action: 'runs.observe', params: { view: 'tail' } });
    assert.equal(envShort.structuredContent.data.visibleText, '简短完整回答。');
    assert.equal(envShort.structuredContent.data.visibleTextRenderedChars, 7);
    assert.equal(envShort.structuredContent.data.resultPreviewTruncated, false);
    assert.equal(envShort.structuredContent.data.mcpPreviewTruncated, false);
    assert.equal(envShort.structuredContent.data.partial, false);

    const fullRpc = { ok: true, data: { ...shortObs, view: 'full' }, eventCursor: 'snap-short' };
    assert.deepEqual(presentAgentResult(fullRpc, { action: 'runs.observe', params: { view: 'full' } }).structuredContent, fullRpc);
});

test('9. 边界补充：原服务已截短且仅移入 content（未二次裁剪）绝不覆盖成 false；超 3200 纯 ASCII 放得下双份时 content/structured 保持一致不分裂', () => {
    const midServerCut = '服务端截短中文段。'.repeat(116) + '尾段测试。';
    assert.equal(midServerCut.length, 1049);
    const obsMidCut = runObservation({
        run: makeRun(),
        events: makeTailEvents(2),
        snapshotCursor: 'snap-mid-cut',
        nextCursor: 'snap-mid-cut',
        hasMore: false,
        observedAt: '2026-12-27T06:10:11.000Z',
        resultText: midServerCut,
        resultPartial: true,
        view: 'tail',
        resultPreviewTruncated: true,
        resultTotalChars: 4200,
    });
    const envMidCut = presentAgentResult({ ok: true, data: obsMidCut, eventCursor: 'snap-mid-cut' }, { action: 'runs.observe', params: { view: 'tail' } });
    const midData = envMidCut.structuredContent.data;
    assert.ok(Buffer.byteLength(JSON.stringify(envMidCut), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.equal(midData.visibleText, undefined);
    assert.equal(midData.visibleTextInContent, true);
    assert.equal(midData.visibleTextChars, 1049);
    assert.equal(midData.visibleTextRenderedChars, 1049);
    assert.equal(midData.resultTotalChars, 4200);
    assert.equal(midData.resultPreviewTruncated, true);
    assert.equal(midData.mcpPreviewTruncated, false);
    assert.equal(midData.partial, true);
    assert.match(envMidCut.content[0].text, /服务端预览已裁剪至 1049\/4200 字符.*art-result-2095/);

    const ascii3500 = 'a'.repeat(3500);
    const obsAscii = runObservation({
        run: makeRun({ metrics: undefined }),
        events: [],
        snapshotCursor: 'snap-ascii',
        nextCursor: 'snap-ascii',
        hasMore: false,
        observedAt: '2026-12-27T06:10:12.000Z',
        resultText: ascii3500,
        resultPartial: false,
        view: 'summary',
        resultPreviewTruncated: false,
        resultTotalChars: 3500,
    });
    const envAscii = presentAgentResult({ ok: true, data: obsAscii, eventCursor: 'snap-ascii' }, { action: 'runs.observe', params: { view: 'summary' } });
    const asciiData = envAscii.structuredContent.data;
    assert.ok(Buffer.byteLength(JSON.stringify(envAscii), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.equal(asciiData.visibleText, ascii3500);
    assert.equal(asciiData.visibleTextRenderedChars, 3500);
    assert.equal(asciiData.resultPreviewTruncated, false);
    assert.equal(asciiData.mcpPreviewTruncated, false);
    assert.equal(asciiData.partial, false);
});

test('10. 预审 A P1-1：tail 视图短正文未截断但 events 被外层削减/清空或 compactTailEvents 丢旧事件时，必须诚实标 partial:true、mcpPreviewTruncated:true 与 eventsOmitted', () => {
    const makeDistinctEvents = (count) => Array.from({ length: count }, (_, idx) => ({
        schemaVersion: 1,
        eventId: `ev-step-${idx + 1}`,
        eventSeq: String(idx + 1),
        conversationId: 'conv-trunc-220',
        runId: 'run-trunc-220',
        runEpoch: 1,
        occurredAt: new Date(Date.parse('2026-12-27T06:10:00.000Z') + idx * 100).toISOString(),
        type: 'step.completed',
        payload: {
            stepId: `step-distinct-${idx + 1}`,
            phase: `phase-${idx + 1}`,
            detail: `事件负载-${idx + 1}-${'d'.repeat(60)}`,
        },
    }));

    // 10a. 6 条不同事件 + 8 条中等产物压入 fallback（structEvents: 0 清空 events），短正文完整未裁
    const mediumArtifacts = Array.from({ length: 8 }, (_, i) => ({
        artifactId: `art-evcut-${i + 1}`,
        type: 'file',
        mime: 'application/json',
        absolutePath: `C:/evcut/dir/sub-${i + 1}/${'segment_'.repeat(24)}item.json`,
    }));
    const obsDrop = runObservation({
        run: makeRun(),
        events: makeDistinctEvents(6),
        snapshotCursor: 'snap-evdrop',
        nextCursor: 'snap-evdrop',
        hasMore: false,
        observedAt: '2026-12-27T06:10:13.000Z',
        resultText: '短正文完整保留，但事件列表因总包预算被外层削减或清空。',
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 27,
        resultArtifacts: mediumArtifacts,
    });
    const envDrop = presentAgentResult({ ok: true, data: obsDrop, eventCursor: 'snap-evdrop' }, { action: 'runs.observe', params: { view: 'tail' } });
    const dropData = envDrop.structuredContent.data;
    assert.ok(Buffer.byteLength(JSON.stringify(envDrop), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.ok(dropData.events.length < 6, `expected events to be truncated below 6, got ${dropData.events.length}`);
    assert.equal(dropData.eventsOmitted, 6 - dropData.events.length);
    assert.equal(dropData.resultPreviewTruncated, false, 'short visibleText itself was not truncated');
    assert.equal(dropData.mcpPreviewTruncated, true, 'must mark mcpPreviewTruncated:true when outer MCP drops events');
    assert.equal(dropData.partial, true, 'must mark partial:true when outer MCP drops events');
    assert.match(envDrop.content[0].text, /partial=true/, 'markdown header must also reflect partial=true');

    // 10b. 14 条不同事件（超 compactTailEvents maxEvents:10 窗口被裁旧事件），即便正文短且命中首档也须诚实标注
    const obsWindow = runObservation({
        run: makeRun({ metrics: undefined }),
        events: makeDistinctEvents(14),
        snapshotCursor: 'snap-evwin',
        nextCursor: 'snap-evwin',
        hasMore: false,
        observedAt: '2026-12-27T06:10:14.000Z',
        resultText: '简短回答。',
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 5,
    });
    const envWindow = presentAgentResult({ ok: true, data: obsWindow, eventCursor: 'snap-evwin' }, { action: 'runs.observe', params: { view: 'tail' } });
    const winData = envWindow.structuredContent.data;
    assert.ok(Buffer.byteLength(JSON.stringify(envWindow), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.ok(winData.events.length < 14, `expected compactTailEvents windowing below 14, got ${winData.events.length}`);
    assert.equal(winData.eventsOmitted, 14 - winData.events.length);
    assert.equal(winData.resultPreviewTruncated, false);
    assert.equal(winData.mcpPreviewTruncated, true);
    assert.equal(winData.partial, true);
    assert.match(envWindow.content[0].text, /partial=true/);
});

test('11. 预审 A P2-2：minimalObserveEnvelope 在无正文、无事件但大元数据超限时，partial 必须为 true 与 mcpPreviewTruncated 一致', () => {
    const hugeArtifacts = [{
        artifactId: 'art-meta-huge-1',
        type: 'image',
        mime: 'image/png',
        absolutePath: '超长产物路径😀'.repeat(1600),
    }];
    const obsNoBodyNoEvents = runObservation({
        run: makeRun(),
        events: [],
        snapshotCursor: 'snap-min-empty',
        nextCursor: 'snap-min-empty',
        hasMore: false,
        observedAt: '2026-12-27T06:10:15.000Z',
        resultPartial: false,
        view: 'summary',
        resultPreviewTruncated: false,
        resultArtifacts: hugeArtifacts,
    });
    const envMin = presentAgentResult({ ok: true, data: obsNoBodyNoEvents, eventCursor: 'snap-min-empty' }, { action: 'runs.observe', params: { view: 'summary' } });
    const minData = envMin.structuredContent.data;
    assert.ok(Buffer.byteLength(JSON.stringify(envMin), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.equal(minData.mcpPreviewTruncated, true);
    assert.equal(minData.partial, true, 'minimalObserveEnvelope stripped metrics/artifact paths; partial must be true');
});

test('12. 严审 A P1-2：服务端已合并 coalescedCount>1 事件被外层削减或 compactTailEvents 压缩正文时，严禁误算 eventsOmitted=0 / partial=false', () => {
    const distinct7 = Array.from({ length: 7 }, (_, idx) => ({
        schemaVersion: 1,
        eventId: `ev-pre-coal-${idx + 1}`,
        eventSeq: String(idx + 1),
        conversationId: 'conv-trunc-220',
        runId: 'run-trunc-220',
        runEpoch: 1,
        occurredAt: new Date(Date.parse('2026-12-27T06:20:00.000Z') + idx * 100).toISOString(),
        type: 'step.completed',
        payload: {
            stepId: `step-coal-${idx + 1}`,
            phase: `phase-${idx + 1}`,
            detail: `关键步骤-${idx + 1}-${'x'.repeat(110)}`,
        },
    }));
    const coalescedTail = {
        schemaVersion: 1,
        eventId: 'ev-progress-coal-20',
        eventSeq: '27',
        conversationId: 'conv-trunc-220',
        runId: 'run-trunc-220',
        runEpoch: 1,
        occurredAt: '2026-12-27T06:20:05.000Z',
        type: 'run.progress',
        payload: {
            phase: 'streaming',
            coalescedCount: 20,
            partial: {
                seq: 20,
                textDelta: '最近增量文本。',
            },
        },
    };
    const mediumArtifacts = Array.from({ length: 8 }, (_, i) => ({
        artifactId: `art-coal-${i + 1}`,
        type: 'file',
        mime: 'application/json',
        absolutePath: `C:/coal/dir/sub-${i + 1}/${'segment_'.repeat(24)}item.json`,
    }));
    // 12a. rawEvents 共 8 条（覆盖 27 个原始事件），外层为守 8800 B 裁掉前面多条关键事件、仅留末尾含 coalescedCount=20 的事件
    const obsCoalesced = runObservation({
        run: makeRun(),
        events: [...distinct7, coalescedTail],
        snapshotCursor: 'snap-coal-1',
        nextCursor: 'snap-coal-1',
        hasMore: false,
        observedAt: '2026-12-27T06:20:06.000Z',
        resultText: '短正文未截断。',
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 7,
        resultArtifacts: mediumArtifacts,
    });
    const envCoal = presentAgentResult({ ok: true, data: obsCoalesced, eventCursor: 'snap-coal-1' }, { action: 'runs.observe', params: { view: 'tail' } });
    const coalData = envCoal.structuredContent.data;
    assert.ok(Buffer.byteLength(JSON.stringify(envCoal), 'utf8') <= COMPACT_MCP_LIMIT);
    assert.ok(coalData.events.length < 8, `expected outer truncation to drop early events, got ${coalData.events.length}`);
    const keptCovered = coalData.events.reduce((s, e) => s + ((e.payload?.coalescedCount > 1) ? e.payload.coalescedCount : 1), 0);
    assert.equal(coalData.eventsOmitted, 27 - keptCovered, 'must subtract from rawCoveredCount (27), not rawEvents.length (8)');
    assert.ok(coalData.eventsOmitted > 0, 'must report omitted events > 0');
    assert.equal(coalData.mcpPreviewTruncated, true);
    assert.equal(coalData.partial, true);
    assert.match(envCoal.content[0].text, /partial=true/);

    // 12b. 单条大 run.progress 事件触发 compactTailEvents -> shrinkSingleEvent（新增 compactedForBudget / textTruncated）时，即使条数未减也须标 partial:true
    const bigProgressEvent = {
        schemaVersion: 1,
        eventId: 'ev-progress-big',
        eventSeq: '1',
        conversationId: 'conv-trunc-220',
        runId: 'run-trunc-220',
        runEpoch: 1,
        occurredAt: '2026-12-27T06:21:00.000Z',
        type: 'run.progress',
        payload: {
            phase: 'streaming',
            extraBlob: 'z'.repeat(2400),
            partial: {
                seq: 1,
                textDelta: '增量内容'.repeat(120),
            },
        },
    };
    const obsShrunk = runObservation({
        run: makeRun({ metrics: undefined }),
        events: [bigProgressEvent],
        snapshotCursor: 'snap-shrunk-1',
        nextCursor: 'snap-shrunk-1',
        hasMore: false,
        observedAt: '2026-12-27T06:21:01.000Z',
        resultText: '短答。',
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 3,
    });
    const envShrunk = presentAgentResult({ ok: true, data: obsShrunk, eventCursor: 'snap-shrunk-1' }, { action: 'runs.observe', params: { view: 'tail' } });
    const shrunkData = envShrunk.structuredContent.data;
    assert.equal(shrunkData.events.length, 1);
    assert.equal(shrunkData.events[0].payload?.compactedForBudget, true);
    assert.equal(shrunkData.mcpPreviewTruncated, true);
    assert.equal(shrunkData.partial, true);

    // 12c. 连续 2 条 run.progress 被 compactTailEvents 合并且 textDelta 超 240 字被截断（textTruncated:true），条数覆盖全但正文已裁，同样须标 partial:true
    const longDeltaEvents = [
        {
            schemaVersion: 1,
            eventId: 'ev-delta-1',
            eventSeq: '1',
            conversationId: 'conv-trunc-220',
            runId: 'run-trunc-220',
            runEpoch: 1,
            occurredAt: '2026-12-27T06:22:00.000Z',
            type: 'run.progress',
            payload: { phase: 'streaming', partial: { seq: 1, textDelta: '甲'.repeat(180) } },
        },
        {
            schemaVersion: 1,
            eventId: 'ev-delta-2',
            eventSeq: '2',
            conversationId: 'conv-trunc-220',
            runId: 'run-trunc-220',
            runEpoch: 1,
            occurredAt: '2026-12-27T06:22:01.000Z',
            type: 'run.progress',
            payload: { phase: 'streaming', partial: { seq: 2, textDelta: '乙'.repeat(180) } },
        },
    ];
    const obsDeltaClipped = runObservation({
        run: makeRun({ metrics: undefined }),
        events: longDeltaEvents,
        snapshotCursor: 'snap-delta-1',
        nextCursor: 'snap-delta-1',
        hasMore: false,
        observedAt: '2026-12-27T06:22:02.000Z',
        resultText: '短答。',
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 3,
    });
    const envDeltaClipped = presentAgentResult({ ok: true, data: obsDeltaClipped, eventCursor: 'snap-delta-1' }, { action: 'runs.observe', params: { view: 'tail' } });
    const deltaData = envDeltaClipped.structuredContent.data;
    assert.equal(deltaData.events.length, 1);
    assert.equal(deltaData.events[0].payload?.partial?.textTruncated, true);
    assert.equal(deltaData.mcpPreviewTruncated, true);
    assert.equal(deltaData.partial, true);

    // 12d. 二轮复审 P2-1 假阴性回归：服务端已带 textTruncated:true 且 400 字，MCP 外层 maxDeltaChars:240 再裁掉 160 字必须标 partial:true
    const serverPreClippedEvent = {
        schemaVersion: 1,
        eventId: 'ev-server-400',
        eventSeq: '10',
        conversationId: 'conv-trunc-220',
        runId: 'run-trunc-220',
        runEpoch: 1,
        occurredAt: '2026-12-27T06:23:00.000Z',
        type: 'run.progress',
        payload: {
            phase: 'streaming',
            coalescedCount: 5,
            partial: {
                seq: 10,
                textDelta: '文'.repeat(400),
                textTruncated: true,
            },
        },
    };
    const obsDoubleClip = runObservation({
        run: makeRun({ metrics: undefined }),
        events: [serverPreClippedEvent],
        snapshotCursor: 'snap-double-clip',
        nextCursor: 'snap-double-clip',
        hasMore: false,
        observedAt: '2026-12-27T06:23:01.000Z',
        resultText: '短答。',
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 3,
    });
    const envDoubleClip = presentAgentResult({ ok: true, data: obsDoubleClip, eventCursor: 'snap-double-clip' }, { action: 'runs.observe', params: { view: 'tail' } });
    const dblData = envDoubleClip.structuredContent.data;
    assert.equal(dblData.events.length, 1);
    assert.equal(dblData.events[0].payload?.partial?.textDelta?.length, 240);
    assert.equal(dblData.mcpPreviewTruncated, true, 'must detect 400->240 secondary delta clipping even when server already set textTruncated:true');
    assert.equal(dblData.partial, true);

    // 12e. 二轮复审 P2-1 假阳性回归：前条带 textTruncated:true (6字) 与后条 (3字) 合并成 9 字 <= 240，外层零丢字符绝不误报 mcpPreviewTruncated:true
    const mergedNoDropEvents = [
        {
            schemaVersion: 1,
            eventId: 'ev-nodrop-1',
            eventSeq: '11',
            conversationId: 'conv-trunc-220',
            runId: 'run-trunc-220',
            runEpoch: 1,
            occurredAt: '2026-12-27T06:24:00.000Z',
            type: 'run.progress',
            payload: { phase: 'streaming', partial: { seq: 11, textDelta: '前段六字内容', textTruncated: true } },
        },
        {
            schemaVersion: 1,
            eventId: 'ev-nodrop-2',
            eventSeq: '12',
            conversationId: 'conv-trunc-220',
            runId: 'run-trunc-220',
            runEpoch: 1,
            occurredAt: '2026-12-27T06:24:01.000Z',
            type: 'run.progress',
            payload: { phase: 'streaming', partial: { seq: 12, textDelta: '后三字' } },
        },
    ];
    const obsMergedNoDrop = runObservation({
        run: makeRun({ metrics: undefined }),
        events: mergedNoDropEvents,
        snapshotCursor: 'snap-nodrop',
        nextCursor: 'snap-nodrop',
        hasMore: false,
        observedAt: '2026-12-27T06:24:02.000Z',
        resultText: '短答。',
        resultPartial: false,
        view: 'tail',
        resultPreviewTruncated: false,
        resultTotalChars: 3,
    });
    const envNoDrop = presentAgentResult({ ok: true, data: obsMergedNoDrop, eventCursor: 'snap-nodrop' }, { action: 'runs.observe', params: { view: 'tail' } });
    const noDropData = envNoDrop.structuredContent.data;
    assert.equal(noDropData.events.length, 1);
    assert.equal(noDropData.events[0].payload?.partial?.textDelta, '前段六字内容后三字');
    assert.equal(noDropData.mcpPreviewTruncated, false, 'zero chars dropped by outer MCP; must not false-positive');
    assert.equal(noDropData.partial, false);
});
