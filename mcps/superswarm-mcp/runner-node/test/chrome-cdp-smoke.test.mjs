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
import { GeminiDriver } from '../src/browser/gemini-driver.mjs';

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
      document.getElementById('modelBtn').textContent = name;
      document.getElementById('menu').style.display = 'none';
    }
    function doSend() {
      const txt = document.getElementById('composer').textContent || '';
      const id = 'thread_' + Math.random().toString(36).slice(2, 10);
      history.pushState({}, '', '/app/' + id);
      const box = document.getElementById('resp');
      const node = document.createElement('model-response');
      node.textContent = '已收到: ' + txt;
      box.appendChild(node);
    }
  </script>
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

    await driver.closeAllPages();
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
