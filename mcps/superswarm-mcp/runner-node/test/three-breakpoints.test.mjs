/**
 * Stage 2 三断点防双投 + 多轮 message_seq 独立门控 + follow_up 亲和 + 防双活与 dev_fallback 排空仿真套件。
 * 严格覆盖 docs/PROTOCOL_CONTRACT_V02.md 第 4.2 节与第 7.1 节全部状态机不变量与双审新增魔鬼边界。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.mjs';
import { ACTION_KINDS, ERROR_CODES, MACHINE_ROLES, PROGRESS_PHASES, SLOT_STATES } from '../src/constants.mjs';
import { GatewayClient } from '../src/http/gateway-client.mjs';
import { EventLogger } from '../src/storage/event-logger.mjs';
import { RunnerLedger } from '../src/storage/runner-ledger.mjs';
import { MemoryGuard } from '../src/system/memory-guard.mjs';
import { JobLauncher } from '../src/system/job-launcher.mjs';
import { ChromePool } from '../src/browser/chrome-pool.mjs';
import { GeminiDriver } from '../src/browser/gemini-driver.mjs';
import { LocalBridgeServer } from '../src/control/local-bridge.mjs';
import { RunnerEngine } from '../src/engine/runner-engine.mjs';
import { MockGatewayServer } from './mock-gateway.mjs';

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `superswarm-bp-${tag}-`));
}

/**
 * 可控底层页面适配器（对齐 GeminiDriver 的真实 pageAdapter 原语接口），
 * 让三断点测试完整跑穿 GeminiDriver 的登录/风控检测、DOM 二次核验与 beforeClickSend 拦截链路。
 */
function createFakePageAdapter(options = {}) {
  const state = {
    clickCount: 0,
    clicks: [],
    openPages: new Map(),
    readonlySnapshot: options.readonlySnapshot || {
      url: 'https://gemini.google.com/app/simChat',
      title: 'Gemini',
      bodyText: '已收到任务并开始处理',
      hasResponse: true,
      hasComposer: true,
    },
    throwOnClickOnce: options.throwOnClickOnce || null,
    authRedirectOnce: options.authRedirectOnce || false,
    delayClickMs: options.delayClickMs || 0,
  };

  const adapter = {
    state,
    async openPage({ slotId, url, taskId, actionKind, readonly }) {
      const page = {
        slotId,
        taskId,
        actionKind,
        readonly: Boolean(readonly),
        url,
        prompt: '',
        mode: null,
        model: null,
        closed: false,
      };
      state.openPages.set(page, page);
      return { page, browser: null };
    },
    async inspectPage(page) {
      if (page.readonly) {
        return { ...state.readonlySnapshot, url: page.url };
      }
      if (state.authRedirectOnce) {
        state.authRedirectOnce = false;
        return {
          url: 'https://accounts.google.com/v3/signin/identifier',
          title: 'Sign in - Google Accounts',
          bodyText: 'Sign in to continue',
          hasComposer: false,
        };
      }
      return {
        url: page.url,
        title: 'Gemini',
        bodyText: 'Gemini ready',
        hasComposer: true,
      };
    },
    async selectModeAndModel(page, { mode, model }) {
      page.mode = mode;
      page.model = model;
      return { observedMode: mode, observedModel: model };
    },
    async uploadFiles(page, files) {
      page.files = [...files];
    },
    async fillPrompt(page, prompt) {
      page.prompt = prompt;
    },
    async clickSend(page) {
      if (state.delayClickMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayClickMs));
      }
      if (state.throwOnClickOnce) {
        const err = state.throwOnClickOnce;
        state.throwOnClickOnce = null;
        throw err;
      }
      state.clickCount += 1;
      const finalChatUrl = page.actionKind === ACTION_KINDS.FOLLOW_UP || /\/app\/simChat_/.test(page.url)
        ? page.url
        : `https://gemini.google.com/app/simChat_${page.taskId}_${state.clickCount}`;
      page.url = finalChatUrl;
      state.clicks.push({
        taskId: page.taskId,
        slotId: page.slotId,
        actionKind: page.actionKind,
        mode: page.mode,
        model: page.model,
        prompt: page.prompt,
        chatUrl: finalChatUrl,
      });
      return { chatUrl: finalChatUrl };
    },
    async closePage(page) {
      if (page) {
        page.closed = true;
        state.openPages.delete(page);
      }
    },
  };
  return adapter;
}

function buildHarness({
  gw,
  ingressUrls = null,
  dataRoot,
  runnerId = 'runner-training-1',
  machineRole = MACHINE_ROLES.TRAINING,
  pageAdapter,
  hooks = {},
  slots = [{ slot_id: 'gemini-1', cdp_port: 19230, keep_warm: true }],
}) {
  const config = loadConfig({
    dataRoot,
    runnerId,
    machineRole,
    runnerToken: 'bp-token',
    logicalIngressUrls: ingressUrls || [gw.baseUrl],
    allowHttpLocalhost: true,
    slots,
    minAvailRamMb: 256,
  });
  const eventLogger = new EventLogger({ filePath: config.paths.eventLogPath });
  const ledger = new RunnerLedger({ ledgerPath: config.paths.ledgerPath });
  const memoryGuard = new MemoryGuard({
    minAvailRamMb: config.minAvailRamMb,
    sampler: () => ({
      totalRamMb: 16384,
      availRamMb: 8192,
      memLoadPct: 50,
      source: 'test_harness',
      sampledAt: new Date().toISOString(),
    }),
  });
  const jobLauncher = new JobLauncher({ eventLogger });
  const chromePool = new ChromePool({ config, jobLauncher, eventLogger });
  chromePool.ensureSlotBrowser = async (slotId) => {
    const slot = chromePool.getSlot(slotId);
    return {
      slotId,
      cdpPort: slot.cdpPort,
      wsEndpoint: `ws://127.0.0.1:${slot.cdpPort}/devtools/browser/sim`,
      reused: true,
    };
  };
  const driver = new GeminiDriver({ config, chromePool, eventLogger, pageAdapter });
  const gateway = new GatewayClient({ config });
  const engine = new RunnerEngine({
    config,
    gateway,
    ledger,
    memoryGuard,
    jobLauncher,
    chromePool,
    driver,
    eventLogger,
    hooks,
  });
  return { config, ledger, chromePool, driver, gateway, engine };
}

test('断点 1A：begin_send 之前崩溃重启 -> 网关回收递增 lease_generation 并单次成功派发', async () => {
  const tmpRoot = makeTempDir('bp1a');
  const gw = new MockGatewayServer({ expectedToken: 'bp-token' });
  await gw.start();
  try {
    const adapter1 = createFakePageAdapter();
    const h1 = buildHarness({
      gw,
      dataRoot: tmpRoot,
      pageAdapter: adapter1,
      hooks: {
        onBeforeBeginSend: async () => {
          throw new Error('SIMULATED_CRASH_BEFORE_BEGIN_SEND');
        },
      },
    });
    await h1.engine.registerAndReconcile();
    gw.enqueueTask({ taskId: 'task_bp1a', slotId: 'gemini-1', claimPrompt: '断点1A口令' });

    const r1 = await h1.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(r1.pulled, true);
    assert.equal(r1.outcome.status, 'dispatch_failed');
    assert.equal(adapter1.state.clickCount, 0);
    assert.equal(gw.tasks.get('task_bp1a').leaseGeneration, 1);

    h1.gateway.destroy();
    const adapter2 = createFakePageAdapter();
    const h2 = buildHarness({ gw, dataRoot: tmpRoot, pageAdapter: adapter2 });
    await h2.engine.registerAndReconcile();
    assert.equal(gw.tasks.get('task_bp1a').leaseGeneration, 2);

    const r2 = await h2.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(r2.pulled, true);
    assert.equal(r2.outcome.status, 'prompt_sent_unconfirmed');
    assert.equal(r2.outcome.leaseGeneration, 2);
    assert.equal(adapter2.state.clickCount, 1);
    assert.equal(gw.privacyViolations.length, 0);
    h2.gateway.destroy();
  } finally {
    await gw.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('断点 1B：begin_send 放行后未落 chat_url 崩溃拒重派升 unknown + begin_send 重试返既有许可严禁二次点击且报 reconcile_unknown', async () => {
  const tmpRoot = makeTempDir('bp1b');
  const gw = new MockGatewayServer({ expectedToken: 'bp-token' });
  await gw.start();
  try {
    const adapter1 = createFakePageAdapter();
    const h1 = buildHarness({
      gw,
      dataRoot: tmpRoot,
      pageAdapter: adapter1,
      hooks: {
        onAfterBeginSendBeforeClick: async () => {
          throw new Error('SIMULATED_POWER_LOSS_AFTER_PERMIT');
        },
      },
    });
    await h1.engine.registerAndReconcile();
    gw.enqueueTask({ taskId: 'task_bp1b', slotId: 'gemini-1', claimPrompt: '断点1B口令' });

    const r1 = await h1.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(r1.outcome.status, 'reconcile_unknown');
    assert.equal(adapter1.state.clickCount, 0);

    const expireRes = gw.tryExpireLease('task_bp1b');
    assert.equal(expireRes.reclaimed, false);
    assert.equal(gw.tasks.get('task_bp1b').internalPhase, 'unknown_needs_reconcile');
    assert.equal(gw.tasks.get('task_bp1b').leaseGeneration, 1);

    // 即使全新账本下网关对重复 begin_send 返回 already_permitted: true，也绝不二次点击且必须报 reconcile_unknown 而非 dispatch_failed
    const tmpFresh = makeTempDir('bp1b-replay');
    try {
      const adapterReplay = createFakePageAdapter();
      const hReplay = buildHarness({ gw, dataRoot: tmpFresh, pageAdapter: adapterReplay });
      hReplay.engine.sessionGen = h1.engine.sessionGen;
      hReplay.ledger.load();
      const replayOutcome = await hReplay.engine.handleLease({
        task_id: 'task_bp1b',
        lease_generation: 1,
        slot_id: 'gemini-1',
        slot_fence_gen: 1,
        action_kind: ACTION_KINDS.NEW_CHAT,
        message_seq: 0,
        mode: 'task',
        model: '4_neon',
        claim_prompt: '重复投递绝不点击',
      });
      assert.equal(replayOutcome.status, 'reconcile_unknown');
      assert.equal(replayOutcome.deniedReason, 'already_permitted_replay');
      assert.equal(adapterReplay.state.clickCount, 0);
      const lastRep = gw.progressReports[gw.progressReports.length - 1];
      assert.equal(lastRep.phase, PROGRESS_PHASES.RECONCILE_UNKNOWN);
      assert.equal(lastRep.retryable, false);
      hReplay.gateway.destroy();
    } finally {
      fs.rmSync(tmpFresh, { recursive: true, force: true });
    }

    // 明确拒绝（task_cancelled）：不留脏账本、释放槽位与附件
    const tmpCancel = makeTempDir('bp1b-cancel');
    try {
      const adapterCancel = createFakePageAdapter();
      const hCancel = buildHarness({ gw, dataRoot: tmpCancel, runnerId: 'runner-cancel', pageAdapter: adapterCancel });
      await hCancel.engine.registerAndReconcile();
      gw.assignSlotOwner('gemini-1', 'runner-cancel');
      const taskC = gw.enqueueTask({ taskId: 'task_cancelled_1', slotId: 'gemini-1', claimPrompt: '即将取消' });
      const pullC = await hCancel.gateway.pullLease({
        sessionGen: hCancel.engine.sessionGen,
        requestId: 'req_cancel_1',
        availableSlotIds: ['gemini-1'],
        waitMs: 500,
      });
      taskC.cancelled = true;
      const cancelOutcome = await hCancel.engine.handleLease(pullC.lease);
      assert.equal(cancelOutcome.status, 'not_sent');
      assert.equal(cancelOutcome.deniedReason, 'task_cancelled');
      assert.equal(adapterCancel.state.clickCount, 0);
      assert.equal(hCancel.chromePool.isSlotAvailable('gemini-1'), true);
      assert.equal(hCancel.ledger.listNonTerminalEntries().length, 0);
      hCancel.gateway.destroy();
    } finally {
      fs.rmSync(tmpCancel, { recursive: true, force: true });
    }

    h1.gateway.destroy();
    const adapter2 = createFakePageAdapter();
    const h2 = buildHarness({ gw, dataRoot: tmpRoot, pageAdapter: adapter2 });
    const { reconcileSummary } = await h2.engine.registerAndReconcile();
    assert.equal(reconcileSummary.checked, 1);
    assert.equal(reconcileSummary.actions[0].result, 'marked_unknown');
    assert.equal(adapter2.state.clickCount, 0);
    assert.equal(gw.privacyViolations.length, 0);
    h2.gateway.destroy();
  } finally {
    await gw.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('断点 1C：双逻辑入口 begin_send 丢回执严守 Fail-Closed 报 reconcile_unknown 且禁跨入口重发 + 只读复查聊天正文不误杀', async () => {
  const tmpRoot = makeTempDir('bp1c');
  const gw1 = new MockGatewayServer({ expectedToken: 'bp-token' });
  const gw2 = new MockGatewayServer({ expectedToken: 'bp-token' });
  await gw1.start();
  await gw2.start();
  try {
    // 场景 A：双入口配置下，入口 1 持久写入 send_permitted_at 后断流丢回执：
    // ① 绝不静默切入口 2 重发（gw2.requests.length === 0）；
    // ② 严守 Fail-Closed 报 reconcile_unknown(retryable: false)，绝不谎报 dispatch_failed！
    const adapterDrop = createFakePageAdapter();
    const hDrop = buildHarness({
      gw: gw1,
      ingressUrls: [gw1.baseUrl, gw2.baseUrl],
      dataRoot: tmpRoot,
      pageAdapter: adapterDrop,
    });
    await hDrop.engine.registerAndReconcile();
    gw1.enqueueTask({ taskId: 'task_drop_ack', slotId: 'gemini-1', claimPrompt: '丢回执测试' });
    gw1.dropNextBeginSendResponseOnce = true;

    const rDrop = await hDrop.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(rDrop.pulled, true);
    assert.equal(adapterDrop.state.clickCount, 0);
    assert.equal(rDrop.outcome.status, 'reconcile_unknown');
    assert.equal(gw2.requests.length, 0, 'begin_send 严禁跨入口自动重发');

    const dropReports = gw1.progressReports.filter((r) => r.task_id === 'task_drop_ack');
    const lastReport = dropReports[dropReports.length - 1];
    assert.equal(lastReport.phase, PROGRESS_PHASES.RECONCILE_UNKNOWN);
    assert.equal(lastReport.retryable, false);
    assert.equal(dropReports.some((r) => r.phase === PROGRESS_PHASES.DISPATCH_FAILED), false);

    const exp = gw1.tryExpireLease('task_drop_ack');
    assert.equal(exp.reclaimed, false);
    assert.equal(gw1.tasks.get('task_drop_ack').internalPhase, 'unknown_needs_reconcile');
    hDrop.gateway.destroy();

    // 场景 B：只读复查两分支：
    // B1) 有专用错误横幅且无模型回复 -> reconcile_confirmed_failed
    // B2) 聊天正文含「发生错误 / Something went wrong」但已有模型回复 -> 绝不误杀，判 confirmed_sent 且重连恢复槽位 BUSY
    const tmpInspect = makeTempDir('bp1c-inspect');
    try {
      const adapterSent = createFakePageAdapter();
      const hSent = buildHarness({ gw: gw1, dataRoot: tmpInspect, runnerId: 'runner-inspect', pageAdapter: adapterSent });
      await hSent.engine.registerAndReconcile();
      gw1.assignSlotOwner('gemini-1', 'runner-inspect');
      gw1.enqueueTask({ taskId: 'task_inspect_chat_error_text', slotId: 'gemini-1', claimPrompt: '分析报错日志' });
      await hSent.engine.pullAndProcessOnce({ waitMs: 500 });
      hSent.gateway.destroy();

      // B2：正文里含报错关键词，但有模型回复且无真实报错横幅 -> 必须判 confirmed_sent，且槽位被锁定 BUSY
      const adapterBodyErr = createFakePageAdapter({
        readonlySnapshot: {
          url: 'https://gemini.google.com/app/simChat_task_inspect_chat_error_text_1',
          title: 'Gemini',
          bodyText: '用户问：为什么日志里出现 Something went wrong 和 发生错误？\n模型答：这是由于超时引起的。',
          hasResponse: true,
          hasErrorBanner: false,
          errorBannerText: '',
          hasComposer: true,
        },
      });
      const hReSent = buildHarness({ gw: gw1, dataRoot: tmpInspect, runnerId: 'runner-inspect', pageAdapter: adapterBodyErr });
      const recSent = await hReSent.engine.registerAndReconcile();
      assert.equal(recSent.reconcileSummary.actions[0].result, 'reconcile_confirmed_sent');
      assert.equal(hReSent.chromePool.isSlotAvailable('gemini-1'), false);
      assert.equal(hReSent.chromePool.getSlot('gemini-1').state, SLOT_STATES.BUSY);
      hReSent.gateway.destroy();

      // B1：专用错误横幅且无回复 -> reconcile_confirmed_failed
      const adapterReadonlyFail = createFakePageAdapter({
        readonlySnapshot: {
          url: 'https://gemini.google.com/app/simChat_task_inspect_chat_error_text_1',
          title: 'Gemini',
          bodyText: '发送失败',
          hasResponse: false,
          hasErrorBanner: true,
          errorBannerText: '发送失败',
          hasComposer: true,
        },
      });
      const hReFail = buildHarness({ gw: gw1, dataRoot: tmpInspect, runnerId: 'runner-inspect', pageAdapter: adapterReadonlyFail });
      const recFail = await hReFail.engine.registerAndReconcile();
      assert.equal(recFail.reconcileSummary.actions[0].result, 'reconcile_confirmed_failed');
      assert.equal(adapterReadonlyFail.state.clickCount, 0);
      assert.equal(gw1.tasks.get('task_inspect_chat_error_text').status, 'failed');
      assert.equal(gw1.privacyViolations.length, 0);
      hReFail.gateway.destroy();
    } finally {
      fs.rmSync(tmpInspect, { recursive: true, force: true });
    }
  } finally {
    await gw1.stop();
    await gw2.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('断点 2 & 断点 3：云端已 claim 重启锁定槽位跳过重派 + 网关已 complete 丢回执幂等与异内容必红 + expired/early_close 释放不炸心跳', async () => {
  const tmpRoot = makeTempDir('bp23');
  const gw = new MockGatewayServer({ expectedToken: 'bp-token' });
  await gw.start();
  try {
    const adapter1 = createFakePageAdapter();
    const h1 = buildHarness({ gw, dataRoot: tmpRoot, pageAdapter: adapter1 });
    await h1.engine.registerAndReconcile();
    gw.enqueueTask({ taskId: 'task_bp23', slotId: 'gemini-1', claimPrompt: '断点23口令' });

    const r1 = await h1.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(r1.outcome.status, 'prompt_sent_unconfirmed');
    assert.equal(adapter1.state.clickCount, 1);

    // 断点 2：云端已 claim_task，随后训练机 Runner 重启 -> 保持槽位 BUSY，跳过重派
    gw.simulateCloudClaim('task_bp23', 1);
    h1.gateway.destroy();

    const adapter2 = createFakePageAdapter();
    const h2 = buildHarness({ gw, dataRoot: tmpRoot, pageAdapter: adapter2 });
    const rec2 = await h2.engine.registerAndReconcile();
    assert.equal(rec2.reconcileSummary.actions[0].action, 'wait_or_hold_page');
    assert.equal(h2.chromePool.isSlotAvailable('gemini-1'), false);
    assert.equal(h2.chromePool.getSlot('gemini-1').state, SLOT_STATES.BUSY);
    assert.equal(adapter2.state.clickCount, 0);

    // 断点 3：同内容重提交幂等返同 result_id，异内容必红 RESULT_CONFLICT
    const c1 = gw.simulateCloudComplete('task_bp23', 1, '最终验收结果文本');
    const c2 = gw.simulateCloudComplete('task_bp23', 1, '最终验收结果文本');
    assert.equal(c2.idempotent, true);
    assert.equal(c2.result_id, c1.result_id);
    assert.throws(
      () => gw.simulateCloudComplete('task_bp23', 1, '被篡改的不同结果文本'),
      (err) => err.code === 'RESULT_CONFLICT',
    );

    // 验证 release_page 携带自由 reason（如 early_close / expired）不会炸崩心跳
    gw.queueReleasePage('runner-training-1', {
      task_id: 'task_bp23',
      lease_generation: 1,
      slot_id: 'gemini-1',
      reason: 'early_close',
    });
    await h2.engine.runHeartbeatOnce();
    assert.equal(h2.chromePool.isSlotAvailable('gemini-1'), true);
    assert.ok(h2.ledger.getChatUrl('task_bp23'));
    assert.equal(gw.privacyViolations.length, 0);
    h2.gateway.destroy();
  } finally {
    await gw.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('多轮 message_seq=1 独立门控、未放行续聊重启不误杀首轮任务、并发关页不留孤儿页与 follow_up 亲和必红', async () => {
  const tmpRoot = makeTempDir('multiturn');
  const tmpOther = makeTempDir('multiturn-other');
  const gw = new MockGatewayServer({ expectedToken: 'bp-token' });
  await gw.start();
  try {
    const adapter1 = createFakePageAdapter();
    const h1 = buildHarness({ gw, dataRoot: tmpRoot, pageAdapter: adapter1 });
    await h1.engine.registerAndReconcile();
    gw.enqueueTask({ taskId: 'task_mt', slotId: 'gemini-1', claimPrompt: '首轮口令' });

    await h1.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(h1.driver.getActivePageCount(), 1);
    assert.equal(adapter1.state.clickCount, 1);

    // 模拟：首轮 msg[0] 已放行，随后收到 msg[1] 续聊但在 begin_send 前落了意图就崩溃
    h1.ledger.recordIntent({
      taskId: 'task_mt',
      leaseGeneration: 1,
      slotId: 'gemini-1',
      slotFenceGen: 1,
      messageSeq: 1,
      opId: 'op_mt_unpermitted_m1',
      actionKind: 'steer',
    });
    // 重启对账：msg[0] 已放行，msg[1] 未放行网关返 RELEASE_PAGE(terminal_status: 'released') -> 绝不可误杀首轮任务！
    const recProtect = await h1.engine.reconcileOnReconnect();
    assert.equal(h1.driver.getActivePageCount(), 1, '未放行续聊对账释放绝不可误杀仍在途首轮任务页面');
    assert.equal(h1.ledger.listNonTerminalEntries().length, 1);
    assert.ok(recProtect.actions.some((a) => a.result === 'message_closed_task_preserved'));

    // 正常执行第 2 轮 steer（message_seq=2）+ 注入迟到旧代 release_page
    gw.queueSteer('runner-training-1', {
      task_id: 'task_mt',
      lease_generation: 1,
      message_seq: 2,
      op_id: 'op_mt_g1_m2',
      prompt: '第二轮纠偏追问',
    });
    gw.queueReleasePage('runner-training-1', {
      task_id: 'task_mt',
      lease_generation: 0,
      slot_id: 'gemini-1',
      reason: 'expired',
    });

    await h1.engine.runHeartbeatOnce({ waitForSteers: true });
    assert.equal(h1.driver.getActivePageCount(), 1);
    assert.equal(adapter1.state.clickCount, 2);
    assert.equal(adapter1.state.clicks[1].prompt, '第二轮纠偏追问');

    // 正常完成关页后，follow_up 重开本机 chat_url 续聊
    gw.simulateCloudComplete('task_mt', 1, '第一阶段成果');
    await h1.engine.runHeartbeatOnce();
    assert.equal(h1.driver.getActivePageCount(), 0);

    const savedChatUrl = h1.ledger.getChatUrl('task_mt');
    assert.ok(savedChatUrl);

    gw.enqueueTask({
      taskId: 'task_mt',
      slotId: 'gemini-1',
      actionKind: ACTION_KINDS.FOLLOW_UP,
      messageSeq: 3,
      claimPrompt: '关页后重开原对话续聊',
      pinnedRunnerId: 'runner-training-1',
    });
    const followRes = await h1.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(followRes.outcome.status, 'prompt_sent_unconfirmed');
    assert.equal(adapter1.state.clicks[2].chatUrl, savedChatUrl);

    // 并发竞态回归：handleLease 在 clickSend 期间同时到达 release_page，经串行队列后无孤儿页残留
    const tmpRace = makeTempDir('race');
    try {
      const adapterRace = createFakePageAdapter({ delayClickMs: 60 });
      const hRace = buildHarness({ gw, dataRoot: tmpRace, runnerId: 'runner-race', pageAdapter: adapterRace });
      await hRace.engine.registerAndReconcile();
      gw.assignSlotOwner('gemini-1', 'runner-race');
      gw.enqueueTask({ taskId: 'task_race_1', slotId: 'gemini-1', claimPrompt: '并发关页测试' });
      const pPull = hRace.engine.pullAndProcessOnce({ waitMs: 500 });
      await new Promise((r) => setTimeout(r, 20));
      gw.queueReleasePage('runner-race', { task_id: 'task_race_1', lease_generation: 1, slot_id: 'gemini-1', reason: 'cancelled' });
      const pHb = hRace.engine.runHeartbeatOnce();
      await Promise.all([pPull, pHb]);
      assert.equal(hRace.driver.getActivePageCount(), 0, '并发关页后绝不可残留孤儿页');
      assert.equal(hRace.chromePool.isSlotAvailable('gemini-1'), true);
      hRace.gateway.destroy();
    } finally {
      fs.rmSync(tmpRace, { recursive: true, force: true });
    }

    // 必红反例：缺失 chat_url 的 Runner 收到 follow_up 报 CHAT_URL_MISSING 且零点击
    const adapterOther = createFakePageAdapter();
    const hOther = buildHarness({
      gw,
      dataRoot: tmpOther,
      runnerId: 'runner-missing-url',
      pageAdapter: adapterOther,
    });
    await hOther.engine.registerAndReconcile();
    const missOutcome = await hOther.engine.handleLease({
      task_id: 'task_never_seen',
      lease_generation: 1,
      slot_id: 'gemini-1',
      slot_fence_gen: 1,
      action_kind: ACTION_KINDS.FOLLOW_UP,
      message_seq: 1,
      claim_prompt: '不应错开新对话',
    });
    assert.equal(missOutcome.status, 'failed');
    assert.equal(missOutcome.reasonCode, ERROR_CODES.CHAT_URL_MISSING);
    assert.equal(adapterOther.state.clickCount, 0);

    assert.equal(gw.privacyViolations.length, 0);
    h1.gateway.destroy();
    hOther.gateway.destroy();
  } finally {
    await gw.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpOther, { recursive: true, force: true });
  }
});

test('防双活互斥（slot_fence_gen）、dev_fallback 末拍 0 页心跳 + 关桥优雅退场与单槽风控隔离', async () => {
  const tmpTrain = makeTempDir('fence-train');
  const tmpDev = makeTempDir('fence-dev');
  const gw = new MockGatewayServer({ expectedToken: 'bp-token' });
  await gw.start();
  try {
    let devBridgeStopped = false;
    const devBridge = new LocalBridgeServer({
      host: '127.0.0.1',
      port: 0,
      getStatus: () => ({ ok: true }),
    });
    const bridgeAddr = await devBridge.start();

    const adapterDev = createFakePageAdapter();
    const hDev = buildHarness({
      gw,
      dataRoot: tmpDev,
      runnerId: 'runner-dev-fallback',
      machineRole: MACHINE_ROLES.DEV_FALLBACK,
      pageAdapter: adapterDev,
      hooks: {
        onDrainComplete: async () => {
          await devBridge.stop();
          devBridgeStopped = true;
        },
      },
    });
    await hDev.engine.registerAndReconcile();

    gw.assignSlotOwner('gemini-1', 'runner-dev-fallback');
    gw.enqueueTask({ taskId: 'task_fb_1', slotId: 'gemini-1', claimPrompt: '后备接管任务' });
    const fbRes = await hDev.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(fbRes.outcome.status, 'prompt_sent_unconfirmed');
    assert.equal(hDev.driver.getActivePageCount(), 1);

    const adapterTrain = createFakePageAdapter();
    const hTrain = buildHarness({
      gw,
      dataRoot: tmpTrain,
      runnerId: 'runner-training-1',
      machineRole: MACHINE_ROLES.TRAINING,
      pageAdapter: adapterTrain,
    });
    await hTrain.engine.registerAndReconcile();
    gw.setRunnerDrain('runner-dev-fallback', true);

    await hDev.engine.runHeartbeatOnce();
    assert.equal(hDev.engine.draining, true);
    assert.equal(devBridgeStopped, false);
    // 核实 heartbeat.active_leases 携带 page_open 与 has_chat_url 两个布尔值且不外传网址
    const devActiveHb = gw.runners.get('runner-dev-fallback').lastHeartbeat;
    assert.equal(devActiveHb.active_leases.length, 1);
    assert.equal(devActiveHb.active_leases[0].page_open, true);
    assert.equal(devActiveHb.active_leases[0].has_chat_url, true);

    // 核实网关下发 SESSION_RENEW_REQUIRED 时自动重注册并递增 session_gen
    const prevSessionGen = hTrain.engine.sessionGen;
    gw.requireSessionRenewOnce = true;
    const renewRes = await hTrain.engine.runHeartbeatOnce();
    assert.equal(renewRes.renewed, true);
    assert.equal(hTrain.engine.sessionGen, prevSessionGen + 1);

    const skipPull = await hDev.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(skipPull.pulled, false);
    assert.equal(skipPull.skippedReason, 'draining');

    gw.enqueueTask({ taskId: 'task_after_drain', slotId: 'gemini-1', claimPrompt: '排空后才该主训练机拉取' });
    const trainBlocked = await hTrain.engine.pullAndProcessOnce({ waitMs: 300 });
    assert.equal(trainBlocked.pulled, false);

    // 在途任务完成 -> dev_fallback 关页、补发末拍 browser_active_pages=0 心跳并关闭真实 LocalBridgeServer 退出
    gw.simulateCloudComplete('task_fb_1', 1, '后备成果');
    await hDev.engine.runHeartbeatOnce();
    assert.equal(hDev.driver.getActivePageCount(), 0);
    assert.equal(devBridgeStopped, true);

    // 核实网关已收到 browser_active_pages === 0 的末拍确认心跳（无需干等 60s 离线超时）
    const devFinalHb = gw.runners.get('runner-dev-fallback').lastHeartbeat;
    assert.equal(devFinalHb.counters.browser_active_pages, 0);
    assert.equal(devFinalHb.active_leases.length, 0);
    // 核实本地桥监听端口已关闭释放
    await assert.rejects(() => fetch(`http://${bridgeAddr.host}:${bridgeAddr.port}/health`));

    gw.assignSlotOwner('gemini-1', 'runner-training-1');
    const trainTakeover = await hTrain.engine.pullAndProcessOnce({ waitMs: 500 });
    assert.equal(trainTakeover.pulled, true);
    assert.equal(trainTakeover.lease.task_id, 'task_after_drain');

    // 单槽风控/重验仅熔断单槽，不影响其他槽位
    const adapterTwo = createFakePageAdapter({ authRedirectOnce: true });
    const tmpTwo = makeTempDir('twoslots');
    try {
      const hTwoSlots = buildHarness({
        gw,
        dataRoot: tmpTwo,
        runnerId: 'runner-two-slots',
        pageAdapter: adapterTwo,
        slots: [
          { slot_id: 'gemini-a', cdp_port: 19235, keep_warm: true },
          { slot_id: 'gemini-b', cdp_port: 19236, keep_warm: false },
        ],
      });
      await hTwoSlots.engine.registerAndReconcile();
      gw.enqueueTask({ taskId: 'task_slot_a', slotId: 'gemini-a', claimPrompt: '触发单槽熔断' });
      gw.enqueueTask({ taskId: 'task_slot_b', slotId: 'gemini-b', claimPrompt: '健康槽正常执行' });
      const resA = await hTwoSlots.engine.pullAndProcessOnce({ waitMs: 300 });
      assert.equal(resA.outcome.status, 'slot_paused');
      assert.equal(hTwoSlots.chromePool.getSlot('gemini-a').state, 'reauth_paused');
      assert.equal(hTwoSlots.chromePool.getSlot('gemini-b').state, 'ready');
      const resB = await hTwoSlots.engine.pullAndProcessOnce({ waitMs: 300 });
      assert.equal(resB.outcome.status, 'prompt_sent_unconfirmed');
      assert.equal(resB.lease.slot_id, 'gemini-b');
      hTwoSlots.gateway.destroy();
    } finally {
      fs.rmSync(tmpTwo, { recursive: true, force: true });
    }

    hDev.gateway.destroy();
    hTrain.gateway.destroy();
  } finally {
    await gw.stop();
    fs.rmSync(tmpTrain, { recursive: true, force: true });
    fs.rmSync(tmpDev, { recursive: true, force: true });
  }
});
