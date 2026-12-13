import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { InteractiveCli } from '../../../src/agent-cli/ui.ts';
import { TerminalRenderer } from '../../../src/agent-cli/renderer.ts';
import { DraftBuffer } from '../../../src/agent-cli/input.ts';
import { PartialAnswerBuffer } from '../../../src/agent-cli/partial-answer.ts';
import { renderStyledMarkdownLines, THOUGHT_BLOCK_END, THOUGHT_BLOCK_START } from '../../../src/agent-cli/markdown-render.ts';
import { buildModelPickerCatalog } from '../../../src/agent-cli/model-picker.ts';
import { NativeConsoleGraphics } from '../../../src/agent-cli/graphics/native-console.ts';
import { modelHistoryText } from '../../../src/agent-cli/history-view.ts';
import { runFailureLines } from '../../../src/agent-cli/run-view.ts';

function makeUi(overrides = {}) {
    const calls = [];
    const client = Object.assign(new EventEmitter(), {
        dataDir: process.cwd(),
        async request(method, params = {}) {
            calls.push({ method, params: structuredClone(params) });
            if (overrides.request) {
                const custom = await overrides.request(method, params);
                if (custom) return custom;
            }
            return { ok: true, data: {} };
        },
        readArtifact: overrides.readArtifact ?? (async () => ({ ok: false, error: { code: 'NOT_FOUND' } })),
        releaseControl: async () => ({ ok: true }),
    });
    const writes = [];
    const stream = new Writable({ write(chunk, _enc, done) { writes.push(chunk.toString()); done(); } });
    stream.columns = overrides.columns ?? 120;
    stream.rows = overrides.rows ?? 52;
    const ui = new InteractiveCli(
        { words: [], options: { graphics: overrides.graphics ?? 'blocks', color: overrides.color ?? 'always', 'reduce-motion': true } },
        client,
        { stdin: Readable.from([]), stdout: stream, stderr: stream, cwd: process.cwd() },
    );
    ui.conversation = {
        conversationId: 'conv-polish',
        revision: 1,
        historyEpoch: 1,
        retention: { mode: 'temporary' },
        options: { title: '体验测试', modelId: 'deepseek-flash', profileId: 'p-ds', writeRoots: [process.cwd()] },
    };
    return { ui, calls, writes, stream };
}

test('tall windows expand bodyRows dynamically while keeping spriteRows fixed at 17', () => {
    const renderer = new TerminalRenderer({ color: true, graphics: 'native', reducedMotion: true });
    try {
        const g32 = renderer.geometry(120, 32, true);
        const g56 = renderer.geometry(120, 56, true);
        assert.equal(g32.canDraw, true);
        assert.equal(g32.spriteRows, 17);
        assert.equal(g32.bodyRows, 20);
        assert.equal(g56.spriteRows, 17);
        assert.equal(g56.bodyRows, 44);

        const lines = Array.from({ length: 50 }, (_, idx) => `第 ${idx + 1} 行对话内容`);
        const output = renderer.render({
            inline: true, state: 'idle', status: '空闲', connection: '已就绪',
            details: lines, logs: [], draft: new DraftBuffer(), hint: '提示', stateStartedAt: Date.now(),
        }, 120, 56);
        assert.match(output, /第 1 行对话内容/);
        assert.match(output, /第 44 行对话内容/);
        assert.doesNotMatch(output, /第 45 行对话内容/);

        const nativeRect = renderer.nativeImage({
            inline: true, state: 'idle', status: '空闲', connection: '已就绪',
            details: lines, logs: [], draft: new DraftBuffer(), hint: '提示', stateStartedAt: Date.now(),
        }, 120, 56);
        assert.equal(nativeRect?.rectangle.rows, 17);
    } finally { renderer.dispose(); }
});

test('model picker loads all pages, sorts latest flagship models first, and disambiguates duplicate display names', async () => {
    const pages = {
        first: [
            { modelId: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
            { modelId: 'gemini-3-pro-image-preview', displayName: 'Nano Banana Pro' },
            { modelId: 'gemini-3-pro-image', displayName: 'Nano Banana Pro' },
            { modelId: 'nano-banana-pro-preview', displayName: 'Nano Banana Pro' },
            { modelId: 'gemini-embedding-001', displayName: 'Gemini Embedding 001' },
        ],
        second: [
            { modelId: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
            { modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon', tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
            { modelId: 'old-retired', displayName: 'Retired Model', retired: true },
        ],
    };
    const { ui, calls } = makeUi({
        request(method, params) {
            if (method === 'models.list') {
                if (!params.cursor) return { ok: true, data: { entries: pages.first, nextCursor: 'p2', catalog: { freshness: 'current', observedAt: '2026-12-13T03:40:55.039Z' } } };
                return { ok: true, data: { entries: pages.second, nextCursor: null, catalog: { freshness: 'current', observedAt: '2026-12-13T03:40:55.039Z' } } };
            }
        },
    });
    try {
        await ui.listModels('p-google');
        assert.equal(calls.filter(c => c.method === 'models.list').length, 2);
        assert.equal(calls[0].params.limit, 200);
        const labels = ui.menu.items.map(i => i.label);
        // Latest flagship models appear at the very top
        assert.equal(labels[0], 'Gemini 4 Argon');
        assert.equal(labels[1], 'Gemini 3.8 Flash');
        // Duplicate Nano Banana Pro items are disambiguated by [modelId]
        const bananas = labels.filter(l => l.startsWith('Nano Banana Pro'));
        assert.equal(bananas.length, 3);
        assert.equal(new Set(bananas).size, 3);
        assert.ok(bananas.includes('Nano Banana Pro [gemini-3-pro-image-preview]'));
        assert.ok(bananas.includes('Nano Banana Pro [gemini-3-pro-image]'));
        assert.ok(bananas.includes('Nano Banana Pro [nano-banana-pro-preview]'));
        // Retired excluded, total and timestamp surfaced in header context
        assert.ok(!labels.some(l => l.includes('Retired')));
        assert.match(ui.menu.context[0], /共 7 个可用模型/);
        assert.match(ui.menu.context[0], /直接打字筛选/);
        // Live typing filter matches across all loaded pages
        await ui.handleKey({ name: 'text', text: 'argon' });
        assert.equal(ui.menu.items[0].label, 'Gemini 4 Argon');
    } finally { await ui.finish(0); }
});

test('streaming appends below existing conversation transcript and renders live thoughtDelta', async () => {
    const { ui } = makeUi({ rows: 45 });
    try {
        await ui.printTranscript('你：你好，帮我查环境');
        await ui.printTranscript('助手：好的，我马上查。');
        ui.run = { runId: 'run-1', runEpoch: 1, state: 'running', phase: 'streaming' };
        await ui.onEvent({
            type: 'run.progress', conversationId: 'conv-polish', runId: 'run-1', runEpoch: 1,
            payload: { phase: 'streaming', actionId: 'a1', attemptId: 'att1', partial: { seq: 1, textDelta: '', thoughtDelta: '先检查工具链与系统版本', receivedAt: '2026-12-13T05:00:00Z' } },
        });
        let detailsText = ui.view().details.join('\n');
        assert.match(detailsText, /你：你好，帮我查环境/);
        assert.match(detailsText, /助手：好的，我马上查。/);
        assert.match(detailsText, /正在思考/);
        assert.match(detailsText, /先检查工具链与系统版本/);
        assert.match(ui.view().status, /正在思考/);

        await ui.onEvent({
            type: 'run.progress', conversationId: 'conv-polish', runId: 'run-1', runEpoch: 1,
            payload: { phase: 'streaming', actionId: 'a1', attemptId: 'att1', partial: { seq: 2, textDelta: '检查完成，**一切正常**。', receivedAt: '2026-12-13T05:00:01Z' } },
        });
        detailsText = ui.view().details.join('\n');
        assert.match(detailsText, /你：你好，帮我查环境/);
        assert.match(detailsText, /检查完成，一切正常。/);
        assert.doesNotMatch(detailsText, /\*\*一切正常\*\*/);
    } finally { await ui.finish(0); }
});

test('formal assistant thought blocks collapse by default and toggle open via Alt+T', async () => {
    const { ui } = makeUi({ rows: 45 });
    try {
        const formatted = modelHistoryText({
            response: {
                complete: true,
                blocks: [
                    { type: 'text', thought: true, text: '第一步排查 PATH 环境变量\n第二步核对 PowerShell 输出' },
                    { type: 'text', text: '结论：已定位两个环境问题。' },
                ],
            },
        });
        assert.ok(formatted?.includes(THOUGHT_BLOCK_START));
        assert.ok(formatted?.includes(THOUGHT_BLOCK_END));
        await ui.printTranscript('助手：' + formatted);

        // Collapsed by default
        const collapsed = ui.view().details.join('\n');
        assert.match(collapsed, /思考过程（.*Alt\+T展开/);
        assert.match(collapsed, /结论：已定位两个环境问题。/);
        assert.doesNotMatch(collapsed, /第二步核对 PowerShell 输出/);

        // Alt+T expands full thought block
        await ui.handleKey({ name: 'alt-t' });
        const expanded = ui.view().details.join('\n');
        assert.match(expanded, /第一步排查 PATH 环境变量/);
        assert.match(expanded, /第二步核对 PowerShell 输出/);

        // Alt+T again collapses it back
        await ui.handleKey({ name: 'alt-t' });
        assert.doesNotMatch(ui.view().details.join('\n'), /第二步核对 PowerShell 输出/);
    } finally { await ui.finish(0); }
});

test('markdown renderer draws aligned tables, styled headings, code fences and inline styles cleanly', () => {
    const md = [
        '## 环境总览',
        '',
        '| 工具 | 版本 |',
        '|---|---|',
        '| `node` | **v24.12.0** |',
        '| `git` | 2.46.0 |',
        '',
        '```powershell',
        'Get-Command node',
        '```',
    ];
    const styled = renderStyledMarkdownLines(md, { width: 60, ascii: false });
    const plain = styled.map(l => l.text).join('\n');
    assert.match(plain, /环境总览/);
    assert.match(plain, /┌.*┬.*┐/);
    assert.match(plain, /├.*┼.*┤/);
    assert.match(plain, /└.*┴.*┘/);
    assert.match(plain, /v24\.12\.0/);
    assert.doesNotMatch(plain, /\*\*v24\.12\.0\*\*/);
    assert.match(plain, /╭─── 代码 powershell/);
    assert.match(plain, /Get-Command node/);
    assert.equal(styled[0].segments[0].tone, 'heading');
    assert.equal(styled[0].segments[0].bold, true);
    assert.ok(styled.some(l => l.segments.some(s => s.tone === 'code' && s.codeBg === true)));
});

test('incremental measureText never drops interactive frames and full-screen printTranscript preserves native sprite', async () => {
    const graphics = new NativeConsoleGraphics();
    // Simulate ready helper without spawning real exe
    const sent = [];
    graphics.ready = true;
    graphics.textMetricsReady = true;
    graphics.write = msg => { sent.push(JSON.parse(msg)); return true; };

    // Pure ASCII returns true and sends zero measure requests
    assert.equal(graphics.measureText('hello world 123'), true);
    assert.equal(sent.length, 0);

    // First time seeing Chinese chars sends ONLY those unique chars and still returns true (non-blocking)
    assert.equal(graphics.measureText('你好世界你好'), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'measure-text');
    assert.equal(sent[0].text, '你好世界');

    // Typing more already-measured chars sends zero additional requests
    assert.equal(graphics.measureText('世界你好！'), true);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].text, '！');

    // Verify full-screen printTranscript does not hide native graphics
    const { ui } = makeUi({ graphics: 'blocks' });
    let hideCalls = 0;
    ui.nativeGraphics = { hide() { hideCalls += 1; }, close() {}, reanchor() { return true; } };
    try {
        await ui.printTranscript('助手：平滑追加不藏小猫');
        assert.equal(hideCalls, 0);
    } finally { await ui.finish(0); }
});

test('PartialAnswerBuffer accepts thought-only chunks and enforces strict byte bounds', () => {
    const buffer = new PartialAnswerBuffer('c1', 'r1');
    assert.equal(buffer.append({ actionId: 'a1', attemptId: 't1', partial: { seq: 1, thoughtDelta: '深度分析中...' } }), true);
    assert.equal(buffer.current?.thought, '深度分析中...');
    assert.equal(buffer.current?.text, '');
    assert.match(buffer.caption, /正在思考/);
    assert.equal(buffer.append({ actionId: 'a1', attemptId: 't1', partial: { seq: 2, textDelta: '最终答复' } }), true);
    assert.equal(buffer.current?.text, '最终答复');
    assert.match(buffer.caption, /正在接收/);
});

test('model picker collapses same modelId multi-route entries into default option with alternate routes in detail and distinguishes action count', async () => {
    const catalog = buildModelPickerCatalog([
        { modelId: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', routeId: null, tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
        { modelId: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', routeId: 'cn-direct', tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
        { modelId: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', routeId: 'us-fast', tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
    ], { freshness: 'current', observedAt: '2026-12-13T04:00:00Z' });
    // Only ONE selectable default entry is surfaced; alternate routes live in detail
    assert.equal(catalog.total, 1);
    assert.equal(catalog.items.length, 1);
    assert.equal(catalog.items[0].modelId, 'deepseek-v4-pro');
    assert.equal(catalog.items[0].routeId, null);
    assert.deepEqual(catalog.items[0].alternateRoutes, ['cn-direct', 'us-fast']);
    assert.equal(catalog.items[0].hasDistinctRoutes, true);
    assert.match(catalog.items[0].detail, /仅用默认路由（另见备用：cn-direct\/us-fast）/);

    // Verify 92x29 narrow viewport wraps long detail instead of truncating and distinguishes model count vs action count
    const { ui } = makeUi({
        columns: 92,
        rows: 29,
        request(method) {
            if (method === 'models.list') {
                return {
                    ok: true,
                    data: {
                        entries: [
                            { modelId: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', routeId: null, tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
                            { modelId: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', routeId: 'backup-route-alpha', tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
                        ],
                        nextCursor: null,
                        catalog: { freshness: 'current', observedAt: '2026-12-13T04:00:00Z' },
                    },
                };
            }
        },
    });
    try {
        await ui.listModels('p-multi');
        assert.equal(ui.menu.items.length, 4); // 1 model + 3 catalog actions
        const viewLines = ui.view().details;
        const viewText = viewLines.join('\n');
        const unwrapped = viewLines.join('');
        assert.match(viewText, /1\/4（含1模型\+3项操作）/);
        assert.match(unwrapped, /backup-route-alpha/);
        assert.match(unwrapped, /仅用默认路由/);
    } finally { await ui.finish(0); }
});

test('history-view reads response.raw.stream.displayThought fallback while keeping blocks.thought priority and ignoring private raw fields', () => {
    // 1. Native blocks[].thought takes precedence over stream.displayThought
    const nativeFirst = modelHistoryText({
        response: {
            complete: true,
            blocks: [
                { type: 'text', thought: true, text: '原生公开思考' },
                { type: 'text', text: '正式结论' },
            ],
            raw: { stream: { displayThought: '不应覆盖原生思考' } },
        },
    });
    assert.ok(nativeFirst?.includes('原生公开思考'));
    assert.ok(!nativeFirst?.includes('不应覆盖原生思考'));

    // 2. DeepSeek/OpenAI-compatible fallback reads response.raw.stream.displayThought (sanitized)
    const fallbackDisplay = modelHistoryText({
        response: {
            complete: true,
            blocks: [{ type: 'text', text: '最终回复正文' }],
            raw: { stream: { displayThought: 'DS 归档公开思考\x1b[31m安全\x1b[0m' } },
        },
    });
    assert.ok(fallbackDisplay?.includes(THOUGHT_BLOCK_START));
    assert.ok(fallbackDisplay?.includes('DS 归档公开思考安全'));
    assert.ok(!fallbackDisplay?.includes('\x1b[31m'));
    assert.ok(fallbackDisplay?.includes('最终回复正文'));

    // 3. Never reads raw.json / replayMessages / thinking or non-string fields
    const ignoredPrivate = modelHistoryText({
        response: {
            complete: true,
            blocks: [{ type: 'text', text: '纯正文' }],
            raw: {
                json: { reasoning_content: '私有原始JSON不应读取' },
                replayMessages: [{ reasoning_content: '回放不应读取' }],
                thinking: '私密思考字段不应读取',
                stream: { displayThought: 12345 },
            },
        },
    });
    assert.equal(ignoredPrivate, '纯正文');
});

test('markdown adversarial cases: speaker-prefixed blocks, unclosed thought, wide multi-col tables, nested bold/backticks and zero layout overlap', () => {
    // Nested backticks containing ** inside bold + triple stars + spaced inner ** + CJK single-star italics
    const inline = renderStyledMarkdownLines([
        '**匹配 `**/*.ts` 路径** 和 **公式 A ** B 的结果** 与 ***重要提醒***',
        '请看 [**重要文档**](https://example.com) 以及 这是*重点*内容',
    ], { width: 80, ascii: false });
    const inlineText = inline.map(l => l.text).join('\n');
    assert.match(inlineText, /匹配 \*\*\/\*\.ts 路径/);
    assert.match(inlineText, /公式 A \*\* B 的结果/);
    assert.match(inlineText, /重要提醒/);
    assert.match(inlineText, /这是重点内容/);
    assert.doesNotMatch(inlineText, /\*\*\*重要提醒/);
    assert.doesNotMatch(inlineText, /\*\*重要文档\*\*/);
    assert.doesNotMatch(inlineText, /\*重点\*/);

    // Matching measured widths must not force unnecessary full-screen redraws
    const noFlickerRenderer = new TerminalRenderer({ color: true, graphics: 'native', reducedMotion: true });
    try {
        assert.equal(noFlickerRenderer.setCharacterWidths({ '你': 2, '好': 2 }), false);
        assert.equal(noFlickerRenderer.setCharacterWidths({ '你': 2, '─': 2 }), true);
    } finally { noFlickerRenderer.dispose(); }

    // Speaker prefix before fenced code / table / thought summary
    const speakerBlocks = renderStyledMarkdownLines([
        '助手：[[SANDBOX_THOUGHT_SUMMARY]]思考过程（10字 · Alt+T展开）：测试',
        '助手：```python',
        'print(1)',
        '```',
        '你：下一句你好',
        '助手：| 列1 | 列2 |',
        '| - | - |',
        '| `a | b` | 值2 |',
    ], { width: 60, ascii: false, collapseThought: true });
    const speakerText = speakerBlocks.map(l => l.text).join('\n');
    assert.doesNotMatch(speakerText, /\[\[SANDBOX_THOUGHT_SUMMARY\]\]/);
    assert.match(speakerText, /╭─── 代码 python/);
    assert.match(speakerText, /a \| b/);
    assert.ok(!speakerBlocks.some(l => l.kind === 'code' && l.text.includes('你：下一句你好')));

    // Unclosed thought stops at next speaker turn; orphan end tag ignored
    const unclosed = renderStyledMarkdownLines([
        '助手：[[SANDBOX_THOUGHT_BEGIN]]',
        '截断思考',
        '你：下一轮提问',
        '[[SANDBOX_THOUGHT_END]]',
        '正文',
    ], { width: 60, ascii: false });
    assert.ok(unclosed.some(l => l.kind === 'normal' && l.text.includes('你：下一轮提问')));
    assert.ok(unclosed.some(l => l.kind === 'normal' && l.text === '正文'));

    // Many-column narrow table degrades to cards with zero horizontal overflow
    const narrowWideTable = renderStyledMarkdownLines([
        '| C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 |',
        '|---|---|---|---|---|---|---|---|',
        '| 中文 | 测试 | 宽字 | 路径 | a | b | c | d |',
    ], { width: 46, ascii: false });
    assert.ok(narrowWideTable.length >= 1);
    assert.ok(narrowWideTable.every(l => l.text.length > 0));

    // Narrow 4-column table where individual cell widths are < 8 must keep exact aligned borders with zero overflow
    const narrowCellTable = renderStyledMarkdownLines([
        '| 字段名 | 状态码 | 模块名 | 备注说明 |',
        '| --- | --- | --- | --- |',
        '| alpha1234 | statusOK | moduleXYZ | 这是一段较长的中文备注说明内容 |',
    ], { width: 40, ascii: false });
    const rowWidths = narrowCellTable.map(l => [...l.text].reduce((sum, ch) => sum + (/[\u4e00-\u9fff]/.test(ch) ? 2 : 1), 0));
    assert.equal(new Set(rowWidths).size, 1, `expected uniform table row widths, got ${JSON.stringify(rowWidths)}`);
    assert.ok(rowWidths[0] <= 40, `expected table width <= 40, got ${rowWidths[0]}`);

    // Zero overlap between details, noticeRow and statusRow across all graphics modes & heights
    for (const graphics of ['native', 'sixel', 'kitty', 'blocks', 'none']) {
        const renderer = new TerminalRenderer({ color: true, graphics, reducedMotion: true });
        try {
            for (const [w, h] of [[120, 56], [120, 45], [80, 14], [80, 12], [80, 10]]) {
                const g = renderer.geometry(w, h, true);
                const rows = renderer.frameHeight(h, true);
                const lastDetailRow = g.bodyRows > 0 ? 3 + g.bodyRows - 1 : -1;
                const nativeImage = g.canDraw && graphics === 'native';
                const drawsNotice = graphics !== 'none' && !nativeImage && rows >= 14;
                const noticeRow = rows - 10;
                const statusRow = rows - 9;
                if (lastDetailRow >= 0) {
                    assert.ok(lastDetailRow < statusRow, `${graphics} ${w}x${h}: detail ${lastDetailRow} overlaps status ${statusRow}`);
                    if (drawsNotice) assert.ok(lastDetailRow < noticeRow, `${graphics} ${w}x${h}: detail ${lastDetailRow} overlaps notice ${noticeRow}`);
                }
            }
        } finally { renderer.dispose(); }
    }

    // Generic family version ordering keeps chat models above image/embedding models
    const ranked = buildModelPickerCatalog([
        { modelId: 'gemini-3.8-flash-image', displayName: 'Gemini 3.8 Flash Image' },
        { modelId: 'nano-banana-3', displayName: 'Nano Banana 3' },
        { modelId: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro' },
        { modelId: 'gemini-3.9-pro', displayName: 'Gemini 3.9 Pro' },
        { modelId: 'gpt-5', displayName: 'GPT-5' },
        { modelId: 'claude-sonnet-4-20250514', displayName: 'Claude Sonnet 4' },
    ], { freshness: 'current', observedAt: '2026-12-13T04:00:00Z', defaultModelId: 'gpt-5' });
    assert.equal(ranked.items[0].modelId, 'gpt-5');
    assert.ok(ranked.items.findIndex(i => i.modelId === 'gemini-3.9-pro') < ranked.items.findIndex(i => i.modelId === 'gemini-3.1-pro'));
    assert.ok(ranked.items.findIndex(i => i.modelId === 'claude-sonnet-4-20250514') < ranked.items.findIndex(i => i.modelId === 'gemini-3.8-flash-image'));
    assert.ok(ranked.items.findIndex(i => i.modelId === 'claude-sonnet-4-20250514') < ranked.items.findIndex(i => i.modelId === 'nano-banana-3'));
});

test('PgUp during streaming preserves scroll position across new attemptId and formal answer arrival', async () => {
    const payloadBytes = Buffer.from(JSON.stringify({ response: { complete: true, attemptId: 'att2', blocks: [{ type: 'text', text: '最终正式全文' }] } }), 'utf8');
    const { ui } = makeUi({
        rows: 35,
        readArtifact: async () => ({ ok: true, data: { artifactId: 'cid-1', mime: 'application/json', totalBytes: payloadBytes.length, sha256: '0'.repeat(64), bytes: payloadBytes } }),
    });
    try {
        await ui.printTranscript(Array.from({ length: 120 }, (_, idx) => `你：历史第 ${idx + 1} 行`).join('\n'));
        ui.run = { runId: 'r-scroll', runEpoch: 1, state: 'running', phase: 'streaming' };
        await ui.onEvent({ type: 'run.progress', conversationId: 'conv-polish', runId: 'r-scroll', runEpoch: 1, payload: { phase: 'streaming', actionId: 'a1', attemptId: 'att1', partial: { seq: 1, textDelta: '流式段落一' } } });
        ui.view();
        await ui.handleKey({ name: 'pageup' });
        await ui.handleKey({ name: 'pageup' });
        ui.view();
        const pinnedOffset = ui.detailsOffset;
        assert.ok(pinnedOffset < 90);
        // Same run, second attempt arrives: must not yank user back to bottom
        await ui.onEvent({ type: 'run.progress', conversationId: 'conv-polish', runId: 'r-scroll', runEpoch: 1, payload: { phase: 'streaming', actionId: 'a2', attemptId: 'att2', partial: { seq: 1, textDelta: '流式段落二' } } });
        ui.view();
        assert.equal(ui.detailsOffset, pinnedOffset);
        // Formal answer arrives: still respects user's manual scroll offset
        await ui.showFormalModel('cid-1', 'r-scroll', ui.viewEpoch);
        ui.view();
        assert.equal(ui.detailsOffset, pinnedOffset);
    } finally { await ui.finish(0); }
});

test('formal answer with thought does not duplicate on loadRunOutput, preserves streaming thought chunks, and strips markers in linear mode', async () => {
    // 1. Streaming thought chunks joined without spurious newlines
    const geminiChunks = modelHistoryText({
        response: {
            complete: true,
            blocks: [
                { type: 'text', thought: true, text: 'Step ' },
                { type: 'text', thought: true, text: 'one: ' },
                { type: 'text', thought: true, text: 'check' },
                { type: 'text', text: '最终唯一正文' },
            ],
        },
    });
    assert.ok(geminiChunks?.includes('Step one: check'));
    assert.ok(!geminiChunks?.includes('Step \none:'));

    // 2. showFormalModel followed by loadRunOutput must NOT duplicate answer text when thought is present
    const stepBytes = Buffer.from(JSON.stringify({
        response: {
            complete: true,
            attemptId: 'att-1',
            blocks: [
                { type: 'text', thought: true, text: '思考内容' },
                { type: 'text', text: '最终唯一正文' },
            ],
        },
    }), 'utf8');
    const resultBytes = Buffer.from(JSON.stringify({ text: '最终唯一正文' }), 'utf8');
    const { ui } = makeUi({
        readArtifact: async (_cid, artifactId) => {
            const bytes = artifactId === 'step-cid' ? stepBytes : resultBytes;
            return { ok: true, data: { artifactId, mime: 'application/json', totalBytes: bytes.length, sha256: '0'.repeat(64), bytes } };
        },
    });
    try {
        ui.run = { runId: 'r-dedup', runEpoch: 1, state: 'succeeded', resultContentId: 'res-cid' };
        await ui.showFormalModel('step-cid', 'r-dedup', ui.viewEpoch);
        await ui.loadRunOutput();
        const occurrences = ui.transcript.filter(line => line.includes('最终唯一正文')).length;
        assert.equal(occurrences, 1, `expected answer printed once, got ${occurrences}: ${JSON.stringify(ui.transcript)}`);
    } finally { await ui.finish(0); }

    // 3. Linear (--plain) mode strips internal THOUGHT sentinel markers from stdout
    const linearWrites = [];
    const linearStream = new Writable({ write(chunk, _enc, done) { linearWrites.push(chunk.toString()); done(); } });
    linearStream.columns = 100;
    linearStream.rows = 30;
    const linearUi = new InteractiveCli(
        { words: [], options: { plain: true, graphics: 'none', color: 'never' } },
        Object.assign(new EventEmitter(), { dataDir: process.cwd(), request: async () => ({ ok: true, data: {} }), releaseControl: async () => ({ ok: true }) }),
        { stdin: Readable.from([]), stdout: linearStream, stderr: linearStream, cwd: process.cwd() },
    );
    try {
        await linearUi.printTranscript('助手：' + geminiChunks);
        const written = linearWrites.join('');
        assert.ok(written.includes('最终唯一正文'));
        assert.ok(!written.includes('[[SANDBOX_THOUGHT_BEGIN]]'));
        assert.ok(!written.includes('[[SANDBOX_THOUGHT_END]]'));
    } finally { await linearUi.finish(0); }
});

test('extractModelThoughtText follows blocks.thought > raw.stream.displayThought > response.displayThought and never guesses raw.json', () => {
    const withAll = modelHistoryText({
        response: {
            complete: true,
            blocks: [{ type: 'text', thought: true, text: '原生公开块思考' }, { type: 'text', text: '正文' }],
            raw: { stream: { displayThought: '流式公开思考' } },
            displayThought: '非流式公开思考',
        },
    });
    assert.ok(withAll?.includes('原生公开块思考'));
    assert.ok(!withAll?.includes('流式公开思考'));

    const withStreamAndNonStream = modelHistoryText({
        response: {
            complete: true,
            blocks: [{ type: 'text', text: '正文' }],
            raw: { stream: { displayThought: '流式公开思考' } },
            displayThought: '非流式公开思考',
        },
    });
    assert.ok(withStreamAndNonStream?.includes('流式公开思考'));
    assert.ok(!withStreamAndNonStream?.includes('非流式公开思考'));

    const nonStreamOnly = modelHistoryText({
        response: {
            complete: true,
            blocks: [{ type: 'text', text: '非流式正文' }],
            displayThought: '非流式公开推理摘要\x1b[31m安全净化',
        },
    });
    assert.ok(nonStreamOnly?.includes('非流式公开推理摘要'));
    assert.ok(!nonStreamOnly?.includes('\x1b[31m'));

    const rawJsonOnly = modelHistoryText({
        response: {
            complete: true,
            blocks: [{ type: 'text', text: '无公开字段正文' }],
            raw: { json: { choices: [{ message: { reasoning_content: '绝不应私猜的原始字段' } }] } },
        },
    });
    assert.ok(rawJsonOnly?.includes('无公开字段正文'));
    assert.ok(!rawJsonOnly?.includes('绝不应私猜的原始字段'));
});

test('Alt+T anchors current visible body line during PgUp history reading instead of jumping into expanded thought summary', async () => {
    const { ui } = makeUi({ columns: 120, rows: 44 });
    try {
        const longThought = Array.from({ length: 30 }, (_, i) => `思考摘要第${i + 1}行：分析架构与边界条件`).join('\n');
        const bodyLines = Array.from({ length: 65 }, (_, i) => `正文H${i + 1}：稳定内容锚定验证`).join('\n');
        await ui.printTranscript(`助手：${THOUGHT_BLOCK_START}\n${longThought}\n${THOUGHT_BLOCK_END}\n${bodyLines}`);
        // Also simulate active streaming below while user reads history via PgUp
        ui.run = { runId: 'r-altt', runEpoch: 1, state: 'running', phase: 'streaming' };
        await ui.onEvent({ type: 'run.progress', conversationId: 'conv-polish', runId: 'r-altt', runEpoch: 1, payload: { phase: 'streaming', actionId: 'a1', attemptId: 'att1', partial: { seq: 1, textDelta: '流式尾部内容' } } });
        ui.view();
        // Scroll up once so viewport lands in middle history (e.g. H26..H57)
        await ui.handleKey({ name: 'pageup' });
        const beforeView = ui.view().details;
        const firstVisibleBody = beforeView.find(line => /正文H\d+：/.test(line));
        assert.ok(firstVisibleBody, `expected visible body line after PgUp, got: ${beforeView.slice(0, 5).join(' | ')}`);
        const firstVisibleIndex = beforeView.indexOf(firstVisibleBody);

        // Press Alt+T to expand the 30-line thought block above -> viewport MUST stay anchored on the exact same body line
        await ui.handleKey({ name: 'alt-t' });
        const afterExpandView = ui.view().details;
        assert.equal(afterExpandView[firstVisibleIndex], firstVisibleBody, `Alt+T expand jumped away from "${firstVisibleBody}" to "${afterExpandView[firstVisibleIndex]}"`);
        assert.ok(!afterExpandView.slice(0, 5).some(line => line.includes('思考摘要第')), 'viewport must not jump back into thought lines');

        // Press Alt+T again to collapse -> viewport STILL stays anchored on the exact same body line
        await ui.handleKey({ name: 'alt-t' });
        const afterCollapseView = ui.view().details;
        assert.equal(afterCollapseView[firstVisibleIndex], firstVisibleBody, `Alt+T collapse jumped away from "${firstVisibleBody}" to "${afterCollapseView[firstVisibleIndex]}"`);

        // Also verify when PgUp lands at the very top (showing speaker "助手：" + collapsed thought + H1)
        await ui.handleKey({ name: 'pageup' });
        await ui.handleKey({ name: 'pageup' });
        const topBefore = ui.view().details;
        const h1Idx = topBefore.findIndex(line => line.includes('正文H1：'));
        assert.ok(h1Idx >= 0);
        await ui.handleKey({ name: 'alt-t' });
        const topAfterExpand = ui.view().details;
        assert.equal(topAfterExpand[h1Idx], topBefore[h1Idx], 'expanding thought near top must keep H1 anchored');
    } finally { await ui.finish(0); }
});

test('runFailureLines renders human-friendly quota guidance for rejected GoUsageLimitError without unknown-result lock', () => {
    const lines = runFailureLines({
        runId: 'run-go-429',
        state: 'failed',
        failure: {
            acceptance: 'rejected',
            error: {
                code: 'E_QUOTA',
                message: 'OpenCode Go 5 hour usage limit reached',
                details: { httpStatus: 429, nativeCode: 'GoUsageLimitError', retryAfterMs: 7403000 },
            },
        },
    });
    const text = lines.join('\n');
    assert.match(text, /OpenCode Go 当前时段配额已用满/);
    assert.match(text, /124 分钟后恢复/);
    assert.match(text, /Alt\+M/);
    assert.doesNotMatch(text, /结果待核实/);
});

test('renderer resize clears full screen with 2J+H, keeps bottom hint within columns, and NativeConsoleGraphics re-measures dropped widths', () => {
    const renderer = new TerminalRenderer({ color: true, graphics: 'native', reducedMotion: true });
    try {
        renderer.setCharacterWidths({ '·': 2 });
        const view = {
            inline: true, state: 'idle', status: '空闲 · 草稿可直接输入', connection: '已就绪',
            details: ['正文行'], logs: [], draft: new DraftBuffer(),
            hint: 'Esc返回项目 · AltM模型 · AltW工作区 · AltS设置 · AltT思考 · Enter发送 · AltEnter补充 · @材料 · /命令',
            stateStartedAt: Date.now(),
        };
        const first = renderer.render(view, 94, 32);
        assert.match(first, /\x1b\[2J\x1b\[H/);
        // Simulate viewport resize to taller window -> full clear 2J+H emitted
        renderer.setViewport({ top: 0, left: 0, columns: 94, rows: 44, bufferColumns: 94, bufferRows: 44 });
        const resized = renderer.render(view, 94, 44);
        assert.match(resized, /\x1b\[2J\x1b\[H/);
        // Extract rendered bottom row (row 44) plain text and verify actual cell width with wide '·' <= 92 (< 94)
        const lastRowMatch = resized.match(/\x1b\[44;1H([^\x1b]*(?:\x1b\[[0-9;]*m[^\x1b]*)*)\x1b\[K/);
        assert.ok(lastRowMatch, 'expected rendered bottom row 44');
        const plainLastRow = lastRowMatch[1].replace(/\x1b\[[0-9;]*m/g, '');
        let measuredCols = 0;
        for (const ch of plainLastRow) {
            if (ch === '·' || /[\u4e00-\u9fff]/.test(ch)) measuredCols += 2;
            else measuredCols += 1;
        }
        assert.ok(measuredCols <= 92, `bottom hint width ${measuredCols} must stay safely < 94 to prevent Conhost auto-wrap scroll`);
    } finally { renderer.dispose(); }

    // NativeConsoleGraphics keeps in-flight/unmeasurable chars in requestedChars while re-measuring evicted known keys
    const graphics = new NativeConsoleGraphics();
    const sent = [];
    graphics.ready = true;
    graphics.textMetricsReady = true;
    graphics.write = msg => { sent.push(JSON.parse(msg)); return true; };
    graphics.measureText('·─中文');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, '·─中文');
    // Batch 1 returns widths for '·','─','中','文'; simulate an unmeasurable char '\u200b' requested in batch 2
    graphics.measuredChars = new Set(['·', '─', '中', '文']);
    graphics.measureText('\u200b');
    assert.equal(sent.length, 2);
    // Suppose helper responds with only {'中': 2} (font reset evicted '·','─','文', and '\u200b' was never measured)
    const nextReturned = { '中': 2 };
    const nextSet = new Set(Object.keys(nextReturned));
    for (const prev of graphics.measuredChars) {
        if (!nextSet.has(prev)) graphics.requestedChars.delete(prev);
    }
    for (const k of nextSet) graphics.requestedChars.add(k);
    graphics.measuredChars = nextSet;
    // Re-measuring text containing '\u200b' and '·─中文' re-requests only evicted known chars ('·─文'), NOT '\u200b'
    graphics.measureText('\u200b·─中文');
    assert.equal(sent.length, 3);
    assert.equal(sent[2].text, '·─文');
});

test('bottom hint degrades gracefully by separator items with wide dot and inputLabel, multi-named routes report honest routing, and empty menu stays safe', async () => {
    // 1. Multi-named routes without null default report honest modelId default routing
    const namedOnly = buildModelPickerCatalog([
        { modelId: 'custom-pro', displayName: 'Custom Pro', routeId: 'east', tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
        { modelId: 'custom-pro', displayName: 'Custom Pro', routeId: 'west', tools: { status: 'supported', value: true, observedAt: '2026-12-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } },
    ], { freshness: 'current', observedAt: '2026-12-13T04:00:00Z' });
    assert.equal(namedOnly.items.length, 1);
    assert.equal(namedOnly.items[0].label, 'Custom Pro');
    assert.match(namedOnly.items[0].detail, /按模型ID默认路由（可见路由：east\/west）/);

    // 2. Bottom hint never slices mid-word across 92/100/120 cols with wide '·' and with/without inputLabel
    for (const cols of [92, 100, 120]) {
        const { ui } = makeUi({ columns: cols, rows: 34 });
        try {
            ui.renderer.setCharacterWidths({ '·': 2 });
            for (const hasRefs of [false, true]) {
                ui.draft.references = hasRefs ? [{ kind: 'file', path: 'a.txt' }] : [];
                const v = ui.view();
                const full = v.inputLabel ? `${v.inputLabel} · ${v.hint}` : v.hint;
                // Must end with a complete hint token, never half a word like AltEnte or AltEnter补
                assert.doesNotMatch(v.hint, /(AltEnte$|AltEnter补$|AltM模$|AltW工$)/);
                assert.match(v.hint, /(\/命令|AltN新对话|AltR恢复)$/);
                // Total visible width with wide '·' must fit safely inside cols - 4
                let w = 0;
                for (const ch of full) w += (ch === '·' || /[\u4e00-\u9fff]/.test(ch)) ? 2 : 1;
                assert.ok(w <= cols - 4, `cols=${cols} hasRefs=${hasRefs} full="${full}" width=${w} > ${cols - 4}`);
            }
            // 3. Empty menu arrow navigation stays at 0 and formats 0/0
            ui.menu = { title: '空菜单', items: [], index: 0 };
            await ui.handleKey({ name: 'up' });
            assert.equal(ui.menu.index, 0);
            assert.match(ui.view().details.join('\n'), /0\/0/);
        } finally { await ui.finish(0); }
    }
});
