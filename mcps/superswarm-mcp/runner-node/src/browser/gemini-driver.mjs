/**
 * SuperSwarm MCP Runner Gemini 网页端驱动模块（支持惰性 Playwright CDP 连接与测试适配器注入）。
 * 核心不变量：
 * 1. follow_up 续聊必须携带本机已保存的 chatUrl，缺失时立即报错 CHAT_URL_MISSING，严禁错开新对话；
 * 2. 检测到登录跳转或人机验证/风控页时立即暂停该槽位并抛 SlotPausedError，绝不绕过任何验证码或风控；
 * 3. new_chat 必须执行模式与模型 DOM 二次核验，不匹配立即抛 DomVerificationError；
 * 4. 点击发送按钮前一瞬必须调用 beforeClickSend() 两阶段门控，被拒绝不点击发送；
 * 5. 只读对账 inspectReadonlyChatUrl 严禁执行任何输入或点击发送操作。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  ACTION_KINDS,
  DEFAULTS,
  ERROR_CODES,
  GEMINI_MODELS,
  GEMINI_MODES,
  SLOT_STATES,
} from '../constants.mjs';

/**
 * 槽位因登录态失效或人机验证风控被暂停时抛出的受控错误。
 */
export class SlotPausedError extends Error {
  constructor(message, { pauseState, code, reason = null, slotId = null } = {}) {
    super(message || reason || '槽位已暂停');
    this.name = 'SlotPausedError';
    this.pauseState = pauseState;
    this.code = code;
    this.reason = reason || message || '槽位已暂停';
    this.slotId = slotId;
  }
}

/**
 * 模式或模型 DOM 二次核验未命中预期值时抛出的错误。
 */
export class DomVerificationError extends Error {
  constructor(message, { observedMode = null, observedModel = null, expectedMode = null, expectedModel = null } = {}) {
    super(message || 'DOM 模式或模型二次核验失败');
    this.name = 'DomVerificationError';
    this.code = ERROR_CODES.DOM_VERIFICATION_FAILED;
    this.observedMode = observedMode;
    this.observedModel = observedModel;
    this.expectedMode = expectedMode;
    this.expectedModel = expectedModel;
  }
}

const CHALLENGE_URL_PATTERNS = [
  /google\.com\/sorry(?:\/|\?|$)/i,
  /\/sorry\/index/i,
  /recaptcha/i,
  /challenge\/captcha/i,
];

const CHALLENGE_TEXT_PATTERNS = [
  /\bunusual traffic\b/i,
  /\bverify you are human\b/i,
  /\bverify that you are human\b/i,
  /\bare you a robot\b/i,
  /\bi['’]?m not a robot\b/i,
  /\bi am not a robot\b/i,
  /\brecaptcha\b/i,
  /\bhcaptcha\b/i,
  /\bcaptcha\b/i,
  /\bcloudflare turnstile\b/i,
  /\bcomplete the security check\b/i,
  /人机身份验证/,
  /人机验证/,
  /异常流量/,
  /请验证您是人类/,
  /请完成安全验证/,
];

const AUTH_URL_PATTERNS = [
  /(?:^|\/\/)accounts\.google\.com(?:[/:?#]|$)/i,
  /\/servicelogin\b/i,
  /\/v3\/signin\b/i,
];

const AUTH_TITLE_PATTERNS = [
  /\bsign in\b/i,
  /\blog in\b/i,
  /登录\s*[-–—]?\s*google/i,
  /google\s*账号.*登录/i,
  /^登录$/,
];

const AUTH_BODY_PATTERNS = [
  /\bsign in to continue\b/i,
  /\bsign in with google\b/i,
  /\bsign in to gemini\b/i,
  /\buse your google account\b/i,
  /\bchoose an account\b/i,
  /\byou have been signed out\b/i,
  /\bsession expired\b/i,
  /登录以继续/,
  /请先登录/,
  /登录\s*google\s*账号/i,
  /登录已过期/,
  /会话已过期/,
  /重新登录/,
];

const READONLY_ERROR_BANNER_PATTERNS = [
  /\bsomething went wrong\b/i,
  /\bfailed to send\b/i,
  /\bmessage not sent\b/i,
  /\bcould(?:n't| not) send\b/i,
  /\bconversation not found\b/i,
  /\bchat not found\b/i,
  /\bunable to load\b/i,
  /\bunable to process\b/i,
  /\berror sending\b/i,
  /发送失败/,
  /消息未发送/,
  /无法加载对话/,
  /对话不存在/,
  /出了点问题/,
  /出错了，请重试/,
  /发生错误/,
];

/**
 * 检测页面是否跳转登录页或命中人机验证/风控拦截。
 * 严禁尝试自动通过或绕过任何验证页，命中后由调用方暂停槽位等待人工处理。
 * 当 hasComposer === true（已确认渲染出正常对话输入编辑器）时，
 * 仅依据 URL 与标题判定，绝不扫描聊天正文 bodyText 防止对话内容误触发熔断。
 */
export function checkPageForAuthOrChallenge({ url = '', bodyText = '', title = '', hasComposer = null } = {}) {
  const safeUrl = String(url ?? '');
  const safeTitle = String(title ?? '');
  const safeBody = String(bodyText ?? '');
  const checkBody = hasComposer !== true;

  for (const pat of CHALLENGE_URL_PATTERNS) {
    if (pat.test(safeUrl)) {
      return {
        paused: true,
        pauseState: SLOT_STATES.CHALLENGE_PAUSED,
        code: ERROR_CODES.SLOT_CHALLENGE_DETECTED,
        reason: '检测到风控或人机验证页面链接，已暂停槽位等待人工核验',
      };
    }
  }
  const challengeTarget = checkBody ? `${safeTitle}\n${safeBody}` : safeTitle;
  for (const pat of CHALLENGE_TEXT_PATTERNS) {
    if (pat.test(challengeTarget)) {
      return {
        paused: true,
        pauseState: SLOT_STATES.CHALLENGE_PAUSED,
        code: ERROR_CODES.SLOT_CHALLENGE_DETECTED,
        reason: '检测到人机验证或异常流量拦截提示，已暂停槽位等待人工处理',
      };
    }
  }

  for (const pat of AUTH_URL_PATTERNS) {
    if (pat.test(safeUrl)) {
      return {
        paused: true,
        pauseState: SLOT_STATES.REAUTH_PAUSED,
        code: ERROR_CODES.SLOT_REAUTH_REQUIRED,
        reason: '检测到跳转账号登录页，已暂停槽位等待人工补登',
      };
    }
  }
  for (const pat of AUTH_TITLE_PATTERNS) {
    if (pat.test(safeTitle.trim())) {
      return {
        paused: true,
        pauseState: SLOT_STATES.REAUTH_PAUSED,
        code: ERROR_CODES.SLOT_REAUTH_REQUIRED,
        reason: '检测到登录页标题，已暂停槽位等待人工补登',
      };
    }
  }
  if (checkBody) {
    for (const pat of AUTH_BODY_PATTERNS) {
      if (pat.test(safeBody)) {
        return {
          paused: true,
          pauseState: SLOT_STATES.REAUTH_PAUSED,
          code: ERROR_CODES.SLOT_REAUTH_REQUIRED,
          reason: '检测到未登录或会话过期提示，已暂停槽位等待人工补登',
        };
      }
    }
  }

  return { paused: false };
}

/**
 * 校验捕获到的网址是否为具体会话链接，避免将裸基址（如 /app）误存为 chat_url。
 */
export function isSpecificChatUrl(candidateUrl, baseUrl = DEFAULTS.GEMINI_BASE_URL) {
  if (!candidateUrl || typeof candidateUrl !== 'string') return false;
  const trimmed = candidateUrl.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    const b = new URL(baseUrl || DEFAULTS.GEMINI_BASE_URL);
    if (u.origin === b.origin) {
      const cleanPath = u.pathname.replace(/\/+$/, '');
      const basePath = b.pathname.replace(/\/+$/, '');
      if (cleanPath === basePath || cleanPath === '' || /^\/u\/\d+\/app$/i.test(cleanPath)) {
        return false;
      }
      return true;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 将网页中英文模式标签标准化为协议枚举（chat / task）。
 */
export function normalizeModeLabel(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!cleaned) return null;

  if (
    cleaned === 'chat' ||
    cleaned === 'chat mode' ||
    cleaned === '对话' ||
    cleaned === '对话模式' ||
    cleaned === '聊天'
  ) {
    return GEMINI_MODES.CHAT;
  }
  if (
    cleaned === 'task' ||
    cleaned === 'tasks' ||
    cleaned === 'task mode' ||
    cleaned === '任务' ||
    cleaned === '任务模式'
  ) {
    return GEMINI_MODES.TASK;
  }

  const hasChat = /\bchat\b/.test(cleaned) || cleaned.includes('对话') || cleaned.includes('聊天');
  const hasTask = /\btasks?\b/.test(cleaned) || cleaned.includes('任务');
  if (hasChat && !hasTask) return GEMINI_MODES.CHAT;
  if (hasTask && !hasChat) return GEMINI_MODES.TASK;
  return null;
}

/**
 * 将网页中英文模型标签标准化为协议枚举（4_hydrogen / 4_neon / 4_carbon）。
 */
export function normalizeModelLabel(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!cleaned) return null;

  const hasHydrogen = /\bhydrogen\b/.test(cleaned);
  const hasNeon = /\bneon\b/.test(cleaned);
  const hasCarbon = /\bcarbon\b/.test(cleaned);
  const matchedCount = Number(hasHydrogen) + Number(hasNeon) + Number(hasCarbon);
  if (matchedCount !== 1) {
    return null;
  }

  if (hasHydrogen) return GEMINI_MODELS.HYDROGEN;
  if (hasNeon) return GEMINI_MODELS.NEON;
  if (hasCarbon) return GEMINI_MODELS.CARBON;
  return null;
}

/**
 * 对网页 DOM 实际回读的模式与模型执行严格二次核验，不匹配立即抛出 DomVerificationError。
 */
export function verifySelectedModeAndModel({
  observedMode,
  observedModel,
  expectedMode,
  expectedModel,
} = {}) {
  const normObservedMode = normalizeModeLabel(observedMode);
  const normObservedModel = normalizeModelLabel(observedModel);
  const normExpectedMode = expectedMode ? normalizeModeLabel(expectedMode) : null;
  const normExpectedModel = expectedModel ? normalizeModelLabel(expectedModel) : null;

  if (expectedMode !== undefined && expectedMode !== null && String(expectedMode).trim() !== '') {
    if (!normExpectedMode || normObservedMode !== normExpectedMode) {
      throw new DomVerificationError(
        `模式 DOM 二次核验失败：预期 ${expectedMode}（标准化=${normExpectedMode}），实际观察 ${observedMode}（标准化=${normObservedMode}）`,
        {
          observedMode: normObservedMode,
          observedModel: normObservedModel,
          expectedMode: normExpectedMode,
          expectedModel: normExpectedModel,
        },
      );
    }
  }

  if (expectedModel !== undefined && expectedModel !== null && String(expectedModel).trim() !== '') {
    if (!normExpectedModel || normObservedModel !== normExpectedModel) {
      throw new DomVerificationError(
        `模型 DOM 二次核验失败：预期 ${expectedModel}（标准化=${normExpectedModel}），实际观察 ${observedModel}（标准化=${normObservedModel}）`,
        {
          observedMode: normObservedMode,
          observedModel: normObservedModel,
          expectedMode: normExpectedMode,
          expectedModel: normExpectedModel,
        },
      );
    }
  }

  return {
    ok: true,
    mode: normObservedMode,
    model: normObservedModel,
  };
}

function normalizeFilePaths(fallbackFiles) {
  if (!Array.isArray(fallbackFiles)) return [];
  const paths = [];
  for (const item of fallbackFiles) {
    if (typeof item === 'string' && item.trim()) {
      paths.push(item.trim());
    } else if (item && typeof item === 'object') {
      const candidate = item.localPath || item.filePath || item.path;
      if (typeof candidate === 'string' && candidate.trim()) {
        paths.push(candidate.trim());
      }
    }
  }
  return paths;
}

function isPermitGranted(permit) {
  if (!permit || typeof permit !== 'object') return false;
  if ('permitGranted' in permit) {
    return permit.permitGranted === true;
  }
  if ('permit_granted' in permit) {
    return permit.permit_granted === true;
  }
  return false;
}

const MEDIA_FILE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.svg',
  '.avif',
  '.heic',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
]);

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 将待上传本地文件按扩展名分为媒体类（图片/视频）与文档/代码类，
 * 匹配真实 Gemini 页面中 `accept="image/*,video/*"` 与文档 `input[type="file"]` 分离的上传结构。
 */
export function partitionUploadFilesByType(filePaths) {
  const mediaFiles = [];
  const docFiles = [];
  for (const fp of filePaths) {
    const ext = path.extname(String(fp || '')).toLowerCase();
    if (MEDIA_FILE_EXTENSIONS.has(ext)) {
      mediaFiles.push(fp);
    } else {
      docFiles.push(fp);
    }
  }
  return { mediaFiles, docFiles };
}

function buildModeCandidates(expectedMode) {
  const norm = normalizeModeLabel(expectedMode);
  if (norm === GEMINI_MODES.TASK) {
    return ['任务', 'Task', 'Tasks'];
  }
  if (norm === GEMINI_MODES.CHAT) {
    return ['对话', 'Chat'];
  }
  return [];
}

function buildModelCandidates(expectedModel) {
  const norm = normalizeModelLabel(expectedModel);
  if (norm === GEMINI_MODELS.HYDROGEN) {
    return ['4 Hydrogen', 'Hydrogen'];
  }
  if (norm === GEMINI_MODELS.NEON) {
    return ['4 Neon', 'Neon'];
  }
  if (norm === GEMINI_MODELS.CARBON) {
    return ['4 Carbon', 'Carbon'];
  }
  return [];
}

/**
 * 内置 Playwright CDP 真实页面适配器。
 * 仅在未注入测试 pageAdapter 且真正操作浏览器时惰性加载 playwright-core。
 */
class PlaywrightPageAdapter {
  constructor(loadPlaywright) {
    this._loadPlaywright = loadPlaywright;
  }

  async openPage({ cdpPort, url }) {
    const pw = await this._loadPlaywright();
    const chromium = pw?.chromium || pw?.default?.chromium;
    if (!chromium || typeof chromium.connectOverCDP !== 'function') {
      throw new Error('playwright-core 模块缺少 chromium.connectOverCDP 接口');
    }

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    let page = null;
    try {
      const contexts = browser.contexts();
      const context = contexts.length > 0 ? contexts[0] : await browser.newContext();
      page = await context.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      // 等待 SPA 主编辑器或登录/验证特征首帧稳定，避免冷页面 800ms 尚未渲染完成
      await page
        .waitForSelector(
          'rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"], [data-test-id="bard-mode-menu-button"], input[type="email"]',
          { timeout: 6000 },
        )
        .catch(() => {});
      await page.waitForTimeout(400);
      return { page, browser };
    } catch (err) {
      if (page) {
        await page.close().catch(() => {});
      }
      await browser.close().catch(() => {});
      throw err;
    }
  }

  async inspectPage(page) {
    const url = typeof page.url === 'function' ? page.url() : '';
    const title = await page.title().catch(() => '');
    const details = await page
      .evaluate(() => {
        const bodyText = document.body ? document.body.innerText || '' : '';
        const responseNodes = document.querySelectorAll(
          'model-response, message-content, [data-response-id], [data-message-author-role="model"]',
        );
        let hasResponse = false;
        for (const node of responseNodes) {
          if ((node.textContent || '').trim().length > 0) {
            hasResponse = true;
            break;
          }
        }
        const errorNodes = document.querySelectorAll('[role="alert"], .error-banner, [data-test-id*="error"]');
        let errorBannerText = '';
        for (const node of errorNodes) {
          const text = (node.textContent || '').trim();
          if (text) {
            errorBannerText = errorBannerText ? `${errorBannerText}\n${text}` : text;
          }
        }
        const composer = document.querySelector(
          'rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea[aria-label], div[contenteditable="true"]',
        );
        const hasComposer = Boolean(composer);
        return {
          bodyText,
          hasResponse,
          errorBannerText,
          hasComposer,
        };
      })
      .catch(() => ({
        bodyText: '',
        hasResponse: false,
        errorBannerText: '',
        hasComposer: false,
      }));

    return {
      url,
      title,
      bodyText: details.bodyText,
      hasResponse: details.hasResponse,
      errorBannerText: details.errorBannerText,
      hasComposer: details.hasComposer,
    };
  }

  async selectModeAndModel(page, { mode, model }) {
    let observedMode = null;
    let observedModel = null;

    if (mode) {
      const candidates = buildModeCandidates(mode);
      let clicked = false;
      for (const label of candidates) {
        const exactPattern = new RegExp(`^\\s*${escapeRegExp(label)}\\s*$`, 'i');
        const exactLocator = page
          .locator('button[aria-pressed], button, [role="tab"], [role="radio"]')
          .filter({ hasText: exactPattern })
          .first();
        if (await exactLocator.isVisible().catch(() => false)) {
          await exactLocator.click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(350);
          clicked = true;
          break;
        }
      }
      if (!clicked) {
        for (const label of candidates) {
          const fallbackLocator = page
            .locator('button[aria-pressed], [role="tab"], [role="radio"], [role="menuitem"], [role="option"]')
            .filter({ hasText: label })
            .first();
          if (await fallbackLocator.isVisible().catch(() => false)) {
            await fallbackLocator.click({ timeout: 5000 }).catch(() => {});
            await page.waitForTimeout(350);
            break;
          }
        }
      }
      observedMode = await this._readActiveMode(page);
    }

    if (model) {
      const modelTrigger = page
        .locator(
          [
            '[data-test-id="bard-mode-menu-button"]',
            'bard-mode-switcher button',
            'button[aria-label*="模式选择器"]',
            'button[aria-label*="mode picker" i]',
            'button[data-test-id*="model"]',
            'button[aria-label*="model" i]',
            'button[aria-label*="模型"]',
          ].join(', '),
        )
        .first();
      const triggerVisible = await modelTrigger.isVisible().catch(() => false);
      if (triggerVisible) {
        await modelTrigger.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(400);
      }

      const candidates = buildModelCandidates(model);
      for (const label of candidates) {
        const option = page
          .locator('gem-menu-item[role="menuitemradio"], [role="menuitemradio"], [role="menuitem"], [role="option"], button, li')
          .filter({ hasText: label })
          .first();
        const visible = await option.isVisible().catch(() => false);
        if (visible) {
          await option.click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(400);
          break;
        }
      }
      observedModel = await this._readActiveModel(page);
    }

    return { observedMode, observedModel };
  }

  async _readActiveMode(page) {
    return page
      .evaluate(() => {
        const activeSelectors = [
          'button[aria-pressed="true"]',
          '[role="tab"][aria-selected="true"]',
          '[role="radio"][aria-checked="true"]',
          '[data-test-id*="mode"][aria-selected="true"]',
          '[data-test-id*="mode"][aria-pressed="true"]',
        ];
        for (const sel of activeSelectors) {
          const nodes = document.querySelectorAll(sel);
          for (const el of nodes) {
            const txt = (el.textContent || '').trim();
            if (txt && /^(对话|任务|chat|tasks?)$/i.test(txt)) {
              return txt;
            }
          }
        }
        for (const sel of activeSelectors) {
          const el = document.querySelector(sel);
          if (el && (el.textContent || '').trim()) {
            return (el.textContent || '').trim();
          }
        }
        return null;
      })
      .catch(() => null);
  }

  async _readActiveModel(page) {
    return page
      .evaluate(() => {
        const selectors = [
          '[data-test-id="bard-mode-menu-button"]',
          'bard-mode-switcher button',
          'button[aria-label*="模式选择器"]',
          'button[aria-label*="mode picker" i]',
          'button[data-test-id*="model"]',
          'button[aria-label*="model" i]',
          'button[aria-label*="模型"]',
        ];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el) {
            const text = (el.textContent || el.getAttribute('aria-label') || '').trim();
            if (text) return text;
          }
        }
        return null;
      })
      .catch(() => null);
  }

  async uploadFiles(page, filePaths) {
    for (const fp of filePaths) {
      if (!fs.existsSync(fp)) {
        throw new Error(`待上传本地附件不存在：${path.basename(fp)}`);
      }
    }

    const totalInputs = await page.locator('input[type="file"]').count().catch(() => 0);
    if (totalInputs > 0) {
      const { mediaFiles, docFiles } = partitionUploadFilesByType(filePaths);
      const mediaInput = page.locator('input[type="file"][accept*="image" i]').first();
      const docInput = page.locator('images-files-uploader input[type="file"], input[type="file"]:not([accept*="image" i])').first();
      const hasMediaInput = (await mediaInput.count().catch(() => 0)) > 0;
      const hasDocInput = (await docInput.count().catch(() => 0)) > 0;

      if (mediaFiles.length > 0) {
        await (hasMediaInput ? mediaInput : page.locator('input[type="file"]').first()).setInputFiles(mediaFiles);
        await page.waitForTimeout(700);
      }
      if (docFiles.length > 0) {
        await (hasDocInput ? docInput : page.locator('input[type="file"]').first()).setInputFiles(docFiles);
        await page.waitForTimeout(700);
      }
      return;
    }

    const uploadTrigger = page
      .locator(
        [
          'button[aria-label*="Upload" i]',
          'button[aria-label*="Add file" i]',
          'button[aria-label*="上传"]',
          'button[aria-label*="添加文件"]',
        ].join(', '),
      )
      .first();
    const triggerVisible = await uploadTrigger.isVisible().catch(() => false);
    if (!triggerVisible) {
      throw new Error('页面未找到可用的附件上传控件');
    }

    const chooserPromise = page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null);
    await uploadTrigger.click({ timeout: 5000 });
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(filePaths);
      await page.waitForTimeout(500);
      return;
    }

    fileInput = page.locator('input[type="file"]').first();
    if ((await fileInput.count().catch(() => 0)) > 0) {
      await fileInput.setInputFiles(filePaths);
      await page.waitForTimeout(500);
      return;
    }

    throw new Error('触发上传按钮后仍未检测到文件选择器或文件输入框');
  }

  async fillPrompt(page, prompt) {
    const text = String(prompt ?? '');
    const editor = page
      .locator(
        [
          'rich-textarea div[contenteditable="true"]',
          'div[contenteditable="true"][role="textbox"]',
          'textarea[aria-label]',
          'div[contenteditable="true"]',
        ].join(', '),
      )
      .first();

    await editor.waitFor({ state: 'visible', timeout: 10000 });
    await editor.click({ timeout: 5000 });
    const tagName = await editor.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'div');
    if (tagName === 'textarea' || tagName === 'input') {
      await editor.fill(text);
    } else {
      try {
        await editor.fill(text);
      } catch {
        // 兼容 Angular/Quill 富文本编辑器：清空后走原生 keyboard.insertText 触发完整输入事件
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.keyboard.insertText(text);
      }
    }
    await page.waitForTimeout(200);
  }

  async clickSend(page) {
    const previousUrl = page.url();
    const sendBtn = page
      .locator(
        [
          'button[aria-label*="Send" i]',
          'button[aria-label*="发送"]',
          'button[data-test-id*="send"]',
          'button.send-button',
        ].join(', '),
      )
      .first();
    await sendBtn.waitFor({ state: 'visible', timeout: 10000 });
    // 等待发送按钮进入可点击态（如附件上传完成后自动解除 disabled）
    const enableDeadline = Date.now() + 5000;
    while (Date.now() < enableDeadline) {
      const enabled = await sendBtn.isEnabled().catch(() => false);
      if (enabled) break;
      await page.waitForTimeout(150);
    }
    await sendBtn.click({ timeout: 5000 });

    // 等待新对话 URL 落地或短暂稳定期，不因原 URL 未立即变化而报错
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const currentUrl = page.url();
      if (currentUrl && currentUrl !== previousUrl) {
        return { chatUrl: currentUrl };
      }
      await page.waitForTimeout(200);
    }
    return { chatUrl: page.url() };
  }

  async closePage(page, browser) {
    if (page && typeof page.close === 'function') {
      await page.close().catch(() => {});
    }
    // connectOverCDP 场景下 browser.close() 仅断开当前任务的 CDP 连接，不会关闭宿主 Chrome 进程
    if (browser && typeof browser.close === 'function') {
      await browser.close().catch(() => {});
    }
  }
}

export class GeminiDriver {
  constructor({
    config,
    chromePool,
    eventLogger = null,
    playwrightLoader = null,
    pageAdapter = null,
  } = {}) {
    if (!config || typeof config !== 'object') {
      throw new Error('初始化 GeminiDriver 必须提供有效配置对象 config');
    }
    if (!chromePool || typeof chromePool !== 'object') {
      throw new Error('初始化 GeminiDriver 必须提供 chromePool 实例');
    }

    this.config = config;
    this.chromePool = chromePool;
    this.eventLogger = eventLogger;
    this.playwrightLoader = playwrightLoader;
    this.pageAdapter = pageAdapter;
    this.activePages = new Map();
    this._playwrightModule = null;
    this._defaultAdapter = null;
  }

  _emitEvent(eventName, payload) {
    if (!this.eventLogger) return;
    try {
      if (typeof this.eventLogger.emit === 'function') {
        this.eventLogger.emit(eventName, payload);
      }
    } catch {
      // 审计事件异常不影响驱动执行
    }
  }

  async _loadPlaywright() {
    if (this._playwrightModule) {
      return this._playwrightModule;
    }
    const loader = this.playwrightLoader || (async () => import('playwright-core'));
    this._playwrightModule = await loader();
    return this._playwrightModule;
  }

  _getAdapter() {
    if (this.pageAdapter) {
      return this.pageAdapter;
    }
    if (!this._defaultAdapter) {
      this._defaultAdapter = new PlaywrightPageAdapter(() => this._loadPlaywright());
    }
    return this._defaultAdapter;
  }

  async _inspectPage(adapter, page) {
    if (typeof adapter.inspectPage === 'function') {
      return (await adapter.inspectPage(page)) || {};
    }
    const url = typeof page?.url === 'function' ? page.url() : (page?.url || '');
    const title = typeof page?.title === 'function' ? await page.title() : (page?.title || '');
    const bodyText = typeof page?.bodyText === 'function' ? await page.bodyText() : (page?.bodyText || '');
    return { url, title, bodyText };
  }

  async _readPageUrl(adapter, page) {
    if (typeof page?.url === 'function') {
      try {
        return page.url();
      } catch {
        return null;
      }
    }
    if (typeof page?.url === 'string') {
      return page.url;
    }
    const snapshot = await this._inspectPage(adapter, page).catch(() => null);
    return snapshot?.url || null;
  }

  async _safeClosePage(adapter, page, browser) {
    try {
      if (typeof adapter.closePage === 'function') {
        await adapter.closePage(page, browser);
        return;
      }
      if (page && typeof page.close === 'function') {
        await page.close();
      }
      if (browser && typeof browser.close === 'function') {
        await browser.close();
      }
    } catch {
      // 忽略页面已关闭导致的二次清理异常
    }
  }

  getActivePageCount() {
    return this.activePages.size;
  }

  hasActivePage(taskId) {
    return this.activePages.has(taskId);
  }

  listActiveTaskIds() {
    return Array.from(this.activePages.keys());
  }

  /**
   * 执行单次任务派发（支持 new_chat 新建隔离对话与 follow_up 复用本机 chatUrl）。
   */
  async executeDispatch({
    slotId,
    taskId,
    leaseGeneration,
    messageSeq,
    actionKind,
    mode,
    model,
    prompt,
    chatUrl = null,
    fallbackFiles = [],
    beforeClickSend,
  } = {}) {
    if (actionKind !== ACTION_KINDS.NEW_CHAT && actionKind !== ACTION_KINDS.FOLLOW_UP) {
      throw new Error(`不支持的派发动作类型 actionKind：${actionKind}`);
    }

    if (actionKind === ACTION_KINDS.FOLLOW_UP && (!chatUrl || !String(chatUrl).trim())) {
      const err = new Error('follow_up 续聊缺少本机 chat_url，严禁错开新对话');
      err.code = ERROR_CODES.CHAT_URL_MISSING;
      throw err;
    }

    if (typeof beforeClickSend !== 'function') {
      throw new Error('executeDispatch 必须提供点击发送前门控回调 beforeClickSend');
    }

    const adapter = this._getAdapter();
    const browserInfo = await this.chromePool.ensureSlotBrowser(slotId);
    const targetUrl = actionKind === ACTION_KINDS.FOLLOW_UP
      ? String(chatUrl).trim()
      : (this.config.geminiBaseUrl || DEFAULTS.GEMINI_BASE_URL);

    const opened = await adapter.openPage({
      slotId,
      cdpPort: browserInfo.cdpPort,
      wsEndpoint: browserInfo.wsEndpoint,
      url: targetUrl,
      taskId,
      actionKind,
      readonly: false,
    });
    const page = opened && typeof opened === 'object' && 'page' in opened ? opened.page : opened;
    const browser = opened && typeof opened === 'object' && 'browser' in opened ? opened.browser : null;

    let registered = false;
    try {
      const snapshot = await this._inspectPage(adapter, page);
      const authCheck = checkPageForAuthOrChallenge(snapshot);
      if (authCheck.paused) {
        this.chromePool.pauseSlot(slotId, authCheck.pauseState, authCheck.reason);
        throw new SlotPausedError(authCheck.reason, {
          pauseState: authCheck.pauseState,
          code: authCheck.code,
          reason: authCheck.reason,
          slotId,
        });
      }

      // 仅新建对话时切换模式与模型并完成 DOM 二次核验
      if (actionKind === ACTION_KINDS.NEW_CHAT) {
        const observed = typeof adapter.selectModeAndModel === 'function'
          ? await adapter.selectModeAndModel(page, { mode, model })
          : { observedMode: null, observedModel: null };
        verifySelectedModeAndModel({
          observedMode: observed?.observedMode,
          observedModel: observed?.observedModel,
          expectedMode: mode,
          expectedModel: model,
        });
      }

      const filePaths = normalizeFilePaths(fallbackFiles);
      if (filePaths.length > 0) {
        if (typeof adapter.uploadFiles !== 'function') {
          throw new Error('当前页面适配器未实现 uploadFiles，无法上传兜底附件');
        }
        await adapter.uploadFiles(page, filePaths);
      }

      if (typeof adapter.fillPrompt !== 'function') {
        throw new Error('当前页面适配器未实现 fillPrompt');
      }
      await adapter.fillPrompt(page, prompt);

      // 点击发送前一瞬执行两阶段持久门控：被拒绝不点击发送，并立即关闭临时页
      const permit = await beforeClickSend();
      if (!isPermitGranted(permit)) {
        const deniedReason = permit?.reason || 'denied';
        await this._safeClosePage(adapter, page, browser);
        this._emitEvent('dispatch_send_denied', {
          task_id: taskId,
          slot_id: slotId,
          lease_generation: leaseGeneration,
          message_seq: messageSeq,
          reason: deniedReason,
        });
        return {
          sent: false,
          deniedReason,
        };
      }

      if (typeof adapter.clickSend !== 'function') {
        throw new Error('当前页面适配器未实现 clickSend');
      }
      const sendResult = await adapter.clickSend(page);
      const rawChatUrl = (typeof sendResult === 'string' ? sendResult : sendResult?.chatUrl)
        || (await this._readPageUrl(adapter, page))
        || null;
      const baseUrl = this.config.geminiBaseUrl || DEFAULTS.GEMINI_BASE_URL;
      const finalChatUrl = actionKind === ACTION_KINDS.FOLLOW_UP
        ? (rawChatUrl || targetUrl)
        : (isSpecificChatUrl(rawChatUrl, baseUrl) ? rawChatUrl : null);

      if (this.activePages.has(taskId)) {
        await this.releasePage(taskId);
      }

      this.activePages.set(taskId, {
        slotId,
        cdpPort: browserInfo.cdpPort,
        chatUrl: finalChatUrl,
        page,
        browser,
        openedAt: Date.now(),
      });
      registered = true;

      this._emitEvent('dispatch_sent', {
        task_id: taskId,
        slot_id: slotId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
        action_kind: actionKind,
      });

      return {
        sent: true,
        chatUrl: finalChatUrl,
      };
    } catch (err) {
      if (!registered) {
        await this._safeClosePage(adapter, page, browser);
      }
      throw err;
    }
  }

  /**
   * 在已持有页面的活跃任务上发送中途纠偏或续聊消息。
   */
  async sendSteerOnActivePage({
    taskId,
    messageSeq,
    prompt,
    fallbackFiles = [],
    beforeClickSend,
  } = {}) {
    const entry = this.activePages.get(taskId);
    if (!entry) {
      const err = new Error(`任务 ${taskId} 无活跃页面，无法执行在线续聊`);
      err.code = 'ACTIVE_PAGE_NOT_FOUND';
      throw err;
    }

    if (typeof beforeClickSend !== 'function') {
      throw new Error('sendSteerOnActivePage 必须提供点击发送前门控回调 beforeClickSend');
    }

    const adapter = this._getAdapter();
    const snapshot = await this._inspectPage(adapter, entry.page);
    const authCheck = checkPageForAuthOrChallenge(snapshot);
    if (authCheck.paused) {
      this.chromePool.pauseSlot(entry.slotId, authCheck.pauseState, authCheck.reason);
      throw new SlotPausedError(authCheck.reason, {
        pauseState: authCheck.pauseState,
        code: authCheck.code,
        reason: authCheck.reason,
        slotId: entry.slotId,
      });
    }

    const filePaths = normalizeFilePaths(fallbackFiles);
    if (filePaths.length > 0) {
      if (typeof adapter.uploadFiles !== 'function') {
        throw new Error('当前页面适配器未实现 uploadFiles，无法上传续聊附件');
      }
      await adapter.uploadFiles(entry.page, filePaths);
    }

    if (typeof adapter.fillPrompt !== 'function') {
      throw new Error('当前页面适配器未实现 fillPrompt');
    }
    await adapter.fillPrompt(entry.page, prompt);

    // 点击发送前一瞬执行门控：被拒绝不点击发送
    const permit = await beforeClickSend();
    if (!isPermitGranted(permit)) {
      const deniedReason = permit?.reason || 'denied';
      this._emitEvent('steer_send_denied', {
        task_id: taskId,
        slot_id: entry.slotId,
        message_seq: messageSeq,
        reason: deniedReason,
      });
      return {
        sent: false,
        deniedReason,
      };
    }

    if (typeof adapter.clickSend !== 'function') {
      throw new Error('当前页面适配器未实现 clickSend');
    }
    const sendResult = await adapter.clickSend(entry.page);
    const updatedChatUrl = (typeof sendResult === 'string' ? sendResult : sendResult?.chatUrl)
      || (await this._readPageUrl(adapter, entry.page))
      || entry.chatUrl;
    entry.chatUrl = updatedChatUrl;

    this._emitEvent('steer_sent', {
      task_id: taskId,
      slot_id: entry.slotId,
      message_seq: messageSeq,
    });

    return {
      sent: true,
      chatUrl: entry.chatUrl,
    };
  }

  /**
   * 严格只读复查本机保存的 chatUrl，用于断联/崩溃后对账确认。
   * 绝不填写任何内容或点击发送按钮，复查结束后立即关闭只读标签页。
   */
  async inspectReadonlyChatUrl({ slotId, chatUrl, expectedPromptSnippet = '' } = {}) {
    if (!chatUrl || !String(chatUrl).trim()) {
      return {
        outcome: 'unknown',
        detail: '缺少本机 chat_url，无法执行只读复查',
      };
    }

    const adapter = this._getAdapter();
    if (typeof this.chromePool.acquireReadonly === 'function') {
      this.chromePool.acquireReadonly(slotId);
    }
    let page = null;
    let browser = null;
    try {
      const browserInfo = await this.chromePool.ensureSlotBrowser(slotId);
      const opened = await adapter.openPage({
        slotId,
        cdpPort: browserInfo.cdpPort,
        wsEndpoint: browserInfo.wsEndpoint,
        url: String(chatUrl).trim(),
        readonly: true,
      });
      page = opened && typeof opened === 'object' && 'page' in opened ? opened.page : opened;
      browser = opened && typeof opened === 'object' && 'browser' in opened ? opened.browser : null;

      const snapshot = await this._inspectPage(adapter, page);
      const authCheck = checkPageForAuthOrChallenge(snapshot);
      if (authCheck.paused) {
        this.chromePool.pauseSlot(slotId, authCheck.pauseState, authCheck.reason);
        return {
          outcome: 'unknown',
          detail: authCheck.reason,
        };
      }

      const bodyText = String(snapshot?.bodyText ?? '');
      const errorBannerText = String(snapshot?.errorBannerText ?? '');

      // 优先检查已发送证据；报错横幅仅依据专用错误提示区域 errorBannerText，绝不扫描聊天正文误杀已发任务
      const snippet = String(expectedPromptSnippet ?? '').trim();
      const hasSentEvidence = Boolean(
        snapshot?.hasResponse === true ||
        (snippet && bodyText.toLowerCase().includes(snippet.toLowerCase())),
      );

      if (!hasSentEvidence) {
        if (snapshot?.hasErrorBanner === true) {
          return {
            outcome: 'confirmed_failed',
            detail: errorBannerText || '只读复查检测到页面报错横幅',
          };
        }
        if (errorBannerText) {
          for (const pat of READONLY_ERROR_BANNER_PATTERNS) {
            if (pat.test(errorBannerText)) {
              return {
                outcome: 'confirmed_failed',
                detail: '只读复查检测到发送失败或会话异常报错横幅',
              };
            }
          }
        }
      }

      if (snippet && bodyText.toLowerCase().includes(snippet.toLowerCase())) {
        return {
          outcome: 'confirmed_sent',
          detail: '只读复查在会话正文中命中已发送指令片段',
        };
      }

      if (snapshot?.hasResponse === true) {
        return {
          outcome: 'confirmed_sent',
          detail: '只读复查检测到会话中已生成模型响应内容',
        };
      }

      return {
        outcome: 'unknown',
        detail: '只读复查未发现明确已发送证据或报错横幅，保持 Fail-Closed',
      };
    } finally {
      await this._safeClosePage(adapter, page, browser);
      if (typeof this.chromePool.releaseReadonly === 'function') {
        this.chromePool.releaseReadonly(slotId);
      }
    }
  }

  /**
   * 优雅释放单个任务的活跃标签页，绝不误关其他任务页面。
   */
  async releasePage(taskId) {
    const entry = this.activePages.get(taskId);
    if (!entry) {
      return false;
    }
    this.activePages.delete(taskId);
    const adapter = this._getAdapter();
    await this._safeClosePage(adapter, entry.page, entry.browser);
    this._emitEvent('page_released', {
      task_id: taskId,
      slot_id: entry.slotId,
    });
    return true;
  }

  /**
   * 关闭当前全部已打开的活跃任务页。
   */
  async closeAllPages() {
    const taskIds = Array.from(this.activePages.keys());
    let closedCount = 0;
    for (const taskId of taskIds) {
      const closed = await this.releasePage(taskId);
      if (closed) closedCount += 1;
    }
    return closedCount;
  }
}
