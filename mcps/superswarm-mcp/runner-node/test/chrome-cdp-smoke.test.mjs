/**
 * Stage 2 真实系统 Chrome + 独立临时 Profile + CDP 19248 + 生产级 GeminiDriver 端到端冒烟实测。
 * 绝不触碰真实 Google/Gemini 账号，仅在临时目录与本地回环模拟 Gemini DOM 页面验证：
 * - ChromePool 隔离 UserDataDir 启动与 /json/version 就绪；
 * - 生产级 GeminiDriver + PlaywrightPageAdapter 双任务双 connectOverCDP 派单、DOM 二次核验与两阶段门控；
 * - releasePage(taskA) 调 browser.close() 绝不误关 taskB 页面与宿主 Chrome；
 * - openPage 导航异常不留僵尸 Tab；
 * - shutdownAll 回收后进程表残留为 0。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { detectChromeExecutable, loadConfig } from '../src/config.mjs';
import { ACTION_KINDS } from '../src/constants.mjs';
import { EventLogger } from '../src/storage/event-logger.mjs';
import { JobLauncher } from '../src/system/job-launcher.mjs';
import { ChromePool } from '../src/browser/chrome-pool.mjs';
import { GeminiDriver, PageGeneratingBusyError } from '../src/browser/gemini-driver.mjs';

function buildMockGeminiHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Local Smoke</title></head>
<body>
  <div>
    <button role="tab" aria-selected="false" onclick="setMode(this, '对话')">对话</button>
    <button role="tab" aria-selected="false" onclick="setMode(this, '任务')">任务</button>
  </div>
  <div>
    <button data-test-id="bard-mode-menu-button" id="modelBtn" onclick="document.getElementById('menu').style.display='block'">4 Hydrogen</button>
    <div id="menu" style="display:none">
      <button role="menuitem" onclick="setModel('4 Hydrogen')">4 Hydrogen</button>
      <button role="menuitem" onclick="setModel('4 Neon')">4 Neon</button>
      <button role="menuitem" onclick="setModel('4 Carbon')">4 Carbon</button>
    </div>
  </div>
  <div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div>
  <button aria-label="发送" id="sendBtn" onclick="doSend()">发送</button>
  <div id="resp"></div>
  <script>
    function setMode(btn, label) {
      document.querySelectorAll('[role="tab"]').forEach(el => el.setAttribute('aria-selected', 'false'));
      btn.setAttribute('aria-selected', 'true');
    }
    function setModel(name) {
      const label = document.getElementById('modelLabel');
      if (label) {
        label.textContent = name;
      } else {
        document.getElementById('modelBtn').textContent = name;
      }
      document.getElementById('menu').style.display = 'none';
    }
    let onboardAccepted = false;
    window.__clickedLog = [];
    function finishSend() {
      const txt = document.getElementById('composer').textContent || '';
      const id = 'thread_' + Math.random().toString(36).slice(2, 10);
      history.pushState({}, '', '/app/' + id);
      const box = document.getElementById('resp');
      const node = document.createElement('model-response');
      node.innerHTML = '已收到: ' + txt + \`
        <remy-confirmation-card-v2 id="gmailCard">
          <div>Gmail<br>要允许 Gemini 使用“send email”吗？</div>
          <button onclick="window.__clickedLog.push('gmail_always')">始终允许</button>
        </remy-confirmation-card-v2>
        <remy-confirmation-card-v2 id="ssCard">
          <div>Superswarm Mcp<br>要允许 Gemini 使用“claim task”吗？</div>
          <button onclick="window.__clickedLog.push('ss_deny')">不允许</button>
          <button onclick="window.__clickedLog.push('ss_once')">允许一次</button>
          <button onclick="window.__clickedLog.push('ss_always'); this.disabled=true;">始终允许</button>
        </remy-confirmation-card-v2>\`;
      box.appendChild(node);
      // 模拟 Google 随机弹出带暗色全屏遮罩的推广广告弹窗（挡住后台按钮）
      const backdrop = document.createElement('div');
      backdrop.className = 'cdk-overlay-backdrop cdk-overlay-dark-backdrop cdk-overlay-backdrop-showing';
      backdrop.id = 'promoBackdrop';
      backdrop.style.cssText = 'position:fixed;inset:0;z-index:9998;background:rgba(0,0,0,0.4);';
      const promo = document.createElement('div');
      promo.className = 'cdk-overlay-pane desktop-modal server-driven-modal gem-discovery-card-dialog-panel';
      promo.id = 'promoDlg';
      promo.style.cssText = 'position:fixed;top:20%;left:20%;z-index:9999;background:#fff;padding:16px;';
      promo.innerHTML = '<div>从邮件、日历和照片中快速获取信息</div><button onclick="window.__clickedLog.push(\\'promo_later\\'); document.getElementById(\\'promoDlg\\').remove(); document.getElementById(\\'promoBackdrop\\').remove();">以后再说</button><button onclick="window.__clickedLog.push(\\'promo_try\\')">立即体验</button>';
      document.body.appendChild(backdrop);
      document.body.appendChild(promo);
    }
    function doSend() {
      if (!onboardAccepted) {
        const dlg = document.createElement('div');
        dlg.setAttribute('role', 'dialog');
        dlg.id = 'onboardDlg';
        dlg.innerHTML = '<div>将任务交给 Gemini<br>为你量身定制任务</div><button>不用了</button><button onclick="onboardAccepted=true; document.getElementById(\\'onboardDlg\\').remove(); finishSend();">继续</button>';
        document.body.appendChild(dlg);
        return;
      }
      finishSend();
    }
  </script>
</body>
</html>`;
}

function buildDelayedGeminiHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Delayed Hydration Smoke</title></head>
<body>
  <!-- 复现真实世界隐蔽坑：排在 DOM 最前面的侧边栏历史对话标题含「发送/Send/模型」三点菜单按钮，以及「发送反馈」按钮，绝不可被 clickSend 或模型定位器误命中 -->
  <bard-sidenav>
    <nav class="side-navigation-content">
      <a class="gem-nav-list-item" href="/app/trap_history_1">
        <span>关于发送邮件与模型测试的记录</span>
        <button aria-haspopup="menu" class="mat-mdc-menu-trigger" aria-label="针对“发送邮件与模型测试”的更多选项" onclick="window.__trapClicked.push('sidenav_menu_zh')">⋮</button>
      </a>
      <a class="gem-nav-list-item" href="/app/trap_history_2">
        <span>Send benchmark &amp; model check</span>
        <button aria-haspopup="menu" class="mat-mdc-menu-trigger" aria-label="More options for Send benchmark model" onclick="window.__trapClicked.push('sidenav_menu_en')">⋮</button>
      </a>
      <button aria-label="发送反馈" onclick="window.__trapClicked.push('send_feedback')">发送反馈</button>
    </nav>
  </bard-sidenav>
  <button aria-haspopup="menu" class="mat-mdc-menu-trigger" aria-label="针对“发送消息”的菜单" onclick="window.__trapClicked.push('top_menu_trigger')">菜单</button>
  <input-container>
    <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
    <div id="hydration-root"></div>
    <button class="send-button" aria-label="发送" id="sendBtn" onclick="doSend()">发送</button>
  </input-container>
  <div id="resp"></div>
  <script>
    window.__trapClicked = [];
    function setMode(btn) {
      document.querySelectorAll('gem-segmented-button button').forEach(el => el.setAttribute('aria-pressed', 'false'));
      btn.setAttribute('aria-pressed', 'true');
    }
    function setModel(name) {
      const label = document.getElementById('modelLabel');
      if (label) {
        label.textContent = name;
      } else {
        document.getElementById('modelBtn').textContent = name;
      }
      document.getElementById('menu').style.display = 'none';
    }
    let onboardAccepted = false;
    window.__clickedLog = [];
    function finishSend() {
      const txt = document.getElementById('composer').textContent || '';
      const id = 'thread_' + Math.random().toString(36).slice(2, 10);
      history.pushState({}, '', '/app/' + id);
      const box = document.getElementById('resp');
      const node = document.createElement('model-response');
      node.innerHTML = '已收到: ' + txt + \`
        <remy-confirmation-card-v2 id="gmailCard">
          <div>Gmail<br>要允许 Gemini 使用“send email”吗？</div>
          <button onclick="window.__clickedLog.push('gmail_always')">始终允许</button>
        </remy-confirmation-card-v2>
        <remy-confirmation-card-v2 id="ssCard">
          <div>Superswarm Mcp<br>要允许 Gemini 使用“claim task”吗？</div>
          <button onclick="window.__clickedLog.push('ss_deny')">不允许</button>
          <button onclick="window.__clickedLog.push('ss_once')">允许一次</button>
          <button onclick="window.__clickedLog.push('ss_always'); this.disabled=true;">始终允许</button>
        </remy-confirmation-card-v2>\`;
      box.appendChild(node);
      // 模拟 Google 随机弹出带暗色全屏遮罩的推广广告弹窗（挡住后台按钮）
      const backdrop = document.createElement('div');
      backdrop.className = 'cdk-overlay-backdrop cdk-overlay-dark-backdrop cdk-overlay-backdrop-showing';
      backdrop.id = 'promoBackdrop';
      backdrop.style.cssText = 'position:fixed;inset:0;z-index:9998;background:rgba(0,0,0,0.4);';
      const promo = document.createElement('div');
      promo.className = 'cdk-overlay-pane desktop-modal server-driven-modal gem-discovery-card-dialog-panel';
      promo.id = 'promoDlg';
      promo.style.cssText = 'position:fixed;top:20%;left:20%;z-index:9999;background:#fff;padding:16px;';
      promo.innerHTML = '<div>从邮件、日历和照片中快速获取信息</div><button onclick="window.__clickedLog.push(\\'promo_later\\'); document.getElementById(\\'promoDlg\\').remove(); document.getElementById(\\'promoBackdrop\\').remove();">以后再说</button><button onclick="window.__clickedLog.push(\\'promo_try\\')">立即体验</button>';
      document.body.appendChild(backdrop);
      document.body.appendChild(promo);
    }
    function doSend() {
      if (!onboardAccepted) {
        const dlg = document.createElement('div');
        dlg.setAttribute('role', 'dialog');
        dlg.id = 'onboardDlg';
        dlg.innerHTML = '<div>将任务交给 Gemini<br>为你量身定制任务</div><button>不用了</button><button onclick="onboardAccepted=true; document.getElementById(\\'onboardDlg\\').remove(); finishSend();">继续</button>';
        document.body.appendChild(dlg);
        return;
      }
      finishSend();
    }
    setTimeout(() => {
      document.getElementById('hydration-root').innerHTML = \`
        <div class="gem-segmented-button-row-channel">
          <gem-segmented-button><button class="gem-segmented-button-action" aria-pressed="true" onclick="setMode(this)">对话</button></gem-segmented-button>
          <gem-segmented-button><button class="gem-segmented-button-action" aria-pressed="false" onclick="setMode(this)">任务</button></gem-segmented-button>
        </div>
        <div>
          <button class="input-area-switch" aria-label="打开模式选择器，当前模式为“Neon”" id="modelBtn" onclick="document.getElementById('menu').style.display='block'"><span id="modelLabel">Neon</span><mat-icon aria-hidden="true">keyboard_arrow_down</mat-icon></button>
          <div id="menu" style="display:none">
            <gem-menu-item role="menuitemradio" onclick="setModel('Hydrogen')">日常帮助 4 Hydrogen</gem-menu-item>
            <gem-menu-item role="menuitemradio" onclick="setModel('Neon')">更深入的分析 4 Neon</gem-menu-item>
            <gem-menu-item role="menuitemradio" onclick="setModel('Carbon')">代码和复杂工作 4 Carbon</gem-menu-item>
          </div>
        </div>\`;
    }, 800);
  </script>
</body>
</html>`;
}

function buildGeneratingBusyHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Generating Smoke</title></head>
<body>
  <user-query>之前的任务提示词</user-query>
  <model-response>正在推理计算中...</model-response>
  <input-container>
    <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
    <div id="actionSlot"></div>
  </input-container>
  <script>
    setTimeout(() => {
      document.getElementById('actionSlot').innerHTML =
        '<button class="send-button stop" aria-label="停止回答" style="width:36px;height:36px;"><span class="stop-icon">■</span></button>';
    }, 300);
  </script>
</body>
</html>`;
}

function buildIdleWithHiddenStopHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Idle Hidden Stop Smoke</title></head>
<body>
  <nav><button style="width:80px;height:24px;">Stop</button></nav>
  <user-query>上一轮对话</user-query>
  <model-response>已完成回复<button aria-label="停止朗读" style="width:80px;height:24px;">停止朗读</button></model-response>
  <input-container>
    <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
    <button class="send-button stop" aria-label="停止回答" style="display:none;"><span class="stop-icon">■</span></button>
    <button aria-label="发送" id="sendBtn" onclick="document.getElementById('resp').textContent='sent'">发送</button>
  </input-container>
  <div id="resp"></div>
</body>
</html>`;
}

test('生产级 GeminiDriver 驱动真实系统 Chrome CDP 19248：双任务隔离、关单页不误杀他页、异常无僵尸 Tab 与退出零残留', async (t) => {
  const chromeExe = detectChromeExecutable();
  if (!fs.existsSync(chromeExe)) {
    t.skip('未检测到系统 Chrome，跳过真实 Chrome CDP 冒烟测试');
    return;
  }

  try {
    await import('playwright-core');
  } catch {
    t.skip('当前尚未安装 playwright-core，跳过 CDP 附着测试');
    return;
  }

  const marker = `superswarm_cdp_smoke_${process.pid}_${Date.now()}`;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${marker}-`));
  const htmlServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url && req.url.startsWith('/delayed')) {
      res.end(buildDelayedGeminiHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_generating_busy')) {
      res.end(buildGeneratingBusyHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_idle_with_hidden_stop')) {
      res.end(buildIdleWithHiddenStopHtml());
      return;
    }
    res.end(buildMockGeminiHtml());
  });
  await new Promise((resolve) => htmlServer.listen(0, '127.0.0.1', resolve));
  const { port: htmlPort } = htmlServer.address();
  const mockBaseUrl = `http://127.0.0.1:${htmlPort}/app`;

  const config = loadConfig({
    dataRoot: tmpRoot,
    chromePath: chromeExe,
    geminiBaseUrl: mockBaseUrl,
    slots: [{ slot_id: 'smoke-1', cdp_port: 19248, keep_warm: true }],
  });
  const eventLogger = new EventLogger({ filePath: config.paths.eventLogPath });
  const jobLauncher = new JobLauncher({ eventLogger });
  const pool = new ChromePool({ config, jobLauncher, eventLogger });
  const driver = new GeminiDriver({ config, chromePool: pool, eventLogger });

  const listPageTargets = async () => {
    const resp = await fetch('http://127.0.0.1:19248/json/list');
    const arr = await resp.json();
    return arr.filter((x) => x.type === 'page');
  };

  try {
    // 1. 生产级 GeminiDriver 分别派发 taskA 与 taskB（各自 connectOverCDP + 真实模式/模型 DOM 二次核验 + 门控点击）
    const resA = await driver.executeDispatch({
      slotId: 'smoke-1',
      taskId: 'task_smoke_a',
      leaseGeneration: 1,
      messageSeq: 0,
      actionKind: ACTION_KINDS.NEW_CHAT,
      mode: 'task',
      model: '4_neon',
      prompt: '实测任务A口令',
      beforeClickSend: async () => ({ permitGranted: true }),
    });
    assert.equal(resA.sent, true);
    assert.match(resA.chatUrl, /\/app\/thread_/);

    const resB = await driver.executeDispatch({
      slotId: 'smoke-1',
      taskId: 'task_smoke_b',
      leaseGeneration: 1,
      messageSeq: 0,
      actionKind: ACTION_KINDS.NEW_CHAT,
      mode: 'chat',
      model: '4_carbon',
      prompt: '实测任务B口令',
      beforeClickSend: async () => ({ permitGranted: true }),
    });
    assert.equal(resB.sent, true);
    assert.match(resB.chatUrl, /\/app\/thread_/);
    assert.notEqual(resA.chatUrl, resB.chatUrl);
    assert.equal(driver.getActivePageCount(), 2);

    // 2. 释放 taskA（会调 page.close + browser.close）绝不误关宿主 Chrome 或 taskB 的页面
    assert.equal(await driver.releasePage('task_smoke_a'), true);
    assert.equal(driver.getActivePageCount(), 1);
    assert.equal(driver.hasActivePage('task_smoke_b'), true);

    // 验证 taskB 页面依然鲜活且可继续在线 steer 追问
    const steerB = await driver.sendSteerOnActivePage({
      taskId: 'task_smoke_b',
      messageSeq: 1,
      prompt: '实测任务B续聊追问',
      beforeClickSend: async () => ({ permitGranted: true }),
    });
    assert.equal(steerB.sent, true);

    // 3. 验证只读复查不留多余标签页且能精准命中已发送指令片段
    const pagesBeforeInspect = (await listPageTargets()).length;
    const inspectRes = await driver.inspectReadonlyChatUrl({
      slotId: 'smoke-1',
      chatUrl: resB.chatUrl,
      expectedPromptSnippet: '实测任务B',
    });
    assert.ok(['confirmed_sent', 'unknown'].includes(inspectRes.outcome));
    assert.equal((await listPageTargets()).length, pagesBeforeInspect);

    // 4. 验证门控被拒时不点击并自动关闭临时页，不留僵尸 Tab
    const pagesBeforeDeny = (await listPageTargets()).length;
    const denyRes = await driver.executeDispatch({
      slotId: 'smoke-1',
      taskId: 'task_smoke_deny',
      leaseGeneration: 1,
      messageSeq: 0,
      actionKind: ACTION_KINDS.NEW_CHAT,
      mode: 'task',
      model: '4_hydrogen',
      prompt: '被拒不应发送',
      beforeClickSend: async () => ({ permitGranted: false, reason: 'task_cancelled' }),
    });
    assert.equal(denyRes.sent, false);
    assert.equal((await listPageTargets()).length, pagesBeforeDeny);

    // 5. 验证延迟 800ms 异步水合 + 首次任务引导「继续」+ 白名单工具卡自动点「始终允许」（绝不误点 Gmail 卡）
    const delayedDriver = new GeminiDriver({
      config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/delayed`, approvalWatcherIntervalMs: 300 },
      chromePool: pool,
      eventLogger,
    });
    try {
      let capturedObservedInBeginSend = null;
      const delayedRes = await delayedDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_delayed_hydration',
        leaseGeneration: 1,
        messageSeq: 0,
        actionKind: ACTION_KINDS.NEW_CHAT,
        mode: 'task',
        model: '4_carbon',
        prompt: '延迟水合验证口令',
        beforeClickSend: async ({ observedRuntime } = {}) => {
          capturedObservedInBeginSend = observedRuntime;
          return { permitGranted: true };
        },
      });
      assert.equal(delayedRes.sent, true);
      assert.match(delayedRes.chatUrl, /\/app\/thread_/);
      assert.deepEqual(capturedObservedInBeginSend, { model: '4_carbon', mode: 'task' });
      assert.deepEqual(delayedRes.observedRuntime, { model: '4_carbon', mode: 'task' });

      // 等待后台白名单观察器先自动点掉 Google 推广广告弹窗「以后再说」，再自动点 Superswarm Mcp「始终允许」（绝不碰 Gmail/立即体验）
      await new Promise((r) => setTimeout(r, 1500));
      const activeEntry = delayedDriver.activePages.get('task_smoke_delayed_hydration');
      const trapClicked = await activeEntry.page.evaluate(() => window.__trapClicked || []);
      assert.deepEqual(trapClicked, [], `严禁误点侧边栏历史对话三点菜单或发送反馈按钮，实测=${JSON.stringify(trapClicked)}`);
      const clickedLog = await activeEntry.page.evaluate(() => window.__clickedLog || []);
      assert.ok(clickedLog.includes('promo_later'), `应自动关闭 Google 推广弹窗，实测=${JSON.stringify(clickedLog)}`);
      assert.ok(!clickedLog.includes('promo_try'), `严禁点击推广弹窗立即体验，实测=${JSON.stringify(clickedLog)}`);
      assert.ok(clickedLog.includes('ss_always'), `清掉广告后应自动点击 Superswarm Mcp 始终允许，实测=${JSON.stringify(clickedLog)}`);
      assert.ok(!clickedLog.includes('gmail_always'), `严禁误点非白名单 Gmail 卡片，实测=${JSON.stringify(clickedLog)}`);
    } finally {
      await delayedDriver.closeAllPages().catch(() => {});
    }

    await driver.closeAllPages();

    // 6. 高频 5 轮「开页 -> 发单 -> 早关页」循环：实证 Chrome Tab 数量恒定为 1（仅 about:blank），零窗口累积、零句柄泄漏
    const baselinePages = (await listPageTargets()).length;
    assert.equal(baselinePages, 1, `循环压测基线应仅剩 1 个 about:blank 占位页，实测=${baselinePages}`);
    for (let round = 1; round <= 5; round += 1) {
      const tid = `task_rapid_ec_${round}`;
      const r = await driver.executeDispatch({
        slotId: 'smoke-1',
        taskId: tid,
        leaseGeneration: 1,
        messageSeq: 0,
        actionKind: ACTION_KINDS.NEW_CHAT,
        mode: 'task',
        model: '4_carbon',
        prompt: `高频早关页第 ${round} 轮`,
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      assert.equal(r.sent, true);
      assert.equal(driver.getActivePageCount(), 1);
      assert.equal(await driver.releasePage(tid), true);
      assert.equal(driver.getActivePageCount(), 0);
      const afterPages = (await listPageTargets()).length;
      assert.equal(afterPages, 1, `第 ${round} 轮早关页后 Chrome Tab 必须回落为 1（零累积），实测=${afterPages}`);
    }

    // 7. 真实 Chrome DOM 实证 follow_up 生成态防误杀：
    //    7A) 延迟 300ms 亮出可见「停止回答」按钮 -> 必抛 PageGeneratingBusyError、0 次调 beforeClickSend、秒关探查 Tab 归回 1 页；
    //    7B) 含隐藏 display:none Stop、侧边栏 nav Stop 与「停止朗读」按钮 -> 绝不误报、正常发送且 observedRuntime=null。
    let busyBeginSendCalls = 0;
    await assert.rejects(
      () => driver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_busy_fu',
        leaseGeneration: 1,
        messageSeq: 1,
        actionKind: ACTION_KINDS.FOLLOW_UP,
        chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_generating_busy`,
        prompt: '不应发送的续聊',
        beforeClickSend: async () => {
          busyBeginSendCalls += 1;
          return { permitGranted: true };
        },
      }),
      PageGeneratingBusyError,
    );
    assert.equal(busyBeginSendCalls, 0, '真实 Chrome 检测到可见停止回答按钮时绝不可调 beforeClickSend');
    assert.equal(driver.hasActivePage('task_smoke_busy_fu'), false);
    assert.equal((await listPageTargets()).length, 1, '拦截生成态后必须秒关探查 Tab 回落至 1 页');

    let idleFuObserved = 'unset';
    const idleFuRes = await driver.executeDispatch({
      slotId: 'smoke-1',
      taskId: 'task_smoke_idle_hidden_stop',
      leaseGeneration: 1,
      messageSeq: 1,
      actionKind: ACTION_KINDS.FOLLOW_UP,
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_idle_with_hidden_stop`,
      prompt: '隐藏停止图标绝不应误杀的正常续聊',
      beforeClickSend: async ({ observedRuntime } = {}) => {
        idleFuObserved = observedRuntime;
        return { permitGranted: true };
      },
    });
    assert.equal(idleFuRes.sent, true);
    assert.equal(idleFuObserved, null, 'follow_up 不得伪造 observedRuntime');
    assert.equal(idleFuRes.observedRuntime, null);
    assert.equal(await driver.releasePage('task_smoke_idle_hidden_stop'), true);
    assert.equal((await listPageTargets()).length, 1);
  } finally {
    await driver.closeAllPages().catch(() => {});
    await pool.shutdownAll();
    await new Promise((resolve) => htmlServer.close(resolve));
    await new Promise((r) => setTimeout(r, 600));

    if (process.platform === 'win32') {
      const remaining = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' }).Count`,
        ],
        { encoding: 'utf8', windowsHide: true },
      ).trim();
      assert.equal(Number.parseInt(remaining || '0', 10), 0, `shutdownAll 后仍残留 ${remaining} 个 Chrome 进程`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
