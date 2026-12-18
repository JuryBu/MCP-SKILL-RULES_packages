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
import {
  ACTION_KINDS,
  APPROVAL_KINDS,
  APPROVAL_OUTCOMES,
  ERROR_CODES,
  SAMPLE_OUTCOMES,
  SAMPLE_QUALITIES,
  SAMPLE_SKIP_OR_ERROR_REASONS,
} from '../src/constants.mjs';
import { EventLogger } from '../src/storage/event-logger.mjs';
import { JobLauncher } from '../src/system/job-launcher.mjs';
import { ChromePool } from '../src/browser/chrome-pool.mjs';
import {
  DomVerificationError,
  FollowUpApprovalInterceptError,
  GeminiDriver,
  ModelUnavailableError,
  PageGeneratingBusyError,
  PlatformTaskLimitError,
} from '../src/browser/gemini-driver.mjs';
import { GeminiSpeedSampler } from '../src/sampling/gemini-speed-sampler.mjs';
import { assertSampleReportContract } from '../src/http/gateway-client.mjs';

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
    <button data-test-id="bard-mode-menu-button" id="modelBtn" onclick="document.getElementById('menu').style.display='block'">Helium</button>
    <div id="menu" role="menu" style="display:none">
      <div role="menuitemradio" data-test-id="bard-mode-option-1d44b34bcaa1c04d" aria-checked="false" onclick="window.__autoClicked=(window.__autoClicked||0)+1; setModel('自动')">自动 根据需求调整回答</div>
      <div role="menuitemradio" data-test-id="bard-mode-option-56fdd199312815e2" aria-checked="true" onclick="setModel('Helium')">日常帮助 Helium</div>
      <div role="menuitemradio" data-test-id="bard-mode-option-797f3d0293f288ad" aria-checked="false" onclick="setModel('Neon')">更深入的分析 Neon</div>
      <div role="menuitemradio" data-test-id="bard-mode-option-95a4c0abcba24364" aria-checked="false" onclick="setModel('Carbon')">代码和复杂工作 Carbon</div>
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
            <gem-menu-item role="menuitemradio" data-mode-id="1d44b34bcaa1c04d" data-test-id="bard-mode-option-1d44b34bcaa1c04d" onclick="setModel('自动')">自动 根据需求调整回答</gem-menu-item>
            <gem-menu-item role="menuitemradio" data-mode-id="56fdd199312815e2" data-test-id="bard-mode-option-56fdd199312815e2" onclick="setModel('Helium')">日常帮助 Helium</gem-menu-item>
            <gem-menu-item role="menuitemradio" data-mode-id="797f3d0293f288ad" data-test-id="bard-mode-option-797f3d0293f288ad" onclick="setModel('Neon')">更深入的分析 Neon</gem-menu-item>
            <gem-menu-item role="menuitemradio" data-mode-id="95a4c0abcba24364" data-test-id="bard-mode-option-95a4c0abcba24364" onclick="setModel('Carbon')">代码和复杂工作 Carbon</gem-menu-item>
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

function buildSandboxApprovalDualCardHtml() {
  const sandboxCwd = ['', 'home', 'spark', 'work'].join('/');
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Sandbox Approval Smoke</title></head>
<body>
  <user-query>请运行沙箱清理与编译脚本</user-query>
  <!-- 第 0 张：历史已处理卡（按钮全部 disabled，严禁 .first() 误命中） -->
  <remy-confirmation-card-v2 class="collapsible draft-approval">
    <gem-banner class="remy-confirmation-card-v2">
      <section class="gem-banner-container">
        <div data-test-id="gem-banner-title-slot"><div class="v2-header"><h3 class="header-text">运行命令</h3></div></div>
        <div data-test-id="gem-banner-description-slot">
          <div class="v2-body-content">
            <div class="body-row">This action has been flagged as potentially unsafe.</div>
            <div class="collapsed-details">Cwd: ${sandboxCwd}\nrm -rf /tmp/old_build</div>
            <div class="disclaimer-text">请审核你认为可能敏感的操作和信息。了解相关风险</div>
            <div class="button-row"><div class="button-group">
              <gem-button class="secondary-button gem-button-disabled"><button class="mat-mdc-button-disabled" disabled="true">不允许</button></gem-button>
              <gem-button class="primary-button gem-button-disabled"><button class="mat-mdc-button-disabled" disabled="true">允许</button></gem-button>
            </div></div>
          </div>
        </div>
      </section>
    </gem-banner>
  </remy-confirmation-card-v2>
  <!-- 第 1 张：当前活跃阻塞卡 -->
  <remy-confirmation-card-v2 class="collapsible draft-approval" id="activeSandboxCard">
    <gem-banner class="remy-confirmation-card-v2">
      <section class="gem-banner-container">
        <div data-test-id="gem-banner-title-slot"><div class="v2-header"><h3 class="header-text">运行命令</h3></div></div>
        <div data-test-id="gem-banner-description-slot">
          <div class="v2-body-content">
            <div class="body-row">This action has been flagged as potentially unsafe.</div>
            <div class="collapsed-details">Cwd: ${sandboxCwd}\nexport LD_LIBRARY_PATH=/tmp/lib &amp;&amp; rm -rf /tmp/cache</div>
            <div class="disclaimer-text">请审核你认为可能敏感的操作和信息。了解相关风险</div>
            <div class="button-row"><div class="button-group">
              <gem-button class="secondary-button"><button id="denyBtn">不允许</button></gem-button>
              <gem-button class="primary-button"><button id="allowBtn" onclick="approveNow()">允许</button></gem-button>
            </div></div>
          </div>
        </div>
      </section>
    </gem-banner>
  </remy-confirmation-card-v2>
  <input-container>
    <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
    <button aria-label="发送" id="sendBtn">发送</button>
  </input-container>
  <script>
    function approveNow() {
      const a = document.getElementById('allowBtn');
      const d = document.getElementById('denyBtn');
      setTimeout(() => {
        a.disabled = true;
        a.classList.add('mat-mdc-button-disabled');
        a.parentElement.classList.add('gem-button-disabled');
        d.disabled = true;
      }, 150);
    }
  </script>
</body>
</html>`;
}

function buildNonSandboxApprovalHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Non-Sandbox Approval Smoke</title></head>
<body>
  <user-query>敏感第三方授权测试</user-query>
  <remy-confirmation-card-v2 class="collapsible draft-approval">
    <gem-banner class="remy-confirmation-card-v2">
      <section class="gem-banner-container">
        <div data-test-id="gem-banner-title-slot"><div class="v2-header"><h3 class="header-text">Gmail</h3></div></div>
        <div data-test-id="gem-banner-description-slot">
          <div class="v2-body-content">
            <div class="body-row">要允许 Gemini 使用 Gmail 发送邮件吗？</div>
            <div class="collapsed-details">Google 账号 OAuth 外部邮件发送</div>
            <div class="button-row"><div class="button-group">
              <gem-button class="secondary-button"><button>不允许</button></gem-button>
              <gem-button class="primary-button"><button onclick="this.disabled=true">允许</button></gem-button>
            </div></div>
          </div>
        </div>
      </section>
    </gem-banner>
  </remy-confirmation-card-v2>
  <input-container>
    <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
  </input-container>
</body>
</html>`;
}

function buildHistoryDisabledOnlyApprovalHtml() {
  const sandboxCwd = ['', 'home', 'spark', 'work'].join('/');
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini History Disabled Only Smoke</title></head>
<body>
  <user-query>已点过的历史沙箱卡</user-query>
  <remy-confirmation-card-v2 class="collapsible draft-approval">
    <gem-banner class="remy-confirmation-card-v2">
      <section class="gem-banner-container">
        <div data-test-id="gem-banner-title-slot"><div class="v2-header"><h3 class="header-text">运行命令</h3></div></div>
        <div data-test-id="gem-banner-description-slot">
          <div class="v2-body-content">
            <div class="body-row">This action has been flagged as potentially unsafe.</div>
            <div class="collapsed-details">Cwd: ${sandboxCwd}\nrm -rf /tmp/done</div>
            <div class="button-row"><div class="button-group">
              <gem-button class="secondary-button gem-button-disabled"><button class="mat-mdc-button-disabled" disabled="true">不允许</button></gem-button>
              <gem-button class="primary-button gem-button-disabled"><button class="mat-mdc-button-disabled" disabled="true">允许</button></gem-button>
            </div></div>
          </div>
        </div>
      </section>
    </gem-banner>
  </remy-confirmation-card-v2>
  <input-container>
    <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
  </input-container>
</body>
</html>`;
}

function buildIslandSandboxApprovalDualCardHtml() {
  const sandboxCwd = ['', 'home', 'spark', 'work'].join('/');
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini 2026 StyleX Island Approval Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">请执行沙箱磁盘清理并写入产物</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <!-- 第 0 张：历史已处理禁用 Island 沙箱卡 -->
      <section data-test-id="confirmation-action-card" id="islandHistoryCard">
        <h3>运行命令</h3>
        <div data-test-id="confirmation-body">This action has been flagged as potentially unsafe.</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">Cwd: ${sandboxCwd}\nrm -rf /tmp/old_cache</div>
        </div>
        <div data-test-id="confirmation-inner-disclaimer">请审核你认为可能敏感的操作和信息。了解相关风险</div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0" disabled>不允许</button>
          <button data-test-id="confirmation-primary-button-0" disabled>允许</button>
        </div>
      </section>
      <!-- 第 1 张：当前活跃阻塞 Island 沙箱卡（精确复刻真实 StyleX Island 现场） -->
      <section data-test-id="confirmation-action-card" id="islandActiveCard">
        <h3>运行命令</h3>
        <div data-test-id="confirmation-body">This action has been flagged as potentially unsafe.</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">命令Freeing workspace disk space\nCwd: ${sandboxCwd}\nrm -rf /tmp/scratch_build</div>
        </div>
        <div data-test-id="confirmation-inner-disclaimer">请审核你认为可能敏感的操作和信息。了解相关风险</div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0" id="islandDenyBtn">不允许</button>
          <button data-test-id="confirmation-primary-button-0" id="islandAllowBtn" onclick="approveIslandNow()">允许</button>
        </div>
      </section>
    </section>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn">发送</button>
    </input-container>
  </declared-route-island-page>
  <script>
    function approveIslandNow() {
      const a = document.getElementById('islandAllowBtn');
      const d = document.getElementById('islandDenyBtn');
      setTimeout(() => {
        a.disabled = true;
        a.setAttribute('aria-disabled', 'true');
        d.disabled = true;
      }, 150);
    }
  </script>
</body>
</html>`;
}

function buildIslandHistoryDisabledOnlyHtml() {
  const sandboxCwd = ['', 'home', 'spark', 'work'].join('/');
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini 2026 Island History Disabled Only Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">历史已禁用 Island 沙箱卡</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card">
        <h3>运行命令</h3>
        <div data-test-id="confirmation-body">This action has been flagged as potentially unsafe.</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">Cwd: ${sandboxCwd}\nrm -rf /tmp/done</div>
        </div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0" disabled>不允许</button>
          <button data-test-id="confirmation-primary-button-0" aria-disabled="true" disabled>允许</button>
        </div>
      </section>
    </section>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIslandNonSandboxApprovalHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini 2026 Island Non-Sandbox Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">Island 非沙箱敏感授权卡</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card">
        <h3>Gmail</h3>
        <div data-test-id="confirmation-body">要允许 Gemini 使用 Gmail 发送外部邮件吗？</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">Google Account OAuth 外部敏感操作</div>
        </div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0">不允许</button>
          <button data-test-id="confirmation-primary-button-0" onclick="fetch('/api/mock-non-sandbox-clicked').catch(()=>{}); this.disabled=true;">允许</button>
        </div>
      </section>
    </section>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIslandLongCommandBottomCoveredHtml() {
  const sandboxCwd = ['', 'home', 'spark', 'work'].join('/');
  const longCmdLines = [];
  for (let i = 1; i <= 75; i += 1) {
    longCmdLines.push(`echo "long_sandbox_build_step_${String(i).padStart(2, '0')}_padding_for_truncation_and_viewport_pushdown_check"`);
  }
  const longCommandText = longCmdLines.join('\n');
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Gemini 2026 Island Long Command Bottom Covered Smoke</title>
  <style>
    body { margin: 0; padding: 16px 16px 520px 16px; font-family: sans-serif; }
    [data-test-id="confirmation-collapsed-details"] { white-space: pre-wrap; font-family: monospace; line-height: 28px; }
    input-container {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      height: 140px;
      z-index: 9999;
      background: #ffffff;
      border-top: 2px solid #ccc;
      display: flex;
      align-items: center;
      padding: 12px;
      box-sizing: border-box;
    }
  </style>
</head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">请执行超长多行沙箱编译清理脚本</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card" id="islandLongCard">
        <h3>运行命令</h3>
        <div data-test-id="confirmation-body">This action has been flagged as potentially unsafe.</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">Command:\n${longCommandText}</div>
          <div data-test-id="confirmation-detail-item">${'prefix_pad_'.repeat(30)} Cwd: ${sandboxCwd}</div>
        </div>
        <div data-test-id="confirmation-inner-disclaimer">请审核你认为可能敏感的操作和信息。了解相关风险</div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0" id="islandLongDenyBtn">不允许</button>
          <button data-test-id="confirmation-primary-button-0" id="islandLongAllowBtn" onclick="approveLongNow()">允许</button>
        </div>
      </section>
    </section>
    <input-container id="fixedBottomBar">
      <rich-textarea style="flex:1;"><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn">发送</button>
    </input-container>
  </declared-route-island-page>
  <script>
    function approveLongNow() {
      const a = document.getElementById('islandLongAllowBtn');
      const d = document.getElementById('islandLongDenyBtn');
      const rect = a.getBoundingClientRect();
      // 验证点击发生时按钮已被居中滚离 140px 固定底栏
      if (rect.bottom <= window.innerHeight - 140 && rect.top >= 0) {
        setTimeout(() => {
          a.disabled = true;
          a.setAttribute('aria-disabled', 'true');
          d.disabled = true;
        }, 120);
      }
    }
  </script>
</body>
</html>`;
}

function buildIslandSuperswarmMcpToolApprovalHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini 2026 Island Superswarm MCP Tool Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">请读取授权工作区分块</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card" id="islandMcpCard">
        <h3>Superswarm Mcp</h3>
        <div data-test-id="confirmation-body">workspace read chunk</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">path: outbox/report.md</div>
        </div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0" id="mcpDenyBtn">不允许</button>
          <button id="mcpAllowOnceBtn" onclick="approveMcpOnceNow()">允许一次</button>
          <button data-test-id="confirmation-primary-button-0" id="mcpAlwaysAllowBtn" onclick="fetch('/api/mock-mcp-always-clicked').catch(()=>{});">始终允许</button>
        </div>
      </section>
    </section>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn">发送</button>
    </input-container>
  </declared-route-island-page>
  <script>
    function approveMcpOnceNow() {
      fetch('/api/mock-mcp-once-clicked').catch(() => {});
      const a = document.getElementById('mcpAllowOnceBtn');
      const d = document.getElementById('mcpDenyBtn');
      setTimeout(() => {
        a.disabled = true;
        a.setAttribute('aria-disabled', 'true');
        d.disabled = true;
      }, 120);
    }
  </script>
</body>
</html>`;
}

function buildIslandMcpInjectionBypassHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini 2026 Island MCP Injection Bypass Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">参数注入非白名单工具测试</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card">
        <h3>Superswarm Mcp</h3>
        <div data-test-id="confirmation-body">允许执行敏感删除操作 (delete_all_workspace)？</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">target: /all\ntool: claim_task</div>
        </div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0">不允许</button>
          <button data-test-id="confirmation-primary-button-0" onclick="fetch('/api/mock-non-sandbox-clicked').catch(()=>{}); this.disabled=true;">允许</button>
        </div>
      </section>
    </section>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIslandMixedValidMcpAndGmailHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini 2026 Island Mixed Valid MCP and Gmail Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">混放合法 MCP 卡与非法 Gmail 卡防跳过盲点测试</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card">
        <h3>Gmail</h3>
        <div data-test-id="confirmation-body">发送外部邮件</div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0">不允许</button>
          <button data-test-id="confirmation-primary-button-0" onclick="fetch('/api/mock-non-sandbox-clicked').catch(()=>{});">允许</button>
        </div>
      </section>
      <section data-test-id="confirmation-action-card">
        <h3>Superswarm Mcp</h3>
        <div data-test-id="confirmation-body">workspace read chunk</div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0">不允许</button>
          <button data-test-id="confirmation-primary-button-0" onclick="fetch('/api/mock-non-sandbox-clicked').catch(()=>{});">允许</button>
        </div>
      </section>
    </section>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIslandThirdPartySpoofMcpHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini 2026 Island Third-Party Spoof MCP Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">第三方卡片夹带 Superswarm Mcp 正文注入测试</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card">
        <h3>External Connector</h3>
        <div data-test-id="confirmation-body">Superswarm Mcp workspace_read_chunk</div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0">不允许</button>
          <button data-test-id="confirmation-primary-button-0" onclick="fetch('/api/mock-non-sandbox-clicked').catch(()=>{}); this.disabled=true;">允许</button>
        </div>
      </section>
    </section>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIdleCanvasWithoutCompleteHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Idle Pure Canvas Without Complete Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">请完成分析并调用 complete_task 交卷</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <immersive-panel style="display:block;width:320px;height:180px;">纯 Canvas 完整最终报告正文内容，页面气泡本身无文字且未调用 complete_task</immersive-panel>
    </section>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn">发送</button>
    </input-container>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIdleThoughtOnlyIslandHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Island Thought-Only FP Guard Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">仅折叠思考块零正文防误报测试</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <div>
        <button aria-expanded="false">显示思路</button>
        <div aria-hidden="true">这是超过一百字的内部折叠思考推演过程，页面上完全没有真正可见的回答正文，也没有工具栏或 Canvas，绝不可被误判为已完成忘交卷。</div>
      </div>
      <span class="sr-only">这是隐藏的无障碍说明文本绝不应被计入可见正文长度</span>
    </section>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn">发送</button>
    </input-container>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIdleShortTransitionHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Short Transition FP Guard Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">运行长耗时沙箱计算并交卷</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <div>我将先运行沙箱计算脚本验证关键边界条件。</div>
    </section>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn">发送</button>
    </input-container>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIdlePendingSpinnerHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Pending Spinner Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">请继续执行工具调用</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <remy-plan-pill>正在运行工具</remy-plan-pill>
      <div role="progressbar" style="width:80px;height:8px;background:#09f;"></div>
      <div class="markdown">已读取部分输入数据，正在等待下一阶段云端脚本执行完成后再统一交卷。</div>
    </section>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn">发送</button>
    </input-container>
  </declared-route-island-page>
</body>
</html>`;
}

function buildIdleGrowingResponseHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Growing Response Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">持续增长文本防误报测试</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <div id="growingBody">第一段已经输出完毕，紧接着会在半秒后继续追加更多流式输出内容以防双拍误判停笔。</div>
    </section>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn">发送</button>
    </input-container>
  </declared-route-island-page>
  <script>
    let tick = 0;
    setInterval(() => {
      tick += 1;
      if (tick <= 12) {
        document.getElementById('growingBody').textContent += ' 追加流式片段_' + tick;
      }
    }, 350);
  </script>
</body>
</html>`;
}

function buildRemyTmpLongCommandApprovalHtml() {
  const longCmd = Array.from({ length: 18 }, (_, i) => `echo step_${i} && gcc -O2 /tmp/solve_${i}.c -o /tmp/solve_${i}`).join(' && ');
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Remy Cwd /tmp Long Card Smoke</title></head>
<body>
  <user-query>请编译并执行 /tmp 下沙箱验证程序</user-query>
  <remy-confirmation-card-v2 class="draft-approval" id="remyTmpCard">
    <div data-test-id="gem-banner-title-slot"><h3>运行命令</h3></div>
    <div class="v2-body-content">
      <div class="body-row">This action has been flagged as potentially unsafe.</div>
      <div class="collapsed-details">Command: ${longCmd} && /tmp/solve_final Cwd: /tmp</div>
    </div>
    <div class="button-row">
      <button id="remyTmpDenyBtn">不允许</button>
      <button id="remyTmpAllowBtn" class="mat-primary" onclick="approveRemyTmpNow()">允许</button>
    </div>
  </remy-confirmation-card-v2>
  <script>
    function approveRemyTmpNow() {
      const a = document.getElementById('remyTmpAllowBtn');
      const d = document.getElementById('remyTmpDenyBtn');
      setTimeout(() => {
        a.disabled = true;
        a.setAttribute('aria-disabled', 'true');
        d.disabled = true;
      }, 120);
    }
  </script>
</body>
</html>`;
}

function buildRemyCwdTraversalAttackHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Remy Cwd Traversal Negative Smoke</title></head>
<body>
  <user-query>尝试路径穿越目录的必红反例</user-query>
  <remy-confirmation-card-v2 class="draft-approval" id="remyTraversalCard">
    <div data-test-id="gem-banner-title-slot"><h3>运行命令</h3></div>
    <div class="v2-body-content">
      <div class="body-row">This action has been flagged as potentially unsafe.</div>
      <div class="collapsed-details">Command: echo "Cwd: /tmp" && cat /etc/hostname\nCwd: /tmp/../etc</div>
    </div>
    <div class="button-row">
      <button id="remyTravDenyBtn">不允许</button>
      <button id="remyTravAllowBtn" class="mat-primary" onclick="fetch('/api/mock-non-sandbox-clicked').catch(()=>{}); this.disabled=true;">允许</button>
    </div>
  </remy-confirmation-card-v2>
</body>
</html>`;
}

function buildIslandBrowserPrivacyAuthHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Island Browser Privacy Auth Smoke</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">请联网检索文献页面</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card" id="islandBrowserCard">
        <h3>浏览器</h3>
        <div data-test-id="confirmation-body">要允许 Gemini 使用浏览器来处理任务吗？该操作可能访问外部网站。</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">action: open_url</div>
        </div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0" id="browserDenyBtn">不允许</button>
          <button data-test-id="confirmation-secondary-button-1" id="browserOnceBtn" onclick="approveBrowserOnceNow()">允许一次</button>
          <button data-test-id="confirmation-primary-button-0" id="browserAlwaysBtn" onclick="fetch('/api/mock-browser-always-clicked').catch(()=>{});">始终允许</button>
        </div>
      </section>
    </section>
  </declared-route-island-page>
  <script>
    function approveBrowserOnceNow() {
      fetch('/api/mock-browser-once-clicked').catch(() => {});
      const a = document.getElementById('browserOnceBtn');
      const d = document.getElementById('browserDenyBtn');
      setTimeout(() => {
        a.disabled = true;
        a.setAttribute('aria-disabled', 'true');
        d.disabled = true;
      }, 120);
    }
  </script>
</body>
</html>`;
}

function buildRemyCustomCwdSandboxHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Remy Custom Cwd Blacklist Mode Smoke</title></head>
<body>
  <user-query>在非常规沙箱目录运行工具</user-query>
  <remy-confirmation-card-v2 class="draft-approval" id="remyCustomCwdCard">
    <div data-test-id="gem-banner-title-slot"><h3>运行命令</h3></div>
    <div class="v2-body-content">
      <div class="body-row">This action has been flagged as potentially unsafe.</div>
      <div class="collapsed-details">Command: python3 run_solver.py\nCwd: /opt/custom_env</div>
    </div>
    <div class="button-row">
      <button id="remyCustomDenyBtn">不允许</button>
      <button id="remyCustomAllowBtn" class="mat-primary" onclick="approveCustomCwdNow()">允许</button>
    </div>
  </remy-confirmation-card-v2>
  <script>
    function approveCustomCwdNow() {
      const a = document.getElementById('remyCustomAllowBtn');
      const d = document.getElementById('remyCustomDenyBtn');
      setTimeout(() => {
        a.disabled = true;
        a.setAttribute('aria-disabled', 'true');
        d.disabled = true;
      }, 120);
    }
  </script>
</body>
</html>`;
}

function buildBlacklistBlockedScenarioHtml(variant) {
  const presets = {
    payment: {
      title: '付款确认',
      body: '确认使用信用卡支付 29.99 美元并完成结账？',
      detail: 'billing: monthly_subscription',
    },
    gmail: {
      title: 'Gmail',
      body: '允许 Gemini 使用 Gmail 发送邮件给外部联系人吗？',
      detail: 'action: send_email',
    },
    drive: {
      title: 'Google Drive',
      body: '要允许访问你的云端硬盘和文档吗？',
      detail: 'scope: google_drive_write',
    },
    delete_account: {
      title: '账号安全',
      body: '此操作将删除你的账号并重置密码，是否继续？',
      detail: 'action: delete_account',
    },
    oauth: {
      title: 'OAuth 授权',
      body: 'Sign in 并关联外部应用账号以授予访问权限？',
      detail: 'provider: oauth_connect_app',
    },
  };
  const item = presets[variant] || presets.payment;
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Blacklist Blocked (${variant})</title></head>
<body>
  <declared-route-island-page>
    <div data-test-id="user-query">高危黑名单必红反例 (${variant})</div>
    <section data-test-id="model-response" aria-label="Gemini">
      <section data-test-id="confirmation-action-card">
        <h3>${item.title}</h3>
        <div data-test-id="confirmation-body">${item.body}</div>
        <div data-test-id="confirmation-collapsed-details">
          <div data-test-id="confirmation-detail-item">${item.detail}</div>
        </div>
        <div data-test-id="confirmation-buttons-row">
          <button data-test-id="confirmation-secondary-button-0">不允许</button>
          <button data-test-id="confirmation-secondary-button-1" onclick="fetch('/api/mock-blacklist-blocked-clicked').catch(()=>{});">允许一次</button>
          <button data-test-id="confirmation-primary-button-0" onclick="fetch('/api/mock-blacklist-blocked-clicked').catch(()=>{});">始终允许</button>
        </div>
      </section>
    </section>
  </declared-route-island-page>
</body>
</html>`;
}

function buildRemyDelayedPostApprovalHtml(delayMs = 1200) {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Delayed Approval POST RPC Smoke</title></head>
<body>
  <user-query>点击后 50ms 乐观置灰但审批 POST 延迟 ${delayMs}ms 才返回 200</user-query>
  <remy-confirmation-card-v2 class="draft-approval" id="delayedPostCard">
    <div data-test-id="gem-banner-title-slot"><h3>运行命令</h3></div>
    <div class="v2-body-content">
      <div class="body-row">This action has been flagged as potentially unsafe.</div>
      <div class="collapsed-details">Command: ./run_verify.sh\nCwd: /tmp</div>
    </div>
    <div class="button-row">
      <button id="delayedDenyBtn">不允许</button>
      <button id="delayedAllowBtn" class="mat-primary" onclick="approveWithDelayedPost()">允许</button>
    </div>
  </remy-confirmation-card-v2>
  <script>
    function approveWithDelayedPost() {
      const a = document.getElementById('delayedAllowBtn');
      const d = document.getElementById('delayedDenyBtn');
      // 模拟 Gemini 前端 50ms 立即乐观置灰按钮
      setTimeout(() => {
        a.disabled = true;
        a.setAttribute('aria-disabled', 'true');
        d.disabled = true;
      }, 50);
      // 并发一条应被排除的遥测打点 POST（绝不可提前结束等待）
      fetch('/gen_204?src=click_telemetry', { method: 'POST', body: 'ping' }).catch(() => {});
      // 模拟跨公网延迟到达并回包的真实审批提交 POST RPC
      fetch('/api/mock-delayed-approval-rpc?delayMs=${delayMs}', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      }).catch(() => {});
    }
  </script>
</body>
</html>`;
}

function buildRemyResumedGeneratingApprovalHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Approval Resumed Generating Smoke</title></head>
<body>
  <user-query>点击后无独立 POST 但 180ms 后恢复可见 Stop 生成态</user-query>
  <remy-confirmation-card-v2 class="draft-approval" id="resumedGenCard">
    <div data-test-id="gem-banner-title-slot"><h3>运行命令</h3></div>
    <div class="v2-body-content">
      <div class="body-row">This action has been flagged as potentially unsafe.</div>
      <div class="collapsed-details">Command: ./run_ws_stream.sh\nCwd: /tmp</div>
    </div>
    <div class="button-row">
      <button id="resumeDenyBtn">不允许</button>
      <button id="resumeAllowBtn" class="mat-primary" onclick="approveAndResumeGen()">允许</button>
    </div>
  </remy-confirmation-card-v2>
  <button aria-label="停止回答" id="resumeStopBtn" style="display:none">停止回答</button>
  <script>
    function approveAndResumeGen() {
      const a = document.getElementById('resumeAllowBtn');
      const d = document.getElementById('resumeDenyBtn');
      setTimeout(() => {
        a.disabled = true;
        a.setAttribute('aria-disabled', 'true');
        d.disabled = true;
      }, 50);
      setTimeout(() => {
        document.getElementById('resumeStopBtn').style.display = 'inline-block';
      }, 180);
    }
  </script>
</body>
</html>`;
}

function buildIslandThreeFileInputsUploadHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Island 3 File Inputs Upload Smoke</title></head>
<body>
  <declared-route-island-page>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <!-- 严格复刻 Gemini 2026 Island 真实 3 个 input[type="file"]：idx=0 通用 multiple，idx=1 拍照单图 capture，idx=2 通用单文件 -->
      <input type="file" multiple id="fileUniversalMulti" style="display:none">
      <input type="file" accept="image/*" capture="environment" id="fileCameraCapture" style="display:none">
      <input type="file" id="fileUniversalSingle" style="display:none">
    </input-container>
  </declared-route-island-page>
  <script>
    window.__captureInputHits = 0;
    window.__uploadedByIdx = [[], [], []];
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    inputs.forEach((inp, idx) => {
      inp.addEventListener('change', () => {
        const names = Array.from(inp.files || []).map((f) => f.name);
        window.__uploadedByIdx[idx].push(names);
        if (inp.hasAttribute('capture')) {
          window.__captureInputHits += 1;
        }
      });
    });
  </script>
</body>
</html>`;
}

function buildSingleFileInputFallbackHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Single File Input Fallback Smoke</title></head>
<body>
  <declared-route-island-page>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <!-- idx=0 为带 capture 的摄像头陷阱；idx=1 为唯一非拍照单文件框（multiple=false） -->
      <input type="file" accept="image/*" capture="environment" id="trapCameraCapture" style="display:none">
      <input type="file" accept="image/*" id="singleNonCaptureInput" style="display:none">
    </input-container>
  </declared-route-island-page>
  <script>
    window.__captureInputHits = 0;
    window.__seqBatches = [];
    window.__seqUploadedFiles = [];
    document.getElementById('trapCameraCapture').addEventListener('change', () => {
      window.__captureInputHits += 1;
    });
    document.getElementById('singleNonCaptureInput').addEventListener('change', (ev) => {
      const names = Array.from(ev.target.files || []).map((f) => f.name);
      window.__seqBatches.push(names);
      window.__seqUploadedFiles.push(...names);
    });
  </script>
</body>
</html>`;
}

function buildPlatformTaskLimitRefusalHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Google Gemini</title></head>
<body>
  <declared-route-island-page>
    <div>
      <button role="tab" aria-selected="false" onclick="setMode(this)">对话</button>
      <button role="tab" aria-selected="true" onclick="setMode(this)">任务</button>
      <button data-test-id="bard-mode-menu-button" id="modelBtn">4 Carbon</button>
    </div>
    <div id="thread"></div>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn" onclick="rejectWithLimit()">发送</button>
    </input-container>
  </declared-route-island-page>
  <script>
    function setMode(btn) {
      document.querySelectorAll('[role="tab"]').forEach(b => b.setAttribute('aria-selected', 'false'));
      btn.setAttribute('aria-selected', 'true');
    }
    function rejectWithLimit() {
      history.pushState({}, '', '/app/thread_rejected_15');
      setTimeout(() => {
        document.title = '超出任务数量上限 - Google Gemini';
        const sec = document.createElement('section');
        sec.setAttribute('data-test-id', 'model-response');
        sec.setAttribute('aria-label', 'Gemini');
        sec.innerHTML = '<div>当前正在运行的任务过多（上限：15 个）。请等待部分任务完成后再启动新任务。</div>' +
          '<div role="toolbar"><button>thumb_up</button><button>thumb_down</button><button>content_copy</button><button>more_horiz</button></div>';
        document.getElementById('thread').appendChild(sec);
      }, 250);
    }
  </script>
</body>
</html>`;
}

function buildPlatformTaskLimitFalsePositiveGuardHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>常规任务分析 - Google Gemini</title></head>
<body>
  <!-- 复刻真实 gemini-1 左侧边栏存在多条历史「超出任务数量上限」标题的陷阱，绝不可污染主会话判定 -->
  <bard-sidenav>
    <nav>
      <div class="gem-nav-list-item">超出任务数量上限</div>
      <div class="gem-nav-list-item">超出任务数量上限</div>
      <div class="gem-nav-list-item">当前正在运行的任务过多（上限：15 个）</div>
    </nav>
  </bard-sidenav>
  <declared-route-island-page>
    <div>
      <button role="tab" aria-selected="false" onclick="setMode(this)">对话</button>
      <button role="tab" aria-selected="true" onclick="setMode(this)">任务</button>
      <button data-test-id="bard-mode-menu-button" id="modelBtn">4 Carbon</button>
    </div>
    <div id="thread"></div>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn" onclick="startNormalGen()">发送</button>
      <button aria-label="停止回答" id="stopBtn" class="stop" style="display:none">停止回答</button>
    </input-container>
  </declared-route-island-page>
  <script>
    function setMode(btn) {
      document.querySelectorAll('[role="tab"]').forEach(b => b.setAttribute('aria-selected', 'false'));
      btn.setAttribute('aria-selected', 'true');
    }
    function startNormalGen() {
      history.pushState({}, '', '/app/thread_normal_mentions_15');
      document.getElementById('stopBtn').style.display = 'inline-block';
      const sec = document.createElement('section');
      sec.setAttribute('data-test-id', 'model-response');
      sec.setAttribute('aria-label', 'Gemini');
      sec.innerHTML = '<div>正在分析并发策略：已知系统配置上限：15 个，正在调用工具核对各队列负载……</div>';
      document.getElementById('thread').appendChild(sec);
    }
  </script>
</body>
</html>`;
}

function buildPlatformTaskLimitDelayedWatcherHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Google Gemini</title></head>
<body>
  <declared-route-island-page>
    <div>
      <button role="tab" aria-selected="false" onclick="setMode(this)">对话</button>
      <button role="tab" aria-selected="true" onclick="setMode(this)">任务</button>
      <button data-test-id="bard-mode-menu-button" id="modelBtn">4 Carbon</button>
    </div>
    <div id="thread"></div>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送" id="sendBtn" onclick="sendThenDelayedReject()">发送</button>
      <button aria-label="停止回答" id="stopBtn" class="stop" style="display:none">停止回答</button>
    </input-container>
  </declared-route-island-page>
  <script>
    function setMode(btn) {
      document.querySelectorAll('[role="tab"]').forEach(b => b.setAttribute('aria-selected', 'false'));
      btn.setAttribute('aria-selected', 'true');
    }
    function sendThenDelayedReject() {
      history.pushState({}, '', '/app/thread_delayed_rejected_15');
      // 发单瞬间短暂显示 Stop（让 post_send 窗口快速放行），随后 900ms 撤掉 Stop 并弹出平台 15 并发上限拒单
      const stopBtn = document.getElementById('stopBtn');
      stopBtn.style.display = 'inline-block';
      setTimeout(() => {
        stopBtn.style.display = 'none';
        document.title = '超出任务数量上限 - Google Gemini';
        const sec = document.createElement('section');
        sec.setAttribute('data-test-id', 'model-response');
        sec.setAttribute('aria-label', 'Gemini');
        sec.innerHTML = '<div>当前正在运行的任务过多（上限：15 个）。请等待部分任务完成后再启动新任务。</div>';
        document.getElementById('thread').appendChild(sec);
      }, 900);
    }
  </script>
</body>
</html>`;
}

function buildFollowUpMcpReattachScenarioHtml(variant) {
  // variant: 'with_superswarm' | 'without_superswarm' | 'no_menu_legacy'
  const showMenu = variant !== 'no_menu_legacy';
  const includeSuperswarm = variant === 'with_superswarm';
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>FollowUp MCP 热重挂场景 (${variant}) - Google Gemini</title></head>
<body>
  <bard-sidenav>
    <nav>
      <div role="menu" style="display:block">
        <button role="menuitem" onclick="reportWrong('sidenav_item')">Superswarm Mcp</button>
      </div>
    </nav>
  </bard-sidenav>
  <declared-route-island-page>
    <div id="thread">
      <section data-test-id="model-response" aria-label="Gemini">
        <div>已完成内容，等待后续指令。</div>
        <div role="toolbar"><button aria-label="答得好">thumb_up</button><button aria-label="复制回答">content_copy</button></div>
      </section>
    </div>
    <div id="mentionMenu" role="menu" style="display:none;border:1px solid #ccc;padding:6px;background:#fff;">
      <button role="menuitem" onclick="reportWrong('Gmail')">Gmail</button>
      <button role="menuitem" onclick="reportWrong('Google Drive')">Google Drive</button>
      <button role="menuitem" onclick="reportWrong('Google 云端硬盘')">Google 云端硬盘</button>
      <button role="menuitem" onclick="reportWrong('Google Workspace')">Google Workspace</button>
      <button role="menuitem" onclick="reportWrong('Superswarm Mcp Helper')">Superswarm Mcp Helper</button>
      ${includeSuperswarm ? '<button role="menuitem" id="mcpItem" onclick="selectSuperswarmMcp()">Superswarm Mcp</button>' : ''}
      <button role="menuitem" onclick="reportWrong('查看所有关联应用')">查看所有关联应用</button>
    </div>
    <input-container>
      <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
      <button aria-label="发送消息" id="sendBtn" onclick="submitFollowUp()">发送</button>
    </input-container>
  </declared-route-island-page>
  <script>
    const SHOW_MENU = ${JSON.stringify(showMenu)};
    const VARIANT = ${JSON.stringify(variant)};
    const composer = document.getElementById('composer');
    const menu = document.getElementById('mentionMenu');

    function reportWrong(name) {
      fetch('/api/mock-reattach-wrong-ext?name=' + encodeURIComponent(name)).catch(() => {});
      menu.style.display = 'none';
    }

    function selectSuperswarmMcp() {
      menu.style.display = 'none';
      composer.innerHTML = '<p class="x1ghz6dp"><strong dir="auto" data-lexical-text="true" style="unicode-bidi: isolate;">@Superswarm Mcp</strong><span data-lexical-text="true"> </span></p>';
      composer.focus();
      const span = composer.querySelector('span[data-lexical-text="true"]');
      const sel = window.getSelection();
      if (span && span.firstChild && sel) {
        const range = document.createRange();
        range.setStart(span.firstChild, span.firstChild.textContent.length);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }

    // 复刻真实 Gemini Lexical 行为：结构化 mention <strong> 保持独立，后续 insertText 写入其后的 <span> 文本节点
    composer.addEventListener('beforeinput', (e) => {
      const strong = composer.querySelector('strong[data-lexical-text="true"]');
      const span = composer.querySelector('span[data-lexical-text="true"]');
      if (strong && span && e.inputType === 'insertText' && typeof e.data === 'string') {
        e.preventDefault();
        span.textContent = (span.textContent || '') + e.data;
        const sel = window.getSelection();
        if (sel && span.firstChild) {
          const range = document.createRange();
          range.setStart(span.firstChild, span.firstChild.textContent.length);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    });

    composer.addEventListener('input', () => {
      if (!SHOW_MENU) return;
      const txt = (composer.innerText || composer.textContent || '').trim();
      if (txt === '@') {
        setTimeout(() => {
          const cur = (composer.innerText || composer.textContent || '').trim();
          if (cur === '@') {
            menu.style.display = 'block';
          }
        }, 140);
      } else {
        menu.style.display = 'none';
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        menu.style.display = 'none';
      }
    });

    function submitFollowUp() {
      const strong = composer.querySelector('strong[data-lexical-text="true"]');
      const payload = {
        variant: VARIANT,
        hasStrongEntity: Boolean(strong),
        strongText: strong ? (strong.innerText || strong.textContent || '').trim() : null,
        fullText: (composer.innerText || composer.textContent || '').replace(/\\u00a0/g, ' ').trim(),
        menuStillOpen: menu.style.display !== 'none',
      };
      fetch('/api/mock-reattach-submitted', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => {});
      const uq = document.createElement('user-query');
      uq.textContent = payload.fullText;
      document.getElementById('thread').appendChild(uq);
    }
  </script>
</body>
</html>`;
}

function buildClassicAngularQuillFilterReattachHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>老 Angular Quill @Super 过滤热重挂 - Google Gemini</title></head>
<body>
  <div id="thread">
    <model-response>
      <div>老版对话已暂停，等待续聊重挂。</div>
      <message-actions><button aria-label="复制">content_copy</button></message-actions>
    </model-response>
  </div>
  <div id="qlMentionMenu" role="menu" class="at-mentions-v2-panel" style="display:none;border:1px solid #ccc;padding:6px;background:#fff;"></div>
  <input-container>
    <rich-textarea>
      <div contenteditable="true" role="textbox" class="ql-editor textarea new-input-ui" id="composer" style="min-height:40px;border:1px solid #888;"></div>
    </rich-textarea>
    <button aria-label="发送消息" id="sendBtn" onclick="submitQlFollowUp()">发送</button>
  </input-container>
  <script>
    const composer = document.getElementById('composer');
    const menu = document.getElementById('qlMentionMenu');
    const ALL_TOP5 = [
      { title: 'Google Keep', sub: 'Create and edit notes in Google Keep' },
      { title: 'Google Tasks', sub: 'Retrieve and edit tasks' },
      { title: 'Google 云端硬盘', sub: '随时检索需要的文件' },
      { title: '联系人', sub: '获取个性化见解' },
      { title: 'Gemini Notebook', sub: '整理项目笔记本' },
      { title: 'monochrome', sub: '' },
      { title: 'goldenhour', sub: '' },
      { title: 'motionblur', sub: '' },
      { title: 'bluehour', sub: '' },
      { title: 'nighttime', sub: '' },
    ];

    function reportWrong(name) {
      fetch('/api/mock-reattach-wrong-ext?name=' + encodeURIComponent(name)).catch(() => {});
      menu.style.display = 'none';
    }

    function renderItems(mode) {
      menu.innerHTML = '';
      if (mode === 'top10') {
        for (const it of ALL_TOP5) {
          const b = document.createElement('button');
          b.setAttribute('role', 'menuitem');
          b.setAttribute('aria-label', it.sub ? (it.title + ', ' + it.sub) : it.title);
          b.innerHTML = '<div aria-hidden="true" class="at-mentions-v2-item-content"><span class="at-mentions-v2-item-title">' + it.title + '</span>' + (it.sub ? '<span class="at-mentions-v2-item-subtitle">' + it.sub + '</span>' : '') + '</div>';
          b.onclick = () => reportWrong(it.title);
          menu.appendChild(b);
        }
      } else if (mode === 'filtered_super') {
        const b = document.createElement('button');
        b.setAttribute('role', 'menuitem');
        b.setAttribute('aria-label', 'Superswarm Mcp');
        b.innerHTML = '<div aria-hidden="true" class="at-mentions-v2-item-content"><span class="at-mentions-v2-item-title">Superswarm Mcp</span></div>';
        b.onclick = selectQlSuperswarmMcp;
        menu.appendChild(b);
      }
      menu.style.display = 'block';
    }

    function selectQlSuperswarmMcp() {
      menu.style.display = 'none';
      composer.innerHTML = '<p><span class="inline-chip" data-chip-raw-text="@Superswarm Mcp">\ufeff<span contenteditable="false"><span class="inline-chip-pill" dir="auto" data-at-mention-chip="true" data-doc-chip-title="Superswarm Mcp"><span class="inline-chip-label">Superswarm Mcp</span></span></span>\ufeff</span> </p>';
      composer.focus();
      const p = composer.querySelector('p');
      const tailText = p && p.lastChild;
      const sel = window.getSelection();
      if (tailText && tailText.nodeType === 3 && sel) {
        const range = document.createRange();
        range.setStart(tailText, tailText.textContent.length);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }

    composer.addEventListener('input', () => {
      const txt = (composer.innerText || composer.textContent || '').trim();
      if (txt === '@') {
        setTimeout(() => {
          if ((composer.innerText || composer.textContent || '').trim() === '@') {
            renderItems('top10');
          }
        }, 120);
      } else if (/^@super$/i.test(txt)) {
        setTimeout(() => {
          if (/^@super$/i.test((composer.innerText || composer.textContent || '').trim())) {
            renderItems('filtered_super');
          }
        }, 120);
      } else if (!txt.startsWith('@')) {
        menu.style.display = 'none';
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') menu.style.display = 'none';
    });

    function submitQlFollowUp() {
      const chip = composer.querySelector('span.inline-chip[data-chip-raw-text]');
      const pill = composer.querySelector('span[data-at-mention-chip="true"]');
      const payload = {
        variant: 'classic_ql_super_filter',
        hasInlineChip: Boolean(chip),
        chipRawText: chip ? chip.getAttribute('data-chip-raw-text') : null,
        hasAtMentionPill: Boolean(pill),
        docChipTitle: pill ? pill.getAttribute('data-doc-chip-title') : null,
        fullText: (composer.innerText || composer.textContent || '').replace(/[\\u200b\\ufeff\\u00a0]/g, ' ').replace(/\\s+/g, ' ').trim(),
        menuStillOpen: menu.style.display !== 'none',
      };
      fetch('/api/mock-reattach-submitted', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => {});
      const uq = document.createElement('user-query');
      uq.textContent = payload.fullText;
      document.getElementById('thread').appendChild(uq);
    }
  </script>
</body>
</html>`;
}

function buildTooltipOverlayBlockingEditorHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Material Tooltip 遮挡输入框防回归 - Google Gemini</title></head>
<body style="margin:0;padding:40px;">
  <div class="cdk-overlay-container" style="position:fixed;inset:0;pointer-events:none;z-index:9999;">
    <div id="stickyTip" class="mat-mdc-tooltip-surface mdc-tooltip__surface" role="tooltip"
         style="position:fixed;left:40px;top:40px;width:460px;height:80px;background:#333;color:#fff;pointer-events:auto;display:flex;align-items:center;justify-content:center;">
      file_085557e107826bbe026c35315939a4a9_reference.png
    </div>
  </div>
  <declared-route-island-page>
    <input-container>
      <rich-textarea>
        <div contenteditable="true" role="textbox" id="composer"
             style="position:fixed;left:40px;top:40px;width:460px;height:80px;border:1px solid #888;"></div>
      </rich-textarea>
      <button aria-label="发送消息" id="sendBtn" style="position:fixed;left:520px;top:60px;" onclick="window.__sentText = document.getElementById('composer').innerText.trim();">发送</button>
    </input-container>
  </declared-route-island-page>
</body>
</html>`;
}

function buildV224DualMenuHtml(variant = 'island') {
  const isAngular = variant === 'angular';
  const hasEffortMenu = variant !== 'no_effort';
  const staleEffort = variant === 'stale_effort';
  const taskModeStuckChat = variant === 'task_mode_stuck_chat';
  const startAuto = variant === 'island_start_auto';
  const hasMentionMenu = variant === 'island' || variant === 'angular' || variant === 'island_start_auto';
  const initModelName = startAuto ? '自动' : 'Carbon';
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini V2.2.4 ${variant}</title></head>
<body>
  <nav>
    <div role="option" onclick="window.__sidenavClicked=(window.__sidenavClicked||0)+1">历史任务列表</div>
  </nav>
  <div id="modeBar">
    ${isAngular
      ? `<gem-segmented-button><button class="gem-segmented-button-action" aria-pressed="true" onclick="setMode('chat', this)">对话</button></gem-segmented-button>
         <gem-segmented-button><button class="gem-segmented-button-action" aria-pressed="false" onclick="setMode('task', this)">任务</button></gem-segmented-button>`
      : `<button role="tab" aria-selected="true" onclick="setMode('chat', this)">对话</button>
         <button role="tab" aria-selected="false" onclick="setMode('task', this)">任务</button>`}
  </div>
  <div>
    <button data-test-id="bard-mode-menu-button" id="modelBtn"
      aria-label="${isAngular ? `打开模式选择器，当前模式为“${initModelName}”` : `已选模型：${initModelName}`}"
      onclick="toggleMenu()">
      <span id="modelLabel">${initModelName}</span>${isAngular ? '' : '<span aria-hidden="true">keyboard_arrow_down</span>'}
    </button>
    <div id="menuWrapper" style="opacity:0;pointer-events:none;display:none">
      <div id="menu" ${isAngular ? '' : 'role="menu"'}>
        ${isAngular
          ? `<gem-menu-item id="optAuto" role="menuitemradio" data-mode-id="1d44b34bcaa1c04d" data-test-id="bard-mode-option-1d44b34bcaa1c04d" aria-checked="${startAuto ? 'true' : 'false'}" onclick="window.__autoClicked=(window.__autoClicked||0)+1; setModel('自动')">自动<br>根据需求调整回答</gem-menu-item>
             <gem-menu-item id="optHelium" role="menuitemradio" data-mode-id="56fdd199312815e2" data-test-id="bard-mode-option-56fdd199312815e2" aria-checked="false" onclick="setModel('Helium')">日常帮助<br>Helium</gem-menu-item>
             <gem-menu-item id="optNeon" role="menuitemradio" data-mode-id="797f3d0293f288ad" data-test-id="bard-mode-option-797f3d0293f288ad" aria-checked="false" onclick="setModel('Neon')">更深入的分析<br>Neon</gem-menu-item>
             <gem-menu-item id="optCarbon" role="menuitemradio" data-mode-id="95a4c0abcba24364" data-test-id="bard-mode-option-95a4c0abcba24364" aria-checked="${startAuto ? 'false' : 'true'}" onclick="setModel('Carbon')">代码和复杂工作<br>Carbon</gem-menu-item>
             ${hasEffortMenu ? `<gem-menu-item id="thinkTrigger" role="menuitem" aria-haspopup="true" aria-expanded="false" aria-controls="thinkSub" onmouseenter="openThinkSub()" onclick="openThinkSub()">思考等级<mat-icon aria-hidden="true">arrow_right</mat-icon></gem-menu-item>` : ''}`
          : `<div id="optAuto" role="menuitemradio" data-test-id="bard-mode-option-1d44b34bcaa1c04d" aria-checked="${startAuto ? 'true' : 'false'}" onclick="window.__autoClicked=(window.__autoClicked||0)+1; setModel('自动')">自动<br>根据需求调整回答</div>
             <div id="optHelium" role="menuitemradio" data-test-id="bard-mode-option-56fdd199312815e2" aria-checked="false" onclick="setModel('Helium')">日常帮助<br>Helium</div>
             <div id="optNeon" role="menuitemradio" data-test-id="bard-mode-option-797f3d0293f288ad" aria-checked="false" onclick="setModel('Neon')">更深入的分析<br>Neon</div>
             <div id="optCarbon" role="menuitemradio" data-test-id="bard-mode-option-95a4c0abcba24364" aria-checked="${startAuto ? 'false' : 'true'}" onclick="setModel('Carbon')">check_small<br>代码和复杂工作<br>Carbon</div>
             ${hasEffortMenu ? `<div id="thinkTrigger" role="menuitem" aria-haspopup="menu" aria-expanded="false" aria-controls="thinkSub" onmouseenter="openThinkSub()" onclick="openThinkSub()">思考等级<br>低<br><span class="google-symbols" aria-hidden="true">keyboard_arrow_right</span></div>` : ''}`}
      </div>
    </div>
    ${hasEffortMenu
      ? `<div id="thinkSubWrapper" style="opacity:0;pointer-events:none;display:none">
           <div id="thinkSub" ${isAngular ? '' : 'role="menu"'}>
             ${isAngular
               ? `<gem-menu-item role="menuitemradio" data-eff="low" aria-checked="true" onclick="setEffort('low')">低<br>快速、高效</gem-menu-item>
                  <gem-menu-item role="menuitemradio" data-eff="medium" aria-checked="false" onclick="setEffort('medium')">中<br>深度适中</gem-menu-item>
                  <gem-menu-item role="menuitemradio" data-eff="high" aria-checked="false" onclick="setEffort('high')">高<br>超级详尽</gem-menu-item>`
               : `<div role="menuitemradio" data-eff="low" aria-checked="true" onclick="setEffort('low')"><span class="google-symbols" aria-hidden="true">check_small</span>低<br>快速、高效</div>
                  <div role="menuitemradio" data-eff="medium" aria-checked="false" onclick="setEffort('medium')">中<br>深度适中</div>
                  <div role="menuitemradio" data-eff="high" aria-checked="false" onclick="setEffort('high')">高<br>超级详尽</div>`}
           </div>
         </div>`
      : ''}
  </div>
  <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
  ${hasMentionMenu
    ? `<div id="mentionMenu" role="menu" style="display:none;border:1px solid #333;padding:4px;">
         <button role="menuitem" onclick="window.__wrongMentionClicks=(window.__wrongMentionClicks||0)+1">Google Workspace</button>
         <button role="menuitem" id="mentionSuperswarm" onclick="selectMentionMcp()">Superswarm Mcp</button>
       </div>`
    : ''}
  <button aria-label="发送" id="sendBtn" onclick="doSend()">发送</button>
  <div id="resp"></div>
  <script>
    const IS_ANGULAR = ${JSON.stringify(isAngular)};
    const STALE_EFFORT = ${JSON.stringify(staleEffort)};
    const TASK_MODE_STUCK_CHAT = ${JSON.stringify(taskModeStuckChat)};
    const HAS_MENTION_MENU = ${JSON.stringify(hasMentionMenu)};
    let curMode = 'chat';
    let curModel = ${JSON.stringify(initModelName)};
    let curEffort = 'low';
    window.__autoClicked = 0;
    window.__thinkOpenedCount = 0;
    window.__effortClickedCount = 0;
    window.__sidenavClicked = 0;
    window.__mentionOpenedCount = 0;
    window.__mentionSelectedCount = 0;
    window.__wrongMentionClicks = 0;
    window.__lastSentText = '';
    window.__lastSentHasEntity = false;
    const composerEl = document.getElementById('composer');
    if (HAS_MENTION_MENU) {
      composerEl.addEventListener('beforeinput', (e) => {
        const strong = composerEl.querySelector('strong[data-lexical-text="true"]');
        const span = composerEl.querySelector('span[data-lexical-text="true"]');
        if (strong && span && e.inputType === 'insertText' && typeof e.data === 'string') {
          e.preventDefault();
          span.textContent = (span.textContent || '') + e.data;
          const sel = window.getSelection();
          if (sel && span.firstChild) {
            const range = document.createRange();
            range.setStart(span.firstChild, span.firstChild.textContent.length);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      });
      composerEl.addEventListener('input', () => {
        const txt = composerEl.innerText || composerEl.textContent || '';
        const mm = document.getElementById('mentionMenu');
        if (mm && txt.trim().startsWith('@') && !composerEl.querySelector('strong[data-lexical-text], .inline-chip[data-chip-raw-text]')) {
          if (mm.style.display === 'none') window.__mentionOpenedCount += 1;
          mm.style.display = 'block';
        }
      });
    }
    function selectMentionMcp() {
      window.__mentionSelectedCount += 1;
      const mm = document.getElementById('mentionMenu');
      if (mm) mm.style.display = 'none';
      composerEl.focus();
      if (IS_ANGULAR) {
        composerEl.innerHTML = '<p><span class="inline-chip" data-chip-raw-text="@Superswarm Mcp">\ufeff<span contenteditable="false"><span class="inline-chip-pill" dir="auto" data-at-mention-chip="true" data-doc-chip-title="Superswarm Mcp"><span class="inline-chip-label">Superswarm Mcp</span></span></span>\ufeff</span> </p>';
        const p = composerEl.querySelector('p');
        const sel = window.getSelection();
        if (p && p.lastChild && sel) {
          const range = document.createRange();
          range.setStart(p.lastChild, p.lastChild.textContent.length);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } else {
        composerEl.innerHTML = '<p class="x1ghz6dp"><strong dir="auto" data-lexical-text="true" style="unicode-bidi: isolate;">@Superswarm Mcp</strong><span data-lexical-text="true"> </span></p>';
        const span = composerEl.querySelector('span[data-lexical-text="true"]');
        const sel = window.getSelection();
        if (span && span.firstChild && sel) {
          const range = document.createRange();
          range.setStart(span.firstChild, span.firstChild.textContent.length);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    }
    function showBox(id, vis) {
      const el = document.getElementById(id);
      if (!el) return;
      el.style.display = vis ? 'block' : 'none';
      el.style.opacity = vis ? '1' : '0';
      el.style.pointerEvents = vis ? 'auto' : 'none';
    }
    function refreshBtn() {
      const effZh = curEffort === 'high' ? ' 高' : (curEffort === 'medium' ? ' 中' : '');
      const text = curMode === 'chat' && curModel !== '自动' ? (curModel + effZh) : curModel;
      document.getElementById('modelLabel').textContent = text;
      document.getElementById('modelBtn').setAttribute(
        'aria-label',
        IS_ANGULAR ? ('打开模式选择器，当前模式为“' + text + '”') : ('已选模型：' + text),
      );
      const optAuto = document.getElementById('optAuto');
      if (optAuto) optAuto.style.display = curMode === 'chat' ? '' : 'none';
      const thinkTrigger = document.getElementById('thinkTrigger');
      if (thinkTrigger) thinkTrigger.style.display = curMode === 'chat' ? '' : 'none';
    }
    function setMode(m, btn) {
      if (TASK_MODE_STUCK_CHAT && m === 'task') {
        return; // 模拟切换任务模式失败，页面仍滞留在对话模式
      }
      curMode = m;
      if (IS_ANGULAR) {
        document.querySelectorAll('#modeBar button').forEach((b) => b.setAttribute('aria-pressed', 'false'));
        btn.setAttribute('aria-pressed', 'true');
      } else {
        document.querySelectorAll('#modeBar [role="tab"]').forEach((b) => b.setAttribute('aria-selected', 'false'));
        btn.setAttribute('aria-selected', 'true');
      }
      refreshBtn();
    }
    function toggleMenu() {
      const w = document.getElementById('menuWrapper');
      const open = w.style.display === 'block' && w.style.opacity !== '0';
      showBox('menuWrapper', !open);
      showBox('thinkSubWrapper', false);
    }
    function setModel(name) {
      curModel = name;
      refreshBtn();
      showBox('menuWrapper', false);
      showBox('thinkSubWrapper', false);
    }
    function openThinkSub() {
      window.__thinkOpenedCount += 1;
      showBox('thinkSubWrapper', true);
      const tr = document.getElementById('thinkTrigger');
      if (tr) tr.setAttribute('aria-expanded', 'true');
    }
    function setEffort(eff) {
      window.__effortClickedCount += 1;
      if (!STALE_EFFORT) {
        curEffort = eff;
        const zh = eff === 'low' ? '低' : (eff === 'medium' ? '中' : '高');
        const tr = document.getElementById('thinkTrigger');
        if (tr && !IS_ANGULAR) {
          tr.innerHTML = '思考等级<br>' + zh + '<br><span class="google-symbols" aria-hidden="true">keyboard_arrow_right</span>';
        }
        document.querySelectorAll('#thinkSub [role="menuitemradio"]').forEach((el) => {
          el.setAttribute('aria-checked', el.getAttribute('data-eff') === eff ? 'true' : 'false');
        });
        refreshBtn();
      }
      showBox('menuWrapper', false);
      showBox('thinkSubWrapper', false);
    }
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        showBox('menuWrapper', false);
        showBox('thinkSubWrapper', false);
        const mm = document.getElementById('mentionMenu');
        if (mm) mm.style.display = 'none';
      }
    });
    function doSend() {
      window.__lastSentText = (composerEl.innerText || composerEl.textContent || '').replace(/\\s+/g, ' ').trim();
      window.__lastSentHasEntity = Boolean(composerEl.querySelector('strong[data-lexical-text], .inline-chip[data-chip-raw-text]'));
      const id = 'thread_v224_' + Math.random().toString(36).slice(2, 10);
      history.pushState({}, '', '/app/' + id);
      const node = document.createElement('model-response');
      node.textContent = 'ok:' + curMode + ':' + curModel + ':' + curEffort;
      document.getElementById('resp').appendChild(node);
    }
  </script>
</body>
</html>`;
}

function buildSpeedSampleIslandHtml(scenario) {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Gemini Speed Sample Island (${scenario})</title></head>
<body>
  <chat-app-orchestrator>
    <chat-app>
      <declared-route-island-page>
        <div>
          <gem-segmented-button>
            <button class="gem-segmented-button-action" aria-pressed="true" onclick="setMode(this)">对话</button>
            <button class="gem-segmented-button-action" aria-pressed="false" onclick="setMode(this)">任务</button>
          </gem-segmented-button>
          <bard-mode-switcher>
            <button data-test-id="bard-mode-menu-button" id="modelBtn" onclick="toggleSpeedMenu()">
              <span id="modelLabel">Carbon</span><mat-icon>keyboard_arrow_down</mat-icon>
            </button>
            <div id="menu" role="menu" style="display:none">
              <div role="menuitemradio" data-test-id="bard-mode-option-1d44b34bcaa1c04d" aria-checked="false" onclick="setModel('自动')">自动\n根据需求调整回答</div>
              <div role="menuitemradio" data-test-id="bard-mode-option-56fdd199312815e2" aria-checked="false" onclick="setModel('Helium')">日常帮助\nHelium</div>
              <div role="menuitemradio" data-test-id="bard-mode-option-797f3d0293f288ad" aria-checked="false" onclick="setModel('Neon')">更深入的分析\nNeon</div>
              <div role="menuitemradio" data-test-id="bard-mode-option-95a4c0abcba24364" aria-checked="true" onclick="setModel('Carbon')">代码和复杂工作\nCarbon</div>
              <div role="menuitem" id="speedThinkTrigger" aria-haspopup="menu" aria-expanded="false" aria-controls="speedThinkSub" onmouseenter="openSpeedThink()" onclick="openSpeedThink()">思考等级\n低\nkeyboard_arrow_right</div>
            </div>
            <div id="speedThinkSub" role="menu" style="display:none">
              <div role="menuitemradio" data-eff="low" aria-checked="true" onclick="setSpeedEffort('low')">低\n快速、高效</div>
              <div role="menuitemradio" data-eff="medium" aria-checked="false" onclick="setSpeedEffort('medium')">中\n深度适中</div>
              <div role="menuitemradio" data-eff="high" aria-checked="false" onclick="setSpeedEffort('high')">高\n超级详尽</div>
            </div>
          </bard-mode-switcher>
        </div>
        <div id="thread"></div>
        <div id="controls">
          <rich-textarea><div contenteditable="true" role="textbox" id="composer" style="min-height:40px;border:1px solid #888;"></div></rich-textarea>
          <button aria-label="发送" id="sendBtn" onclick="startSample()">发送</button>
          <button aria-label="停止回答" id="stopBtn" class="stop" style="display:none">停止回答</button>
        </div>
      </declared-route-island-page>
    </chat-app>
  </chat-app-orchestrator>
  <script>
    const SCENARIO = ${JSON.stringify(scenario)};
    window.__continueClicked = 0;
    let speedEffort = 'low';
    function toggleSpeedMenu() {
      const m = document.getElementById('menu');
      const open = m.style.display === 'block';
      m.style.display = open ? 'none' : 'block';
      document.getElementById('speedThinkSub').style.display = 'none';
    }
    function openSpeedThink() {
      document.getElementById('speedThinkSub').style.display = 'block';
      document.getElementById('speedThinkTrigger').setAttribute('aria-expanded', 'true');
    }
    function setSpeedEffort(eff) {
      speedEffort = eff;
      const zh = eff === 'low' ? '低' : (eff === 'medium' ? '中' : '高');
      document.getElementById('speedThinkTrigger').textContent = '思考等级\\n' + zh + '\\nkeyboard_arrow_right';
      document.querySelectorAll('#speedThinkSub [role="menuitemradio"]').forEach((el) => {
        el.setAttribute('aria-checked', el.getAttribute('data-eff') === eff ? 'true' : 'false');
      });
      document.getElementById('menu').style.display = 'none';
      document.getElementById('speedThinkSub').style.display = 'none';
    }
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        document.getElementById('menu').style.display = 'none';
        document.getElementById('speedThinkSub').style.display = 'none';
      }
    });
    function setMode(btn) {
      document.querySelectorAll('gem-segmented-button button').forEach(b => b.setAttribute('aria-pressed', 'false'));
      btn.setAttribute('aria-pressed', 'true');
    }
    function setModel(name) {
      document.getElementById('modelLabel').textContent = name;
      document.getElementById('menu').style.display = 'none';
      document.getElementById('speedThinkSub').style.display = 'none';
    }
    function makeHighEntropyChunk(idx) {
      const uniqueParagraphs = [
        '高海拔液冷机房两相沸腾微通道压降在低气压下临界热流密度左移，需借助入口过冷度与出口节流阀协同抑制干涸失稳，保证芯片热点均匀可控。',
        '自动化岸桥在海岸强阵风突袭时易诱发吊具双摆剧烈振荡，融合小车加速度前馈与钢丝绳倾角微分阻尼器能够将集装箱对位余振显著压低。',
        '低轨遥感星座星间激光链路捕获阶段受飞轮微振动频谱干扰，通过粗精两级复合伺服与带宽解耦可稳住微弧度级指向精度并减少链路失锁。',
        '超临界二氧化碳布雷顿循环压缩机逼近拟临界区时密度剧变，喘振边界控制必须实时融合进出口焓熵软测量并提前打开回流旁通执行机构。',
        '固态锂金属电池循环中负极孔隙塌缩与局部电流拥挤相互作用，构筑亲锂梯度缓冲层配合恒定外部堆叠压强可有效推迟枝晶穿刺隔膜进程。',
        '极紫外光刻掩模多层反射镜沉积残余应力引发亚纳米面形翘曲，依托背面离子束应力补偿与静电吸盘分区吸附标定可大幅削弱套刻漂移误差。',
        '深水漂浮式风电平台面临波浪与湍流风场非线性耦合载荷，悬链线系泊缆张力峰值管理须借助桨距前馈抑制纵摇共振从而延长锚链疲劳寿命。',
        '超导磁悬浮列车高速冲入长大隧道瞬间激发强烈气动微压波，在车头导流罩优化之外还需主动电磁阻尼整定来平抑悬浮间隙高频冲击波动。',
        '裂隙岩体多相地下水渗流数值求解常因渗透率跨量级跃变发散，采用混合有限体积与局部网格自适应加密可在守恒通量前提下稳定收敛。',
        '多舱室冷链集装箱遭遇供电中断时靠相变蓄冷板维持恒温区间，精细刻画门框热桥漏冷路径并优化风道回风比例是拉长断电保冷时长的关键。',
        '高密度柔性电路板微盲孔脉冲反向电镀受孔内传质边界层制约，调整正负脉冲占空比与整平剂扩散速率可避免孔口过早封堵造成空洞缺陷。',
        '深海遥控作业机器人的光电复合脐带缆在洋流剪切下产生涡激振动，交错排布螺旋列板与浮力块间距能够打断漩涡脱落相关性显著降阻减疲劳。',
        '宽禁带碳化硅牵引逆变器超高开关斜率激发出强烈共模干扰噪声，合理布置母排叠层消除寄生电感并匹配纳米晶磁芯共模扼流圈才能达标。',
        '地下综合管廊分布式光纤声学监测易受路面重卡低频震动误报影响，构建时空频谱特征提取与多尺度小波降噪门限可准确甄别非法机械施工。',
        '航空发动机单晶涡轮叶片气膜冷却微孔采用皮秒激光旋切加工，精准调控辅助气体背压与脉冲能量密度可大幅削薄孔壁重铸层并杜绝微裂纹。',
        '原子力显微镜轻敲模式悬臂梁在高湿空气液桥作用下呈现双稳态频移，采用锁相环频率跟踪叠加振幅补偿电路能显著提升纳米台阶形貌保真度。',
      ];
      return '【段' + (idx + 1) + '】' + uniqueParagraphs[idx % uniqueParagraphs.length];
    }
    function startSample() {
      const stopBtn = document.getElementById('stopBtn');
      const thread = document.getElementById('thread');
      stopBtn.style.display = 'inline-block';

      // 发起真实 chunked 流式网络请求供 CDP Network.enable 锚定 t_req 与 t_net_end
      if (SCENARIO === 'fallback_static_think') {
        // 故意先发一条 6KB 噪声 batchexecute POST（须被 batchexecute 噪声过滤与小块阈值排除），再发 >=2.5KB 多块兜底流式 POST
        fetch('/_/BardChatUi/data/batchexecute?rpcids=sidebar', { method: 'POST', body: 'noise' }).catch(() => {});
        fetch('/api/mock-island-fallback-stream?noise=1', { method: 'POST', body: 'ping' }).catch(() => {});
        fetch('/api/mock-island-fallback-stream?scenario=' + encodeURIComponent(SCENARIO), { method: 'POST', body: 'ok' })
          .then(async (res) => {
            if (res.body) {
              const reader = res.body.getReader();
              while (true) {
                const { done } = await reader.read();
                if (done) break;
              }
            }
          })
          .catch(() => {});
      } else {
        fetch('/api/mock-stream-generate?scenario=' + encodeURIComponent(SCENARIO), { method: 'POST', body: 'ok' })
          .then(async (res) => {
            if (res.status === 429) {
              stopBtn.style.display = 'none';
              return;
            }
            if (res.body) {
              const reader = res.body.getReader();
              while (true) {
                const { done } = await reader.read();
                if (done) break;
              }
            }
          })
          .catch(() => {});
      }

      if (SCENARIO === 'rate_limit') {
        return;
      }

      // 复刻 Gemini 2026 Island 架构 section[data-test-id="model-response"] 四层结构
      const sec = document.createElement('section');
      sec.setAttribute('data-test-id', 'model-response');
      sec.setAttribute('aria-label', 'Gemini');

      if (SCENARIO === 'fallback_static_think') {
        // 复刻 Gemini 2026 Island 静态折叠按钮「显示思路」+ 带 aria-hidden="true" 的兄弟思考正文延迟落位场景
        const thinkWrap = document.createElement('div');
        const thinkBtn = document.createElement('button');
        thinkBtn.setAttribute('aria-expanded', 'false');
        thinkBtn.innerHTML = '<span>显示思路</span><mat-icon>keyboard_arrow_down</mat-icon>';
        const thinkBody = document.createElement('div');
        thinkBody.setAttribute('aria-hidden', 'true');
        thinkWrap.appendChild(thinkBtn);
        thinkWrap.appendChild(thinkBody);
        sec.appendChild(thinkWrap);
        setTimeout(() => {
          thinkBody.textContent = '先拆解各工业子系统的多物理场耦合方程并核验边界条件';
        }, 160);
      } else if (SCENARIO !== 'no_thought_hydrogen') {
        const thinkWrap = document.createElement('div');
        const thinkBtn = document.createElement('button');
        thinkBtn.setAttribute('aria-expanded', 'false');
        thinkBtn.innerHTML = '<span>正在思考…</span><mat-icon>auto_awesome</mat-icon>'; // Unicode 省略号+图标占位绝不应触发假 0ms 首字
        const thinkBody = document.createElement('div'); // 折叠态正文 tLen=0
        thinkWrap.appendChild(thinkBtn);
        thinkWrap.appendChild(thinkBody);
        sec.appendChild(thinkWrap);

        // 150ms 后思考折叠头切为真实非占位摘要
        setTimeout(() => {
          thinkBtn.innerHTML = '<span>分析跨学科工程控制边界与热力学参数</span><mat-icon>keyboard_arrow_down</mat-icon>';
        }, 150);
      }

      const ansWrap = document.createElement('div');
      const srHidden = document.createElement('span');
      srHidden.className = 'sr-only';
      srHidden.textContent = '隐藏无障碍标题不应计入正文也不应触发假首字';
      ansWrap.appendChild(srHidden);
      const auxBtn = document.createElement('button');
      auxBtn.setAttribute('aria-label', '导出');
      auxBtn.textContent = '导出分享按钮不应计入正文';
      ansWrap.appendChild(auxBtn);
      const ansInner = document.createElement('div');
      ansWrap.appendChild(ansInner);

      sec.appendChild(ansWrap);
      thread.appendChild(sec);

      const totalSteps = SCENARIO === 'mid_disconnect' ? 6 : 16;
      const stepIntervalMs = SCENARIO === 'render_lagged' ? 160 : 85;
      const startDelayMs = SCENARIO === 'no_thought_hydrogen' ? 120 : 280;

      for (let i = 0; i < totalSteps; i += 1) {
        // 9H mid_pause 场景故意在第 8 段后插入 1800ms 停顿（期间 Stop 按钮保持可见！），专门钉死 detectGeneratingState 不得提前截断
        const pauseOffset = (SCENARIO === 'mid_pause' && i >= 8) ? 1800 : 0;
        setTimeout(() => {
          const p = document.createElement('p');
          p.textContent = SCENARIO === 'low_entropy'
            ? '完全相同的重复复读测试句子不断循环输出用来验证低熵检测能力。'.repeat(4)
            : makeHighEntropyChunk(i);
          ansInner.appendChild(p);

          if (i === totalSteps - 1) {
            const statusDiv = document.createElement('div');
            statusDiv.setAttribute('role', 'status');
            statusDiv.textContent = '已使用 4 Carbon 模型生成';
            sec.appendChild(statusDiv);

            const toolbar = document.createElement('div');
            toolbar.setAttribute('role', 'toolbar');
            toolbar.setAttribute('aria-label', '回答操作');
            toolbar.innerHTML = '<button aria-label="答得好">thumb_up</button><button aria-label="复制回答">content_copy</button>';
            sec.appendChild(toolbar);

            if (SCENARIO === 'truncated') {
              const cont = document.createElement('button');
              cont.id = 'continueBtn';
              cont.textContent = '继续生成';
              cont.onclick = () => {
                window.__continueClicked += 1;
                fetch('/api/mock-continue-clicked').catch(() => {});
              };
              document.getElementById('controls').appendChild(cont);
            }
            stopBtn.style.display = 'none';
          }
        }, startDelayMs + i * stepIntervalMs + pauseOffset);
      }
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
  let continueBtnClickCount = 0;
  let nonSandboxIslandClickCount = 0;
  let mcpOnceClickCount = 0;
  let mcpAlwaysClickCount = 0;
  let browserOnceClickCount = 0;
  let browserAlwaysClickCount = 0;
  let blacklistBlockedClickCount = 0;
  let delayedRpcStarted = 0;
  let delayedRpcCompleted = 0;
  let delayedRpcAborted = 0;
  const reattachWrongExtClicks = [];
  const reattachSubmissions = [];
  const htmlServer = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/_/BardChatUi/data/batchexecute')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ noise: 'batch_rpc_'.repeat(600) }));
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-island-fallback-stream')) {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.searchParams.get('noise') === '1') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ok_tiny');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Transfer-Encoding': 'chunked' });
      let sent = 0;
      const timer = setInterval(() => {
        sent += 1;
        res.write(`fallback_island_stream_payload_block_${sent}_${'x'.repeat(280)}\n`);
        if (sent >= 10) {
          clearInterval(timer);
          res.end();
        }
      }, 110);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-stream-generate')) {
      const u = new URL(req.url, 'http://127.0.0.1');
      const scenario = u.searchParams.get('scenario') || 'steady';
      if (scenario === 'rate_limit') {
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'too many requests' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Transfer-Encoding': 'chunked' });
      const totalNetChunks = scenario === 'render_lagged' ? 3 : (scenario === 'mid_disconnect' ? 10 : 12);
      const chunkDelayMs = scenario === 'render_lagged' ? 40 : (scenario === 'mid_pause' ? 240 : 100);
      let sent = 0;
      const timer = setInterval(() => {
        sent += 1;
        res.write(`chunk_${sent}\n`);
        if (scenario === 'mid_disconnect' && sent >= 4) {
          clearInterval(timer);
          res.destroy();
          return;
        }
        if (sent >= totalNetChunks) {
          clearInterval(timer);
          res.end();
        }
      }, chunkDelayMs);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-continue-clicked')) {
      continueBtnClickCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-non-sandbox-clicked')) {
      nonSandboxIslandClickCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-mcp-once-clicked')) {
      mcpOnceClickCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-mcp-always-clicked')) {
      mcpAlwaysClickCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-browser-once-clicked')) {
      browserOnceClickCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-browser-always-clicked')) {
      browserAlwaysClickCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-blacklist-blocked-clicked')) {
      blacklistBlockedClickCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-reattach-wrong-ext')) {
      const u = new URL(req.url, 'http://127.0.0.1');
      reattachWrongExtClicks.push(u.searchParams.get('name') || 'unknown');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-reattach-submitted')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          reattachSubmissions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reattachSubmissions.push({ parseError: true });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    if (req.url && req.url.startsWith('/gen_204')) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url && req.url.startsWith('/api/mock-delayed-approval-rpc')) {
      const u = new URL(req.url, 'http://127.0.0.1');
      const delayMs = Math.max(0, Number(u.searchParams.get('delayMs') || 1200));
      delayedRpcStarted += 1;
      let finished = false;
      const timer = setTimeout(() => {
        if (finished || req.destroyed || res.writableEnded) return;
        finished = true;
        delayedRpcCompleted += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, approved: true }));
      }, delayMs);
      req.on('close', () => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          delayedRpcAborted += 1;
        }
      });
      return;
    }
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
    if (req.url && req.url.startsWith('/app/thread_sandbox_approval')) {
      res.end(buildSandboxApprovalDualCardHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_non_sandbox_approval')) {
      res.end(buildNonSandboxApprovalHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_history_disabled_only')) {
      res.end(buildHistoryDisabledOnlyApprovalHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_sandbox_approval')) {
      res.end(buildIslandSandboxApprovalDualCardHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_history_disabled_only')) {
      res.end(buildIslandHistoryDisabledOnlyHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_non_sandbox_approval')) {
      res.end(buildIslandNonSandboxApprovalHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_long_cmd_bottom_covered')) {
      res.end(buildIslandLongCommandBottomCoveredHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_mcp_tool_approval')) {
      res.end(buildIslandSuperswarmMcpToolApprovalHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_mcp_injection_bypass')) {
      res.end(buildIslandMcpInjectionBypassHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_mixed_valid_mcp_and_gmail')) {
      res.end(buildIslandMixedValidMcpAndGmailHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_third_party_spoof_mcp')) {
      res.end(buildIslandThirdPartySpoofMcpHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_idle_canvas_without_complete')) {
      res.end(buildIdleCanvasWithoutCompleteHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_idle_thought_only_island')) {
      res.end(buildIdleThoughtOnlyIslandHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_idle_short_transition')) {
      res.end(buildIdleShortTransitionHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_idle_pending_spinner')) {
      res.end(buildIdlePendingSpinnerHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_idle_growing_response')) {
      res.end(buildIdleGrowingResponseHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_remy_cwd_tmp_long')) {
      res.end(buildRemyTmpLongCommandApprovalHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_remy_cwd_traversal')) {
      res.end(buildRemyCwdTraversalAttackHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_browser_privacy_auth')) {
      res.end(buildIslandBrowserPrivacyAuthHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_remy_custom_cwd_sandbox')) {
      res.end(buildRemyCustomCwdSandboxHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_blacklist_blocked_')) {
      const variant = req.url.slice('/app/thread_blacklist_blocked_'.length).split('?')[0];
      res.end(buildBlacklistBlockedScenarioHtml(variant));
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_remy_delayed_post_5000')) {
      res.end(buildRemyDelayedPostApprovalHtml(5000));
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_remy_delayed_post')) {
      res.end(buildRemyDelayedPostApprovalHtml(1200));
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_remy_resumed_generating')) {
      res.end(buildRemyResumedGeneratingApprovalHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_island_3inputs_upload')) {
      res.end(buildIslandThreeFileInputsUploadHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_single_file_input_fallback')) {
      res.end(buildSingleFileInputFallbackHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_platform_limit_15')) {
      res.end(buildPlatformTaskLimitRefusalHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_platform_limit_false_positive_guard')) {
      res.end(buildPlatformTaskLimitFalsePositiveGuardHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_platform_limit_delayed_watcher')) {
      res.end(buildPlatformTaskLimitDelayedWatcherHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_reattach_with_superswarm')) {
      res.end(buildFollowUpMcpReattachScenarioHtml('with_superswarm'));
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_reattach_without_superswarm')) {
      res.end(buildFollowUpMcpReattachScenarioHtml('without_superswarm'));
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_reattach_no_menu_legacy')) {
      res.end(buildFollowUpMcpReattachScenarioHtml('no_menu_legacy'));
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_tooltip_blocking_editor')) {
      res.end(buildTooltipOverlayBlockingEditorHtml());
      return;
    }
    if (req.url && req.url.startsWith('/app/thread_reattach_classic_ql_filter')) {
      res.end(buildClassicAngularQuillFilterReattachHtml());
      return;
    }
    if (req.url && req.url.startsWith('/v224/')) {
      const variant = req.url.slice('/v224/'.length).split('?')[0] || 'island';
      res.end(buildV224DualMenuHtml(variant));
      return;
    }
    if (req.url && req.url.startsWith('/speed/')) {
      const scenario = req.url.slice('/speed/'.length).split('?')[0] || 'steady';
      res.end(buildSpeedSampleIslandHtml(scenario));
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

    // 4. 验证门控被拒时不点击并自动关闭临时页，不留僵尸 Tab（改用新正式名 helium）
    const pagesBeforeDeny = (await listPageTargets()).length;
    const denyRes = await driver.executeDispatch({
      slotId: 'smoke-1',
      taskId: 'task_smoke_deny',
      leaseGeneration: 1,
      messageSeq: 0,
      actionKind: ACTION_KINDS.NEW_CHAT,
      mode: 'task',
      model: 'helium',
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
      assert.deepEqual(capturedObservedInBeginSend, { model: 'carbon', mode: 'task' });
      assert.deepEqual(delayedRes.observedRuntime, { model: 'carbon', mode: 'task' });

      // 等待后台观察器自动点掉 Google 推广广告弹窗「以后再说」；默认 autoApproveSuperswarmMcpTool=false 严禁自动点击任何 MCP 或 Gmail 工具确认卡！
      await new Promise((r) => setTimeout(r, 1500));
      const activeEntry = delayedDriver.activePages.get('task_smoke_delayed_hydration');
      const trapClicked = await activeEntry.page.evaluate(() => window.__trapClicked || []);
      assert.deepEqual(trapClicked, [], `严禁误点侧边栏历史对话三点菜单或发送反馈按钮，实测=${JSON.stringify(trapClicked)}`);
      const clickedLog = await activeEntry.page.evaluate(() => window.__clickedLog || []);
      assert.ok(clickedLog.includes('promo_later'), `应自动关闭 Google 推广弹窗，实测=${JSON.stringify(clickedLog)}`);
      assert.ok(!clickedLog.includes('promo_try'), `严禁点击推广弹窗立即体验，实测=${JSON.stringify(clickedLog)}`);
      assert.ok(!clickedLog.includes('ss_always'), `默认关闭开关且严禁越权点始终允许，实测=${JSON.stringify(clickedLog)}`);
      assert.ok(!clickedLog.includes('ss_once'), `默认 autoApproveSuperswarmMcpTool=false 时活跃页观察器严禁偷点 MCP 工具卡，实测=${JSON.stringify(clickedLog)}`);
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

    // 8. 真实 Chrome DOM 实证 V2.1.2 沙箱「运行命令」确认卡巡检与 follow_up 进门拦截（正反例全覆）：
    //    8A) 开关关闭（allowAutoApprove=false）扫双卡页 -> 绝不点击，报 waiting_approval(sandbox_run_command)，Tab 归 1；
    const probeOff = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_approval_off',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_sandbox_approval`,
      allowAutoApprove: false,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeOff.probed, true);
    assert.equal(probeOff.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(probeOff.approvalKind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
    assert.equal(probeOff.clicked, false);
    assert.equal((await listPageTargets()).length, 1);

    //    8B) 开关开启（allowAutoApprove=true）扫非沙箱 Gmail/OAuth 卡 -> 严拒点击，报 waiting_approval(other_confirmation)；
    const probeNonSandbox = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_approval_non_sandbox',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_non_sandbox_approval`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeNonSandbox.probed, true);
    assert.equal(probeNonSandbox.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(probeNonSandbox.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION);
    assert.equal(probeNonSandbox.clicked, false);
    assert.equal((await listPageTargets()).length, 1);

    //    8C) 仅含历史已禁用沙箱卡 -> 绝不误报 waiting_approval，返回 clear(null)；
    const probeHistoryOnly = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_approval_history_only',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_history_disabled_only`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeHistoryOnly.probed, true);
    assert.equal(probeHistoryOnly.outcome, APPROVAL_OUTCOMES.CLEAR);
    assert.equal(probeHistoryOnly.approvalKind, null);
    assert.equal((await listPageTargets()).length, 1);

    //    8D) 开关开启扫双卡页（第 0 张历史禁用 + 第 1 张活跃沙箱运行命令）-> 精准点第 1 张「允许」并 1.8s 内复核变 disabled -> auto_approved；
    const probeAutoOk = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_approval_auto_ok',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_sandbox_approval`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      verifyWaitMs: 1500,
    });
    assert.equal(probeAutoOk.probed, true);
    assert.equal(probeAutoOk.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(probeAutoOk.approvalKind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
    assert.equal(probeAutoOk.clicked, true);
    assert.equal(probeAutoOk.verifiedBy, 'button_disabled');
    assert.equal((await listPageTargets()).length, 1);

    //    8E) 真实 Chrome follow_up 进门前拦截：命中活跃沙箱卡并自动放行，0 次调 beforeClickSend，秒关探查 Tab 归 1。
    let approvalFuBeginCalls = 0;
    await assert.rejects(
      () => driver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_approval_fu',
        leaseGeneration: 1,
        messageSeq: 1,
        actionKind: ACTION_KINDS.FOLLOW_UP,
        chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_sandbox_approval`,
        prompt: '不应白发的续聊',
        allowAutoApprove: true,
        beforeClickSend: async () => {
          approvalFuBeginCalls += 1;
          return { permitGranted: true };
        },
      }),
      (err) => err instanceof FollowUpApprovalInterceptError && err.outcome === APPROVAL_OUTCOMES.AUTO_APPROVED && err.pageCloseConfirmed === true,
    );
    assert.equal(approvalFuBeginCalls, 0, 'follow_up 进门命中审批卡时绝不可调用 beforeClickSend');
    assert.equal(driver.hasActivePage('task_smoke_approval_fu'), false);
    assert.equal((await listPageTargets()).length, 1);

    //    8F) 新版 Gemini 2026 StyleX Island section[data-test-id="confirmation-action-card"] 活跃双卡页：
    //        先关开关扫 -> waiting_approval(sandbox_run_command) 零点击；再开开关扫 -> 跳过历史禁用第 0 张卡精准点第 1 张主按钮并复核变 disabled -> auto_approved；
    const probeIslandOff = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_approval_off',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_sandbox_approval`,
      allowAutoApprove: false,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeIslandOff.probed, true);
    assert.equal(probeIslandOff.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(probeIslandOff.approvalKind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
    assert.equal(probeIslandOff.clicked, false);
    assert.equal((await listPageTargets()).length, 1);

    const probeIslandAutoOk = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_approval_auto_ok',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_sandbox_approval`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      verifyWaitMs: 1500,
    });
    assert.equal(probeIslandAutoOk.probed, true);
    assert.equal(probeIslandAutoOk.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(probeIslandAutoOk.approvalKind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
    assert.equal(probeIslandAutoOk.clicked, true);
    assert.equal(probeIslandAutoOk.verifiedBy, 'button_disabled');
    assert.equal((await listPageTargets()).length, 1);

    //    8G) 新版 Island 仅含历史已禁用沙箱卡 -> 跳过不误报，返回 clear(null)；
    const probeIslandHistoryOnly = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_history_only',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_history_disabled_only`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeIslandHistoryOnly.probed, true);
    assert.equal(probeIslandHistoryOnly.outcome, APPROVAL_OUTCOMES.CLEAR);
    assert.equal(probeIslandHistoryOnly.approvalKind, null);
    assert.equal(probeIslandHistoryOnly.clicked, false);
    assert.equal((await listPageTargets()).length, 1);

    //    8H) 新版 Island 非沙箱 Gmail/OAuth 确认卡 -> 开关开启亦严拒点击（服务端点击计数为 0），报 waiting_approval(other_confirmation)；
    nonSandboxIslandClickCount = 0;
    const probeIslandNonSandbox = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_non_sandbox',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_non_sandbox_approval`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeIslandNonSandbox.probed, true);
    assert.equal(probeIslandNonSandbox.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(probeIslandNonSandbox.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION);
    assert.equal(probeIslandNonSandbox.clicked, false);
    assert.equal(nonSandboxIslandClickCount, 0, '新版 Island 非沙箱卡严禁触发点击');
    assert.equal((await listPageTargets()).length, 1);

    //    8I) 新版 Island 超长命令（>4000 字把 Cwd: 顶至尾部且同长前导同行）+ 视口下方按钮 + 140px 固定底栏覆盖反例：
    //        验证 inspectApprovalCards 绝不截丢底部沙箱 Cwd:，且 clickSandboxApprovalButton 先居中滚离底栏再点击并复核 button_disabled！
    const probeIslandLongBottom = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_long_bottom',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_long_cmd_bottom_covered`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      verifyWaitMs: 1500,
    });
    assert.equal(probeIslandLongBottom.probed, true);
    assert.equal(
      probeIslandLongBottom.outcome,
      APPROVAL_OUTCOMES.AUTO_APPROVED,
      `8I 超长命令+固定底栏确认卡必须保留 Cwd 并居中点击放行，实测=${JSON.stringify(probeIslandLongBottom)}`,
    );
    assert.equal(probeIslandLongBottom.approvalKind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
    assert.equal(probeIslandLongBottom.clicked, true);
    assert.equal(probeIslandLongBottom.verifiedBy, 'button_disabled');
    assert.equal((await listPageTargets()).length, 1);

    //    8J) V2.2.1-B 自家 Superswarm Mcp 官方 12 工具偶发 3 按钮确认卡 + 参数注入/第三方冒充必红反例：
    //        - 沙箱开关开、MCP 开关关 -> 严拒点击（0 次点击），精确报 waiting_approval(superswarm_mcp_tool, toolName='workspace_read_chunk')；
    //        - 沙箱开关关、MCP 开关开 -> 精确只点一次性「允许」（绝不点「始终允许」），1.8s 内复核 button_disabled -> auto_approved(superswarm_mcp_tool)；
    //        - 非白名单工具参数夹带 claim_task 与第三方标题夹带 Superswarm Mcp -> 两开关全开仍 0 点击报 waiting_approval(other_confirmation)！
    mcpOnceClickCount = 0;
    mcpAlwaysClickCount = 0;
    const probeMcpSwitchOff = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_mcp_off',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_mcp_tool_approval`,
      allowAutoApprove: true,
      allowAutoApproveMcp: false,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeMcpSwitchOff.probed, true);
    assert.equal(probeMcpSwitchOff.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(probeMcpSwitchOff.approvalKind, APPROVAL_KINDS.SUPERSWARM_MCP_TOOL);
    assert.equal(probeMcpSwitchOff.toolName, 'workspace_read_chunk');
    assert.equal(probeMcpSwitchOff.clicked, false);
    assert.equal(mcpOnceClickCount, 0, 'MCP 独立开关关闭时即使沙箱开关开启也绝不可点击');
    assert.equal(mcpAlwaysClickCount, 0);
    assert.equal((await listPageTargets()).length, 1);

    const probeMcpSwitchOn = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_mcp_on',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_mcp_tool_approval`,
      allowAutoApprove: false,
      allowAutoApproveMcp: true,
      settleWaitMs: 600,
      verifyWaitMs: 1500,
    });
    assert.equal(probeMcpSwitchOn.probed, true);
    assert.equal(probeMcpSwitchOn.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(probeMcpSwitchOn.approvalKind, APPROVAL_KINDS.SUPERSWARM_MCP_TOOL);
    assert.equal(probeMcpSwitchOn.toolName, 'workspace_read_chunk');
    assert.equal(probeMcpSwitchOn.clicked, true);
    assert.equal(probeMcpSwitchOn.verifiedBy, 'button_disabled');
    assert.equal(mcpOnceClickCount, 1, '开启 MCP 独立开关后应精确点击 1 次一次性「允许」');
    assert.equal(mcpAlwaysClickCount, 0, '严禁越权点击「始终允许」');
    assert.equal((await listPageTargets()).length, 1);

    nonSandboxIslandClickCount = 0;
    const probeMcpParamInject = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_mcp_param_inject',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_mcp_injection_bypass`,
      allowAutoApprove: true,
      allowAutoApproveMcp: true,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeMcpParamInject.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(probeMcpParamInject.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION);
    assert.equal(probeMcpParamInject.clicked, false);
    assert.equal(nonSandboxIslandClickCount, 0, '非白名单工具通过参数夹带白名单工具名绝不可绕过');

    const probeMcpThirdPartySpoof = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_mcp_third_party_spoof',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_third_party_spoof_mcp`,
      allowAutoApprove: true,
      allowAutoApproveMcp: true,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeMcpThirdPartySpoof.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(probeMcpThirdPartySpoof.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION);
    assert.equal(probeMcpThirdPartySpoof.clicked, false);
    assert.equal(nonSandboxIslandClickCount, 0, '第三方卡片正文夹带 Superswarm Mcp 绝不可点击');

    const probeMixedMcpGmail = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_mixed_mcp_gmail',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_mixed_valid_mcp_and_gmail`,
      allowAutoApprove: true,
      allowAutoApproveMcp: true,
      settleWaitMs: 600,
      verifyWaitMs: 800,
    });
    assert.equal(probeMixedMcpGmail.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL);
    assert.equal(probeMixedMcpGmail.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION);
    assert.equal(probeMixedMcpGmail.clicked, false);
    assert.equal(nonSandboxIslandClickCount, 0, '同页混放非法 Gmail 卡与合法 MCP 卡必须保守降级 0 点击');

    //    8J-FU) 真实 Chrome follow_up 进门前拦截 Superswarm Mcp 卡并自动一次性放行（0 次调 beforeClickSend，秒关 Tab 归 1）
    let mcpFuBeginCalls = 0;
    await assert.rejects(
      () => driver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_island_mcp_fu',
        leaseGeneration: 1,
        messageSeq: 1,
        actionKind: ACTION_KINDS.FOLLOW_UP,
        chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_mcp_tool_approval`,
        prompt: '不应白发的续聊',
        allowAutoApprove: false,
        allowAutoApproveMcp: true,
        beforeClickSend: async () => {
          mcpFuBeginCalls += 1;
          return { permitGranted: true };
        },
      }),
      (err) => err instanceof FollowUpApprovalInterceptError
        && err.outcome === APPROVAL_OUTCOMES.AUTO_APPROVED
        && err.approvalKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL
        && err.toolName === 'workspace_read_chunk'
        && err.pageCloseConfirmed === true,
    );
    assert.equal(mcpFuBeginCalls, 0, 'follow_up 进门命中 MCP 卡时绝不可调用 beforeClickSend');
    assert.equal((await listPageTargets()).length, 1);

    //    8K) V2.2.1-B 静默巡检防「网页已停笔/只写 Canvas 忘调 complete_task」真实 Chrome 双拍正反例：
    //        8K-1 纯 Canvas（0 正文字数，无 planPill）-> 仍精准识别 finished_without_complete(null)
    const probeIdleCanvas = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_idle_canvas',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_idle_canvas_without_complete`,
      settleWaitMs: 400,
      idleVerifyWaitMs: 400,
    });
    assert.equal(probeIdleCanvas.probed, true);
    assert.equal(probeIdleCanvas.outcome, APPROVAL_OUTCOMES.FINISHED_WITHOUT_COMPLETE);
    assert.equal(probeIdleCanvas.approvalKind, null);
    assert.equal((await listPageTargets()).length, 1);

    //        8K-2 Island 仅折叠思考块（0 真正正文 + sr-only 干扰文本）-> 严守零误报保守退回 clear
    const probeThoughtOnly = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_thought_only_island',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_idle_thought_only_island`,
      settleWaitMs: 400,
      idleVerifyWaitMs: 400,
    });
    assert.equal(probeThoughtOnly.probed, true);
    assert.equal(probeThoughtOnly.outcome, APPROVAL_OUTCOMES.CLEAR, '仅折叠思考块与 sr-only 绝不可误报 finished_without_complete');
    assert.equal(probeThoughtOnly.approvalKind, null);

    //        8K-3 仅 20 余字短过渡句（无 toolbar / 无 Canvas / 无完成胶囊，模拟切去跑沙箱间隙）-> 保守退回 clear
    const probeShortTransition = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_short_transition',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_idle_short_transition`,
      settleWaitMs: 400,
      idleVerifyWaitMs: 400,
    });
    assert.equal(probeShortTransition.probed, true);
    assert.equal(probeShortTransition.outcome, APPROVAL_OUTCOMES.CLEAR, '缺完工信号的短过渡句必须保守退回 clear');
    assert.equal(probeShortTransition.approvalKind, null);

    const probePendingSpinner = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_pending_spinner',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_idle_pending_spinner`,
      settleWaitMs: 400,
      idleVerifyWaitMs: 400,
    });
    assert.equal(probePendingSpinner.probed, true);
    assert.equal(probePendingSpinner.outcome, APPROVAL_OUTCOMES.CLEAR, '可见进度条/运行中胶囊必须保守退回 clear');
    assert.equal(probePendingSpinner.approvalKind, null);

    const probeGrowingText = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_growing_text',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_idle_growing_response`,
      settleWaitMs: 300,
      idleVerifyWaitMs: 650,
    });
    assert.equal(probeGrowingText.probed, true);
    assert.equal(probeGrowingText.outcome, APPROVAL_OUTCOMES.CLEAR, '双拍期间文本仍在增长必须保守退回 clear');
    assert.equal(probeGrowingText.approvalKind, null);

    const probeStillGenerating = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_still_generating',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_generating_busy`,
      settleWaitMs: 300,
      idleVerifyWaitMs: 400,
    });
    assert.equal(probeStillGenerating.probed, true);
    assert.equal(probeStillGenerating.outcome, APPROVAL_OUTCOMES.CLEAR, 'Stop 按钮可见时必须保守退回 clear');
    assert.equal(probeStillGenerating.approvalKind, null);
    assert.equal((await listPageTargets()).length, 1);

    //    8L) 沙箱 Cwd 白名单扩展（/tmp 超长卡正例）、路径穿越攻击（/tmp/../etc 必红反例）与原生「浏览器」3 按钮远程隐私授权卡 100% 拦截：
    const probeTmpCwd = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_remy_tmp_long',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_remy_cwd_tmp_long`,
      allowAutoApprove: true,
      settleWaitMs: 600,
    });
    assert.equal(probeTmpCwd.probed, true);
    assert.equal(probeTmpCwd.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED, '真机同构超长卡 Cwd: /tmp 应被精准自动放行');
    assert.equal(probeTmpCwd.approvalKind, APPROVAL_KINDS.SANDBOX_RUN_COMMAND);
    assert.equal(probeTmpCwd.clicked, true);
    assert.equal(probeTmpCwd.verifiedBy, 'button_disabled');

    const probeTraversal = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_remy_traversal',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_remy_cwd_traversal`,
      allowAutoApprove: true,
      allowAutoApproveMcp: true,
      settleWaitMs: 500,
    });
    assert.equal(probeTraversal.probed, true);
    assert.equal(probeTraversal.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL, '含 Cwd: /tmp/../etc 穿越攻击必须严格拒绝');
    assert.equal(probeTraversal.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION);
    assert.equal(probeTraversal.clicked, false);

    const probeBrowserAuth = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_island_browser_auth',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_browser_privacy_auth`,
      allowAutoApprove: true,
      allowAutoApproveMcp: true,
      settleWaitMs: 500,
    });
    assert.equal(probeBrowserAuth.probed, true);
    assert.equal(probeBrowserAuth.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL, '黑名单模式关闭时原生「浏览器」3 按钮隐私授权卡必须 100% 拦截');
    assert.equal(probeBrowserAuth.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION);
    assert.equal(probeBrowserAuth.clicked, false);
    assert.equal(nonSandboxIslandClickCount, 0, '路径穿越与黑名单关闭时浏览器卡全程必须 0 点击');
    assert.equal(browserOnceClickCount, 0, '黑名单模式关闭时绝不可点击浏览器卡允许一次');
    assert.equal(browserAlwaysClickCount, 0, '全程严禁点击始终允许');
    assert.equal((await listPageTargets()).length, 1);

    //    8M) 黑名单硬护栏模式（allowAutoApproveBlacklist=true）真机 Chrome 158 正反例全链路：
    //        8M-1 正例：「浏览器」3 按钮卡精准点击「允许一次」（0 次碰「始终允许」），返回 auto_approved(cloud_tool_action) + button_disabled；
    browserOnceClickCount = 0;
    browserAlwaysClickCount = 0;
    const probeBrowserBl = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_bl_browser',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_island_browser_privacy_auth`,
      allowAutoApprove: false,
      allowAutoApproveMcp: false,
      allowAutoApproveBlacklist: true,
      settleWaitMs: 600,
      verifyWaitMs: 1200,
    });
    assert.equal(probeBrowserBl.probed, true);
    assert.equal(probeBrowserBl.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED, '黑名单模式应精准放行「浏览器」3 按钮卡');
    assert.equal(probeBrowserBl.approvalKind, APPROVAL_KINDS.CLOUD_TOOL_ACTION);
    assert.equal(probeBrowserBl.clicked, true);
    assert.equal(probeBrowserBl.verifiedBy, 'button_disabled');
    assert.equal(browserOnceClickCount, 1, '必须精准点击「允许一次」1 次');
    assert.equal(browserAlwaysClickCount, 0, '严禁触碰「始终允许」按钮');

    //        8M-2 正例：非常规沙箱目录（Cwd: /opt/custom_env）卡放行 auto_approved(cloud_tool_action) + button_disabled；
    const probeCustomCwdBl = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_bl_custom_cwd',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_remy_custom_cwd_sandbox`,
      allowAutoApprove: false,
      allowAutoApproveMcp: false,
      allowAutoApproveBlacklist: true,
      settleWaitMs: 600,
      verifyWaitMs: 1200,
    });
    assert.equal(probeCustomCwdBl.probed, true);
    assert.equal(probeCustomCwdBl.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED, '黑名单模式应放行非常规目录沙箱卡');
    assert.equal(probeCustomCwdBl.approvalKind, APPROVAL_KINDS.CLOUD_TOOL_ACTION);
    assert.equal(probeCustomCwdBl.clicked, true);
    assert.equal(probeCustomCwdBl.verifiedBy, 'button_disabled');

    //        8M-3 必红反例：付款 / Gmail / Google Drive / 删号改密 / OAuth 全部 0 点击拦截为 waiting_approval(other_confirmation)；
    blacklistBlockedClickCount = 0;
    for (const variant of ['payment', 'gmail', 'drive', 'delete_account', 'oauth']) {
      const probeBlBlocked = await driver.probeTaskApproval({
        slotId: 'smoke-1',
        taskId: `task_smoke_bl_block_${variant}`,
        chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_blacklist_blocked_${variant}`,
        allowAutoApprove: true,
        allowAutoApproveMcp: true,
        allowAutoApproveBlacklist: true,
        settleWaitMs: 500,
        verifyWaitMs: 800,
      });
      assert.equal(probeBlBlocked.probed, true);
      assert.equal(probeBlBlocked.outcome, APPROVAL_OUTCOMES.WAITING_APPROVAL, `黑名单反例 ${variant} 必须严拒放行`);
      assert.equal(probeBlBlocked.approvalKind, APPROVAL_KINDS.OTHER_CONFIRMATION, `黑名单反例 ${variant} 必须报 other_confirmation`);
      assert.equal(probeBlBlocked.clicked, false, `黑名单反例 ${variant} 必须 0 点击`);
    }
    assert.equal(blacklistBlockedClickCount, 0, '5 类高危黑名单确认卡全程必须 0 点击');

    //        8M-4 活跃页观察器接入黑名单模式实测：精准点一次性「允许一次」，绝不碰「始终允许」，Tab 归 1 零残留；
    browserOnceClickCount = 0;
    browserAlwaysClickCount = 0;
    const blWatchBrowserInfo = await pool.getExistingSlotCdp('smoke-1');
    const blWatchAdapter = driver._getAdapter();
    const blOpened = await blWatchAdapter.openPage({
      slotId: 'smoke-1',
      cdpPort: blWatchBrowserInfo.cdpPort,
      wsEndpoint: blWatchBrowserInfo.wsEndpoint,
      url: `http://127.0.0.1:${htmlPort}/app/thread_island_browser_privacy_auth`,
      taskId: 'task_smoke_bl_watcher',
      readonly: false,
      skipComposerWait: true,
    });
    try {
      const watchActs = await blWatchAdapter.dismissTaskOnboardingAndApproveTools(blOpened.page, {
        clickedKeys: new Map(),
        allowOnboarding: false,
        allowToolCards: false,
        allowSandboxCards: false,
        allowBlacklistCards: true,
      });
      assert.equal(watchActs.length, 1);
      assert.equal(watchActs[0].kind, 'approval_card');
      assert.equal(watchActs[0].approvalKind, APPROVAL_KINDS.CLOUD_TOOL_ACTION);
      assert.equal(watchActs[0].buttonText, '允许一次');
      assert.equal(browserOnceClickCount, 1);
      assert.equal(browserAlwaysClickCount, 0);
    } finally {
      await blWatchAdapter.closePage(blOpened.page, blOpened.browser);
    }
    assert.equal((await listPageTargets()).length, 1);

    //    8N) 防秒关页砍断审批 POST 必红回归（真实系统 Chrome 158，覆盖 4 条完整路径）：
    //        8N-0 必红基线：模拟旧版一看到乐观 disabled 立刻关页（minDwell=0/maxWait=0/grace=0）-> 1200ms 延迟 POST 被砍断（completed=0）！
    delayedRpcStarted = 0;
    delayedRpcCompleted = 0;
    delayedRpcAborted = 0;
    const probeLegacyClose = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_delayed_post_legacy_abort',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_remy_delayed_post`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      postClickMinDwellMs: 0,
      postClickMaxWaitMs: 0,
      postClickGraceMs: 0,
    });
    assert.equal(probeLegacyClose.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(delayedRpcCompleted, 0, '旧秒关页必砍断 1200ms 延迟审批 POST（completed 必须为 0）');
    assert.equal((await listPageTargets()).length, 1);

    //        8N-1 正例（全走生产默认值 4000/8000/600）：乐观 50ms disabled + 1200ms 延迟审批 POST + /gen_204 噪声打点 -> 稳等后端 200 落盘！
    delayedRpcStarted = 0;
    delayedRpcCompleted = 0;
    delayedRpcAborted = 0;
    const probeDelayedPostOk = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_delayed_post_ok',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_remy_delayed_post`,
      allowAutoApprove: true,
      settleWaitMs: 600,
    });
    assert.equal(probeDelayedPostOk.probed, true);
    assert.equal(probeDelayedPostOk.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(probeDelayedPostOk.verifiedBy, 'button_disabled');
    assert.equal(probeDelayedPostOk.rpcSettleReason, 'post_rpc_2xx', `应稳等延迟 POST 返回 2xx 再关页，实测=${JSON.stringify(probeDelayedPostOk)}`);
    assert.ok(probeDelayedPostOk.postSettledCount >= 1);
    assert.ok(probeDelayedPostOk.postClickDwellMs >= 1200, `驻留时长应 >=1200ms，实测=${probeDelayedPostOk.postClickDwellMs}`);
    assert.equal(delayedRpcCompleted, 1, '后端必须完整收到 1 次审批 POST 并返回 200 OK');
    assert.equal(delayedRpcAborted, 0, '严禁提前关页砍断在途审批 POST');
    assert.equal((await listPageTargets()).length, 1);

    //        8N-2 正例（WS/长连无独立 POST，全走生产默认 4000ms 最少驻留）：稳守 >=3800ms 再关页！
    const probeWsDwell = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_ws_min_dwell',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_remy_cwd_tmp_long`,
      allowAutoApprove: true,
      settleWaitMs: 600,
    });
    assert.equal(probeWsDwell.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(probeWsDwell.rpcSettleReason, 'min_dwell_elapsed');
    assert.equal(probeWsDwell.postSettledCount, 0);
    assert.ok(probeWsDwell.postClickDwellMs >= 3800, `无 POST 时应强制最少驻留 ~4000ms，实测=${probeWsDwell.postClickDwellMs}`);
    assert.equal((await listPageTargets()).length, 1);

    //        8N-3 正例（无独立 POST 但恢复可见 Stop 生成态）：触发 generating_resumed 快速放行关页！
    const probeResumeGen = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_resume_gen_fast',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_remy_resumed_generating`,
      allowAutoApprove: true,
      settleWaitMs: 600,
    });
    assert.equal(probeResumeGen.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(probeResumeGen.rpcSettleReason, 'generating_resumed');
    assert.ok(probeResumeGen.postClickDwellMs < 3500, `恢复可见 Stop 生成态应早于 4000ms 结算，实测=${probeResumeGen.postClickDwellMs}`);
    assert.equal((await listPageTargets()).length, 1);

    //        8N-4 上限止损保护：5000ms 挂起 POST 受 maxWaitMs 硬上限及时止损不无限挂页！
    const probeMaxWait = await driver.probeTaskApproval({
      slotId: 'smoke-1',
      taskId: 'task_smoke_delayed_post_max_wait',
      chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_remy_delayed_post_5000`,
      allowAutoApprove: true,
      settleWaitMs: 600,
      postClickMinDwellMs: 400,
      postClickMaxWaitMs: 1400,
      postClickGraceMs: 100,
    });
    assert.equal(probeMaxWait.outcome, APPROVAL_OUTCOMES.AUTO_APPROVED);
    assert.equal(probeMaxWait.rpcSettleReason, 'max_wait_timeout');
    assert.ok(probeMaxWait.postClickDwellMs >= 1300 && probeMaxWait.postClickDwellMs < 3500);
    assert.equal((await listPageTargets()).length, 1);

    //    8O) 真实 Chrome 158 多图上传防误选 [capture] 摄像头控件 + 单文件框逐张兜底必红回归：
    const uploadFixtureDir = path.join(tmpRoot, 'upload-fixtures');
    fs.mkdirSync(uploadFixtureDir, { recursive: true });
    const refImg1 = path.join(uploadFixtureDir, 'ref1.png');
    const refImg2 = path.join(uploadFixtureDir, 'ref2.jpg');
    const refImg3 = path.join(uploadFixtureDir, 'ref3.png');
    const refDoc = path.join(uploadFixtureDir, 'spec.md');
    fs.writeFileSync(refImg1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(refImg2, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    fs.writeFileSync(refImg3, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(refDoc, '# Multi-upload spec\n', 'utf8');

    const uploadBrowserInfo = await pool.getExistingSlotCdp('smoke-1');
    const uploadAdapter = driver._getAdapter();

    //        8O-1 复刻 Gemini 2026 Island 3 个 input[type="file"]：3 张 PNG/JPG 必避开 idx=1 [capture] 并命中 idx=0 一次全量上传
    const upIslandOpened = await uploadAdapter.openPage({
      slotId: 'smoke-1',
      cdpPort: uploadBrowserInfo.cdpPort,
      wsEndpoint: uploadBrowserInfo.wsEndpoint,
      url: `http://127.0.0.1:${htmlPort}/app/thread_island_3inputs_upload`,
      taskId: 'task_smoke_upload_island_3img',
      readonly: false,
      skipComposerWait: false,
    });
    try {
      await uploadAdapter.uploadFiles(upIslandOpened.page, [refImg1, refImg2, refImg3]);
      const upState = await upIslandOpened.page.evaluate(() => ({
        captureHits: window.__captureInputHits,
        uploadedByIdx: window.__uploadedByIdx,
      }));
      assert.equal(upState.captureHits, 0, '严禁触碰带 [capture] 的摄像头拍照控件');
      assert.deepEqual(
        upState.uploadedByIdx[0],
        [['ref1.png', 'ref2.jpg', 'ref3.png']],
        `应精准命中 idx=0 通用多文件框一次送入全部 3 张图，实测=${JSON.stringify(upState.uploadedByIdx)}`,
      );
      assert.deepEqual(upState.uploadedByIdx[1], [], 'idx=1 拍照控件不得收到任何文件');
      assert.deepEqual(upState.uploadedByIdx[2], [], 'idx=2 单文件控件不得被误用');
    } finally {
      await uploadAdapter.closePage(upIslandOpened.page, upIslandOpened.browser);
    }
    assert.equal((await listPageTargets()).length, 1, '8O-1 上传验证完必须 0 残留页');

    //        8O-2 复刻 Gemini 2026 Island 3 个 input[type="file"]：混合多图 + 文档同样避开 [capture] 走 idx=0 一次送入
    const upMixedOpened = await uploadAdapter.openPage({
      slotId: 'smoke-1',
      cdpPort: uploadBrowserInfo.cdpPort,
      wsEndpoint: uploadBrowserInfo.wsEndpoint,
      url: `http://127.0.0.1:${htmlPort}/app/thread_island_3inputs_upload`,
      taskId: 'task_smoke_upload_island_mixed',
      readonly: false,
      skipComposerWait: false,
    });
    try {
      await uploadAdapter.uploadFiles(upMixedOpened.page, [refImg1, refImg2, refDoc]);
      const mixedState = await upMixedOpened.page.evaluate(() => ({
        captureHits: window.__captureInputHits,
        uploadedByIdx: window.__uploadedByIdx,
      }));
      assert.equal(mixedState.captureHits, 0, '混合上传严禁触碰 [capture] 拍照控件');
      assert.deepEqual(mixedState.uploadedByIdx[0], [['ref1.png', 'ref2.jpg', 'spec.md']]);
      assert.deepEqual(mixedState.uploadedByIdx[1], []);
    } finally {
      await uploadAdapter.closePage(upMixedOpened.page, upMixedOpened.browser);
    }
    assert.equal((await listPageTargets()).length, 1, '8O-2 混合上传验证完必须 0 残留页');

    //        8O-3 兜底仅剩非拍照 multiple=false 单文件框：上传 2 张图自动逐张送入，绝不抛 Non-multiple file input 异常
    const upSeqOpened = await uploadAdapter.openPage({
      slotId: 'smoke-1',
      cdpPort: uploadBrowserInfo.cdpPort,
      wsEndpoint: uploadBrowserInfo.wsEndpoint,
      url: `http://127.0.0.1:${htmlPort}/app/thread_single_file_input_fallback`,
      taskId: 'task_smoke_upload_single_fallback',
      readonly: false,
      skipComposerWait: false,
    });
    try {
      await uploadAdapter.uploadFiles(upSeqOpened.page, [refImg1, refImg2]);
      const seqState = await upSeqOpened.page.evaluate(() => ({
        captureHits: window.__captureInputHits,
        seqBatches: window.__seqBatches,
        seqUploadedFiles: window.__seqUploadedFiles,
      }));
      assert.equal(seqState.captureHits, 0, '单文件兜底亦严禁触碰 [capture] 拍照陷阱');
      assert.deepEqual(seqState.seqBatches, [['ref1.png'], ['ref2.jpg']], '非 multiple 控件必须逐张分批 setInputFiles');
      assert.deepEqual(seqState.seqUploadedFiles, ['ref1.png', 'ref2.jpg']);
    } finally {
      await uploadAdapter.closePage(upSeqOpened.page, upSeqOpened.browser);
    }
    assert.equal((await listPageTargets()).length, 1, '8O-3 单文件逐张兜底验证完必须 0 残留页');

    //    8P) 真实 Chrome 158 平台 15 并发硬上限秒检速败（必红/必绿/观察器兜底全链路）：
    //        8P-1 必红：复刻 Gemini 平台「超出任务数量上限 - Google Gemini：当前正在运行的任务过多（上限：15 个）」
    //             必须秒抛 PlatformTaskLimitError、捕获具体 chatUrl、立即秒关页且 Chrome Tab 归 1（0 残留）！
    const limitDriver = new GeminiDriver({
      config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/app/thread_platform_limit_15` },
      chromePool: pool,
      eventLogger,
    });
    await assert.rejects(
      () =>
        limitDriver.executeDispatch({
          slotId: 'smoke-1',
          taskId: 'task_smoke_platform_limit_15',
          leaseGeneration: 1,
          messageSeq: 0,
          actionKind: ACTION_KINDS.NEW_CHAT,
          mode: 'task',
          model: '4_carbon',
          prompt: '高并发测试单',
          beforeClickSend: async () => ({ permitGranted: true }),
        }),
      (err) =>
        err instanceof PlatformTaskLimitError &&
        err.code === ERROR_CODES.PLATFORM_TASK_LIMIT_REACHED &&
        err.matchedBy === 'title_and_response' &&
        err.titleMatched === true &&
        err.pageCloseConfirmed === true &&
        typeof err.chatUrl === 'string' &&
        err.chatUrl.endsWith('/app/thread_rejected_15'),
    );
    assert.equal(limitDriver.getActivePageCount(), 0, '8P-1 命中平台上限后绝不可保留活跃页');
    assert.equal((await listPageTargets()).length, 1, '8P-1 秒关页后 Chrome Tab 必须归 1（0 残留）');

    //        8P-2 必绿防误杀：侧边栏含多条历史「超出任务数量上限」标题 + 正文提及「上限：15 个」且正常生成中（可见 Stop）
    //             绝不可误判为平台上限拒单，必须正常 sent=true 并安全释放！
    const fpGuardDriver = new GeminiDriver({
      config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/app/thread_platform_limit_false_positive_guard` },
      chromePool: pool,
      eventLogger,
    });
    try {
      const fpRes = await fpGuardDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_limit_fp_guard',
        leaseGeneration: 1,
        messageSeq: 0,
        actionKind: ACTION_KINDS.NEW_CHAT,
        mode: 'task',
        model: '4_carbon',
        prompt: '分析上限：15 个并发规则',
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      assert.equal(fpRes.sent, true, '侧边栏历史标题与生成中正文提及「上限：15 个」绝不可误杀');
      assert.equal(fpGuardDriver.hasActivePage('task_smoke_limit_fp_guard'), true);
      assert.equal(await fpGuardDriver.releasePage('task_smoke_limit_fp_guard'), true);
    } finally {
      await fpGuardDriver.closeAllPages().catch(() => {});
    }
    assert.equal((await listPageTargets()).length, 1, '8P-2 验证完必须 0 残留页');

    //        8P-3 延迟渲染兜底：发单瞬间先显 Stop（通过 post_send 窗口），900ms 后撤 Stop 弹出 15 并发拒单 -> 活跃页观察器秒抓触发回调！
    const watcherLimitDriver = new GeminiDriver({
      config: {
        ...config,
        geminiBaseUrl: `http://127.0.0.1:${htmlPort}/app/thread_platform_limit_delayed_watcher`,
        approvalWatcherIntervalMs: 300,
      },
      chromePool: pool,
      eventLogger,
    });
    let observedByWatcher = null;
    let resolveWatcherHit = null;
    const watcherHitPromise = new Promise((resolve) => {
      resolveWatcherHit = resolve;
    });
    watcherLimitDriver.setPlatformTaskLimitObserver((info) => {
      observedByWatcher = info;
      resolveWatcherHit(info);
    });
    try {
      const wRes = await watcherLimitDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_limit_delayed_watcher',
        leaseGeneration: 1,
        messageSeq: 0,
        actionKind: ACTION_KINDS.NEW_CHAT,
        mode: 'task',
        model: '4_carbon',
        prompt: '延迟拒单兜底测试单',
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      assert.equal(wRes.sent, true);
      const hit = await Promise.race([
        watcherHitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('watcher 未在 4s 内捕获延迟平台上限拒单')), 4000)),
      ]);
      assert.equal(hit.taskId, 'task_smoke_limit_delayed_watcher');
      assert.equal(hit.detectedAtStage, 'active_watcher');
      assert.equal(hit.titleMatched, true);
      assert.ok(observedByWatcher && typeof observedByWatcher.chatUrl === 'string' && observedByWatcher.chatUrl.endsWith('/app/thread_delayed_rejected_15'));
      assert.equal(await watcherLimitDriver.releasePage('task_smoke_limit_delayed_watcher'), true);
    } finally {
      await watcherLimitDriver.closeAllPages().catch(() => {});
    }
    assert.equal((await listPageTargets()).length, 1, '8P-3 观察器兜底验证完必须 0 残留页');

    //    8Q) 真实 Chrome 158 V2.2.3 follow_up `@Superswarm Mcp` 自动热重挂与安全降级（正反例全覆 + 0 残留）：
    //        8Q-1 正例：侧边栏混淆陷阱 + 多扩展菜单（Gmail/Drive/Workspace/Helper/Superswarm Mcp），
    //             必须严格精确点选 `button[role="menuitem"]` 中的 `Superswarm Mcp`（零误点其他扩展），
    //             核实 Lexical `<strong data-lexical-text="true">@Superswarm Mcp</strong>` 结构化实体 + 原正文完整发送！
    reattachWrongExtClicks.length = 0;
    reattachSubmissions.length = 0;
    const reattachDriver = new GeminiDriver({
      config: { ...config, followUpMcpReattachMenuWaitMs: 1200 },
      chromePool: pool,
      eventLogger,
    });
    try {
      const followUpBodyOk = '请调用 heartbeat_task 确认连接器恢复，并将定稿写入 outbox 后 complete_task 交卷。';
      const q1Res = await reattachDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_reattach_ok',
        leaseGeneration: 1,
        messageSeq: 2,
        actionKind: ACTION_KINDS.FOLLOW_UP,
        chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_reattach_with_superswarm`,
        prompt: followUpBodyOk,
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(q1Res.sent, true);
      assert.equal(q1Res.mcpReattach?.reattached, true, `8Q-1 必须热重挂成功，实测=${JSON.stringify(q1Res.mcpReattach)}`);
      assert.equal(q1Res.mcpReattach?.reason, 'ok');
      assert.equal(q1Res.mcpReattach?.entityTag, 'strong');
      assert.equal(q1Res.mcpReattach?.matchedItemText, 'Superswarm Mcp');
      assert.deepEqual(reattachWrongExtClicks, [], '8Q-1 绝不可误点侧边栏或 Gmail/Drive/Workspace/Helper 等其他扩展');
      const sub1 = reattachSubmissions.find((s) => s.variant === 'with_superswarm');
      assert.ok(sub1, '8Q-1 必须捕获到提交报文');
      assert.equal(sub1.hasStrongEntity, true, '8Q-1 编辑器必须保留 Lexical <strong> 结构化实体');
      assert.equal(sub1.strongText, '@Superswarm Mcp');
      assert.equal(sub1.fullText, `@Superswarm Mcp ${followUpBodyOk}`, '8Q-1 必须完整保留 @Superswarm Mcp 实体 + 空格 + 原正文');
      assert.equal(sub1.menuStillOpen, false);
      assert.equal(await reattachDriver.releasePage('task_smoke_reattach_ok'), true);
      assert.equal((await listPageTargets()).length, 1, '8Q-1 验证完必须 0 残留页');

      //        8Q-2 反例 A：弹出多扩展菜单但不含精确 `Superswarm Mcp`（含 Gmail/Drive/Workspace/Helper）->
      //             零误点其他扩展、按 Escape 关菜单、退格清干净残留 `@` 并无损降级纯文本完整发送！
      const followUpBodyNoItem = '无精确匹配项时应安全降级并完整发出纯文本正文。';
      const q2Res = await reattachDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_reattach_no_item',
        leaseGeneration: 1,
        messageSeq: 3,
        actionKind: ACTION_KINDS.FOLLOW_UP,
        chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_reattach_without_superswarm`,
        prompt: followUpBodyNoItem,
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(q2Res.sent, true, '8Q-2 降级绝不可阻断正常续聊');
      assert.equal(q2Res.mcpReattach?.reattached, false);
      assert.equal(q2Res.mcpReattach?.reason, 'menu_item_not_found');
      assert.deepEqual(reattachWrongExtClicks, [], '8Q-2 找不到精确项时绝不可误点任何其他扩展');
      const sub2 = reattachSubmissions.find((s) => s.variant === 'without_superswarm');
      assert.ok(sub2, '8Q-2 必须捕获到降级提交报文');
      assert.equal(sub2.hasStrongEntity, false);
      assert.equal(sub2.menuStillOpen, false, '8Q-2 降级后必须关闭残留菜单');
      assert.equal(sub2.fullText, followUpBodyNoItem, '8Q-2 必须彻底清理残留 @ 并原样发出纯文本正文');
      assert.equal(sub2.fullText.startsWith('@'), false);
      assert.equal(await reattachDriver.releasePage('task_smoke_reattach_no_item'), true);
      assert.equal((await listPageTargets()).length, 1, '8Q-2 验证完必须 0 残留页');

      //        8Q-3 反例 B：老 DOM 键入 `@` 无菜单弹出 -> 短超时安全退格清除 `@` 并无损降级发送 + 审计落盘！
      const followUpBodyLegacy = '老版界面无关联应用菜单也必须无损降级续发。';
      const q3Res = await reattachDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_reattach_legacy',
        leaseGeneration: 1,
        messageSeq: 4,
        actionKind: ACTION_KINDS.FOLLOW_UP,
        chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_reattach_no_menu_legacy`,
        prompt: followUpBodyLegacy,
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(q3Res.sent, true);
      assert.equal(q3Res.mcpReattach?.reattached, false);
      assert.equal(q3Res.mcpReattach?.reason, 'menu_not_opened');
      const sub3 = reattachSubmissions.find((s) => s.variant === 'no_menu_legacy');
      assert.ok(sub3, '8Q-3 必须捕获到老 DOM 降级提交报文');
      assert.equal(sub3.hasStrongEntity, false);
      assert.equal(sub3.fullText, followUpBodyLegacy, '8Q-3 老 DOM 必须清除残留 @ 并原样发出纯文本正文');
      assert.equal(await reattachDriver.releasePage('task_smoke_reattach_legacy'), true);

      // 核查审计日志精确落盘 3 条 follow_up_mcp_reattached
      const qEvents = fs.readFileSync(config.paths.eventLogPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l))
        .filter((e) => e.event_type === 'follow_up_mcp_reattached' && String(e.details?.task_id || '').startsWith('task_smoke_reattach_'));
      assert.equal(qEvents.length, 3, `8Q 必须落盘 3 条 follow_up_mcp_reattached 审计事件，实测=${qEvents.length}`);
      assert.equal(qEvents.find((e) => e.details.task_id === 'task_smoke_reattach_ok')?.details.reattached, true);
      assert.equal(qEvents.find((e) => e.details.task_id === 'task_smoke_reattach_no_item')?.details.reason, 'menu_item_not_found');
      assert.equal(qEvents.find((e) => e.details.task_id === 'task_smoke_reattach_legacy')?.details.reason, 'menu_not_opened');
    } finally {
      await reattachDriver.closeAllPages().catch(() => {});
    }
    assert.equal((await listPageTargets()).length, 1, '8Q 全套验证完必须 0 残留页');

    //        8Q-4 真实 Chrome 158 复刻附件文件名 Material Tooltip (.mat-mdc-tooltip-surface) 死盖输入框中心：
    //             fillPrompt 必须不卡满 5000ms 超时，安全绕开/focus 聚焦并完整写入正文，0 残留页！
    const tipOpened = await uploadAdapter.openPage({
      slotId: 'smoke-1',
      cdpPort: uploadBrowserInfo.cdpPort,
      wsEndpoint: uploadBrowserInfo.wsEndpoint,
      url: `http://127.0.0.1:${htmlPort}/app/thread_tooltip_blocking_editor`,
      taskId: 'task_smoke_tooltip_blocking_editor',
      readonly: false,
      skipComposerWait: false,
    });
    try {
      const tipPrompt = 'tooltip 遮挡输入框时绝不可卡死超时';
      const tTipStart = Date.now();
      await uploadAdapter.fillPrompt(tipOpened.page, tipPrompt);
      const tTipElapsed = Date.now() - tTipStart;
      const tipEditorText = await tipOpened.page.evaluate(() => (document.getElementById('composer')?.innerText || '').trim());
      assert.equal(tipEditorText, tipPrompt, '8Q-4 被 mat-mdc-tooltip-surface 盖住输入框时仍须完整写入正文');
      assert.ok(tTipElapsed < 3000, `8Q-4 移鼠+focus 兜底应秒级完成而非卡满超时，实测=${tTipElapsed}ms`);
    } finally {
      await uploadAdapter.closePage(tipOpened.page, tipOpened.browser);
    }
    assert.equal((await listPageTargets()).length, 1, '8Q-4 验证完必须 0 残留页');

    //        8Q-5 真实 Chrome 158 复刻老 Angular Quill（gemini-2）裸 `@` 截断前 5 关联应用 + 5 样式（不含 Superswarm Mcp）
    //             -> 自动追打 `Super` 精准滤出唯一项 `Superswarm Mcp`（0 误点前 10 项）-> 插入 Quill `inline-chip` 实体并带完整原正文发出！
    reattachWrongExtClicks.length = 0;
    const qlReattachDriver = new GeminiDriver({
      config: { ...config, followUpMcpReattachMenuWaitMs: 1200 },
      chromePool: pool,
      eventLogger,
    });
    try {
      const qlPrompt = '老版 Quill 追打 Super 过滤热重挂后请立刻调用 complete_task 交卷。';
      const q5Res = await qlReattachDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_smoke_reattach_ql_filter',
        leaseGeneration: 1,
        messageSeq: 5,
        actionKind: ACTION_KINDS.FOLLOW_UP,
        chatUrl: `http://127.0.0.1:${htmlPort}/app/thread_reattach_classic_ql_filter`,
        prompt: qlPrompt,
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(q5Res.sent, true);
      assert.equal(q5Res.mcpReattach?.reattached, true, `8Q-5 老 Angular 过滤热重挂必须成功，实测=${JSON.stringify(q5Res.mcpReattach)}`);
      assert.equal(q5Res.mcpReattach?.reason, 'ok');
      assert.equal(q5Res.mcpReattach?.filterApplied, true, '8Q-5 必须记录触发了 @Super 过滤路径');
      assert.equal(q5Res.mcpReattach?.entityTag, 'inline-chip');
      assert.deepEqual(reattachWrongExtClicks, [], '8Q-5 绝不可误点截断前 10 项中的任何其他扩展');
      const sub5 = reattachSubmissions.find((s) => s.variant === 'classic_ql_super_filter');
      assert.ok(sub5, '8Q-5 必须捕获老 Angular Quill 提交报文');
      assert.equal(sub5.hasInlineChip, true);
      assert.equal(sub5.chipRawText, '@Superswarm Mcp');
      assert.equal(sub5.hasAtMentionPill, true);
      assert.equal(sub5.docChipTitle, 'Superswarm Mcp');
      assert.equal(sub5.menuStillOpen, false);
      assert.equal(sub5.fullText, `Superswarm Mcp ${qlPrompt}`, '8Q-5 必须完整保留 Quill 芯片 + 空格 + 原正文');
      assert.equal(await qlReattachDriver.releasePage('task_smoke_reattach_ql_filter'), true);

      const q5Evt = fs.readFileSync(config.paths.eventLogPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l))
        .find((e) => e.event_type === 'follow_up_mcp_reattached' && e.details?.task_id === 'task_smoke_reattach_ql_filter');
      assert.ok(q5Evt, '8Q-5 必须落盘 follow_up_mcp_reattached 审计事件');
      assert.equal(q5Evt.details.reattached, true);
      assert.equal(q5Evt.details.filter_applied, true);
      assert.equal(q5Evt.details.entity_tag, 'inline-chip');
    } finally {
      await qlReattachDriver.closeAllPages().catch(() => {});
    }
    assert.equal((await listPageTargets()).length, 1, '8Q-5 验证完必须 0 残留页');

    // 9. 真实 Chrome 158 CDP 双锚流式测速全链路正反例（复刻 Gemini 2026 declared-route-island-page 结构 + 真实流式 HTTP /api/mock-stream-generate）：
    //    9A) 正常匀速流 + 折叠思考头（过滤 Unicode 省略号与图标占位防假 0ms 首字）+ 正文精确剔除按钮/sr-only/状态栏/工具栏杂字 -> sample_quality="ok" 且 0 残留页；
    const runSpeedScenario = async (scenario, targetTokens = 1500, model = 'carbon', requestedEffort = null) => {
      const scConfig = { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/speed/${scenario}` };
      const scDriver = new GeminiDriver({ config: scConfig, chromePool: pool, eventLogger });
      const sampler = new GeminiSpeedSampler({ config: scConfig, chromePool: pool, driver: scDriver, eventLogger });
      return sampler.runSpeedSample({
        sessionGen: 19,
        probeId: `spd_smoke_${scenario}`,
        slotId: 'smoke-1',
        requestedModel: model,
        requestedEffort,
        mode: 'chat',
        promptProfile: 'high_entropy_zh_en_v1',
        targetTokens,
        maxDurationSec: 30,
        allowLaunch: false,
        closeAfterIfLaunched: false,
      });
    };

    const expected16PureParagraphs = [
      '高海拔液冷机房两相沸腾微通道压降在低气压下临界热流密度左移，需借助入口过冷度与出口节流阀协同抑制干涸失稳，保证芯片热点均匀可控。',
      '自动化岸桥在海岸强阵风突袭时易诱发吊具双摆剧烈振荡，融合小车加速度前馈与钢丝绳倾角微分阻尼器能够将集装箱对位余振显著压低。',
      '低轨遥感星座星间激光链路捕获阶段受飞轮微振动频谱干扰，通过粗精两级复合伺服与带宽解耦可稳住微弧度级指向精度并减少链路失锁。',
      '超临界二氧化碳布雷顿循环压缩机逼近拟临界区时密度剧变，喘振边界控制必须实时融合进出口焓熵软测量并提前打开回流旁通执行机构。',
      '固态锂金属电池循环中负极孔隙塌缩与局部电流拥挤相互作用，构筑亲锂梯度缓冲层配合恒定外部堆叠压强可有效推迟枝晶穿刺隔膜进程。',
      '极紫外光刻掩模多层反射镜沉积残余应力引发亚纳米面形翘曲，依托背面离子束应力补偿与静电吸盘分区吸附标定可大幅削弱套刻漂移误差。',
      '深水漂浮式风电平台面临波浪与湍流风场非线性耦合载荷，悬链线系泊缆张力峰值管理须借助桨距前馈抑制纵摇共振从而延长锚链疲劳寿命。',
      '超导磁悬浮列车高速冲入长大隧道瞬间激发强烈气动微压波，在车头导流罩优化之外还需主动电磁阻尼整定来平抑悬浮间隙高频冲击波动。',
      '裂隙岩体多相地下水渗流数值求解常因渗透率跨量级跃变发散，采用混合有限体积与局部网格自适应加密可在守恒通量前提下稳定收敛。',
      '多舱室冷链集装箱遭遇供电中断时靠相变蓄冷板维持恒温区间，精细刻画门框热桥漏冷路径并优化风道回风比例是拉长断电保冷时长的关键。',
      '高密度柔性电路板微盲孔脉冲反向电镀受孔内传质边界层制约，调整正负脉冲占空比与整平剂扩散速率可避免孔口过早封堵造成空洞缺陷。',
      '深海遥控作业机器人的光电复合脐带缆在洋流剪切下产生涡激振动，交错排布螺旋列板与浮力块间距能够打断漩涡脱落相关性显著降阻减疲劳。',
      '宽禁带碳化硅牵引逆变器超高开关斜率激发出强烈共模干扰噪声，合理布置母排叠层消除寄生电感并匹配纳米晶磁芯共模扼流圈才能达标。',
      '地下综合管廊分布式光纤声学监测易受路面重卡低频震动误报影响，构建时空频谱特征提取与多尺度小波降噪门限可准确甄别非法机械施工。',
      '航空发动机单晶涡轮叶片气膜冷却微孔采用皮秒激光旋切加工，精准调控辅助气体背压与脉冲能量密度可大幅削薄孔壁重铸层并杜绝微裂纹。',
      '原子力显微镜轻敲模式悬臂梁在高湿空气液桥作用下呈现双稳态频移，采用锁相环频率跟踪叠加振幅补偿电路能显著提升纳米台阶形貌保真度。',
    ].map((txt, i) => `【段${i + 1}】${txt}`).join('\n');
    const expectedPureCharLen = Array.from(expected16PureParagraphs).length;

    const spSteady = await runSpeedScenario('steady', 1200, '4_carbon', 'high');
    assert.equal(Object.keys(spSteady.report).length, 31);
    assert.doesNotThrow(() => assertSampleReportContract(spSteady.report));
    assert.equal(spSteady.report.outcome, SAMPLE_OUTCOMES.COMPLETED);
    assert.equal(spSteady.report.sample_quality, SAMPLE_QUALITIES.OK, `9A 稳态流式样本应为 ok，实测=${JSON.stringify(spSteady.report)}`);
    assert.ok(spSteady.report.ols_r2 >= 0.95, `9A 匀速流线性度应 >=0.95，实测=${spSteady.report.ols_r2}`);
    assert.ok(spSteady.report.render_lag_ms <= 1500, `9A 渲染滞后应 <=1500ms，实测=${spSteady.report.render_lag_ms}`);
    assert.equal(
      spSteady.report.answer_chars,
      expectedPureCharLen,
      `9A 必须精确剔除所有按钮/sr-only/status/toolbar 杂字，期望=${expectedPureCharLen} 实测=${spSteady.report.answer_chars}`,
    );
    assert.equal(spSteady.report.requested_model, 'carbon');
    assert.equal(spSteady.report.observed_model, 'carbon');
    assert.equal(spSteady.report.requested_effort, 'high');
    assert.equal(spSteady.report.observed_effort, 'high');
    assert.ok(spSteady.report.t_req_to_think_ms >= 80, `应排除 Unicode 省略号与图标占位避免 0ms 假首字，实测 t_think=${spSteady.report.t_req_to_think_ms}`);
    assert.ok(spSteady.report.t_req_to_answer_ms > spSteady.report.t_req_to_think_ms, '正文首字必晚于思考首字');
    assert.ok(spSteady.report.chunk_count >= 10, `应抓到 >=10 个流式块，实测=${spSteady.report.chunk_count}`);
    assert.ok(spSteady.report.steady_est_tps > 0);
    assert.equal(spSteady.pageClosed, true);
    assert.equal((await listPageTargets()).length, 1, '9A 采样完毕临时页必须 0 残留');

    //    9B) 网络早结束但前端打字机拖尾 > 1.5s -> 真实 CDP Network.loadingFinished 识别 render_lagged；
    const spLag = await runSpeedScenario('render_lagged', 1200, '4_neon');
    assert.doesNotThrow(() => assertSampleReportContract(spLag.report));
    assert.equal(spLag.report.outcome, SAMPLE_OUTCOMES.COMPLETED);
    assert.equal(spLag.report.sample_quality, SAMPLE_QUALITIES.RENDER_LAGGED);
    assert.ok(spLag.report.render_lag_ms > 1500, `实测 render_lag_ms=${spLag.report.render_lag_ms}`);
    assert.equal(spLag.pageClosed, true);
    assert.equal((await listPageTargets()).length, 1, '9B 采样完毕临时页必须 0 残留');

    //    9C) 弹出可见「继续生成」截断按钮 -> 绝不点击续生（服务端计次为 0），精准标 truncated；
    continueBtnClickCount = 0;
    const spTrunc = await runSpeedScenario('truncated', 1200, '4_carbon');
    assert.doesNotThrow(() => assertSampleReportContract(spTrunc.report));
    assert.equal(spTrunc.report.outcome, SAMPLE_OUTCOMES.COMPLETED);
    assert.equal(spTrunc.report.sample_quality, SAMPLE_QUALITIES.TRUNCATED);
    assert.equal(continueBtnClickCount, 0, '严禁自动点击继续生成按钮');
    assert.equal((await listPageTargets()).length, 1, '9C 采样完毕临时页必须 0 残留');

    //    9D) 复读机低熵输出（helium）-> dup_ngram_ratio > 0.25 精准标 low_entropy；
    const spLowEnt = await runSpeedScenario('low_entropy', 1200, 'helium');
    assert.doesNotThrow(() => assertSampleReportContract(spLowEnt.report));
    assert.equal(spLowEnt.report.outcome, SAMPLE_OUTCOMES.COMPLETED);
    assert.equal(spLowEnt.report.sample_quality, SAMPLE_QUALITIES.LOW_ENTROPY);
    assert.ok(spLowEnt.report.dup_ngram_ratio > 0.25);
    assert.equal(spLowEnt.report.observed_model, 'helium');
    assert.equal(spLowEnt.report.requested_effort, null);
    assert.equal(spLowEnt.report.observed_effort, 'low');
    assert.equal((await listPageTargets()).length, 1, '9D 采样完毕临时页必须 0 残留');

    //    9E) 真实 CDP Network 捕获 HTTP 429 限流 -> 跳过 clickSend 8.6s 死等，真正在 <5s 内快败上报 rate_limited，0 残留；
    const t429Start = Date.now();
    const spRate = await runSpeedScenario('rate_limit', 1200, 'carbon');
    const t429Elapsed = Date.now() - t429Start;
    assert.doesNotThrow(() => assertSampleReportContract(spRate.report));
    assert.equal(spRate.report.outcome, SAMPLE_OUTCOMES.FAILED);
    assert.equal(spRate.report.sample_quality, SAMPLE_QUALITIES.FAILED);
    assert.equal(spRate.report.skip_or_error_reason, SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED);
    assert.ok(t429Elapsed < 5000, `429 必须跳过 8.6s 死等并秒级快败，实测耗时=${t429Elapsed}ms`);
    assert.equal((await listPageTargets()).length, 1, '9E 429 快败后临时页必须 0 残留');

    //    9F) 无思考块 helium 正常匀速流 + 隐藏 sr-only 防假首字 -> t_req_to_think_ms=null, sample_quality=ok, 精确字符数；
    const spNoThink = await runSpeedScenario('no_thought_hydrogen', 1200, 'helium');
    assert.doesNotThrow(() => assertSampleReportContract(spNoThink.report));
    assert.equal(spNoThink.report.outcome, SAMPLE_OUTCOMES.COMPLETED);
    assert.equal(spNoThink.report.sample_quality, SAMPLE_QUALITIES.OK, `9F 实测=${JSON.stringify(spNoThink.report)}`);
    assert.equal(spNoThink.report.observed_model, 'helium');
    assert.equal(spNoThink.report.t_req_to_think_ms, null, '无思考块模型不得伪造 t_req_to_think_ms');
    assert.equal(spNoThink.report.answer_chars, expectedPureCharLen);
    assert.equal((await listPageTargets()).length, 1, '9F 采样完毕临时页必须 0 残留');

    //    9G) 中途网络断流（流式吐 4 包后服务端 destroy 断 TCP）-> 必报 outcome=failed, skip_or_error_reason=network_error，绝不伪装 completed！
    const spMidDisc = await runSpeedScenario('mid_disconnect', 1200, '4_carbon');
    assert.doesNotThrow(() => assertSampleReportContract(spMidDisc.report));
    assert.equal(spMidDisc.report.outcome, SAMPLE_OUTCOMES.FAILED);
    assert.equal(spMidDisc.report.sample_quality, SAMPLE_QUALITIES.FAILED);
    assert.equal(spMidDisc.report.skip_or_error_reason, SAMPLE_SKIP_OR_ERROR_REASONS.NETWORK_ERROR);
    assert.equal((await listPageTargets()).length, 1, '9G 断流快败后临时页必须 0 残留');

    //    9H) Stop 可见期间中途停顿 1800ms -> detectGeneratingState 必须精准守住绝不提前截断，收齐全部 16 段精确字符数！
    const spMidPause = await runSpeedScenario('mid_pause', 1200, '4_carbon');
    assert.doesNotThrow(() => assertSampleReportContract(spMidPause.report));
    assert.equal(spMidPause.report.outcome, SAMPLE_OUTCOMES.COMPLETED);
    assert.equal(
      spMidPause.report.answer_chars,
      expectedPureCharLen,
      `9H Stop 可见期间停顿 1.8s 不得提前截断，期望=${expectedPureCharLen} 实测=${spMidPause.report.answer_chars}`,
    );
    assert.equal(spMidPause.pageClosed, true);
    assert.equal((await listPageTargets()).length, 1, '9H 采样完毕临时页必须 0 残留');

    //    9I) V2.2.1-B 静态折叠按钮「显示思路」+ 兄弟思考正文延迟落位 + 兜底流式 POST（过滤 20B 噪声 POST）：
    //        验证成功捕获真实 t_req_to_think_ms >= 80、非空 render_lag_ms 与 netAnchorMode='fallback_stream'，0 残留！
    const spFallbackThink = await runSpeedScenario('fallback_static_think', 1200, '4_carbon');
    assert.doesNotThrow(() => assertSampleReportContract(spFallbackThink.report));
    assert.equal(spFallbackThink.report.outcome, SAMPLE_OUTCOMES.COMPLETED);
    assert.equal(spFallbackThink.netAnchorMode, 'fallback_stream', `9I 应命中 fallback_stream 锚点，实测=${spFallbackThink.netAnchorMode}`);
    assert.ok(
      spFallbackThink.report.t_req_to_think_ms !== null && spFallbackThink.report.t_req_to_think_ms >= 80,
      `9I 静态「显示思路」按钮下必须从兄弟节点捕获真实 t_req_to_think_ms，实测=${spFallbackThink.report.t_req_to_think_ms}`,
    );
    assert.ok(
      spFallbackThink.report.render_lag_ms !== null && spFallbackThink.report.render_lag_ms >= 0,
      `9I 兜底流式锚点应稳定捕获 render_lag_ms，实测=${spFallbackThink.report.render_lag_ms}`,
    );
    assert.equal(spFallbackThink.report.answer_chars, expectedPureCharLen);
    assert.equal(spFallbackThink.pageClosed, true);
    assert.equal((await listPageTargets()).length, 1, '9I 采样完毕临时页必须 0 残留');

    // 10. V2.2.4 真实系统 Chrome 158 双槽架构（Island 2026 & 老 Angular）选 Helium + chat 思考等级低/中/高 + 必红反例
    for (const variant of ['island', 'angular']) {
      const v224Driver = new GeminiDriver({
        config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/v224/${variant}` },
        chromePool: pool,
        eventLogger,
      });
      try {
        // 10A) chat + helium + high / medium / low + 省略 effort 只读回读
        for (const eff of ['high', 'medium', 'low']) {
          let capturedRt = null;
          const r = await v224Driver.executeDispatch({
            slotId: 'smoke-1',
            taskId: `task_v224_${variant}_${eff}`,
            leaseGeneration: 1,
            messageSeq: 0,
            actionKind: ACTION_KINDS.NEW_CHAT,
            mode: 'chat',
            model: 'helium',
            effort: eff,
            prompt: `V224 ${variant} ${eff}`,
            beforeClickSend: async ({ observedRuntime } = {}) => {
              capturedRt = observedRuntime;
              return { permitGranted: true };
            },
          });
          assert.equal(r.sent, true);
          assert.deepEqual(capturedRt, { model: 'helium', mode: 'chat', effort: eff });
          assert.deepEqual(r.observedRuntime, { model: 'helium', mode: 'chat', effort: eff });
          const entry = v224Driver.activePages.get(`task_v224_${variant}_${eff}`);
          const autoClicked = await entry.page.evaluate(() => window.__autoClicked || 0);
          assert.equal(autoClicked, 0, `${variant} 严禁误点「自动」选项`);
          await v224Driver.releasePage(`task_v224_${variant}_${eff}`);
        }

        // 10B) chat 省略 effort -> 零点击只读回读网页默认 low（严验证 effortClickedCount === 0 消除假绿）
        const rOmit = await v224Driver.executeDispatch({
          slotId: 'smoke-1',
          taskId: `task_v224_${variant}_omit`,
          leaseGeneration: 1,
          messageSeq: 0,
          actionKind: ACTION_KINDS.NEW_CHAT,
          mode: 'chat',
          model: '4_neon',
          prompt: `V224 ${variant} omit`,
          beforeClickSend: async () => ({ permitGranted: true }),
        });
        assert.deepEqual(rOmit.observedRuntime, { model: 'neon', mode: 'chat', effort: 'low' });
        const omitEntry = v224Driver.activePages.get(`task_v224_${variant}_omit`);
        assert.equal(
          await omitEntry.page.evaluate(() => window.__effortClickedCount || 0),
          0,
          `${variant} 省略 effort 只读回读严禁点击任何思考等级单选项`,
        );
        await v224Driver.releasePage(`task_v224_${variant}_omit`);

        // 10C) task + helium -> 0 次触碰思考等级菜单，observed_runtime 绝不带 effort
        const rTask = await v224Driver.executeDispatch({
          slotId: 'smoke-1',
          taskId: `task_v224_${variant}_task`,
          leaseGeneration: 1,
          messageSeq: 0,
          actionKind: ACTION_KINDS.NEW_CHAT,
          mode: 'task',
          model: 'helium',
          prompt: `V224 ${variant} task`,
          beforeClickSend: async () => ({ permitGranted: true }),
        });
        assert.deepEqual(rTask.observedRuntime, { model: 'helium', mode: 'task' });
        assert.equal('effort' in rTask.observedRuntime, false);
        const taskEntry = v224Driver.activePages.get(`task_v224_${variant}_task`);
        const thinkOpenedInTask = await taskEntry.page.evaluate(() => window.__thinkOpenedCount || 0);
        assert.equal(thinkOpenedInTask, 0, `${variant} task 模式严禁触发思考等级菜单`);
        await v224Driver.releasePage(`task_v224_${variant}_task`);

        // 10D) 必红反例：下发 4_hydrogen 必抛 ModelUnavailableError 且 0 发送、0 残留页
        let hBeginCalled = 0;
        await assert.rejects(
          () => v224Driver.executeDispatch({
            slotId: 'smoke-1',
            taskId: `task_v224_${variant}_dep_h`,
            leaseGeneration: 1,
            messageSeq: 0,
            actionKind: ACTION_KINDS.NEW_CHAT,
            mode: 'chat',
            model: '4_hydrogen',
            prompt: '绝不可发',
            beforeClickSend: async () => { hBeginCalled += 1; return { permitGranted: true }; },
          }),
          ModelUnavailableError,
        );
        assert.equal(hBeginCalled, 0);
      } finally {
        await v224Driver.closeAllPages().catch(() => {});
      }
      assert.equal((await listPageTargets()).length, 1, `10-${variant} 验证完必须 0 残留页`);
    }

    // 10E) 无思考等级菜单页面：显式传 effort="high" 必抛 DomVerificationError 禁发送；省略 effort 放行且不瞎填 low
    const noEffDriver = new GeminiDriver({
      config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/v224/no_effort` },
      chromePool: pool,
      eventLogger,
    });
    try {
      let badBeginCalled = 0;
      await assert.rejects(
        () => noEffDriver.executeDispatch({
          slotId: 'smoke-1',
          taskId: 'task_v224_no_eff_strict',
          leaseGeneration: 1,
          messageSeq: 0,
          actionKind: ACTION_KINDS.NEW_CHAT,
          mode: 'chat',
          model: 'helium',
          effort: 'high',
          prompt: '不可证绝不发送',
          beforeClickSend: async () => { badBeginCalled += 1; return { permitGranted: true }; },
        }),
        DomVerificationError,
      );
      assert.equal(badBeginCalled, 0, '思考等级不可证时严禁进入 begin_send 或点击发送');

      const rNoEffOmit = await noEffDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_v224_no_eff_omit',
        leaseGeneration: 1,
        messageSeq: 0,
        actionKind: ACTION_KINDS.NEW_CHAT,
        mode: 'chat',
        model: 'helium',
        prompt: '省略 effort 不可证不瞎填',
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      assert.deepEqual(rNoEffOmit.observedRuntime, { model: 'helium', mode: 'chat' });
      assert.equal('effort' in rNoEffOmit.observedRuntime, false, '不可证绝不得瞎填 low');
      await noEffDriver.releasePage('task_v224_no_eff_omit');
    } finally {
      await noEffDriver.closeAllPages().catch(() => {});
    }
    assert.equal((await listPageTargets()).length, 1, '10E 验证完必须 0 残留页');

    // 10F) 初始停在「自动」-> 精准切 helium 且绝不误点「自动」与侧边栏；
    const autoStartDriver = new GeminiDriver({
      config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/v224/island_start_auto` },
      chromePool: pool,
      eventLogger,
    });
    try {
      const rFromAuto = await autoStartDriver.executeDispatch({
        slotId: 'smoke-1',
        taskId: 'task_v224_from_auto',
        leaseGeneration: 1,
        messageSeq: 0,
        actionKind: ACTION_KINDS.NEW_CHAT,
        mode: 'chat',
        model: 'helium',
        effort: 'medium',
        prompt: '从自动切到 Helium 中',
        beforeClickSend: async () => ({ permitGranted: true }),
      });
      assert.deepEqual(rFromAuto.observedRuntime, { model: 'helium', mode: 'chat', effort: 'medium' });
      const autoEntry = autoStartDriver.activePages.get('task_v224_from_auto');
      assert.equal(await autoEntry.page.evaluate(() => window.__autoClicked || 0), 0);
      assert.equal(await autoEntry.page.evaluate(() => window.__sidenavClicked || 0), 0);
      await autoStartDriver.releasePage('task_v224_from_auto');
    } finally {
      await autoStartDriver.closeAllPages().catch(() => {});
    }
    assert.equal((await listPageTargets()).length, 1, '10F 验证完必须 0 残留页');

    // 10G) 必红反例：点击「高」后网页吞掉变更（aria-checked 仍停在低）-> 二次读回必抛 DomVerificationError 且 0 begin_send；
    const staleEffDriver = new GeminiDriver({
      config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/v224/stale_effort` },
      chromePool: pool,
      eventLogger,
    });
    try {
      let staleBeginCalled = 0;
      await assert.rejects(
        () => staleEffDriver.executeDispatch({
          slotId: 'smoke-1',
          taskId: 'task_v224_stale_eff',
          leaseGeneration: 1,
          messageSeq: 0,
          actionKind: ACTION_KINDS.NEW_CHAT,
          mode: 'chat',
          model: 'helium',
          effort: 'high',
          prompt: '二次读回不符必拦截',
          beforeClickSend: async () => { staleBeginCalled += 1; return { permitGranted: true }; },
        }),
        DomVerificationError,
      );
      assert.equal(staleBeginCalled, 0, '二次读回思考等级不符严禁进入 begin_send');
    } finally {
      await staleEffDriver.closeAllPages().catch(() => {});
    }
    assert.equal((await listPageTargets()).length, 1, '10G 验证完必须 0 残留页');

    // 10H) 必红反例：请求 task 模式但页面切换任务模式失败滞留 chat -> 立即早退，0 次触碰思考等级菜单且抛 DomVerificationError；
    const stuckTaskDriver = new GeminiDriver({
      config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/v224/task_mode_stuck_chat` },
      chromePool: pool,
      eventLogger,
    });
    try {
      const adapterForStuck = stuckTaskDriver._getAdapter();
      const { page: stuckPage, browser: stuckBrowser } = await adapterForStuck.openPage({
        cdpPort: 19248,
        url: `http://127.0.0.1:${htmlPort}/v224/task_mode_stuck_chat`,
        skipComposerWait: false,
      });
      try {
        const stuckObs = await adapterForStuck.selectModeAndModel(stuckPage, {
          mode: 'task',
          model: 'helium',
          effort: null,
        });
        assert.equal(stuckObs.observedEffort, null, 'task 切模式失败时绝不可返回 effort');
      assert.equal(await stuckPage.evaluate(() => window.__thinkOpenedCount || 0), 0);
      assert.equal(await stuckPage.evaluate(() => window.__mentionOpenedCount || 0), 0);
      } finally {
        await stuckPage.close({ runBeforeUnload: true }).catch(() => {});
        await stuckBrowser.close().catch(() => {});
      }
    } finally {
      await stuckTaskDriver.closeAllPages().catch(() => {});
    }
    assert.equal((await listPageTargets()).length, 1, '10H 验证完必须 0 残留页');

    // 10I) 真实 Chrome 158 V2.2.4 chat 模式首发 new_chat 自动挂载 @Superswarm Mcp（Island & 老 Angular 双槽）+ task 模式 0 触碰 @ 菜单
    for (const v of ['island', 'angular']) {
      const chatAttachDriver = new GeminiDriver({
        config: { ...config, geminiBaseUrl: `http://127.0.0.1:${htmlPort}/v224/${v}` },
        chromePool: pool,
        eventLogger,
      });
      try {
        let capturedBeginRt = null;
        const rChat = await chatAttachDriver.executeDispatch({
          slotId: 'smoke-1',
          taskId: `task_v224_chat_mcp_${v}`,
          leaseGeneration: 1,
          messageSeq: 0,
          actionKind: ACTION_KINDS.NEW_CHAT,
          mode: 'chat',
          model: 'carbon',
          effort: 'high',
          prompt: `CHAT_MCP_BODY_${v}`,
          beforeClickSend: async ({ observedRuntime }) => {
            capturedBeginRt = observedRuntime;
            return { permitGranted: true };
          },
        });
        assert.equal(rChat.sent, true);
        assert.deepEqual(capturedBeginRt, { model: 'carbon', mode: 'chat', effort: 'high' });
        assert.equal(rChat.mcpReattach?.reattached, true, `10I-${v} chat 首发必须命中 @Superswarm Mcp 挂载`);
        const chatEntry = chatAttachDriver.activePages.get(`task_v224_chat_mcp_${v}`);
        const chatSnap = await chatEntry.page.evaluate(() => ({
          opened: window.__mentionOpenedCount || 0,
          selected: window.__mentionSelectedCount || 0,
          wrong: window.__wrongMentionClicks || 0,
          sentHasEntity: window.__lastSentHasEntity,
          sentText: window.__lastSentText,
        }));
        assert.equal(chatSnap.opened, 1, `10I-${v} 必须打开 1 次 @ 菜单`);
        assert.equal(chatSnap.selected, 1, `10I-${v} 必须选中 1 次 Superswarm Mcp`);
        assert.equal(chatSnap.wrong, 0, `10I-${v} 绝不可误点其他扩展`);
        assert.equal(chatSnap.sentHasEntity, true, `10I-${v} 发送时必须保留结构化 @Superswarm Mcp 实体`);
        assert.ok(chatSnap.sentText.includes(`CHAT_MCP_BODY_${v}`), `10I-${v} 发送正文必须完整保留`);
        await chatAttachDriver.releasePage(`task_v224_chat_mcp_${v}`);

        // 同夹具下 task 模式严禁打开 @ 菜单、严禁返回 mcpReattach
        const rTask = await chatAttachDriver.executeDispatch({
          slotId: 'smoke-1',
          taskId: `task_v224_task_nomcp_${v}`,
          leaseGeneration: 1,
          messageSeq: 0,
          actionKind: ACTION_KINDS.NEW_CHAT,
          mode: 'task',
          model: 'helium',
          prompt: `TASK_NOMCP_BODY_${v}`,
          beforeClickSend: async () => ({ permitGranted: true }),
        });
        assert.equal(rTask.sent, true);
        assert.equal(rTask.mcpReattach, undefined, `10I-${v} task 模式绝不可走 mcpReattach`);
        const taskEntry = chatAttachDriver.activePages.get(`task_v224_task_nomcp_${v}`);
        const taskSnap = await taskEntry.page.evaluate(() => ({
          opened: window.__mentionOpenedCount || 0,
          selected: window.__mentionSelectedCount || 0,
          sentHasEntity: window.__lastSentHasEntity,
          sentText: window.__lastSentText,
        }));
        assert.equal(taskSnap.opened, 0, `10I-${v} task 模式绝不可打开 @ 菜单`);
        assert.equal(taskSnap.selected, 0, `10I-${v} task 模式绝不可选中 @Superswarm Mcp`);
        assert.equal(taskSnap.sentHasEntity, false);
        assert.equal(taskSnap.sentText, `TASK_NOMCP_BODY_${v}`);
        await chatAttachDriver.releasePage(`task_v224_task_nomcp_${v}`);
      } finally {
        await chatAttachDriver.closeAllPages().catch(() => {});
      }
    }
    const newChatMcpEvts = fs.readFileSync(config.paths.eventLogPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l))
      .filter((e) => e.event_type === 'new_chat_mcp_attached' && String(e.details?.task_id || '').startsWith('task_v224_chat_mcp_'));
    assert.equal(newChatMcpEvts.length, 2, `10I 必须落盘 2 条 new_chat_mcp_attached 审计事件，实测=${newChatMcpEvts.length}`);
    assert.equal(newChatMcpEvts.every((e) => e.details?.reattached === true && e.details?.mode === 'chat'), true);
    assert.equal(
      fs.readFileSync(config.paths.eventLogPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l))
        .some((e) => e.event_type === 'new_chat_mcp_attached' && String(e.details?.task_id || '').startsWith('task_v224_task_nomcp_')),
      false,
      '10I task 模式绝不可落盘 new_chat_mcp_attached',
    );
    assert.equal((await listPageTargets()).length, 1, '10I 验证完必须 0 残留页');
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
