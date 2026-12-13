import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { InteractiveCli } from '../../../src/agent-cli/ui.ts';

const profile = { profileId: 'sample-key', label: '日常聊天', baseUrl: 'https://example.invalid', protocol: 'compatible_chat',
    credentialRef: 'fixture-only', revision: 1, compressionModelRef: 'sample-compact',
    routePolicy: { version: 'sample-policy', allowedModels: ['sample-main', 'sample-next', 'sample-compact'] } };
const models = [{ modelId: 'sample-main' }, { modelId: 'sample-next' }, { modelId: 'sample-compact' }, { modelId: 'sample-new' }];
const entry = { tools: { status: 'supported', value: true, observedAt: '2020-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' } };

function fixture(example = {}) {
    const calls = [];
    let currentProfile = { ...profile, ...example.profile };
    let conversation = { conversationId: 'sample-conversation', revision: 1, policyRevision: 1, retention: { mode: example.mode ?? 'temporary' },
        options: { workingDirectory: process.cwd(), writeRoots: [process.cwd()], title: '原对话', profileId: profile.profileId, modelId: 'sample-main' } };
    const client = Object.assign(new EventEmitter(), { dataDir: process.cwd(),
        async request(method, params = {}) {
            calls.push({ method, params: structuredClone(params) });
            const supplied = example.request?.(method, params);
            if (supplied) return supplied;
            if (method === 'profiles.list') return { ok: true, data: { items: [currentProfile, { ...profile, profileId: 'sample-missing', label: '未配置用途', credentialRef: null }] } };
            if (method === 'profiles.get') return { ok: true, data: currentProfile };
            if (method === 'profiles.put') {
                assert.equal(params.expectedRevision, currentProfile.revision);
                currentProfile = { ...params.profile, revision: currentProfile.revision + 1 };
                return { ok: true, data: currentProfile };
            }
            if (method === 'models.list') return { ok: true, data: { entries: models, freshness: 'expired' } };
            if (method === 'models.get') return { ok: true, data: { entry } };
            if (method === 'models.refresh') return { ok: false, error: { code: 'FIXTURE_METADATA_OFFLINE' } };
            if (method === 'conversations.prepareTemporaryCreate') return { ok: true, data: { clientCommandId: 'sample-create' } };
            if (method === 'conversations.create') { conversation = { ...conversation, retention: params.retention, options: params.options }; return { ok: true, data: conversation }; }
            if (method === 'conversations.get') return { ok: true, data: conversation };
            if (method === 'conversations.update') {
                assert.equal(params.conversationId, conversation.conversationId);
                conversation = { ...conversation, options: params.options, revision: conversation.revision + 1 };
                return { ok: true, data: conversation };
            }
            if (method === 'conversations.previewRetention') return { ok: true, data: { previewToken: 'sample-preview' } };
            if (method === 'conversations.setRetention') {
                conversation = { ...conversation, retention: { mode: 'archive' }, revision: 2, policyRevision: 2 };
                return { ok: true, data: { ...conversation, mode: 'archive' } };
            }
            if (method === 'usage.overview' || method === 'conversations.close') return { ok: true, data: {} };
            throw new Error('Unexpected fixture call: ' + method);
        },
        releaseControl: async () => ({ ok: true }),
    });
    const stream = new Writable({ write(_bytes, _encoding, done) { done(); } });
    stream.columns = 120; stream.rows = 36;
    const ui = new InteractiveCli({ words: [], options: { graphics: 'none', color: 'never', 'reduce-motion': true } }, client,
        { stdin: Readable.from([]), stdout: stream, stderr: stream, cwd: process.cwd() });
    const open = () => { ui.conversation = conversation; ui.restoreSelection(conversation); };
    ui.openConversation = async () => open();
    return { ui, client, calls, open };
}

async function choose(ui, label) {
    const index = ui.menu?.items.findIndex(item => item.label.startsWith(label));
    assert.ok(index >= 0, `No ${label} in ${ui.menu?.title}`);
    ui.menu.index = index;
    await ui.handleKey({ name: 'enter' });
}

test('project preserves the first Enter and Alt+N, and quick chat uses saved Key and optional compression without sending', async () => {
    const { ui, calls } = fixture();
    try {
        ui.showStartup();
        assert.equal(ui.menu.items[0].label, '新建对话');
        await ui.handleKey({ name: 'enter' });
        assert.match(ui.menu.title, /保存方式/);
        ui.showStartup();
        await ui.handleKey({ name: 'alt-n' });
        assert.match(ui.menu.title, /保存方式/);
        ui.terminal.linear = true; ui.showStartup();
        assert.match(ui.details.join(' '), /\/quick：临时开聊/);
        await ui.executeLine('/quick');
        assert.equal(ui.creation.mode, 'temporary');
        await ui.handleKey({ name: 'escape' });
        ui.terminal.linear = false; ui.showStartup();
        ui.draft.replace('保留中文草稿');
        await choose(ui, '临时开聊');
        assert.match(ui.menu.items[0].detail, /1\/2个Key配置就绪/);
        await choose(ui, 'example.invalid');
        assert.match(ui.menu.items[0].detail, /Key已保存/);
        assert.match(ui.menu.items[1].detail, /需要填写Key/);
        await choose(ui, '日常聊天');
        assert.equal(ui.menu.title, '选择主模型');
        await choose(ui, 'sample-main');
        assert.match(ui.menu.context.join(' '), /example\.invalid.*Key已保存.*主模型：sample-main · 压缩模型：sample-compact/);
        await choose(ui, '压缩模型');
        await choose(ui, '使用本对话主模型');
        await choose(ui, '开始聊天');
        const create = calls.find(call => call.method === 'conversations.create');
        assert.ok(create, ui.details.join(' '));
        assert.equal(create.params.retention.mode, 'temporary');
        assert.equal(create.params.options.compressionModelSelection.modelId, 'sample-main');
        assert.equal(ui.draft.text, '保留中文草稿');
        assert.equal(calls.filter(call => call.method === 'models.refresh').length, 1);
        assert.equal(calls.some(call => /^(?:profiles\.put|runs\.|input\.)/.test(call.method)), false);
    } finally { await ui.finish(0); }
});

test('project history skips unassigned legacy entries and reveals a matching later page', async () => {
    const { ui, calls } = fixture({ request: (method, params) => {
        if (method !== 'conversations.list') return;
        if (!params.cursor) return { ok: true, data: { items: [
            { conversationId: 'unassigned', options: { title: 'unassigned' } },
            { conversationId: 'unrelated', options: { writeRoots: [process.cwd() + '/elsewhere'] } },
        ], nextCursor: 'page-two' } };
        return { ok: true, data: { items: [
            { conversationId: 'old', updatedAt: '2026-01-01', options: { title: 'old', workspaceRoots: [process.cwd()] } },
            { conversationId: 'recent', updatedAt: '2026-01-02', options: { title: 'recent', writeRoots: [process.cwd()] } },
        ] } };
    } });
    try {
        ui.showStartup();
        await choose(ui, '这个项目的对话');
        assert.deepEqual(ui.menu.items.slice(0, 2).map(item => item.label), ['recent', 'old']);
        assert.equal(calls.filter(call => call.method === 'conversations.list').length, 2);
        await choose(ui, '查看所有项目的对话');
        assert.equal(ui.menu.items[0].label, 'unassigned');
    } finally { await ui.finish(0); }
});

test('switching models preserves the conversation and draft without inventing a Key default', async () => {
    const { ui, calls, open } = fixture({ mode: 'archive' });
    try {
        open(); ui.draft.replace('等切完再发');
        await ui.printTranscript('上一条消息');
        const draft = ui.draft;
        await ui.handleKey({ name: 'alt-m' });
        await choose(ui, '选择服务商与模型');
        await choose(ui, 'example.invalid');
        await choose(ui, '日常聊天');
        await choose(ui, 'sample-next');
        assert.match(ui.menu.context[0], /同一对话，下一条用 sample-next/);
        await choose(ui, '确认使用');
        assert.equal(ui.view().status, '同一对话，下一条用 sample-next');
        assert.equal(ui.conversation.options.title, '原对话');
        assert.equal(ui.conversation.options.modelId, 'sample-next');
        assert.match(ui.transcript.join(' '), /上一条消息.*下一条用 sample-next/);
        assert.deepEqual(ui.details, []);
        assert.equal(ui.draft, draft);
        assert.equal(calls.some(call => call.method === 'profiles.put' || call.method.startsWith('runs.')), false);
    } finally { await ui.finish(0); }
});

test('switching to another model does not reuse private generation parameters or change the compression model', async () => {
    const { ui, calls, open } = fixture({ mode: 'archive' });
    try {
        open();
        const settings = { reasoningEffort: 'high', maxOutputTokens: 7000 };
        const compression = { profileId: profile.profileId, modelId: 'sample-compact', parameters: { maxOutputTokens: 4096 } };
        Object.assign(ui.conversation.options, { parameters: settings, compressionModelSelection: compression,
            modelSelection: { profileId: profile.profileId, modelId: 'sample-main', parameters: settings, routeId: 'previous' } });
        ui.draft.replace('换完模型继续这句');
        await ui.printTranscript('沿用上一轮的标记');
        await ui.selectModel(profile.profileId, 'sample-main', '支持工具');
        await choose(ui, '确认使用');
        assert.deepEqual(ui.conversation.options.parameters, settings);
        await ui.selectModel(profile.profileId, 'sample-next', '支持工具');
        const notice = ui.menu.context.join(' ');
        await choose(ui, '确认使用');
        const options = calls.filter(call => call.method === 'conversations.update').at(-1).params.options;
        assert.deepEqual(options.parameters, {});
        assert.deepEqual(options.modelSelection, { profileId: profile.profileId, modelId: 'sample-next' });
        assert.deepEqual(options.compressionModelSelection, compression);
        assert.match(notice, /新模型的默认参数/);
        assert.match(ui.transcript.join(' '), /上一轮的标记/);
        assert.equal(ui.draft.text, '换完模型继续这句');
    } finally { await ui.finish(0); }
});

test('an interrupted stream offers lookup first, keeps the draft and never resumes an unknown request', async () => {
    const run = { runId: 'pending', state: 'paused', runEpoch: 2, resultStatus: 'unknown', effectState: 'unknown', cleanupState: 'released' };
    const { ui, calls, open } = fixture({ request(method, params) {
        if (method === 'runs.get') return { ok: true, data: run };
        if (method === 'inputs.list') return { ok: true, data: { items: [] } };
        if (method === 'runs.cancel') {
            assert.equal(params.acknowledgeUnknown, true);
            assert.equal(params.expectedRunEpoch, 2);
            return { ok: true, data: { ...run, state: 'cancelled', waitEnded: true } };
        }
    } });
    try {
        open(); ui.run = run; ui.draft.replace('第二件事');
        await ui.sendDraft();
        assert.equal(ui.draft.text, '第二件事');
        await ui.queueMenu();
        assert.ok(!ui.menu.items.some(item => item.label.includes('继续原执行')));
        await choose(ui, '核对原请求');
        assert.equal(ui.menu.items[ui.menu.index].label, '查看原请求');
        await choose(ui, '仅结束本地等待');
        assert.equal(ui.draft.text, '第二件事');
        assert.equal(ui.run.waitEnded, true);
        assert.equal(calls.filter(call => call.method === 'runs.cancel').length, 1);
        assert.equal(calls.some(call => ['runs.resume', 'runs.start', 'runs.startInteractive', 'inputs.submit'].includes(call.method)), false);
    } finally { await ui.finish(0); }
});

test('adding a model to the Key allowlist defaults to return; explicit Key-default management still works', async () => {
    const { ui, calls, open } = fixture({ profile: { defaultModel: 'sample-main' } });
    try {
        open(); ui.draft.replace('暂不发送');
        await ui.selectModel(profile.profileId, 'sample-new');
        assert.equal(ui.menu.items[ui.menu.index].label, '返回列表');
        await ui.handleKey({ name: 'enter' });
        assert.equal(calls.some(call => call.method === 'profiles.put'), false);
        await choose(ui, 'sample-new');
        await choose(ui, '确认加入允许列表并选择');
        const allowed = calls.find(call => call.method === 'profiles.put').params.profile;
        assert.deepEqual(allowed.routePolicy.allowedModels, [...profile.routePolicy.allowedModels, 'sample-new']);
        assert.equal(allowed.defaultModel, 'sample-main');
        assert.equal(ui.conversation.options.modelId, 'sample-new');
        assert.equal(ui.draft.text, '暂不发送');
        ui.settingsMenu();
        await choose(ui, '服务商默认主模型');
        await choose(ui, 'example.invalid');
        await choose(ui, '日常聊天');
        await choose(ui, 'sample-next');
        await choose(ui, '确认使用');
        assert.equal(calls.filter(call => call.method === 'profiles.put').at(-1).params.profile.defaultModel, 'sample-next');
        assert.equal(calls.filter(call => call.method === 'conversations.update').length, 1);
    } finally { await ui.finish(0); }
});

test('Esc protects unsent text and active temporary runs; explicit conversion retains the draft and conversation', async () => {
    const { ui, calls, open } = fixture();
    try {
        open(); ui.draft.replace('没发出去的中文');
        await ui.handleKey({ name: 'escape' });
        assert.match(ui.menu.context.join(' '), /清除未发送的草稿/);
        assert.equal(ui.menu.items[ui.menu.index].label, '继续当前对话');
        await ui.handleKey({ name: 'enter' });
        assert.equal(ui.draft.text, '没发出去的中文');
        ui.draft.replace('');
        ui.run = { runId: 'sample-run', state: 'running', cleanupState: 'pending' };
        await ui.handleKey({ name: 'escape' });
        assert.equal(ui.menu.items[ui.menu.index].label, '继续当前对话');
        await ui.handleKey({ name: 'enter' });
        assert.equal(calls.length, 0);
        ui.run = undefined; ui.draft.replace('稍后再发');
        await ui.handleKey({ name: 'escape' });
        await choose(ui, '预览转为长期归档');
        assert.equal(ui.menu.items[ui.menu.index].label, '保持临时对话');
        assert.deepEqual(calls[0].params, { mode: 'archive', expectedPolicyRevision: 1, conversationId: 'sample-conversation' });
        assert.equal(calls.length, 1);
        await choose(ui, '确认转为长期归档');
        assert.equal(calls[1].params.previewToken, 'sample-preview');
        assert.equal(ui.conversation.retention.mode, 'archive');
        assert.equal(ui.conversation.conversationId, 'sample-conversation');
        assert.equal(ui.draft.text, '稍后再发');
    } finally { await ui.finish(0); }
});

test('an unknown archive result keeps the draft and only looks up the original command', async () => {
    const { ui, client, calls, open } = fixture({ request: method => method === 'conversations.setRetention'
        ? { ok: false, error: { code: 'RECEIPT_UNKNOWN', mayHaveStarted: true, retryable: true } } : undefined });
    try {
        open(); ui.draft.replace('保留本窗口草稿');
        await ui.handleKey({ name: 'escape' });
        await choose(ui, '预览转为长期归档');
        await choose(ui, '确认转为长期归档');
        const commit = calls.find(call => call.method === 'conversations.setRetention');
        client.getReceipt = async (commandId, conversationId) => {
            assert.equal(commandId, commit.params.clientCommandId);
            assert.equal(conversationId, 'sample-conversation');
            return { ok: true, data: { result: { ok: true, data: { retention: { mode: 'archive' }, revision: 2, policyRevision: 2 } } } };
        };
        await choose(ui, '关闭临时对话');
        assert.equal(calls.some(call => call.method === 'conversations.close'), false);
        await choose(ui, '查询原归档回执');
        assert.equal(calls.filter(call => call.method === 'conversations.setRetention').length, 1);
        assert.equal(ui.conversation.retention.mode, 'archive');
        assert.equal(ui.draft.text, '保留本窗口草稿');
    } finally { await ui.finish(0); }
});

test('missing parameter declarations are shown instead of an assumed default', async () => {
    const { ui, calls, open } = fixture();
    try {
        open();
        await ui.handleKey({ name: 'alt-m' });
        await choose(ui, '本对话模型参数');
        assert.equal(ui.form, undefined);
        assert.match(ui.view().details.join(''), /目录没有当前可编辑的参数声明/);
        assert.doesNotMatch(ui.view().details.join(''), /沿用默认设置/);
        assert.equal(calls.some(call => call.method === 'conversations.update'), false);
    } finally { await ui.finish(0); }
});

test('retry progress uses current provider, duration and attempt; pending cleanup is hidden during generation', async () => {
    const { ui, open } = fixture();
    try {
        open();
        ui.run = { runId: 'sample-run', runEpoch: 1, state: 'running', cleanupState: 'pending' };
        const progress = payload => ui.onEvent({ type: 'run.progress', conversationId: 'sample-conversation', runId: 'sample-run', runEpoch: 1, payload });
        await progress({ phase: 'awaiting_response' });
        assert.equal(ui.view().status, '工作中 · 正在请求模型');
        await progress({ phase: 'retry_backoff', provider: 'gemini', retryAfterMs: 1250, retryNumber: 1, maxRetries: 2 });
        assert.equal(ui.view().status, 'Gemini 正忙 · 等 2 秒再试（1/2） · Ctrl+C 取消');
        await progress({ phase: 'retry_backoff', provider: 'other' });
        assert.equal(ui.view().status, '服务暂忙 · 等待重试 · Ctrl+C 取消');
        await progress({ phase: 'streaming' });
        assert.equal(ui.view().status, '工作中 · 正在生成');
        ui.run = { ...ui.run, phase: null, state: 'stopping' };
        ui.updateState();
        assert.match(ui.view().status, /正在停止.*等待收尾/);
    } finally { await ui.finish(0); }
});
