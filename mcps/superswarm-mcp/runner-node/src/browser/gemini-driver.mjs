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
  APPROVAL_CLEAR_REASONS,
  APPROVAL_KINDS,
  APPROVAL_OUTCOMES,
  DEFAULTS,
  ERROR_CODES,
  GEMINI_AUTO_MODEL_OPTION_MODE_ID,
  GEMINI_AUTO_MODEL_OPTION_TEST_ID,
  GEMINI_CHAT_EFFORTS,
  GEMINI_MODELS,
  GEMINI_MODES,
  SLOT_STATES,
} from '../constants.mjs';
import { parseGeminiUsagePageText } from './quota-parser.mjs';
import {
  DomVerificationError,
  MATERIAL_ICON_LIGATURE_PATTERN,
  ModelUnavailableError,
  buildModeCandidates,
  buildModelCandidates,
  buildModelSelectorSpec,
  buildObservedRuntime,
  isDeprecatedGeminiModel,
  normalizeEffortLabel,
  normalizeEffortRequest,
  normalizeModeLabel,
  normalizeModeRequest,
  normalizeModelLabel,
  resolveRequestedGeminiModel,
  verifySelectedModeAndModel,
} from './model-effort-policy.mjs';
import {
  ALWAYS_ALLOW_FORBIDDEN_BTN_PATTERN,
  BLACKLIST_HARD_GUARD_RULES,
  INVISIBLE_FORMAT_RE,
  MCP_APPROVE_ONCE_BTN_PATTERN,
  MCP_CARD_HARD_EXCLUSION_PATTERNS,
  NON_ACTION_CONFIRMATION_BTN_PATTERN,
  PLATFORM_TRANSIENT_ERROR_EXACT_PATTERNS,
  POLICY_REFUSAL_EXACT_PATTERNS,
  SUPERSWARM_ALLOWED_TOOL_NAMES,
  SUPERSWARM_MCP_APP_NAME_PATTERN,
  classifyBlacklistCloudToolCard,
  classifyIdleWithoutComplete,
  classifyLastResponseErrorOrRefusal,
  classifySuperswarmMcpApprovalCard,
  extractSuperswarmMcpToolName,
  isNonActionConfirmationButton,
  matchBlacklistHardGuard,
  normalizeMcpToolName,
  normalizeSingleLineCardText,
  stripInvisibleFormatChars,
} from './approval-policy.mjs';

export {
  ALWAYS_ALLOW_FORBIDDEN_BTN_PATTERN,
  BLACKLIST_HARD_GUARD_RULES,
  DomVerificationError,
  INVISIBLE_FORMAT_RE,
  MATERIAL_ICON_LIGATURE_PATTERN,
  MCP_APPROVE_ONCE_BTN_PATTERN,
  ModelUnavailableError,
  NON_ACTION_CONFIRMATION_BTN_PATTERN,
  PLATFORM_TRANSIENT_ERROR_EXACT_PATTERNS,
  POLICY_REFUSAL_EXACT_PATTERNS,
  SUPERSWARM_ALLOWED_TOOL_NAMES,
  SUPERSWARM_MCP_APP_NAME_PATTERN,
  buildModeCandidates,
  buildModelCandidates,
  buildModelSelectorSpec,
  buildObservedRuntime,
  classifyBlacklistCloudToolCard,
  classifyIdleWithoutComplete,
  classifyLastResponseErrorOrRefusal,
  classifySuperswarmMcpApprovalCard,
  extractSuperswarmMcpToolName,
  isDeprecatedGeminiModel,
  isNonActionConfirmationButton,
  matchBlacklistHardGuard,
  normalizeEffortLabel,
  normalizeEffortRequest,
  normalizeMcpToolName,
  normalizeModeLabel,
  normalizeModeRequest,
  normalizeModelLabel,
  normalizeSingleLineCardText,
  resolveRequestedGeminiModel,
  stripInvisibleFormatChars,
  verifySelectedModeAndModel,
};

const PAGE_CLOSE_STEP_TIMEOUT_MS = 1500;
const PAGE_CLOSE_TOTAL_BUDGET_MS = 6500;

function withCloseTimeout(promise, timeoutMs = PAGE_CLOSE_STEP_TIMEOUT_MS, fallbackValue = null) {
  const safeMs = Math.max(50, Number(timeoutMs) || PAGE_CLOSE_STEP_TIMEOUT_MS);
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), safeMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve(promise).catch(() => fallbackValue),
    timeoutPromise,
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * 带超时与迟到自动 detach 清理的 CDP session 获取器，防止超时放弃后迟到 resolve 的 CDPSession 泄漏句柄。
 */
function withCdpSessionTimeout(promise, timeoutMs = PAGE_CLOSE_STEP_TIMEOUT_MS) {
  let timedOut = false;
  const safeMs = Math.max(50, Number(timeoutMs) || PAGE_CLOSE_STEP_TIMEOUT_MS);
  let timer = null;
  const tracked = Promise.resolve(promise).then(
    (session) => {
      if (timedOut && session && typeof session.detach === 'function') {
        session.detach().catch(() => {});
        return null;
      }
      return session;
    },
    () => null,
  );
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, safeMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([tracked, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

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
 * follow_up 打开既有对话页时检测到页面正在生成中（Stop 按钮可见）抛出的可重试错误。
 * 必须在调用 begin_send 之前抛出并关闭临时探查页，绝不强抢输入框或触发 reconcile_unknown。
 */
export class PageGeneratingBusyError extends Error {
  constructor(message, { indicator = null, slotId = null, taskId = null } = {}) {
    super(message || '检测到会话页面正在生成中，已安全关闭临时探查页等待稍后重试');
    this.name = 'PageGeneratingBusyError';
    this.code = ERROR_CODES.PAGE_GENERATING_BUSY;
    this.indicator = indicator;
    this.slotId = slotId;
    this.taskId = taskId;
  }
}

/**
 * follow_up 进门前检测到活跃安全确认卡时抛出的受控中断错误：
 * - 若已满足四重正向白名单且开关允许并复核点击「允许」生效，outcome='auto_approved'；
 * - 若开关关闭、达单任务上限、点击未证实或命中非沙箱确认卡，outcome='waiting_approval'（绝不点击）。
 * 均在 fillPrompt 与 begin_send 之前抛出并实核关闭临时探查页，严禁白发续聊或锁槽。
 */
export class FollowUpApprovalInterceptError extends Error {
  constructor(message, { outcome, approvalKind, toolName = null, slotId = null, taskId = null, reason = null } = {}) {
    super(message || 'follow_up 进门前检测到活跃安全确认卡，已中止本次续聊发送');
    this.name = 'FollowUpApprovalInterceptError';
    this.code = outcome === APPROVAL_OUTCOMES.AUTO_APPROVED
      ? ERROR_CODES.APPROVAL_AUTO_APPROVED
      : ERROR_CODES.WAITING_APPROVAL;
    this.outcome = outcome;
    this.approvalKind = approvalKind;
    this.toolName = toolName;
    this.slotId = slotId;
    this.taskId = taskId;
    this.reason = reason;
  }
}

/**
 * 新建任务发单后确凿命中 Gemini 平台官方并发任务数硬上限拒单（如「当前正在运行的任务过多（上限：15 个）」）抛出的受控错误。
 * 命中后立即关页释槽、对该满员槽执行轻量冷却（60s）并经既有协议干净结算，绝不 5m 占页或升 UNKNOWN_NEEDS_RECONCILE。
 */
export class PlatformTaskLimitError extends Error {
  constructor(
    message,
    {
      slotId = null,
      taskId = null,
      chatUrl = null,
      matchedBy = null,
      titleMatched = false,
      responseLength = 0,
      detectedAtStage = 'post_send',
      reason = 'platform_task_limit_15',
    } = {},
  ) {
    super(message || '检测到 Gemini 平台官方任务并发上限拒单（上限：15 个），已立即关页并冷却该槽位');
    this.name = 'PlatformTaskLimitError';
    this.code = ERROR_CODES.PLATFORM_TASK_LIMIT_REACHED;
    this.slotId = slotId;
    this.taskId = taskId;
    this.chatUrl = chatUrl;
    this.matchedBy = matchedBy;
    this.titleMatched = Boolean(titleMatched);
    this.responseLength = Number(responseLength) || 0;
    this.detectedAtStage = detectedAtStage;
    this.reason = reason;
    this.pageCloseConfirmed = false;
  }
}

const MCP_MENTION_FORBIDDEN_ITEM_PATTERN =
  /(?:gmail|google\s*(?:drive|keep|docs|sheets|slides|calendar|workspace|maps|flights|hotels)|云端硬盘|联系人|contacts|youtube|notebook|library|查看所有|关联应用|\bskill\b|样式|monochrome|goldenhour)/i;

/**
 * 规范化 Gemini 输入框 `@` 关联应用菜单项文本（去前导 @、折叠空白、转小写）。
 */
export function normalizeMcpMentionLabel(rawText) {
  return String(rawText ?? '')
    .replace(/[\u200b\ufeff\u00a0]/g, ' ')
    .trim()
    .replace(/^@+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 严格判定菜单项文本是否精确等于目标连接器名（默认 Superswarm Mcp）。
 * 绝不放行 Gmail / Drive / Workspace / 含额外后缀的变体或包含多项文本的父容器。
 */
export function isExactSuperswarmMcpMentionLabel(
  rawText,
  targetAppName = DEFAULTS.FOLLOW_UP_MCP_REATTACH_APP_NAME,
) {
  const raw = String(rawText ?? '').replace(/[\u200b\ufeff\u00a0]/g, ' ').trim();
  if (!raw || raw.length > 48) return false;
  if (MCP_MENTION_FORBIDDEN_ITEM_PATTERN.test(raw)) return false;
  const norm = normalizeMcpMentionLabel(raw);
  const normTarget = normalizeMcpMentionLabel(targetAppName);
  if (!norm || !normTarget) return false;
  return norm === normTarget || norm.replace(/\s+/g, '') === normTarget.replace(/\s+/g, '');
}

/**
 * 从 `@` 弹出菜单的可见候选项中严格筛选唯一精确匹配的 Superswarm Mcp 菜单项。
 * 优先级：button[role="menuitem"] > 其他 [role="menuitem"] > [role="option"]；绝不误点其他扩展。
 */
export function findSuperswarmMcpMentionCandidate(
  candidates = [],
  targetAppName = DEFAULTS.FOLLOW_UP_MCP_REATTACH_APP_NAME,
) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const matched = [];
  for (const item of candidates) {
    if (!item || !item.visible || item.disabled) continue;
    const role = String(item.role || '').toLowerCase();
    const tag = String(item.tag || '').toLowerCase();
    if (role !== 'menuitem' && role !== 'option') continue;

    const cleanText = String(item.cleanText ?? '').trim();
    const titleText = String(item.titleText ?? '').trim();
    const rawText = String(item.rawText ?? '').trim();
    const ariaLabel = String(item.ariaLabel ?? '').trim();
    let matchedLabel = null;
    for (const textCand of [cleanText, titleText, rawText, ariaLabel]) {
      if (textCand && isExactSuperswarmMcpMentionLabel(textCand, targetAppName)) {
        matchedLabel = textCand;
        break;
      }
    }
    if (!matchedLabel) continue;

    const priority = role === 'menuitem' && tag === 'button'
      ? 0
      : (role === 'menuitem' ? 1 : 2);
    matched.push({
      ...item,
      matchedLabel,
      _priority: priority,
      _len: matchedLabel.length,
    });
  }
  if (matched.length === 0) return null;
  matched.sort((a, b) => (a._priority - b._priority) || (a._len - b._len));
  const best = matched[0];
  return {
    domIndex: best.domIndex,
    tag: best.tag,
    role: best.role,
    matchedLabel: best.matchedLabel,
  };
}

/**
 * 主对话输入框排除规则与严格分档优先级（单一真源）：
 * - 彻底排除侧边栏（bard-sidenav / side-navigation-content / nav / aside / .gem-nav-list-item）；
 * - 彻底排除 Canvas 正文编辑器、代码编辑器及编辑器面板子树（aria-label 含 Canvas / 代码编辑器 / 代碼編輯器 / Code editor，
 *   以及 [data-test-id*="canvas"] / immersive-editor / code-editor / .monaco-editor / .cm-editor），
 *   防止 Canvas 打开时 textarea[aria-label="代码编辑器"] 或 div[role="textbox"][aria-label="Canvas 编辑器"]
 *   因 DOM 排位靠前抢占输入或污染 clickSend 防双投判空。
 */
export const PROMPT_EDITOR_NON_COMPOSER_ARIA_PATTERN = /(?:canvas|代码编辑器|代碼編輯器|code\s*editor)/i;

export const PROMPT_EDITOR_EXCLUDE_SELECTOR =
  ':not(bard-sidenav *):not(side-navigation-content *):not([data-test-id*="sidenav"] *):not(nav *):not(aside *):not(.gem-nav-list-item *)' +
  ':not([aria-label*="canvas" i]):not([aria-label*="canvas" i] *)' +
  ':not([aria-label*="代码编辑器"]):not([aria-label*="代码编辑器"] *)' +
  ':not([aria-label*="代碼編輯器"]):not([aria-label*="代碼編輯器"] *)' +
  ':not([aria-label*="code editor" i]):not([aria-label*="code editor" i] *)' +
  ':not([data-test-id*="canvas" i]):not([data-test-id*="canvas" i] *)' +
  ':not(immersive-editor *):not(code-editor *):not(.monaco-editor *):not(.cm-editor *)';

/**
 * 严格分档单选择器列表（每一项均为无逗号的单选择器，可直接安全追加 :visible）：
 * ① Island 2026 专属 prompt-input -> ② 老 Angular rich-textarea -> ③ form / input-container / .input-area-container 内编辑器 -> ④ 非侧栏非 Canvas 兜底。
 */
export const PROMPT_EDITOR_TIER_SELECTORS = Object.freeze([
  `div[contenteditable="true"][data-test-id="prompt-input"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `rich-textarea div[contenteditable="true"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `form div[contenteditable="true"][role="textbox"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `input-container div[contenteditable="true"][role="textbox"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `.input-area-container div[contenteditable="true"][role="textbox"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `form div[contenteditable="true"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `input-container div[contenteditable="true"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `.input-area-container div[contenteditable="true"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `div[contenteditable="true"][role="textbox"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `div[contenteditable="true"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `form textarea[aria-label]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `input-container textarea[aria-label]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `.input-area-container textarea[aria-label]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
  `textarea[aria-label]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
]);

/**
 * 纯函数分档裁决主对话输入框候选节点（与 PROMPT_EDITOR_TIER_SELECTORS 保持同一严格分档与排除语义）：
 * 排除不可见、侧边栏内、Canvas/代码编辑器及其面板子树，按 Island prompt-input > Angular rich-textarea >
 * 输入容器内 contenteditable > 非侧栏非 Canvas 兜底选出唯一主对话输入框。
 */
export function selectPreferredPromptEditor(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const eligible = [];
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const item = candidates[idx];
    if (!item || item.visible === false) continue;
    if (item.inSidenav || item.inCanvasPanel) continue;
    const ariaLabel = String(item.ariaLabel || '').trim();
    if (ariaLabel && PROMPT_EDITOR_NON_COMPOSER_ARIA_PATTERN.test(ariaLabel)) continue;
    const ancestorAriaLabels = Array.isArray(item.ancestorAriaLabels) ? item.ancestorAriaLabels : [];
    if (ancestorAriaLabels.some((lbl) => lbl && PROMPT_EDITOR_NON_COMPOSER_ARIA_PATTERN.test(String(lbl)))) {
      continue;
    }
    const dataTestId = String(item.dataTestId || '').trim().toLowerCase();
    if (dataTestId.includes('canvas')) continue;

    const tag = String(item.tag || '').toLowerCase();
    const role = String(item.role || '').toLowerCase();
    const isContentEditable =
      item.contenteditable === true || String(item.contenteditable || '').toLowerCase() === 'true';
    const inRichTextarea = Boolean(item.inRichTextarea);
    const inComposerContainer = Boolean(item.inForm || item.inInputContainer);

    let tier = 99;
    if (isContentEditable && dataTestId === 'prompt-input') {
      tier = 1;
    } else if (isContentEditable && inRichTextarea) {
      tier = 2;
    } else if (isContentEditable && inComposerContainer && role === 'textbox') {
      tier = 3;
    } else if (isContentEditable && inComposerContainer) {
      tier = 4;
    } else if (isContentEditable && role === 'textbox') {
      tier = 5;
    } else if (isContentEditable) {
      tier = 6;
    } else if (tag === 'textarea' && ariaLabel && inComposerContainer) {
      tier = 7;
    } else if (tag === 'textarea' && ariaLabel) {
      tier = 8;
    } else {
      continue;
    }
    eligible.push({ ...item, _tier: tier, _idx: idx });
  }
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => (a._tier - b._tier) || (a._idx - b._idx));
  return eligible[0];
}

/**
 * 核实编辑器中已真实注入结构化 `@Superswarm Mcp` 实体节点：
 * - 兼容 Gemini 2026 Island Lexical：`<strong dir="auto" data-lexical-text="true">@Superswarm Mcp</strong>`；
 * - 兼容老 Angular Quill：`<span class="inline-chip" data-chip-raw-text="@Superswarm Mcp">` / `<span data-at-mention-chip="true" data-doc-chip-title="Superswarm Mcp">`；
 * 严禁把未经菜单绑定的纯文本 `<p>@Superswarm Mcp</p>` 或无 `@` 的普通加粗词误判为热重挂成功。
 */
export function verifyLexicalMcpMentionEntity(
  snapshot,
  targetAppName = DEFAULTS.FOLLOW_UP_MCP_REATTACH_APP_NAME,
) {
  const entities = Array.isArray(snapshot?.entities) ? snapshot.entities : [];
  for (const ent of entities) {
    if (!ent) continue;
    const tag = String(ent.tag || '').toLowerCase();

    // 1. 老 Angular Quill inline-chip：凭 data-chip-raw-text="@Superswarm Mcp" 精确校验
    const chipRaw = String(ent.chipRawText ?? '').replace(/[\u200b\ufeff\u00a0]/g, ' ').trim();
    if (chipRaw && chipRaw.startsWith('@') && isExactSuperswarmMcpMentionLabel(chipRaw, targetAppName)) {
      return {
        verified: true,
        entityTag: 'inline-chip',
        entityText: chipRaw,
      };
    }

    // 2. 老 Angular Quill at-mention-chip 节点：凭 data-at-mention-chip="true" + 精确标题/文本校验
    if (ent.isAtMentionChip) {
      const chipTitle = String(ent.docChipTitle ?? ent.text ?? '').replace(/[\u200b\ufeff\u00a0]/g, ' ').trim();
      if (chipTitle && isExactSuperswarmMcpMentionLabel(chipTitle, targetAppName)) {
        return {
          verified: true,
          entityTag: 'at-mention-chip',
          entityText: chipTitle.startsWith('@') ? chipTitle : `@${chipTitle}`,
        };
      }
    }

    // 3. Gemini 2026 Island Lexical：要求带前导 @ 且具备 <strong> / data-lexical-text / mention 结构化标记
    const raw = String(ent.text ?? '').replace(/[\u200b\ufeff\u00a0]/g, ' ').trim();
    if (!raw.startsWith('@')) continue;
    if (!isExactSuperswarmMcpMentionLabel(raw, targetAppName)) continue;
    const isStructured = tag === 'strong'
      || Boolean(ent.isLexicalText)
      || Boolean(ent.isMentionAttr)
      || ent.contentEditable === 'false';
    if (isStructured) {
      return {
        verified: true,
        entityTag: tag || 'strong',
        entityText: raw,
      };
    }
  }
  return {
    verified: false,
    entityTag: null,
    entityText: null,
  };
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

const NON_GENERATION_STOP_PATTERNS = [
  /(?:停止朗读|停止播放|停止听写|停止录音|停止共享|停止分享)/,
  /\bstop\s+(?:listening|reading|audio|playback|dictation|recording|sharing|speaking)\b/i,
];

const STOP_ARIA_PATTERNS = [
  /(?:停止回答|停止生成|停止回复|停止响应|停止输出)/,
  /^(?:停止|中断回答|中断生成)$/,
  /\bstop\s+(?:generating|responding|response|answering|output)\b/i,
  /^stop$/i,
];

const STOP_TEXT_PATTERNS = [
  /^(?:停止回答|停止生成|停止回复|停止响应|停止输出|停止)$/,
  /^(?:stop|stop\s+generating|stop\s+response|stop\s+responding|stop\s+answering)$/i,
];

/**
 * 严格判定采集到的页面交互控件列表是否表明 Gemini 正在生成回答（Stop 按钮可见）。
 * 严防误杀：忽略隐藏/零尺寸/禁用/侧边栏控件以及朗读/听写/共享类停止按钮。
 */
export function classifyGeneratingControls(controls) {
  if (!Array.isArray(controls) || controls.length === 0) {
    return { isGenerating: false, indicator: null };
  }
  for (const ctrl of controls) {
    if (!ctrl || typeof ctrl !== 'object') continue;
    if (ctrl.visible !== true || ctrl.disabled === true || ctrl.inSidenav === true) {
      continue;
    }
    const ariaLabel = String(ctrl.ariaLabel ?? '').trim();
    const text = String(ctrl.text ?? '').trim();
    const className = String(ctrl.className ?? '').trim();
    const dataTestId = String(ctrl.dataTestId ?? '').trim();
    const combinedLabel = `${ariaLabel}\n${text}`;

    if (NON_GENERATION_STOP_PATTERNS.some((pat) => pat.test(combinedLabel))) {
      continue;
    }

    if (ariaLabel && STOP_ARIA_PATTERNS.some((pat) => pat.test(ariaLabel))) {
      return { isGenerating: true, indicator: 'stop_aria_label' };
    }
    if (text && STOP_TEXT_PATTERNS.some((pat) => pat.test(text))) {
      return { isGenerating: true, indicator: 'stop_button_text' };
    }
    if (/(?:^|\s)send-button(?:\s|$)/i.test(className) && /(?:^|\s)stop(?:\s|$)/i.test(className)) {
      return { isGenerating: true, indicator: 'send_button_stop_class' };
    }
    if (/\bstop[-_]?(?:button|generating|response|answering)\b/i.test(dataTestId)) {
      return { isGenerating: true, indicator: 'stop_data_testid' };
    }
    if (ctrl.hasStopIcon === true || /(?:^|\s)stop-icon(?:\s|$)/i.test(className)) {
      // .stop-icon / mat-icon[fonticon="stop"] 优先要求处于输入操作区或携带 send-button 类，避免误伤其他区域图标
      if (
        ctrl.inComposerArea === true ||
        /(?:^|\s)(?:send-button|stop-icon)(?:\s|$)/i.test(className)
      ) {
        return { isGenerating: true, indicator: 'stop_icon' };
      }
    }
  }
  return { isGenerating: false, indicator: null };
}

const PLATFORM_TASK_LIMIT_TITLE_PATTERNS = [
  /超出任务数量上限/,
  /任务数量(?:已达|超过)上限/,
  /\btoo many tasks\b/i,
  /\btask(?:s)?\s+limit\s+(?:exceeded|reached)\b/i,
];

const PLATFORM_TASK_LIMIT_BODY_PATTERNS = [
  /当前正在运行的任务过多/,
  /您当前正在运行的任务过多/,
  /超出任务数量上限/,
  /正在运行的任务数量已达上限/,
  /请等待部分任务完成后再启动新任务/,
  /\btoo many tasks(?:\s+are)?(?:\s+currently)?\s+running\b/i,
  /\byou have too many (?:active |running |concurrent )?tasks\b/i,
  /\btask(?:\s+count)?\s+limit\s+(?:reached|exceeded)\b/i,
  /\bmaximum\s+number\s+of\s+(?:active|running|concurrent)\s+tasks\b/i,
  /\bwait\s+for\s+(?:some|other|existing)\s+tasks\s+to\s+(?:finish|complete)\s+before\s+starting\b/i,
];

const PLATFORM_TASK_LIMIT_STANDALONE_START_PATTERNS = [
  /^(?:当前正在运行的任务过多|您当前正在运行的任务过多|超出任务数量上限|正在运行的任务数量已达上限)/,
  /^(?:too many tasks|you have too many|task(?:\s+count)?\s+limit|maximum number of (?:active|running|concurrent) tasks)/i,
];

const PLATFORM_LIMIT_TOOLBAR_NOISE_PATTERN =
  /\b(?:thumb_up|thumb_down|content_copy|more_horiz|more_vert|share|refresh|edit|flag|volume_up|check_circle)\b/gi;

/**
 * 严格判定非侧边栏主会话快照是否确凿命中 Google Gemini 平台并发任务硬上限拒单（如「上限：15 个」）。
 * 严守四重防误杀红线：
 * 1. 仅接收严格排除侧边栏（bard-sidenav/nav/aside）后的当前会话标题、主响应区与可见告警，杜绝侧边栏历史标题污染；
 * 2. 若页面仍在生成中（isGenerating === true / 可见 Stop 按钮），一律返回 false；
 * 3. 若已有实质输出（多轮对话、含代码/Canvas/工具调用卡片、正文超 260 字符），一律返回 false；
 * 4. 绝不凭孤立的「上限：15 个」数字片段误判普通模型回复，必须命中官方拒单主句且满足标题匹配或独立短系统拒单句形态。
 */
export function classifyPlatformTaskLimitSnapshot(snapshot = {}, { expectSingleTurn = true } = {}) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { detected: false, reason: 'invalid_snapshot' };
  }
  if (snapshot.isGenerating === true) {
    return { detected: false, reason: 'generating_active' };
  }

  const title = String(snapshot.title ?? '').trim();
  const titleMatched = PLATFORM_TASK_LIMIT_TITLE_PATTERNS.some((pat) => pat.test(title));
  const responses = Array.isArray(snapshot.responses) ? snapshot.responses : [];
  const alerts = Array.isArray(snapshot.alerts) ? snapshot.alerts : [];

  if (expectSingleTurn && responses.length > 1) {
    return { detected: false, reason: 'multi_turn_conversation' };
  }

  if (responses.length > 0) {
    const targetResp = responses[responses.length - 1];
    if (targetResp?.hasCodeOrCanvas === true || targetResp?.hasToolCall === true) {
      return { detected: false, reason: 'substantive_output_present' };
    }
    const cleanText = String(targetResp?.text ?? '')
      .replace(PLATFORM_LIMIT_TOOLBAR_NOISE_PATTERN, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (cleanText.length > 260) {
      return { detected: false, reason: 'response_too_long_substantive', responseLength: cleanText.length };
    }

    const bodyMatched = cleanText.length > 0 && PLATFORM_TASK_LIMIT_BODY_PATTERNS.some((pat) => pat.test(cleanText));
    const standaloneStart =
      cleanText.length > 0 &&
      cleanText.length <= 180 &&
      PLATFORM_TASK_LIMIT_STANDALONE_START_PATTERNS.some((pat) => pat.test(cleanText));

    if (bodyMatched && (titleMatched || standaloneStart)) {
      return {
        detected: true,
        matchedBy: titleMatched ? 'title_and_response' : 'standalone_system_response',
        titleMatched,
        responseLength: cleanText.length,
        reason: 'platform_task_limit_15',
      };
    }

    // 若已生成其他非限额短正文且标题未命中上限，绝不误杀
    return {
      detected: false,
      reason: bodyMatched ? 'missing_system_refusal_signature' : 'normal_response',
      responseLength: cleanText.length,
    };
  }

  // 无 model-response 时，仅接受非侧边栏可见系统 alert/snackbar 的官方拒单短句
  for (const rawAlert of alerts) {
    const cleanAlert = String(rawAlert ?? '').replace(/\s+/g, ' ').trim();
    if (!cleanAlert || cleanAlert.length > 220) continue;
    if (PLATFORM_TASK_LIMIT_BODY_PATTERNS.some((pat) => pat.test(cleanAlert))) {
      return {
        detected: true,
        matchedBy: titleMatched ? 'title_and_alert' : 'system_alert',
        titleMatched,
        responseLength: cleanAlert.length,
        reason: 'platform_task_limit_15',
      };
    }
  }

  return { detected: false, reason: 'no_limit_signal' };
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
  '.jfif',
  '.webp',
  '.gif',
  '.bmp',
  '.svg',
  '.ico',
  '.tif',
  '.tiff',
  '.avif',
  '.heic',
  '.heif',
  '.mp4',
  '.m4v',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.mpeg',
  '.mpg',
  '.3gp',
  '.ogv',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.flac',
  '.aac',
]);

/**
 * 从 Gemini 工具确认卡正文中提取被请求的工具名（复用 approval-policy 防参数注入提取规则）。
 */
export function extractConfirmationToolName(cardText) {
  const lines = String(cardText ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const titleText = lines[0] || '';
  const bodyRowText = lines[1] || '';
  const detailsText = lines.slice(2).join('\n');
  return extractSuperswarmMcpToolName({ titleText, bodyRowText, detailsText });
}

/**
 * 严格白名单判定某张 Gemini 工具确认卡是否可自动放行及应点击的按钮（四重严审 + 仅限一次性放行）：
 * - 首行标题必须严格归属 Superswarm Mcp，且严禁命中 Gmail/OAuth/账号/付款等敏感排斥词；
 * - 工具名必须经严格整句锚定提取并精确命中官方 12 工具白名单（严防参数注入绕过）；
 * - 无论 2 按钮还是 3 按钮卡均仅选一次性「允许 / 允许一次 / Allow / Allow once」，严禁越权点击「始终允许 / Always allow」。
 */
export function classifySuperswarmConfirmationCard({ cardText = '', buttonTexts = [] } = {}) {
  const safeText = String(cardText ?? '');
  const lines = safeText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const titleText = lines[0] || '';
  const bodyRowText = lines[1] || '';
  const detailsText = lines.slice(2).join('\n');

  if (MCP_CARD_HARD_EXCLUSION_PATTERNS.some((pat) => pat.test(safeText))) {
    return { shouldClick: false, reason: 'excluded_sensitive_or_third_party', toolName: null, buttonText: null };
  }
  if (!/^(?:(?:使用|允许|Allow|Use)\s+)?Superswarm\s*Mcp(?:\s*[:：\-·/|]\s*[A-Za-z0-9_\s-]{2,64})?$/i.test(titleText)) {
    return { shouldClick: false, reason: 'app_not_superswarm', toolName: null, buttonText: null };
  }
  const toolName = extractSuperswarmMcpToolName({ titleText, bodyRowText, detailsText });
  if (!toolName || !SUPERSWARM_ALLOWED_TOOL_NAMES.has(toolName)) {
    return { shouldClick: false, reason: 'tool_not_whitelisted', toolName, buttonText: null };
  }

  const normalizedButtons = (Array.isArray(buttonTexts) ? buttonTexts : [])
    .map((b) => String(b ?? '').trim())
    .filter(Boolean);

  const hasDenyBtn = normalizedButtons.some((b) => /^(不允许|拒绝|Deny|Don't allow|Decline)$/i.test(b));
  const allowOnceBtn = normalizedButtons.find((b) => MCP_APPROVE_ONCE_BTN_PATTERN.test(b));
  if (allowOnceBtn && hasDenyBtn) {
    return { shouldClick: true, reason: 'allow_once', toolName, buttonText: allowOnceBtn };
  }
  return { shouldClick: false, reason: 'no_allow_button', toolName, buttonText: null };
}

  /**
   * 判定弹窗是否为新号首次启用 Gemini「任务」模式的一次性条款引导卡。
   */
  export function isTaskOnboardingDialog({ dialogText = '', buttonTexts = [] } = {}) {
    const safeText = String(dialogText ?? '');
    const matchesTitle = /将任务交给\s*Gemini|Delegate tasks to Gemini/i.test(safeText);
    if (!matchesTitle) {
      return { shouldClick: false, buttonText: null };
    }
    const normalizedButtons = (Array.isArray(buttonTexts) ? buttonTexts : [])
      .map((b) => String(b ?? '').trim())
      .filter(Boolean);
    const continueBtn = normalizedButtons.find((b) => /^(继续|Continue)$/i.test(b));
    if (!continueBtn) {
      return { shouldClick: false, buttonText: null };
    }
    return { shouldClick: true, buttonText: continueBtn };
  }

  /**
   * 判定 [role="alert"] / 横幅文案是否属于 Google 正向促销横幅（如「限时畅享更高用量限额」）：
   * - 必须命中明确正向限时促销文案；
   * - 同时严禁包含任何真实限流/错误否定词（如「已达/超出上限/reached your limit/429/错误」），
   *   防止把「您已达到上限，请升级以享更高限额」这类真限流错误误放行。
   */
  export const PROMO_BANNER_POSITIVE_PATTERN =
    /(?:限时畅享更高用量限额|限时.{0,12}更高.{0,8}(?:用量|限额|额度)|畅享更高用量|限时免费升级|限时解锁更高|enjoy higher usage limits|higher usage limits for a limited time|limited[-\s]?time higher usage)/i;

  export const PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN =
    /(?:已达|(?:达到|超出).{0,32}(?:上限|限额|限制|配额)|使用限制|用量已满|已用完|已耗尽|配额不足|任务过多|请求过于频繁|请求过多|暂时无法|无法处理|出了点问题|出错了|发生错误|网络错误|系统繁忙|服务暂时不可用|登录已过期|发送失败|错误|失败|无法|升级继续|reached.{0,60}limit|limit\s+reached|hit.{0,30}limit|out\s+of\s+(?:quota|usage|prompts|messages|credits)|too many (?:requests|tasks)|task.{0,12}limit|quota exceeded|rate limit|try again later|something went wrong|an? (?:unknown |unexpected )?error|network error|session expired|service (?:is )?(?:temporarily )?unavailable|temporarily unavailable|unable to|failed to|upgrade to continue|\b429\b)/i;

  export function isBenignPromoNoticeText(rawText) {
    const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return false;
    if (PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN.test(text)) return false;
    return PROMO_BANNER_POSITIVE_PATTERN.test(text);
  }

  /**
   * 判定输入框上方横幅（如 Google 新版「限时畅享更高用量限额（含 ×）」）是否应消极关闭：
   * - 严禁误关首次任务条款、Superswarm MCP 工具授权卡或真限流/报错横幅；
   * - 仅选择消极关闭按钮（关闭/忽略/不再提示/Close/Dismiss/×/✕/close），绝不点击升级/了解详情 CTA。
   */
  export function classifyPromoBanner({ text = '', className = '', ariaLabel = '', buttonLabels = [] } = {}) {
    const safeText = String(text ?? '').replace(/\s+/g, ' ').trim();
    const safeAria = String(ariaLabel ?? '').replace(/\s+/g, ' ').trim();
    const combined = `${safeText} ${safeAria}`.trim();
    if (!combined) return { shouldDismiss: false, buttonIndex: -1, buttonLabel: null };
    if (/将任务交给\s*Gemini|Delegate tasks to Gemini/i.test(combined) || SUPERSWARM_MCP_APP_NAME_PATTERN.test(combined)) {
      return { shouldDismiss: false, buttonIndex: -1, buttonLabel: null };
    }
    if (!isBenignPromoNoticeText(combined)) {
      return { shouldDismiss: false, buttonIndex: -1, buttonLabel: null };
    }
    void className;
    const labels = Array.isArray(buttonLabels) ? buttonLabels : [];
    const DISMISS_BTN_RE =
      /^(?:×|✕|✖|x|(?:close|dismiss)(?:\s+(?:this\s+)?(?:banner|alert|notice|message|notification|promo(?:tion)?))?|not now|no thanks|关闭(?:此)?(?:横幅|通知|提示|消息|广告|提醒)?|忽略|不再提示|暂不|以后再说)$/i;
    for (let i = 0; i < labels.length; i += 1) {
      const candidate = String(labels[i] ?? '').replace(/\s+/g, ' ').trim();
      if (candidate && DISMISS_BTN_RE.test(candidate)) {
        return { shouldDismiss: true, buttonIndex: i, buttonLabel: candidate };
      }
    }
    return { shouldDismiss: false, buttonIndex: -1, buttonLabel: null };
  }

  /**
   * 判定前台模态框是否为 Google 推广/新功能引导广告弹窗（如 gem-discovery-card-dialog-panel）：
   * 仅选择消极关闭按钮（如「以后再说」「Not now」「暂不」「不用了」），严禁点击「立即体验」或误关任务条款/工具授权卡。
   */
  export function classifyPromoModalDialog({ dialogText = '', className = '', buttonTexts = [] } = {}) {
    const safeText = String(dialogText ?? '');
    const safeClass = String(className ?? '');
    // 绝不误关首次任务条款引导卡或 Superswarm MCP 工具确认卡
    if (/将任务交给\s*Gemini|Delegate tasks to Gemini/i.test(safeText) || SUPERSWARM_MCP_APP_NAME_PATTERN.test(safeText)) {
      return { shouldDismiss: false, buttonText: null };
    }
    const isPromoContainer = /gem-discovery-card-dialog-panel|server-driven-modal|lumi-dialog/i.test(safeClass);
    const isPromoText = /从邮件、日历和照片中快速获取信息|告别费力搜寻|快速获取信息|Try it now|立即体验/i.test(safeText);
    if (!isPromoContainer && !isPromoText) {
      return { shouldDismiss: false, buttonText: null };
    }
    const normalizedButtons = (Array.isArray(buttonTexts) ? buttonTexts : [])
      .map((b) => String(b ?? '').trim())
      .filter(Boolean);
    const dismissBtn = normalizedButtons.find((b) =>
      /^(以后再说|Not now|暂不|不用了|No thanks|不再提示|关闭|Dismiss|Maybe later|Skip)$/i.test(b),
    );
    if (!dismissBtn) {
      return { shouldDismiss: false, buttonText: null };
    }
    return { shouldDismiss: true, buttonText: dismissBtn };
  }

/**
 * 严守零双投红线的发送点击拦截重试判定：
 * 仅在确认页面尚未跳转、user-query 数量未增长且编辑器仍有正文时，才允许清遮罩后重试点击。
 */
export function canSafelyRetryBlockedSend({
  beforeUserQueryCount = 0,
  currentUserQueryCount = 0,
  composerTextLength = 0,
  urlChanged = false,
} = {}) {
  if (urlChanged) return false;
  if (!Number.isFinite(beforeUserQueryCount) || !Number.isFinite(currentUserQueryCount)) return false;
  if (currentUserQueryCount < 0 || currentUserQueryCount !== beforeUserQueryCount) return false;
  return Number(composerTextLength) > 0;
}

const SANDBOX_APPROVAL_TITLE_PATTERN = /^(运行命令|Run command)$/i;
const SANDBOX_UNSAFE_NOTICE_PATTERN = /This action has been flagged as potentially unsafe\.?|此操作已被标记为可能不安全|可能存在安全风险/i;
const SANDBOX_ALLOWED_CWD_PREFIXES = Object.freeze([
  ['', 'home', 'spark'].join('/'),
  '/working_dir',
  '/tmp',
  '/dev/shm',
  '/var/tmp',
  '/workspace',
]);
const SANDBOX_APPROVE_BTN_PATTERN = /^(允许|Allow)$/i;
const SANDBOX_DENY_BTN_PATTERN = /^(不允许|Deny|Don't allow|Decline)$/i;
const NON_SANDBOX_ALWAYS_ALLOW_BTN_PATTERN = /^(始终允许|Always allow)$/i;

/**
 * 校验单条云端 Linux 沙箱 Cwd 路径是否严格位于允许目录白名单内：
 * - 放行 /home/spark、/working_dir、/tmp、/dev/shm、/var/tmp、/workspace 及其子目录；
 * - 严禁根目录 /、含 .. 或 . 路径段穿越（如 /tmp/../etc、/working_dir/..）、反斜杠、编码穿越（%2e）、
 *   以及 /etc、/root、/tmp2 等非白名单目录或前缀伪造。
 */
export function isAllowedSandboxCwdPath(rawPath) {
  const cleaned = String(rawPath || '').trim();
  if (!cleaned || cleaned === '/' || !cleaned.startsWith('/')) return false;
  if (/[\0\\\r\n\t]|%2e/i.test(cleaned)) return false;
  // 若路径含未转义空白或引号/Shell 元字符（说明 Cwd 后混入额外命令或杂文本），按 Fail-Closed 拒绝
  if (/[\s"'`;|&$<>()[\]{}]/.test(cleaned)) return false;
  const trimmed = cleaned.length > 1 ? cleaned.replace(/\/+$/, '') : cleaned;
  if (!trimmed || trimmed === '/') return false;
  const segments = trimmed.split('/').slice(1);
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return false;
    }
  }
  return SANDBOX_ALLOWED_CWD_PREFIXES.some(
    (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix}/`),
  );
}

/**
 * 从确认卡详情文本中提取所有 Cwd: 路径并以最后一条（真实卡片底部字段）作为权威目录校验，
 * 既兼容长脚本截断后追加到尾部的 Cwd 行，又防止命令正文内 echo "Cwd: /tmp" 覆盖真实非白名单 Cwd。
 */
export function hasValidSandboxCwd(detailsText = '', fullText = '') {
  const pickCwdPaths = (text) => {
    const str = String(text || '');
    const out = [];
    // 普通 HTML <div> 会把 \n 折成空格（如 "Cwd: /working_dir export FOO=1"），按空白截出紧跟 Cwd: 的首个路径 token 再交严格路径校验
    const re = /\bCwd\s*:\s*(\S+)/gi;
    let m;
    while ((m = re.exec(str)) !== null) {
      const candidate = String(m[1] || '').trim();
      if (candidate) out.push(candidate);
    }
    return out;
  };
  const primaryPaths = pickCwdPaths(detailsText);
  const paths = primaryPaths.length > 0 ? primaryPaths : pickCwdPaths(fullText);
  if (paths.length === 0) return false;
  const authoritativePath = paths[paths.length - 1];
  return isAllowedSandboxCwdPath(authoritativePath);
}
const NON_SANDBOX_EXCLUSION_PATTERNS = [
  /\bSuperswarm\s*Mcp\b/i,
  /\bMCP\b/i,
  /\bOAuth\b/i,
  /\bGmail\b/i,
  /Google\s*(?:账号|账户|Account|Workspace|Drive|Calendar)/i,
  /删除(?:你的|您的)?(?:账号|账户)|delete\s+(?:your\s+)?account/i,
  /付款|支付|信用卡|billing|payment|credit\s+card/i,
  /\bsign\s*in\b|登录.*账号|关联.*应用|connect\s+(?:your\s+)?app/i,
  /始终允许|Always\s+allow/i,
];

/**
 * Gemini 确认卡顶层容器统一选择器：
 * - 旧版 Angular：remy-confirmation-card-v2
 * - Gemini 2026 StyleX Island：[data-test-id="confirmation-action-card"]（排除嵌套在旧容器内的情况防重复计数）
 */
const CONFIRMATION_CARD_SELECTOR =
  'remy-confirmation-card-v2, [data-test-id="confirmation-action-card"]:not(remy-confirmation-card-v2 *)';

/**
 * V2.1.2 / V2.2 四重严格正向白名单分类器：判定单张页面确认卡片是否属于活跃的 Gemini 云端沙箱「运行命令」确认卡。
 * 严守安全红线：
 * 0. 必须可见、非侧边栏且存在未禁用按钮（自动过滤同页历史已处理禁用卡）；
 * 1. 负向排斥 MCP / OAuth / Google 账号 / 邮箱 / Drive / Calendar / 付款 / 始终允许等一切非沙箱确认；
 * 2. 卡片容器必须为正规 Gemini 确认卡（旧版 remy-confirmation-card-v2 或新版 Island confirmation-action-card）且标题精确等于「运行命令」/「Run command」；
 * 3. 告警正文含 potentially unsafe 提示且详情含白名单沙箱工作目录特征（经 hasValidSandboxCwd 严格校验）；
 * 4. 按钮行必须同时存在未禁用的严格「允许」/「Allow」主按钮与「不允许」/「Deny」拒绝按钮（严禁含「始终允许」）。
 */
export function classifySandboxApprovalCard(card = {}) {
  const inSidenav = Boolean(card.inSidenav);
  const visible = card.visible !== false;
  const rawButtons = Array.isArray(card.buttons) ? card.buttons : [];
  const activeButtons = rawButtons
    .filter((b) => b && b.visible !== false && !b.disabled && !isNonActionConfirmationButton(b))
    .map((b) => ({
      text: String(b.text || '').replace(/\s+/g, ' ').trim(),
      isPrimary: Boolean(b.isPrimary),
      isSecondary: Boolean(b.isSecondary),
    }))
    .filter((b) => b.text.length > 0);

  if (inSidenav || !visible || activeButtons.length === 0) {
    return {
      isActive: false,
      approvalKind: null,
      canAutoApprove: false,
      approveButtonText: null,
      reason: 'inactive_or_history_card',
    };
  }

  const titleText = String(card.titleText || '').replace(/\s+/g, ' ').trim();
  const bodyRowText = String(card.bodyRowText || '').replace(/\s+/g, ' ').trim();
  const detailsText = String(card.detailsText || '');
  const fullText = String(card.fullText || `${titleText}\n${bodyRowText}\n${detailsText}`);

  // 负向排斥：命中非沙箱关键词或按钮含「始终允许」一律归类为 other_confirmation，严禁自动放行
  if (
    activeButtons.some((b) => NON_SANDBOX_ALWAYS_ALLOW_BTN_PATTERN.test(b.text)) ||
    NON_SANDBOX_EXCLUSION_PATTERNS.some((pat) => pat.test(fullText) || pat.test(titleText))
  ) {
    return {
      isActive: true,
      approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
      canAutoApprove: false,
      approveButtonText: null,
      reason: 'excluded_non_sandbox_confirmation',
    };
  }

  // 四重正向白名单校验（双兼容旧版 remy-confirmation-card-v2 与新版 StyleX Island confirmation-action-card；普通 dialog 兜底两项均为 false）
  const isKnownConfirmationCard =
    card.isRemyConfirmationCard === true || card.isIslandConfirmationCard === true;
  const titleMatched = SANDBOX_APPROVAL_TITLE_PATTERN.test(titleText);
  const unsafeNoticeMatched = SANDBOX_UNSAFE_NOTICE_PATTERN.test(bodyRowText) || SANDBOX_UNSAFE_NOTICE_PATTERN.test(fullText);
  const sandboxCwdMatched = hasValidSandboxCwd(detailsText, fullText);
  const allowButtons = activeButtons.filter((b) => SANDBOX_APPROVE_BTN_PATTERN.test(b.text));
  const denyButtons = activeButtons.filter((b) => SANDBOX_DENY_BTN_PATTERN.test(b.text));
  const preferredAllowBtn = allowButtons.find((b) => b.isPrimary) || (allowButtons.length === 1 ? allowButtons[0] : null);

  if (
    isKnownConfirmationCard &&
    titleMatched &&
    unsafeNoticeMatched &&
    sandboxCwdMatched &&
    preferredAllowBtn &&
    denyButtons.length >= 1
  ) {
    return {
      isActive: true,
      approvalKind: APPROVAL_KINDS.SANDBOX_RUN_COMMAND,
      canAutoApprove: true,
      approveButtonText: preferredAllowBtn.text,
      reason: 'sandbox_run_command_verified',
    };
  }

  return {
    isActive: true,
    approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
    canAutoApprove: false,
    approveButtonText: null,
    reason: 'whitelist_not_satisfied',
  };
}

/**
 * 综合评估同页多张确认卡（严格跳过历史已禁用卡，绝不 .first()）：
 * - 无任何活跃卡 -> outcome='clear', approvalKind=null；
 * - 每张活跃卡先走沙箱四重白名单（sandbox_run_command）与自家 Superswarm Mcp 官方 12 工具白名单（superswarm_mcp_tool）保留精确审计；
 * - 当 blacklistMode===true 且前两类未放行时，对正规确认卡执行黑名单硬护栏（命中必拦词 0 点击，否则仅选一次性允许按钮并标 cloud_tool_action）；
 * - 若同页存在任意未通过放行条件的活跃卡（other_confirmation）-> 整页保守降级为 waiting_approval(other_confirmation)，绝不跳过盲点；
 * - 若活跃卡全部安全通过 -> 选中最新（最后一张）活跃卡供上层按对应开关决策。
 */
export function evaluateApprovalCards(cards = [], { blacklistMode = false } = {}) {
  const list = Array.isArray(cards) ? cards : [];
  const activeClassified = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const cardIndex = Number.isInteger(raw?.cardIndex) ? raw.cardIndex : i;
    const sandbox = classifySandboxApprovalCard(raw);
    if (!sandbox.isActive) {
      continue;
    }
    if (sandbox.approvalKind === APPROVAL_KINDS.SANDBOX_RUN_COMMAND && sandbox.canAutoApprove) {
      activeClassified.push({
        ...sandbox,
        toolName: null,
        cardIndex,
      });
      continue;
    }
    const mcp = classifySuperswarmMcpApprovalCard(raw);
    if (mcp.isActive && mcp.approvalKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL && mcp.canAutoApprove) {
      activeClassified.push({
        ...mcp,
        cardIndex,
      });
      continue;
    }
    if (blacklistMode) {
      const bl = classifyBlacklistCloudToolCard(raw);
      if (bl.isActive && bl.approvalKind === APPROVAL_KINDS.CLOUD_TOOL_ACTION && bl.canAutoApprove) {
        activeClassified.push({
          ...bl,
          toolName: null,
          cardIndex,
        });
        continue;
      }
      activeClassified.push({
        isActive: true,
        approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
        canAutoApprove: false,
        approveButtonText: null,
        toolName: mcp.toolName || null,
        reason: mcp.isSuperswarmMcpCard && mcp.reason ? mcp.reason : (bl.reason || sandbox.reason),
        cardIndex,
      });
      continue;
    }
    activeClassified.push({
      isActive: true,
      approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
      canAutoApprove: false,
      approveButtonText: null,
      toolName: mcp.toolName || null,
      reason: mcp.isSuperswarmMcpCard ? mcp.reason : sandbox.reason,
      cardIndex,
    });
  }

  if (activeClassified.length === 0) {
    return {
      hasActiveApproval: false,
      outcome: APPROVAL_OUTCOMES.CLEAR,
      approvalKind: null,
      canAutoApprove: false,
      targetCardIndex: null,
      approveButtonText: null,
      toolName: null,
      activeCount: 0,
      reason: 'no_active_approval_cards',
    };
  }

  const unrecognized = activeClassified.find(
    (c) =>
      !c.canAutoApprove ||
      (c.approvalKind !== APPROVAL_KINDS.SANDBOX_RUN_COMMAND &&
        c.approvalKind !== APPROVAL_KINDS.SUPERSWARM_MCP_TOOL &&
        c.approvalKind !== APPROVAL_KINDS.CLOUD_TOOL_ACTION),
  );
  if (unrecognized) {
    return {
      hasActiveApproval: true,
      outcome: APPROVAL_OUTCOMES.WAITING_APPROVAL,
      approvalKind: APPROVAL_KINDS.OTHER_CONFIRMATION,
      canAutoApprove: false,
      targetCardIndex: unrecognized.cardIndex,
      approveButtonText: null,
      toolName: unrecognized.toolName || null,
      activeCount: activeClassified.length,
      reason: unrecognized.reason,
    };
  }

  const latest = activeClassified[activeClassified.length - 1];
  return {
    hasActiveApproval: true,
    outcome: APPROVAL_OUTCOMES.WAITING_APPROVAL,
    approvalKind: latest.approvalKind,
    canAutoApprove: true,
    targetCardIndex: latest.cardIndex,
    approveButtonText: latest.approveButtonText,
    toolName: latest.toolName || null,
    activeCount: activeClassified.length,
    reason: latest.reason,
  };
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const APPROVAL_POST_IGNORED_RESOURCE_TYPES = Object.freeze(new Set(['image', 'stylesheet', 'font', 'media']));
const APPROVAL_POST_TELEMETRY_PATH_PATTERN =
  /\/(?:log|jserror|gen_204|cspreport|play\/log|client_204|beacon|metrics|analytics|telemetry)\b/i;

/**
 * 判定请求是否属于点击确认卡后发出的同源审批 POST RPC（排除静态资源与遥测打点），
 * 用于防秒关临时巡检页截断正在跨公网飞行的 Google 审批提交请求。
 */
export function isRelevantApprovalPostRequest({
  method = '',
  url = '',
  resourceType = '',
  pageOrigin = '',
} = {}) {
  if (String(method || '').toUpperCase() !== 'POST') return false;
  if (APPROVAL_POST_IGNORED_RESOURCE_TYPES.has(String(resourceType || '').toLowerCase())) return false;
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (pageOrigin && parsed.origin !== pageOrigin) return false;
  if (APPROVAL_POST_TELEMETRY_PATH_PATTERN.test(parsed.pathname)) return false;
  return true;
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

/**
 * 为页面上的一组 input[type="file"] 描述符规划安全上传方案：
 * 1. 严禁选中带 capture 属性的摄像头单张拍照控件（如 Gemini 2026 Island idx=1 的 accept="image/*" capture="environment"）；
 * 2. 优先使用非拍照多文件控件（存在独立非拍照媒体/文档双多文件框时分型上传，否则统一走通用 multiple 控件一次送入）；
 * 3. 若兜底仅剩 multiple===false 的非拍照单文件控件且待传文件 > 1，切换为 sequential 逐张上传，彻底根绝
 *    Playwright `Non-multiple file input can only accept single file` 异常。
 */
export function selectFileUploadPlan(inputDescriptors = [], filePaths = []) {
  const files = Array.isArray(filePaths) ? filePaths.filter(Boolean) : [];
  if (files.length === 0) return [];
  const all = Array.isArray(inputDescriptors)
    ? inputDescriptors.map((d, pos) => ({
        idx: Number.isInteger(d?.idx) ? d.idx : pos,
        accept: d?.accept ? String(d.accept).trim() : '',
        multiple: Boolean(d?.multiple),
        capture: Boolean(d?.capture),
        inUploader: Boolean(d?.inUploader),
      }))
    : [];
  if (all.length === 0) return [];

  const nonCapture = all.filter((d) => !d.capture);
  if (nonCapture.length === 0) return [];
  const pool = nonCapture;
  const parseAcceptTokens = (accept) =>
    String(accept || '')
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
  const isMediaAcceptToken = (t) =>
    /^(?:image|video|audio)\/(?:\*|[a-z0-9.+-]+)$/i.test(t) ||
    MEDIA_FILE_EXTENSIONS.has(t);
  const isMediaOnly = (d) => {
    const tokens = parseAcceptTokens(d.accept);
    if (tokens.length === 0 || tokens.includes('*/*')) return false;
    return tokens.every((t) => isMediaAcceptToken(t));
  };
  const isUniversal = (d) => {
    const tokens = parseAcceptTokens(d.accept);
    return tokens.length === 0 || tokens.includes('*/*');
  };

  const mediaMulti = pool.find((d) => isMediaOnly(d) && d.multiple) || null;
  const mediaSingle = pool.find((d) => isMediaOnly(d) && !d.multiple) || null;
  const docMulti =
    pool.find((d) => !isMediaOnly(d) && d.multiple && d.inUploader) ||
    pool.find((d) => !isMediaOnly(d) && d.multiple) ||
    null;
  const docSingle =
    pool.find((d) => !isMediaOnly(d) && !d.multiple && d.inUploader) ||
    pool.find((d) => !isMediaOnly(d) && !d.multiple) ||
    null;
  const universalMulti =
    pool.find((d) => isUniversal(d) && d.multiple && d.inUploader) ||
    pool.find((d) => isUniversal(d) && d.multiple) ||
    null;
  const universalSingle =
    pool.find((d) => isUniversal(d) && !d.multiple && d.inUploader) ||
    pool.find((d) => isUniversal(d) && !d.multiple) ||
    null;

  const { mediaFiles, docFiles } = partitionUploadFilesByType(files);
  const makeStep = (target, batch) => ({
    targetIdx: target.idx,
    files: batch,
    mode: !target.multiple && batch.length > 1 ? 'sequential' : 'batch',
    targetMultiple: target.multiple,
    targetCapture: target.capture,
  });

  // 场景 1：存在独立非拍照专用媒体多文件框（且文档框不同），保持旧版分型双框上传
  if (mediaFiles.length > 0 && docFiles.length > 0 && mediaMulti && docMulti && mediaMulti.idx !== docMulti.idx) {
    return [makeStep(mediaMulti, mediaFiles), makeStep(docMulti, docFiles)];
  }
  if (mediaFiles.length > 0 && docFiles.length === 0 && mediaMulti) {
    return [makeStep(mediaMulti, mediaFiles)];
  }

  // 场景 2：存在非拍照通用多文件控件（如 Gemini 2026 Island idx=0: accept=null, multiple=true），一次性安全送入全部文件
  if (universalMulti) {
    return [makeStep(universalMulti, files)];
  }

  // 场景 3：无通用多文件框时按类型回退（若落到 multiple=false 控件且文件 > 1，自动走 sequential 逐张送入）
  // 严禁在仅存在纯媒体框（accept=image/*,video/*,audio/*）时把纯文档硬塞入 pool[0] 短路轮询与菜单回退
  const nonMediaPool = pool.filter((d) => !isMediaOnly(d));
  const mediaTarget = mediaFiles.length > 0
    ? (mediaMulti || (mediaFiles.length === 1 ? (mediaSingle || universalSingle || pool[0]) : (universalSingle || mediaSingle || pool[0])))
    : null;
  const docTarget = docFiles.length > 0
    ? (docMulti || docSingle || universalSingle || nonMediaPool[0] || null)
    : null;
  if (docFiles.length > 0 && !docTarget) {
    return [];
  }

  if (mediaTarget && docTarget && mediaTarget.idx === docTarget.idx) {
    return [makeStep(mediaTarget, files)];
  }
  const steps = [];
  if (mediaTarget && mediaFiles.length > 0) steps.push(makeStep(mediaTarget, mediaFiles));
  if (docTarget && docFiles.length > 0) steps.push(makeStep(docTarget, docFiles));
  return steps;
}

/**
 * 内置 Playwright CDP 真实页面适配器。
 * 仅在未注入测试 pageAdapter 且真正操作浏览器时惰性加载 playwright-core。
 */
export class PlaywrightPageAdapter {
  constructor(loadPlaywright) {
    this._loadPlaywright = loadPlaywright;
  }

  async openPage({ cdpPort, url, skipComposerWait = false, onBeforeGoto = null }) {
    const pw = await this._loadPlaywright();
    const chromium = pw?.chromium || pw?.default?.chromium;
    if (!chromium || typeof chromium.connectOverCDP !== 'function') {
      throw new Error('playwright-core 模块缺少 chromium.connectOverCDP 接口');
    }

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    let page = null;
    let activeInitCdp = null;
    let handedOffCdpSession = null;
    try {
      const contexts = browser.contexts();
      const context = contexts.length > 0 ? contexts[0] : await browser.newContext();
      page = await context.newPage();
      // 提前缓存 CDP targetId：若后续页面冻结导致无法新建 CDP session，关页时仍可在 browser.close() 前直调 Target.closeTarget 强杀防僵尸 Tab
      if (typeof context.newCDPSession === 'function') {
        const initCdp = await withCdpSessionTimeout(context.newCDPSession(page), PAGE_CLOSE_STEP_TIMEOUT_MS);
        if (initCdp) {
          activeInitCdp = initCdp;
          const tInfo = await withCloseTimeout(
            Promise.resolve().then(() => initCdp.send('Target.getTargetInfo')),
            PAGE_CLOSE_STEP_TIMEOUT_MS,
          );
          const tid = tInfo?.targetInfo?.targetId || null;
          if (tid) {
            page.__superswarmTargetId = tid;
          }
          // 显式激活页面生命周期，配合防遮挡启动标志防止窗口被前景遮盖时 SPA 水合停滞（不支持时静默兜底）
          await withCloseTimeout(
            Promise.resolve().then(() => initCdp.send('Page.setWebLifecycleState', { state: 'active' })),
            PAGE_CLOSE_STEP_TIMEOUT_MS,
          );
          let keepSession = false;
          if (typeof onBeforeGoto === 'function') {
            const hookRes = await onBeforeGoto({
              page,
              context,
              browser,
              cdpSession: initCdp,
              targetId: tid,
            });
            keepSession = Boolean(hookRes?.keepCdpSession);
          }
          if (keepSession) {
            handedOffCdpSession = initCdp;
          } else {
            await withCloseTimeout(
              Promise.resolve().then(() => initCdp.detach()),
              PAGE_CLOSE_STEP_TIMEOUT_MS,
            ).catch(() => {});
            activeInitCdp = null;
          }
        }
      }
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (!skipComposerWait) {
        // 等待 SPA 主编辑器或登录/验证特征首帧稳定，避免冷页面 800ms 尚未渲染完成（排除侧边栏与 Canvas/代码编辑器）
        await page
          .waitForSelector(
            [
              `div[contenteditable="true"][data-test-id="prompt-input"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
              `rich-textarea div[contenteditable="true"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
              `div[contenteditable="true"][role="textbox"]${PROMPT_EDITOR_EXCLUDE_SELECTOR}`,
              '[data-test-id="bard-mode-menu-button"]',
              'input[type="email"]',
            ].join(', '),
            { timeout: 6000 },
          )
          .catch(() => {});
        await page.waitForTimeout(400);
      }
      return handedOffCdpSession ? { page, browser, cdpSession: handedOffCdpSession } : { page, browser };
    } catch (err) {
      const cleanupCdp = handedOffCdpSession || activeInitCdp;
      if (cleanupCdp) {
        try { cleanupCdp.removeAllListeners?.(); } catch {}
        try {
          await withCloseTimeout(
            Promise.resolve().then(() => cleanupCdp.send('Network.disable')),
            PAGE_CLOSE_STEP_TIMEOUT_MS,
          );
        } catch {}
        try {
          await withCloseTimeout(
            Promise.resolve().then(() => cleanupCdp.detach()),
            PAGE_CLOSE_STEP_TIMEOUT_MS,
          );
        } catch {}
      }
      const closed = await this.closePage(page, browser).catch(() => false);
      if (page && !closed) {
        err.pageCloseConfirmed = false;
        if (page.__superswarmTargetId && !err.ownTargetId) {
          err.ownTargetId = page.__superswarmTargetId;
        }
      }
      throw err;
    }
  }

  async inspectPage(page) {
    const url = typeof page.url === 'function' ? page.url() : '';
    const title = await page.title().catch(() => '');
    const details = await page
      .evaluate(({ composerSelectors, promoPosSrc, promoExclSrc }) => {
        const bodyText = document.body ? document.body.innerText || '' : '';
        const responseNodes = document.querySelectorAll(
          'model-response, section[data-test-id="model-response"], [data-test-id="model-response"], message-content, [data-response-id], [data-message-author-role="model"]',
        );
        let hasResponse = false;
        for (const node of responseNodes) {
          if ((node.textContent || '').trim().length > 0) {
            hasResponse = true;
            break;
          }
        }
        const errorNodes = document.querySelectorAll('[role="alert"], .error-banner, [data-test-id*="error"]');
        const promoPosRe = new RegExp(promoPosSrc, 'i');
        const promoExclRe = new RegExp(promoExclSrc, 'i');
        let errorBannerText = '';
        for (const node of errorNodes) {
          const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          if (promoPosRe.test(text) && !promoExclRe.test(text)) continue;
          errorBannerText = errorBannerText ? `${errorBannerText}\n${text}` : text;
        }
        let composer = null;
        for (const sel of composerSelectors) {
          const found = document.querySelector(sel);
          if (found) {
            composer = found;
            break;
          }
        }
        const hasComposer = Boolean(composer);
        return {
          bodyText,
          hasResponse,
          errorBannerText,
          hasComposer,
        };
      }, {
        composerSelectors: PROMPT_EDITOR_TIER_SELECTORS,
        promoPosSrc: PROMO_BANNER_POSITIVE_PATTERN.source,
        promoExclSrc: PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN.source,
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

  /**
   * 实机探测当前 Gemini 对话页是否正在生成中（Stop 停止生成按钮真实可见）。
   * - 仅扫描 button / [role="button"] / .stop-icon，逐层校验 computedStyle + boundingRect 可见性；
   * - follow_up 刚打开历史对话页时支持短水合等待（settleWaitMs），一旦命中 Stop 立刻秒返，
   *   若历史对话已加载且稳定无 Stop 则提前结束，避免漏检流式水合延迟或白等满超时。
   */
  async _probeGeneratingOnce(page, { throwOnError = false } = {}) {
    const evalPromise = page.evaluate(() => {
        const isTrulyVisible = (el) => {
          if (!el || el.nodeType !== 1) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') {
              return false;
            }
            const style = window.getComputedStyle(cur);
            if (!style || style.display === 'none' || style.visibility === 'hidden' || (style.opacity !== '' && Number(style.opacity) === 0)) {
              return false;
            }
            cur = cur.parentElement;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const controls = [];
        const seen = new Set();
        const nodes = document.querySelectorAll('button, [role="button"], .stop-icon');
        for (const node of nodes) {
          const hostBtn = node.matches('button, [role="button"]')
            ? node
            : node.closest('button, [role="button"]') || node;
          if (seen.has(hostBtn)) continue;
          seen.add(hostBtn);

          const visible = isTrulyVisible(hostBtn);
          if (!visible) continue;
          const disabled = Boolean(
            hostBtn.disabled ||
            hostBtn.getAttribute('aria-disabled') === 'true',
          );
          const inSidenav = Boolean(
            hostBtn.closest('bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav'),
          );
          const inComposerArea = Boolean(
            hostBtn.closest(
              'input-container, .input-area-container, .input-buttons-wrapper-bottom, .send-button-container, .bottom-container, rich-textarea, [data-test-id*="input"]',
            ),
          );
          const iconNodes = hostBtn.matches('.stop-icon')
            ? [hostBtn]
            : Array.from(
              hostBtn.querySelectorAll(
                '.stop-icon, mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], mat-icon[fonticon="stop_circle"], [data-mat-icon-name="stop"]',
              ),
            );
          const hasStopIcon = iconNodes.some((iconEl) => isTrulyVisible(iconEl));
          const ariaLabel = String(hostBtn.getAttribute('aria-label') || hostBtn.getAttribute('mattooltip') || '').trim();
          const text = String(hostBtn.innerText || hostBtn.textContent || '').trim().slice(0, 80);
          const className = String(hostBtn.className || '');
          const dataTestId = String(hostBtn.getAttribute('data-test-id') || hostBtn.getAttribute('data-testid') || '');

          controls.push({
            visible,
            disabled,
            inSidenav,
            inComposerArea,
            hasStopIcon,
            ariaLabel,
            text,
            className,
            dataTestId,
          });
        }

        const hasConversationDom = Boolean(
          document.querySelector('user-query, [data-test-id="user-query"], model-response, section[data-test-id="model-response"], [data-test-id="model-response"], message-content, [data-response-id]'),
        );
        return { controls, hasConversationDom };
      });
    const raw = throwOnError
      ? await evalPromise
      : await evalPromise.catch(() => ({ controls: [], hasConversationDom: false }));

    const classified = classifyGeneratingControls(raw.controls);
    return {
      ...classified,
      hasConversationDom: Boolean(raw.hasConversationDom),
    };
  }

  async detectGeneratingState(page, { settleWaitMs = 2000, throwOnError = false } = {}) {
    const first = await this._probeGeneratingOnce(page, { throwOnError });
    if (first.isGenerating || !settleWaitMs || settleWaitMs <= 0) {
      return { isGenerating: first.isGenerating, indicator: first.indicator };
    }

    const deadline = Date.now() + Number(settleWaitMs);
    let conversationSeenAt = first.hasConversationDom ? Date.now() : 0;
    while (Date.now() < deadline) {
      await page.waitForTimeout(250).catch(() => {});
      const probe = await this._probeGeneratingOnce(page, { throwOnError });
      if (probe.isGenerating) {
        return { isGenerating: true, indicator: probe.indicator };
      }
      if (probe.hasConversationDom) {
        if (!conversationSeenAt) {
          conversationSeenAt = Date.now();
        } else if (Date.now() - conversationSeenAt >= 350) {
          break;
        }
      }
    }
    return { isGenerating: false, indicator: null };
  }

  _getModelTriggerTierSelectors() {
    const BASE_EXCLUDE =
      ':not(bard-sidenav *):not(side-navigation-content *):not([data-test-id*="sidenav"] *):not(nav *):not(aside *):not(.gem-nav-list-item *)' +
      ':not([role="alert"] *):not([role="status"] *):not([data-test-id*="promo" i] *):not([data-test-id*="upsell" i] *):not([data-test-id*="banner" i] *)';
    // 低档宽泛选择器追加 :not([role="banner"] *) 排除促销横幅，同时避免在顶栏 <header role="banner"> 布局下误杀高档精确锚点
    const WIDE_EXCLUDE = `${BASE_EXCLUDE}:not([role="banner"] *)`;
    return [
      `[data-test-id="bard-mode-menu-button"]${BASE_EXCLUDE}`,
      `bard-mode-switcher button${BASE_EXCLUDE}`,
      `button[aria-label*="模式选择器"]${BASE_EXCLUDE}`,
      `button.input-area-switch${BASE_EXCLUDE}`,
      `button[aria-label*="mode picker" i]${BASE_EXCLUDE}`,
      `button[data-test-id*="model"]${WIDE_EXCLUDE}`,
      `button[aria-label*="model" i]${WIDE_EXCLUDE}`,
      `button[aria-label*="模型"]${WIDE_EXCLUDE}`,
    ];
  }

  /**
   * 按严格分档优先级定位可见模型选择器按钮，绝不使用逗号 .first()，
   * 防止输入框上方促销横幅（如「限时畅享更高用量限额」）或非输入区按钮因 DOM 顺序靠前劫持选模点击。
   */
  async _locateModelTrigger(page, { timeoutMs = 12000 } = {}) {
    const tiers = this._getModelTriggerTierSelectors();
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (true) {
      for (const selector of tiers) {
        const candidate = page.locator(`${selector}:visible`).first();
        if (await candidate.isVisible().catch(() => false)) {
          return candidate;
        }
      }
      if (Date.now() >= deadline) {
        break;
      }
      await page.waitForTimeout(150).catch(() => {});
    }
    return null;
  }

  async _isModelDropdownOpen(page) {
    return page
      .evaluate(() => {
        const SIDENAV = 'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
        const isVis = (el) => {
          if (!el || el.nodeType !== 1 || el.closest(SIDENAV)) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
            const st = window.getComputedStyle(cur);
            if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        for (const el of document.querySelectorAll('[data-test-id^="bard-mode-option-"], [data-mode-id], gem-menu-item[role="menuitemradio"], [role="menu"] [role="menuitemradio"]')) {
          if (isVis(el)) return true;
        }
        return false;
      })
      .catch(() => false);
  }

  async _closeModelDropdownCleanly(page) {
    for (let i = 0; i < 3; i += 1) {
      const stillOpen = await page
        .evaluate(() => {
          const SIDENAV = 'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
          const isVis = (el) => {
            if (!el || el.nodeType !== 1 || el.closest(SIDENAV)) return false;
            let cur = el;
            while (cur && cur.nodeType === 1) {
              if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
              const st = window.getComputedStyle(cur);
              if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              cur = cur.parentElement;
            }
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          for (const el of document.querySelectorAll(
            '[data-test-id^="bard-mode-option-"], [data-mode-id], gem-menu-item[role="menuitemradio"], gem-menu-item[role="menuitem"], [role="menu"] [role="menuitemradio"], [role="menu"] [role="menuitem"]',
          )) {
            if (isVis(el)) return true;
          }
          return false;
        })
        .catch(() => false);
      if (!stillOpen) break;
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(140).catch(() => {});
    }
    await this._dismissBlockingOverlayBackdrop(page);
  }

  /**
   * 在已展开的模型下拉菜单中精准点击目标模型：
   * 1) 优先命中双槽（Island 2026 & 老 Angular）一致的 data-test-id / data-mode-id 锚点；
   * 2) 兜底遍历可见菜单项并用 normalizeModelLabel 严格校验，同时硬排除「自动」项（1d44b34bcaa1c04d）与侧边栏。
   */
  async _clickModelOptionInOpenMenu(page, modelSpec) {
    if (!modelSpec) return false;
    // 选模/切模式前先轻量消隐可能遮挡或干扰选择器的正向促销横幅（绝不误关条款卡/工具确认卡/真报错）
    await this._dismissBlockingOverlayBackdrop(page).catch(() => {});

    const NOT_IN_SIDENAV = ':not(bard-sidenav *):not(side-navigation-content *):not(nav *):not(aside *):not(.gem-nav-list-item *)';
    const exactSelectors = [];
    if (modelSpec.dataTestId) {
      exactSelectors.push(`[role="menuitemradio"][data-test-id="${modelSpec.dataTestId}"]${NOT_IN_SIDENAV}`);
      exactSelectors.push(`[data-test-id="${modelSpec.dataTestId}"]${NOT_IN_SIDENAV}`);
    }
    if (modelSpec.dataModeId) {
      exactSelectors.push(`[role="menuitemradio"][data-mode-id="${modelSpec.dataModeId}"]${NOT_IN_SIDENAV}`);
      exactSelectors.push(`[data-mode-id="${modelSpec.dataModeId}"]${NOT_IN_SIDENAV}`);
    }
    for (const sel of exactSelectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        const disabled = await loc
          .evaluate((el) => Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'))
          .catch(() => false);
        if (!disabled) {
          const clicked = await loc.click({ timeout: 3000 }).then(() => true).catch(() => false);
          if (clicked) return true;
          const jsClicked = await loc.evaluate((el) => { el.click(); return true; }).catch(() => false);
          if (jsClicked) return true;
        }
      }
    }

    // 兜底：遍历可见非自动菜单项，严格按 normalizeModelLabel === modelSpec.model 精确命中（先克隆剥离图标节点防字形粘连）
    const candidates = await page
      .evaluate(({ autoTestId, autoModeId }) => {
        const SIDENAV = 'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
        const ICON_SKIP = 'mat-icon, gem-icon, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, svg, [aria-hidden="true"]';
        const isVis = (el) => {
          if (!el || el.nodeType !== 1 || el.closest(SIDENAV)) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
            const st = window.getComputedStyle(cur);
            if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const extractCleanText = (el) => {
          const clone = el.cloneNode(true);
          for (const icon of clone.querySelectorAll(ICON_SKIP)) icon.remove();
          return (clone.innerText || clone.textContent || '').trim();
        };
        const out = [];
        let seq = 0;
        for (const el of document.querySelectorAll('[data-ss-model-opt]')) {
          el.removeAttribute('data-ss-model-opt');
        }
        const nodes = document.querySelectorAll('gem-menu-item[role="menuitemradio"], [role="menuitemradio"], [role="menuitem"], [role="option"]');
        for (const el of nodes) {
          if (!isVis(el)) continue;
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
          const dtid = el.getAttribute('data-test-id') || '';
          const dmid = el.getAttribute('data-mode-id') || '';
          if ((autoTestId && dtid === autoTestId) || (autoModeId && dmid === autoModeId)) continue;
          const tagId = `m_${seq}`;
          seq += 1;
          el.setAttribute('data-ss-model-opt', tagId);
          out.push({
            tagId,
            text: extractCleanText(el) || (el.innerText || el.textContent || '').trim(),
            ariaLabel: (el.getAttribute('aria-label') || '').trim(),
          });
        }
        return out;
      }, {
        autoTestId: GEMINI_AUTO_MODEL_OPTION_TEST_ID,
        autoModeId: GEMINI_AUTO_MODEL_OPTION_MODE_ID,
      })
      .catch(() => []);

    try {
      const matched = candidates.find(
        (c) => normalizeModelLabel(c.text) === modelSpec.model || normalizeModelLabel(c.ariaLabel) === modelSpec.model,
      );
      if (!matched) return false;
      const loc = page.locator(`[data-ss-model-opt="${matched.tagId}"]`).first();
      if (await loc.isVisible().catch(() => false)) {
        const clicked = await loc.click({ timeout: 3000 }).then(() => true).catch(() => false);
        if (clicked) return true;
        return await loc.evaluate((el) => { el.click(); return true; }).catch(() => false);
      }
      return false;
    } finally {
      await page
        .evaluate(() => {
          for (const el of document.querySelectorAll('[data-ss-model-opt]')) {
            el.removeAttribute('data-ss-model-opt');
          }
        })
        .catch(() => {});
    }
  }

  /**
   * 定位已展开模型菜单中的「思考等级 / Thinking level」一级菜单项。
   */
  async _findThinkingLevelMenuItem(page) {
    return page
      .evaluate(() => {
        const SIDENAV = 'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
        const ICON_SKIP = 'mat-icon, gem-icon, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, svg, [aria-hidden="true"]';
        const isVis = (el) => {
          if (!el || el.nodeType !== 1 || el.closest(SIDENAV)) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
            const st = window.getComputedStyle(cur);
            if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const extractCleanText = (el) => {
          const clone = el.cloneNode(true);
          for (const icon of clone.querySelectorAll(ICON_SKIP)) icon.remove();
          for (const br of clone.querySelectorAll('br')) br.replaceWith('\n');
          const parts = [];
          const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
          let n = walker.nextNode();
          while (n) {
            const p = String(n.nodeValue || '').trim();
            if (p) parts.push(p);
            n = walker.nextNode();
          }
          return parts.join('\n').trim();
        };
        for (const el of document.querySelectorAll('[data-ss-think-trigger]')) {
          el.removeAttribute('data-ss-think-trigger');
        }
        const nodes = document.querySelectorAll('gem-menu-item[role="menuitem"], [role="menuitem"][aria-haspopup], [role="menuitem"]');
        for (const el of nodes) {
          if (!isVis(el)) continue;
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
          const text = extractCleanText(el) || (el.innerText || el.textContent || '').trim();
          const aria = (el.getAttribute('aria-label') || '').trim();
          if (/(?:思考等级|thinking\s*level)/i.test(text) || /(?:思考等级|thinking\s*level)/i.test(aria)) {
            el.setAttribute('data-ss-think-trigger', '1');
            return {
              found: true,
              text,
              ariaLabel: aria,
              ariaControls: el.getAttribute('aria-controls') || null,
              ariaExpanded: el.getAttribute('aria-expanded') || null,
            };
          }
        }
        return { found: false, text: '', ariaLabel: '', ariaControls: null, ariaExpanded: null };
      })
      .catch(() => ({ found: false, text: '', ariaLabel: '', ariaControls: null, ariaExpanded: null }));
  }

  /**
   * 扫描当前可见的「思考等级」二级单选项（严格排除模型项 bard-mode-option-* 与侧边栏，遍历祖先可见性并克隆剥离图标节点），
   * 返回解析后的全部档位项与唯一 aria-checked="true" 的实证档位。
   */
  async _readEffortSubmenuItems(page, ariaControls = null) {
    const rawItems = await page
      .evaluate(({ controlsId }) => {
        const SIDENAV = 'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
        const ICON_SKIP = 'mat-icon, gem-icon, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, svg, [aria-hidden="true"]';
        const isVis = (el) => {
          if (!el || el.nodeType !== 1 || el.closest(SIDENAV)) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
            const st = window.getComputedStyle(cur);
            if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const extractCleanText = (el) => {
          const clone = el.cloneNode(true);
          for (const icon of clone.querySelectorAll(ICON_SKIP)) icon.remove();
          for (const br of clone.querySelectorAll('br')) br.replaceWith('\n');
          const parts = [];
          const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
          let n = walker.nextNode();
          while (n) {
            const p = String(n.nodeValue || '').trim();
            if (p) parts.push(p);
            n = walker.nextNode();
          }
          return parts.join('\n').trim();
        };
        for (const el of document.querySelectorAll('[data-ss-effort-opt]')) {
          el.removeAttribute('data-ss-effort-opt');
        }

        let scopeRoot = null;
        if (controlsId) {
          const ctrlEl = document.getElementById(controlsId);
          if (ctrlEl && isVis(ctrlEl) && ctrlEl.querySelector('[role="menuitemradio"]')) {
            scopeRoot = ctrlEl;
          }
        }
        const candidates = scopeRoot
          ? Array.from(scopeRoot.querySelectorAll('[role="menuitemradio"]'))
          : Array.from(document.querySelectorAll('gem-menu-item[role="menuitemradio"], [role="menu"] [role="menuitemradio"], [role="menuitemradio"]'));

        const out = [];
        let seq = 0;
        for (const el of candidates) {
          if (!isVis(el)) continue;
          const dtid = el.getAttribute('data-test-id') || '';
          const dmid = el.getAttribute('data-mode-id') || '';
          if (dtid.startsWith('bard-mode-option-') || dmid) continue;
          const tagId = `e_${seq}`;
          seq += 1;
          el.setAttribute('data-ss-effort-opt', tagId);
          out.push({
            tagId,
            text: extractCleanText(el) || (el.innerText || el.textContent || '').trim(),
            ariaLabel: (el.getAttribute('aria-label') || '').trim(),
            ariaChecked: el.getAttribute('aria-checked') === 'true',
            disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
          });
        }
        return out;
      }, { controlsId: ariaControls || null })
      .catch(() => []);

    const parsed = [];
    const distinctEfforts = new Set();
    const checkedEfforts = new Set();
    for (const item of rawItems) {
      const eff = normalizeEffortLabel(item.text) || normalizeEffortLabel(item.ariaLabel);
      if (!eff) continue;
      parsed.push({ ...item, effort: eff });
      distinctEfforts.add(eff);
      if (item.ariaChecked) {
        checkedEfforts.add(eff);
      }
    }
    return {
      items: parsed,
      distinctCount: distinctEfforts.size,
      checkedEffort: checkedEfforts.size === 1 ? Array.from(checkedEfforts)[0] : null,
    };
  }

  /**
   * 展开「思考等级」二级菜单并返回已解析的二级单选项（先 hover，未展开再 click，兼容 Island 与老 Angular）。
   */
  async _openThinkingLevelSubmenu(page, thinkInfo) {
    const pre = await this._readEffortSubmenuItems(page, thinkInfo?.ariaControls);
    if (pre.distinctCount >= 2) {
      return pre;
    }

    const triggerLoc = page.locator('[data-ss-think-trigger="1"]').first();
    if (await triggerLoc.isVisible().catch(() => false)) {
      await triggerLoc.hover({ timeout: 2000 }).catch(() => {});
      const hoverDeadline = Date.now() + 650;
      let lastRefreshed = thinkInfo;
      while (Date.now() < hoverDeadline) {
        lastRefreshed = await this._findThinkingLevelMenuItem(page);
        const sub = await this._readEffortSubmenuItems(page, lastRefreshed.ariaControls || thinkInfo?.ariaControls);
        if (sub.distinctCount >= 2) return sub;
        await page.waitForTimeout(100);
      }

      // 若 hover 已触发 aria-expanded="true" 则短暂等待其淡入动画完成，避免 toggle 式 click 反向关闭刚展开的子菜单
      if (lastRefreshed?.ariaExpanded === 'true') {
        const animDeadline = Date.now() + 450;
        while (Date.now() < animDeadline) {
          const sub = await this._readEffortSubmenuItems(page, lastRefreshed.ariaControls || thinkInfo?.ariaControls);
          if (sub.distinctCount >= 2) return sub;
          await page.waitForTimeout(100);
        }
      }

      const clickLoc = page.locator('[data-ss-think-trigger="1"]').first();
      if (await clickLoc.isVisible().catch(() => false)) {
        const preClickSub = await this._readEffortSubmenuItems(page, lastRefreshed?.ariaControls || thinkInfo?.ariaControls);
        if (preClickSub.distinctCount >= 2) return preClickSub;
        const clicked = await clickLoc.click({ timeout: 2000 }).then(() => true).catch(() => false);
        if (!clicked) {
          await clickLoc.evaluate((el) => el.click()).catch(() => {});
        }
      }
      const clickDeadline = Date.now() + 1800;
      while (Date.now() < clickDeadline) {
        const refreshed = await this._findThinkingLevelMenuItem(page);
        const sub = await this._readEffortSubmenuItems(page, refreshed.ariaControls || thinkInfo?.ariaControls);
        if (sub.distinctCount >= 2) return sub;
        await page.waitForTimeout(120);
      }
    }
    return this._readEffortSubmenuItems(page, thinkInfo?.ariaControls);
  }

  /**
   * 仅在 chat 模式下处理「思考等级」：
   * - 显式传入 expectedEffort（low|medium|high）时：展开模型下拉 -> 思考等级二级菜单 -> 选中目标档 -> 关闭并重开二次读回校验；
   * - 省略 expectedEffort（null）时：零点击任何选项，仅只读回读当前网页生效档位（Island 可直接从一级项读回，老 Angular 仅展开二级菜单只读 aria-checked="true"），不可证返回 null 绝不瞎填 low。
   */
  async _clickModelTriggerOnce(page, modelTrigger) {
    if (!modelTrigger) return;
    if (page?.mouse && typeof page.mouse.move === 'function') {
      await page.mouse.move(4, 4).catch(() => {});
    }
    await modelTrigger.scrollIntoViewIfNeeded().catch(() => {});
    const clicked = await modelTrigger.click({ timeout: 1800 }).then(() => true).catch(() => false);
    if (!clicked) {
      await modelTrigger.evaluate((el) => el.click()).catch(() => {});
    }
  }

  /**
   * 可靠展开模型选择器下拉菜单：移鼠避 Tooltip、检测未展开时自动重试点击（含 DOM el.click 兜底），
   * 彻底规避刚切完模型/关闭菜单瞬间的重绘吞点击竞态。
   */
  async _openModelDropdownReliably(page, modelTrigger, { timeoutMs = 3600 } = {}) {
    if (await this._isModelDropdownOpen(page)) return true;
    let lastClickAt = 0;
    let clickAttempts = 0;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this._isModelDropdownOpen(page)) return true;
      if (clickAttempts < 4 && (lastClickAt === 0 || Date.now() - lastClickAt >= 550)) {
        clickAttempts += 1;
        lastClickAt = Date.now();
        await this._clickModelTriggerOnce(page, modelTrigger);
      }
      await page.waitForTimeout(120);
    }
    return this._isModelDropdownOpen(page);
  }

  async _selectOrReadChatEffort(page, { modelTrigger, expectedEffort = null }) {
    const ensureMenuOpenWithThinkItem = async () => {
      let think = await this._findThinkingLevelMenuItem(page);
      if (think.found) return think;
      let lastClickAt = 0;
      let clickAttempts = 0;
      const deadline = Date.now() + 3600;
      let menuSeenAt = 0;
      while (Date.now() < deadline) {
        think = await this._findThinkingLevelMenuItem(page);
        if (think.found) return think;
        const openNow = await this._isModelDropdownOpen(page);
        if (openNow) {
          if (!menuSeenAt) {
            menuSeenAt = Date.now();
          } else if (Date.now() - menuSeenAt >= 700) {
            // 菜单已展开且稳定无「思考等级」项（例如兼容旧页/受控测试页），立即退出防空等
            break;
          }
        } else {
          menuSeenAt = 0;
          if (clickAttempts < 4 && (lastClickAt === 0 || Date.now() - lastClickAt >= 550)) {
            clickAttempts += 1;
            lastClickAt = Date.now();
            await this._clickModelTriggerOnce(page, modelTrigger);
          }
        }
        await page.waitForTimeout(120);
      }
      return this._findThinkingLevelMenuItem(page);
    };

    const cleanupTempAttrs = async () => {
      await page
        .evaluate(() => {
          for (const el of document.querySelectorAll('[data-ss-think-trigger], [data-ss-effort-opt]')) {
            el.removeAttribute('data-ss-think-trigger');
            el.removeAttribute('data-ss-effort-opt');
          }
        })
        .catch(() => {});
    };

    try {
      // 场景 1：省略 effort -> 零点击只读回读，不可证忠实返回 null
      if (!expectedEffort) {
        const think = await ensureMenuOpenWithThinkItem();
        if (!think.found) {
          return null;
        }
        const fromTrigger = normalizeEffortLabel(think.text) || normalizeEffortLabel(think.ariaLabel);
        if (fromTrigger) {
          return fromTrigger;
        }
        const sub = await this._openThinkingLevelSubmenu(page, think);
        return sub.checkedEffort || null;
      }

      // 场景 2：显式指定 effort -> 选择 + 二次读回核验（最多 2 轮）
      let verifiedEffort = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const think = await ensureMenuOpenWithThinkItem();
        if (!think.found) {
          // 仅在确认菜单实际展开却无「思考等级」项时提前退出；若只是展开抖动则允许进入下一轮重试
          if (await this._isModelDropdownOpen(page)) {
            verifiedEffort = null;
            break;
          }
          await this._closeModelDropdownCleanly(page);
          await page.waitForTimeout(220);
          continue;
        }
        const sub = await this._openThinkingLevelSubmenu(page, think);
        if (sub.distinctCount < 2) {
          await this._closeModelDropdownCleanly(page);
          await page.waitForTimeout(200);
          continue;
        }
        if (sub.checkedEffort === expectedEffort) {
          verifiedEffort = sub.checkedEffort;
          break;
        }
        const targetItem = sub.items.find((it) => it.effort === expectedEffort && !it.disabled);
        if (!targetItem) {
          verifiedEffort = sub.checkedEffort || null;
          break;
        }
        const targetLoc = page.locator(`[data-ss-effort-opt="${targetItem.tagId}"]`).first();
        const clicked = await targetLoc.click({ timeout: 2500 }).then(() => true).catch(() => false);
        if (!clicked) {
          await targetLoc.evaluate((el) => el.click()).catch(() => {});
        }
        await page.waitForTimeout(280);
        // 收起可能残余的旧浮层并稍候卸载动画结束后重新展开，完成真正的二次 DOM 读回核验
        await this._closeModelDropdownCleanly(page);
        await page.waitForTimeout(220);

        const verifyThink = await ensureMenuOpenWithThinkItem();
        if (verifyThink.found) {
          const verifySub = await this._openThinkingLevelSubmenu(page, verifyThink);
          // 若二级菜单已展开（distinctCount >= 2），仅信任唯一 aria-checked="true" 的实证档位，绝不降级采信一级项文本
          verifiedEffort = verifySub.distinctCount >= 2
            ? (verifySub.checkedEffort || null)
            : (normalizeEffortLabel(verifyThink.text) || null);
        } else {
          verifiedEffort = null;
        }
        if (verifiedEffort === expectedEffort) {
          break;
        }
        await this._closeModelDropdownCleanly(page);
        await page.waitForTimeout(220);
      }
      return verifiedEffort;
    } finally {
      await cleanupTempAttrs();
      await this._closeModelDropdownCleanly(page);
    }
  }

  async selectModeAndModel(page, { mode, model, effort = null, modeWaitTimeoutMs = 15000 } = {}) {
    let observedMode = null;
    let observedModel = null;
    let observedEffort = null;

    const hasModeParam = mode !== undefined && mode !== null && String(mode).trim() !== '';
    const expectedNormMode = hasModeParam ? normalizeModeLabel(mode) : null;
    const hasExplicitEffort = effort !== undefined && effort !== null && String(effort).trim() !== '';
    const expectedNormEffort = hasExplicitEffort ? normalizeEffortRequest(effort) : null;
    const hasModelParam = model !== undefined && model !== null && String(model).trim() !== '';

    // 入口前置护栏：非法 mode / task+effort / 非法 effort / 已下线 4_hydrogen 立刻 Fail-Closed
    if (hasModeParam && !expectedNormMode) {
      throw new DomVerificationError(`非法的目标模式 mode：${mode}（仅支持 chat / task）`, {
        expectedMode: null,
        retryable: false,
      });
    }
    if (hasExplicitEffort && expectedNormMode === GEMINI_MODES.TASK) {
      throw new DomVerificationError(`task 模式不支持思考等级 effort（收到：${effort}）`, {
        expectedMode: expectedNormMode,
        expectedEffort: String(effort),
        retryable: false,
      });
    }
    if (hasExplicitEffort && !expectedNormEffort) {
      throw new DomVerificationError(`非法的目标思考等级 effort：${effort}（仅支持 low / medium / high）`, {
        expectedMode: expectedNormMode,
        expectedEffort: String(effort),
        retryable: false,
      });
    }
    const modelSpec = hasModelParam ? buildModelSelectorSpec(model) : null;
    if (hasModelParam && !modelSpec) {
      const resolvedReqModel = resolveRequestedGeminiModel(model);
      throw new ModelUnavailableError(resolvedReqModel.message, {
        expectedModel: String(model),
        deprecated: Boolean(resolvedReqModel.deprecated),
      });
    }

    // 选模/切模式前先轻量消隐可能遮挡或干扰选择器的正向促销横幅（绝不误关条款卡/工具确认卡/真报错）
    await this._dismissBlockingOverlayBackdrop(page).catch(() => {});

    const NOT_IN_SIDENAV = ':not(bard-sidenav *):not(side-navigation-content *):not(nav *):not(aside *):not(.gem-nav-list-item *)';
    const MODE_EXACT_SELECTOR = [
      `gem-segmented-button button[aria-pressed]${NOT_IN_SIDENAV}`,
      `button.gem-segmented-button-action${NOT_IN_SIDENAV}`,
      `button[aria-pressed]${NOT_IN_SIDENAV}`,
      `[role="tab"]${NOT_IN_SIDENAV}`,
      `[role="radio"]${NOT_IN_SIDENAV}`,
    ].join(', ');
    const MODE_FALLBACK_SELECTOR = [
      `button[aria-pressed]${NOT_IN_SIDENAV}`,
      `[role="tab"]${NOT_IN_SIDENAV}`,
      `[role="radio"]${NOT_IN_SIDENAV}`,
      `[role="menuitem"]${NOT_IN_SIDENAV}`,
      `[role="option"]${NOT_IN_SIDENAV}`,
    ].join(', ');

    if (expectedNormMode) {
      const candidates = buildModeCandidates(expectedNormMode);
      const PERSISTENT_REMY_TASK_STABLE_MS = 1500;
      const effectiveModeWaitMs = Number.isFinite(Number(modeWaitTimeoutMs)) && Number(modeWaitTimeoutMs) > 0
        ? Number(modeWaitTimeoutMs)
        : 15000;
      const modeStartAt = Date.now();
      const modeDeadline = modeStartAt + effectiveModeWaitMs;
      let targetLocator = null;
      let persistentEligibleSince = null;
      let persistentEligibleSamples = 0;
      let persistentTaskConfirmed = false;

      // Gemini SPA 在输入框骨架屏渲染后约 2～4s 才异步水合模式按钮，必须显式等待控件出现（严排侧边栏）
      while (Date.now() < modeDeadline && !targetLocator) {
        for (const label of candidates) {
          const exactPattern = new RegExp(`^\\s*${escapeRegExp(label)}\\s*$`, 'i');
          const exactLocator = page
            .locator(MODE_EXACT_SELECTOR)
            .filter({ hasText: exactPattern })
            .first();
          if (await exactLocator.isVisible().catch(() => false)) {
            targetLocator = exactLocator;
            break;
          }
        }
        if (targetLocator) break;

        for (const label of candidates) {
          const fallbackLocator = page
            .locator(MODE_FALLBACK_SELECTOR)
            .filter({ hasText: label })
            .first();
          if (await fallbackLocator.isVisible().catch(() => false)) {
            targetLocator = fallbackLocator;
            break;
          }
        }
        if (targetLocator) break;

        // 仅限 expectedNormMode === 'task' 且未出现显式切换按钮时，走抗水合稳定的无按钮双类常驻任务态探测；chat 严禁兜底
        if (expectedNormMode === GEMINI_MODES.TASK) {
          const probe = await this._probePersistentRemyTaskState(page);
          if (probe && probe.eligible) {
            const now = Date.now();
            if (persistentEligibleSince === null) {
              persistentEligibleSince = now;
              persistentEligibleSamples = 1;
            } else {
              persistentEligibleSamples += 1;
            }
            if (
              persistentEligibleSamples >= 2 &&
              now - persistentEligibleSince >= PERSISTENT_REMY_TASK_STABLE_MS &&
              now - modeStartAt >= PERSISTENT_REMY_TASK_STABLE_MS
            ) {
              persistentTaskConfirmed = true;
              break;
            }
          } else {
            persistentEligibleSince = null;
            persistentEligibleSamples = 0;
          }
        }
        await page.waitForTimeout(200);
      }

      if (targetLocator) {
        // 最多 3 轮抗水合抖动点击重试，防止 SPA 刚水合完成瞬间首次点击丢事件或被短暂动画遮挡
        for (let attempt = 0; attempt < 3; attempt += 1) {
          observedMode = await this._readActiveMode(page);
          if (normalizeModeLabel(observedMode) === expectedNormMode) {
            break;
          }
          // 每轮重新定位目标按钮，避免节点在 Angular 重绘后失效
          let currentTarget = targetLocator;
          for (const label of candidates) {
            const exactPattern = new RegExp(`^\\s*${escapeRegExp(label)}\\s*$`, 'i');
            const refreshed = page
              .locator(MODE_EXACT_SELECTOR)
              .filter({ hasText: exactPattern })
              .first();
            if (await refreshed.isVisible().catch(() => false)) {
              currentTarget = refreshed;
              break;
            }
          }
          await currentTarget.scrollIntoViewIfNeeded().catch(() => {});
          const clickOk = await currentTarget.click({ timeout: 2500 }).then(() => true).catch(() => false);
          if (!clickOk) {
            await currentTarget.evaluate((el) => el.click()).catch(() => {});
          }
          const verifyDeadline = Date.now() + 1200;
          while (Date.now() < verifyDeadline) {
            observedMode = await this._readActiveMode(page);
            if (normalizeModeLabel(observedMode) === expectedNormMode) {
              break;
            }
            await page.waitForTimeout(150);
          }
          if (normalizeModeLabel(observedMode) === expectedNormMode) {
            break;
          }
          await page.waitForTimeout(250);
        }
      } else if (expectedNormMode === GEMINI_MODES.TASK && persistentTaskConfirmed) {
        observedMode = await this._readActiveMode(page, { allowPersistentRemyTask: true });
      } else {
        observedMode = await this._readActiveMode(page, { allowPersistentRemyTask: false });
      }
    } else {
      observedMode = await this._readActiveMode(page);
    }

    const normObservedMode = normalizeModeLabel(observedMode);
    const modeMatched = !expectedNormMode || normObservedMode === expectedNormMode;
    // 若显式要求切模式但切换失败（如要求 task 仍卡在 chat），立即早退：绝不误触碰模型菜单或 chat 思考等级菜单！
    if (!modeMatched) {
      observedModel = await this._readActiveModel(page);
      return { observedMode, observedModel, observedEffort: null };
    }

    const effectiveMode = normObservedMode || expectedNormMode;
    let modelTrigger = null;
    let triggerVisible = false;

    if (modelSpec || effectiveMode === GEMINI_MODES.CHAT) {
      modelTrigger = await this._locateModelTrigger(page, { timeoutMs: 12000 });
      triggerVisible = Boolean(modelTrigger);
    }

    if (modelSpec) {
      const expectedNormModel = modelSpec.model;
      observedModel = await this._readActiveModel(page);
      const alreadyTargetModel = Boolean(normalizeModelLabel(observedModel) === expectedNormModel);

      if (triggerVisible && !alreadyTargetModel) {
        try {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            await this._openModelDropdownReliably(page, modelTrigger, { timeoutMs: 3600 });
            const menuDeadline = Date.now() + 3600;
            let clickedOption = false;
            while (Date.now() < menuDeadline && !clickedOption) {
              clickedOption = await this._clickModelOptionInOpenMenu(page, modelSpec);
              if (!clickedOption) {
                if (!(await this._isModelDropdownOpen(page))) {
                  await this._openModelDropdownReliably(page, modelTrigger, { timeoutMs: 1800 });
                } else {
                  await page.waitForTimeout(150);
                }
              }
            }
            const verifyDeadline = Date.now() + 1800;
            while (Date.now() < verifyDeadline) {
              observedModel = await this._readActiveModel(page);
              if (normalizeModelLabel(observedModel) === expectedNormModel) {
                break;
              }
              await page.waitForTimeout(150);
            }
            if (normalizeModelLabel(observedModel) === expectedNormModel) {
              break;
            }
            await this._closeModelDropdownCleanly(page);
            await page.waitForTimeout(220);
          }
        } finally {
          await this._closeModelDropdownCleanly(page);
        }
      } else {
        await this._closeModelDropdownCleanly(page);
      }
    } else {
      observedModel = await this._readActiveModel(page);
    }

    const modelMatched = !modelSpec || normalizeModelLabel(observedModel) === modelSpec.model;
    // 仅在模式与模型均已命中且最终模式确为 chat 时才操作/只读回读思考等级；
    // task 模式与选模失败路径严格 0 额外点击、绝不污染错误模型偏好、绝不报 effort
    if (modelMatched && expectedNormMode !== GEMINI_MODES.TASK && effectiveMode === GEMINI_MODES.CHAT && triggerVisible) {
      observedEffort = await this._selectOrReadChatEffort(page, {
        modelTrigger,
        expectedEffort: expectedNormEffort,
      });
      // 操作完思考等级菜单后再复读一次模型按钮，防止菜单切换意外带偏活跃模型
      const recheckedModel = await this._readActiveModel(page);
      if (recheckedModel) {
        observedModel = recheckedModel;
      }
    } else if (hasExplicitEffort && effectiveMode !== GEMINI_MODES.CHAT) {
      throw new DomVerificationError(`仅 chat 模式支持思考等级 effort（当前实核模式=${effectiveMode}）`, {
        observedMode,
        observedModel,
        expectedMode: expectedNormMode,
        expectedEffort: expectedNormEffort,
        retryable: false,
      });
    }

    return { observedMode, observedModel, observedEffort };
  }

  /**
   * 清理输入框上方促销横幅（如「限时畅享更高用量限额（含 ×）」）与 .cdk-overlay-container 推广模态框/透明遮罩：
   * 1) 若识别出正向限时促销横幅且含明确消极关闭按钮（× / close / 关闭），精准点击关闭按钮（绝不点升级/体验 CTA）；
   * 2) 若识别出 gem-discovery-card-dialog-panel 等推广模态框，自动点击消极关闭按钮（「以后再说 / Not now」）；
   * 3) 其余非任务条款类残余 .cdk-overlay-backdrop-showing，经 Escape/点遮罩清理；
   * 绝不误关新号首次「将任务交给 Gemini」条款弹窗或 Superswarm 工具授权卡。
   */
  async _dismissBlockingOverlayBackdrop(page) {
    // 第 0 步：轻量消隐输入框上方正向促销横幅（仅点消极关闭 ×，绝不误点升级链接或真错误/条款卡）
    try {
      const banners = await page
        .evaluate(() => {
          const SIDENAV = 'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
          const isVis = (el) => {
            if (!el || el.nodeType !== 1 || el.closest(SIDENAV)) return false;
            let cur = el;
            while (cur && cur.nodeType === 1) {
              if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
              const st = window.getComputedStyle(cur);
              if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              cur = cur.parentElement;
            }
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const PROTECTED_ANCESTORS =
            '[data-test-id="confirmation-action-card"], remy-confirmation-card-v2, [role="dialog"], mat-dialog-container, model-response, [data-test-id="model-response"]';
          const CONFIRM_CARD_SELECTOR = '[data-test-id="confirmation-action-card"], remy-confirmation-card-v2';
          document.querySelectorAll('[data-superswarm-promo-close]').forEach((n) => {
            n.removeAttribute('data-superswarm-promo-close');
          });
          const rawContainers = Array.from(
            document.querySelectorAll(
              '[role="alert"], [role="status"], [role="banner"], [data-test-id*="banner" i], [data-test-id*="promo" i], [data-test-id*="upsell" i]',
            ),
          ).filter((el) => {
            if (!isVis(el)) return false;
            if (el.closest(PROTECTED_ANCESTORS)) return false;
            if (el.querySelector(CONFIRM_CARD_SELECTOR)) return false;
            const fullLen = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().length;
            // 仅处理紧凑横幅容器（<=400 字），拒绝大型页面布局容器防止掩盖保护词或误点无关按钮
            if (fullLen <= 0 || fullLen > 400) return false;
            return true;
          });
          // 叶子优先去重：嵌套命中时仅保留最内层最小容器，防止外层覆写按钮标记或串台
          const leafContainers = rawContainers.filter(
            (el) => !rawContainers.some((other) => other !== el && el.contains(other)),
          );
          return leafContainers.slice(0, 8).map((el, idx) => {
            const btns = Array.from(el.querySelectorAll('button, [role="button"]')).filter(
              (b) => isVis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true',
            );
            const buttonLabels = btns.map((b, bIdx) => {
              b.setAttribute('data-superswarm-promo-close', `${idx}:${bIdx}`);
              const explicit = String(
                b.getAttribute('aria-label') ||
                  b.getAttribute('title') ||
                  b.getAttribute('mattooltip') ||
                  b.innerText ||
                  b.textContent ||
                  '',
              )
                .replace(/\s+/g, ' ')
                .trim();
              if (explicit) return explicit;
              const hasCloseIcon = Boolean(
                b.querySelector(
                  'mat-icon[fonticon="close"], mat-icon[data-mat-icon-name="close"], [data-mat-icon-name="close"], [data-icon="close"]',
                ),
              );
              return hasCloseIcon ? 'close' : '';
            });
            return {
              idx,
              className: String(el.className || ''),
              ariaLabel: String(el.getAttribute('aria-label') || ''),
              text: String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(),
              buttonLabels,
            };
          });
        })
        .catch(() => []);

      for (const banner of banners || []) {
        const verdict = classifyPromoBanner(banner);
        if (!verdict.shouldDismiss || verdict.buttonIndex < 0) continue;
        const closeLoc = page.locator(`[data-superswarm-promo-close="${banner.idx}:${verdict.buttonIndex}"]`).first();
        if (await closeLoc.isVisible().catch(() => false)) {
          await closeLoc.click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(200).catch(() => {});
        }
      }
    } finally {
      await page
        .evaluate(() => {
          document.querySelectorAll('[data-superswarm-promo-close]').forEach((n) => {
            n.removeAttribute('data-superswarm-promo-close');
          });
        })
        .catch(() => {});
    }

    for (let i = 0; i < 2; i += 1) {
      const state = await page
        .evaluate(() => {
          const backdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
          const panels = Array.from(
            document.querySelectorAll('.gem-discovery-card-dialog-panel, .server-driven-modal, .cdk-overlay-pane, mat-dialog-container, [role="dialog"]'),
          ).map((el, idx) => ({
            idx,
            className: String(el.className || ''),
            dialogText: (el.innerText || '').trim().slice(0, 600),
            buttonTexts: Array.from(el.querySelectorAll('button'))
              .filter((b) => b.offsetParent !== null && !b.disabled && b.getAttribute('aria-disabled') !== 'true')
              .map((b) => (b.innerText || '').trim())
              .filter(Boolean),
          }));
          const allText = panels.map((p) => p.dialogText).join('\n');
          const isTaskOnboarding = /将任务交给\s*Gemini|Delegate tasks to Gemini/i.test(allText);
          return { hasBackdrop: Boolean(backdrop), isTaskOnboarding, panels };
        })
        .catch(() => ({ hasBackdrop: false, isTaskOnboarding: false, panels: [] }));

      // 优先精准关闭推广广告弹窗（「以后再说 / Not now」），绝不点「立即体验」
      let dismissedPromo = false;
      for (const panel of state.panels || []) {
        const promo = classifyPromoModalDialog(panel);
        if (!promo.shouldDismiss) continue;
        const dismissLocator = page
          .locator('.gem-discovery-card-dialog-panel button, .server-driven-modal button, mat-dialog-container button, .cdk-overlay-pane button')
          .filter({ hasText: new RegExp(`^\\s*${escapeRegExp(promo.buttonText)}\\s*$`, 'i') })
          .first();
        if (await dismissLocator.isVisible().catch(() => false)) {
          const clicked = await dismissLocator.click({ timeout: 3000 }).then(() => true).catch(() => false);
          if (clicked) {
            dismissedPromo = true;
            await page.waitForTimeout(350).catch(() => {});
            break;
          }
        }
      }
      if (dismissedPromo) {
        continue;
      }

      if (!state.hasBackdrop || state.isTaskOnboarding) {
        return;
      }
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(250).catch(() => {});
      const stillShowing = await page
        .evaluate(() => Boolean(document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing')))
        .catch(() => false);
      if (!stillShowing) {
        return;
      }
      await page
        .evaluate(() => {
          const bd = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
          if (bd && typeof bd.click === 'function') bd.click();
        })
        .catch(() => {});
      await page.waitForTimeout(250).catch(() => {});
    }
  }

  async _probePersistentRemyTaskState(page) {
    return page
      .evaluate(() => {
        const SIDENAV_SELECTOR =
          'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
        const BASE_EXCLUDE_SELECTOR =
          'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item, [role="alert"], [role="status"], [data-test-id*="promo" i], [data-test-id*="upsell" i], [data-test-id*="banner" i]';
        const isVis = (el) => {
          if (!el || el.nodeType !== 1) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
            if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
              const st = window.getComputedStyle(cur);
              if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
            }
            cur = cur.parentElement;
          }
          if (typeof el.getBoundingClientRect === 'function') {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }
          return true;
        };
        const getClassTokens = (el) => {
          if (!el) return new Set();
          if (el.classList && typeof el.classList[Symbol.iterator] === 'function') {
            return new Set(Array.from(el.classList));
          }
          const raw = typeof el.className === 'string' ? el.className : '';
          return new Set(raw.split(/\s+/).filter(Boolean));
        };

        const modeBtnRe = /^(对话|任务|chat|tasks?)$/i;
        const modeBtnSelectors = [
          'gem-segmented-button button',
          'button.gem-segmented-button-action',
          'button[aria-pressed]',
          '[role="tab"]',
          '[role="radio"]',
          '[role="menuitem"]',
          '[role="option"]',
          '[data-test-id*="mode"]',
        ];
        let hasExplicitModeButton = false;
        for (const sel of modeBtnSelectors) {
          for (const el of document.querySelectorAll(sel)) {
            if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
            if (!isVis(el)) continue;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt && modeBtnRe.test(txt)) {
              hasExplicitModeButton = true;
              break;
            }
          }
          if (hasExplicitModeButton) break;
        }

        const href = String((typeof location !== 'undefined' && location && location.href) || '');
        let isLoginOrAuth = /accounts\.google\.com|\/servicelogin\b|\/v3\/signin\b/i.test(href);
        if (!isLoginOrAuth) {
          for (const el of document.querySelectorAll(
            'a[href*="accounts.google.com/ServiceLogin"], a[href*="/v3/signin"], button, a[role="button"]',
          )) {
            if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
            if (!isVis(el)) continue;
            if (
              el.tagName === 'A' &&
              /ServiceLogin|\/v3\/signin/i.test(String((el.getAttribute && el.getAttribute('href')) || ''))
            ) {
              isLoginOrAuth = true;
              break;
            }
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (/^(登录|立即登录|sign in|sign in with google|sign in to gemini)$/i.test(txt)) {
              isLoginOrAuth = true;
              break;
            }
          }
        }

        const errRe =
          /(?:something went wrong|failed to send|message not sent|could(?:n't| not) send|conversation not found|chat not found|unable to load|unable to process|error sending|too many requests|rate limit|quota exceeded|network error|\b429\b|发送失败|消息未发送|无法加载对话|对话不存在|出了点问题|出错了|发生错误|请求过于频繁|达到.*上限|暂时无法处理|目前无法回答|请稍后重试|网络错误)/i;
        let hasErrorBanner = false;
        for (const el of document.querySelectorAll('[role="alert"], .error-banner, [data-test-id*="error"]')) {
          if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
          if (!isVis(el)) continue;
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt && errRe.test(txt)) {
            hasErrorBanner = true;
            break;
          }
        }

        let hasInputArea = false;
        for (const el of document.querySelectorAll('rich-textarea, [contenteditable="true"]')) {
          if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
          if (isVis(el)) {
            hasInputArea = true;
            break;
          }
        }

        const modelSelectors = [
          { sel: '[data-test-id="bard-mode-menu-button"]', excludeBannerRole: false },
          { sel: 'bard-mode-switcher button', excludeBannerRole: false },
          { sel: 'button[aria-label*="模式选择器"]', excludeBannerRole: false },
          { sel: 'button.input-area-switch', excludeBannerRole: false },
          { sel: 'button[aria-label*="mode picker" i]', excludeBannerRole: false },
          { sel: 'button[data-test-id*="model"]', excludeBannerRole: true },
          { sel: 'button[aria-label*="model" i]', excludeBannerRole: true },
          { sel: 'button[aria-label*="模型"]', excludeBannerRole: true },
        ];
        let hasModelTrigger = false;
        for (const item of modelSelectors) {
          for (const el of document.querySelectorAll(item.sel)) {
            if (el.closest && el.closest(BASE_EXCLUDE_SELECTOR)) continue;
            if (item.excludeBannerRole && el.closest && el.closest('[role="banner"]')) continue;
            if (isVis(el)) {
              hasModelTrigger = true;
              break;
            }
          }
          if (hasModelTrigger) break;
        }

        let hasBothPersistentTaskClasses = false;
        let hasRemyClass = false;
        let hasKeepBlueClass = false;
        for (const el of document.querySelectorAll('chat-window')) {
          if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
          if (!isVis(el)) continue;
          const tokens = getClassTokens(el);
          const hasRemy = tokens.has('is-remy-mode');
          const hasKeepBlue = tokens.has('keep-blue-in-task-mode');
          if (hasRemy) hasRemyClass = true;
          if (hasKeepBlue) hasKeepBlueClass = true;
          if (hasRemy && hasKeepBlue) {
            hasBothPersistentTaskClasses = true;
            break;
          }
        }

        const eligible =
          !hasExplicitModeButton &&
          !isLoginOrAuth &&
          !hasErrorBanner &&
          hasInputArea &&
          hasModelTrigger &&
          hasBothPersistentTaskClasses;

        return {
          hasExplicitModeButton,
          hasInputArea,
          hasModelTrigger,
          isLoginOrAuth,
          hasErrorBanner,
          hasRemyClass,
          hasKeepBlueClass,
          hasBothPersistentTaskClasses,
          eligible,
        };
      })
      .catch(() => null);
  }

  async _readActiveMode(page, { allowPersistentRemyTask = true } = {}) {
    return page
      .evaluate((allowFallback) => {
        const SIDENAV_SELECTOR = 'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
        const activeSelectors = [
          'gem-segmented-button button[aria-pressed="true"]',
          'button.gem-segmented-button-action[aria-pressed="true"]',
          'button[aria-pressed="true"]',
          '[role="tab"][aria-selected="true"]',
          '[role="radio"][aria-checked="true"]',
          '[data-test-id*="mode"][aria-selected="true"]',
          '[data-test-id*="mode"][aria-pressed="true"]',
        ];
        for (const sel of activeSelectors) {
          const nodes = document.querySelectorAll(sel);
          for (const el of nodes) {
            if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
            const txt = (el.textContent || '').trim();
            if (txt && /^(对话|任务|chat|tasks?)$/i.test(txt)) {
              return txt;
            }
          }
        }

        if (allowFallback) {
          const BASE_EXCLUDE_SELECTOR =
            'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item, [role="alert"], [role="status"], [data-test-id*="promo" i], [data-test-id*="upsell" i], [data-test-id*="banner" i]';
          const isVis = (el) => {
            if (!el || el.nodeType !== 1) return false;
            let cur = el;
            while (cur && cur.nodeType === 1) {
              if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
              if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
                const st = window.getComputedStyle(cur);
                if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
              }
              cur = cur.parentElement;
            }
            if (typeof el.getBoundingClientRect === 'function') {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }
            return true;
          };
          const getClassTokens = (el) => {
            if (!el) return new Set();
            if (el.classList && typeof el.classList[Symbol.iterator] === 'function') {
              return new Set(Array.from(el.classList));
            }
            const raw = typeof el.className === 'string' ? el.className : '';
            return new Set(raw.split(/\s+/).filter(Boolean));
          };

          const modeBtnRe = /^(对话|任务|chat|tasks?)$/i;
          const modeBtnSelectors = [
            'gem-segmented-button button',
            'button.gem-segmented-button-action',
            'button[aria-pressed]',
            '[role="tab"]',
            '[role="radio"]',
            '[role="menuitem"]',
            '[role="option"]',
            '[data-test-id*="mode"]',
          ];
          for (const sel of modeBtnSelectors) {
            for (const el of document.querySelectorAll(sel)) {
              if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
              if (!isVis(el)) continue;
              const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
              if (txt && modeBtnRe.test(txt)) {
                return null;
              }
            }
          }

          const href = String((typeof location !== 'undefined' && location && location.href) || '');
          if (/accounts\.google\.com|\/servicelogin\b|\/v3\/signin\b/i.test(href)) {
            return null;
          }
          for (const el of document.querySelectorAll(
            'a[href*="accounts.google.com/ServiceLogin"], a[href*="/v3/signin"], button, a[role="button"]',
          )) {
            if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
            if (!isVis(el)) continue;
            if (
              el.tagName === 'A' &&
              /ServiceLogin|\/v3\/signin/i.test(String((el.getAttribute && el.getAttribute('href')) || ''))
            ) {
              return null;
            }
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (/^(登录|立即登录|sign in|sign in with google|sign in to gemini)$/i.test(txt)) {
              return null;
            }
          }

          const errRe =
            /(?:something went wrong|failed to send|message not sent|could(?:n't| not) send|conversation not found|chat not found|unable to load|unable to process|error sending|too many requests|rate limit|quota exceeded|network error|\b429\b|发送失败|消息未发送|无法加载对话|对话不存在|出了点问题|出错了|发生错误|请求过于频繁|达到.*上限|暂时无法处理|目前无法回答|请稍后重试|网络错误)/i;
          for (const el of document.querySelectorAll('[role="alert"], .error-banner, [data-test-id*="error"]')) {
            if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
            if (!isVis(el)) continue;
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt && errRe.test(txt)) {
              return null;
            }
          }

          let hasInputArea = false;
          for (const el of document.querySelectorAll('rich-textarea, [contenteditable="true"]')) {
            if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
            if (isVis(el)) {
              hasInputArea = true;
              break;
            }
          }
          const modelSelectors = [
            { sel: '[data-test-id="bard-mode-menu-button"]', excludeBannerRole: false },
            { sel: 'bard-mode-switcher button', excludeBannerRole: false },
            { sel: 'button[aria-label*="模式选择器"]', excludeBannerRole: false },
            { sel: 'button.input-area-switch', excludeBannerRole: false },
            { sel: 'button[aria-label*="mode picker" i]', excludeBannerRole: false },
            { sel: 'button[data-test-id*="model"]', excludeBannerRole: true },
            { sel: 'button[aria-label*="model" i]', excludeBannerRole: true },
            { sel: 'button[aria-label*="模型"]', excludeBannerRole: true },
          ];
          let hasModelTrigger = false;
          for (const item of modelSelectors) {
            for (const el of document.querySelectorAll(item.sel)) {
              if (el.closest && el.closest(BASE_EXCLUDE_SELECTOR)) continue;
              if (item.excludeBannerRole && el.closest && el.closest('[role="banner"]')) continue;
              if (isVis(el)) {
                hasModelTrigger = true;
                break;
              }
            }
            if (hasModelTrigger) break;
          }

          if (hasInputArea && hasModelTrigger) {
            for (const el of document.querySelectorAll('chat-window')) {
              if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
              if (!isVis(el)) continue;
              const tokens = getClassTokens(el);
              if (tokens.has('is-remy-mode') && tokens.has('keep-blue-in-task-mode')) {
                return 'task';
              }
            }
          }
        }

        for (const sel of activeSelectors) {
          const nodes = document.querySelectorAll(sel);
          for (const el of nodes) {
            if (el.closest && el.closest(SIDENAV_SELECTOR)) continue;
            if ((el.textContent || '').trim()) {
              return (el.textContent || '').trim();
            }
          }
        }
        return null;
      }, Boolean(allowPersistentRemyTask))
      .catch(() => null);
  }

  async _readActiveModel(page) {
    return page
      .evaluate(() => {
        const BASE_EXCLUDE_SELECTOR =
          'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item, [role="alert"], [role="status"], [data-test-id*="promo" i], [data-test-id*="upsell" i], [data-test-id*="banner" i]';
        const isVis = (el) => {
          if (!el || el.nodeType !== 1) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
            const st = window.getComputedStyle(cur);
            if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const selectors = [
          { sel: '[data-test-id="bard-mode-menu-button"]', excludeBannerRole: false },
          { sel: 'bard-mode-switcher button', excludeBannerRole: false },
          { sel: 'button[aria-label*="模式选择器"]', excludeBannerRole: false },
          { sel: 'button.input-area-switch', excludeBannerRole: false },
          { sel: 'button[aria-label*="mode picker" i]', excludeBannerRole: false },
          { sel: 'button[data-test-id*="model"]', excludeBannerRole: true },
          { sel: 'button[aria-label*="model" i]', excludeBannerRole: true },
          { sel: 'button[aria-label*="模型"]', excludeBannerRole: true },
        ];
        const ICON_SKIP_SELECTOR =
          'mat-icon, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, [aria-hidden="true"]';
        const extractLabelWithoutIcons = (el) => {
          const clone = el.cloneNode(true);
          for (const icon of clone.querySelectorAll(ICON_SKIP_SELECTOR)) {
            icon.remove();
          }
          const parts = [];
          const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
          let node = walker.nextNode();
          while (node) {
            const piece = String(node.nodeValue || '').trim();
            if (piece) parts.push(piece);
            node = walker.nextNode();
          }
          const cleanText = parts.join(' ').replace(/\s+/g, ' ').trim();
          if (cleanText) return cleanText;
          return (el.getAttribute('aria-label') || '').trim();
        };
        for (const item of selectors) {
          const nodes = document.querySelectorAll(item.sel);
          for (const el of nodes) {
            if (el.closest(BASE_EXCLUDE_SELECTOR)) continue;
            if (item.excludeBannerRole && el.closest('[role="banner"]')) continue;
            if (!isVis(el)) continue;
            const text = extractLabelWithoutIcons(el);
            if (text) return text;
          }
        }
        return null;
      })
      .catch(() => null);
  }

  async readActiveRuntime(page) {
    const [observedMode, observedModel] = await Promise.all([
      this._readActiveMode(page).catch(() => null),
      this._readActiveModel(page).catch(() => null),
    ]);
    return { observedMode, observedModel };
  }

  async _readFileInputDescriptors(page) {
    return page
      .evaluate(() =>
        Array.from(document.querySelectorAll('input[type="file"]')).map((el, idx) => ({
          idx,
          accept: el.getAttribute('accept') || '',
          multiple: Boolean(el.multiple),
          capture: el.hasAttribute('capture'),
          inUploader: Boolean(el.closest('images-files-uploader')),
        })),
      )
      .catch(() => []);
  }

  async _findUploadToolsMenuTrigger(page) {
    const NOT_SIDENAV =
      ':not(bard-sidenav *):not(side-navigation-content *):not([data-test-id*="sidenav"] *):not(nav *):not(aside *):not(.gem-nav-list-item *)';
    // 严格分档探测，优先精确匹配「上传和工具」，严禁把纯「Tools」按钮混入高优抢点
    const tieredSelectors = [
      `input-container button[aria-label*="上传和工具"]${NOT_SIDENAV}:visible`,
      `input-container button[aria-label*="Upload and tools" i]${NOT_SIDENAV}:visible`,
      `button[aria-label*="上传和工具"]${NOT_SIDENAV}:visible`,
      `button[aria-label*="Upload and tools" i]${NOT_SIDENAV}:visible`,
      `input-container button[aria-label*="输入菜单"]${NOT_SIDENAV}:visible`,
      `input-container button[aria-label*="input menu" i]${NOT_SIDENAV}:visible`,
      `input-container button[aria-label*="上传"][aria-haspopup="menu"]${NOT_SIDENAV}:visible`,
      `input-container button[aria-label*="Upload" i][aria-haspopup="menu"]${NOT_SIDENAV}:visible`,
      `button[aria-label*="输入菜单"]${NOT_SIDENAV}:visible`,
      `button[aria-label*="input menu" i]${NOT_SIDENAV}:visible`,
    ];
    for (const sel of tieredSelectors) {
      const loc = page.locator(sel).first();
      const vis = await loc.isVisible().catch(() => false);
      if (vis) return loc;
    }
    return null;
  }

  async _tryUploadViaDomFileInputs(
    page,
    filePaths,
    {
      waitMs = 0,
      pollIntervalMs = DEFAULTS.FILE_INPUT_MOUNT_POLL_INTERVAL_MS,
      allowEarlyMenuFallback = false,
    } = {},
  ) {
    const safeWaitMs = Math.max(0, Number(waitMs) || 0);
    const safePollMs = Math.max(20, Number(pollIntervalMs) || 250);
    const startedAt = Date.now();
    let descriptors = await this._readFileInputDescriptors(page);
    let plan = descriptors.length > 0 ? selectFileUploadPlan(descriptors, filePaths) : [];

    // 仅当页面瞬态尚未挂载 input[type="file"]（最多等 waitMs）或已有节点但全是 capture/不匹配（最多短等 500ms）时轮询；
    // 若已见到新版「上传和工具」触发按钮且持续 >= 1.5s 仍 descriptors===0，提前切入菜单回退避免白等满 5s。
    while (plan.length === 0 && safeWaitMs > 0) {
      const elapsed = Date.now() - startedAt;
      const capMs = descriptors.length === 0 ? safeWaitMs : Math.min(safeWaitMs, 500);
      if (elapsed >= capMs) break;
      if (allowEarlyMenuFallback && descriptors.length === 0 && elapsed >= 1500) {
        const menuTrigger = await this._findUploadToolsMenuTrigger(page).catch(() => null);
        if (menuTrigger) break;
      }
      const sleepMs = Math.min(safePollMs, capMs - elapsed);
      if (typeof page?.waitForTimeout === 'function') {
        await page.waitForTimeout(sleepMs).catch(() => {});
      } else {
        await new Promise((r) => setTimeout(r, sleepMs));
      }
      descriptors = await this._readFileInputDescriptors(page);
      plan = descriptors.length > 0 ? selectFileUploadPlan(descriptors, filePaths) : [];
    }

    if (descriptors.length === 0 || plan.length === 0) {
      return { uploaded: false, descriptorsCount: descriptors.length, planLength: plan.length };
    }

    const allInputs = page.locator('input[type="file"]');
    for (const step of plan) {
      const target = allInputs.nth(step.targetIdx);
      if (step.mode === 'sequential') {
        for (const singleFile of step.files) {
          await target.setInputFiles(singleFile);
          await page.waitForTimeout(450).catch(() => {});
        }
      } else {
        await target.setInputFiles(step.files);
        await page.waitForTimeout(700).catch(() => {});
      }
    }
    return { uploaded: true, descriptorsCount: descriptors.length, planLength: plan.length };
  }

  async _uploadViaDomFileInputs(page, filePaths, opts = {}) {
    const res = await this._tryUploadViaDomFileInputs(page, filePaths, opts);
    return res.uploaded;
  }

  async _applyFileChooserUpload(page, initialChooser, filePaths, reopenTriggerAndClick, onCleanup = null) {
    const supportsMultiple =
      typeof initialChooser.isMultiple === 'function' ? Boolean(initialChooser.isMultiple()) : true;
    if (supportsMultiple || filePaths.length <= 1) {
      await initialChooser.setFiles(filePaths);
      await page.waitForTimeout(500).catch(() => {});
      return;
    }
    await initialChooser.setFiles(filePaths[0]);
    await page.waitForTimeout(450).catch(() => {});
    for (let i = 1; i < filePaths.length; i += 1) {
      const nextChooserPromise = page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null);
      let reopenedOpened = false;
      try {
        const res = await reopenTriggerAndClick();
        if (typeof res === 'boolean') {
          reopenedOpened = res;
        } else {
          reopenedOpened = Boolean(res?.clicked);
        }
        const nextChooser = reopenedOpened ? await nextChooserPromise : null;
        if (nextChooser) {
          await nextChooser.setFiles(filePaths[i]);
          await page.waitForTimeout(450).catch(() => {});
        } else if (await this._uploadViaDomFileInputs(page, [filePaths[i]], { waitMs: 500 })) {
          // 动态挂载出 input[type="file"] 时安全兜底续传
        } else {
          if (typeof onCleanup === 'function') await onCleanup();
          throw new Error('单文件选择器逐张续传时未能再次打开文件选择器');
        }
      } catch (err) {
        if (typeof onCleanup === 'function') await onCleanup();
        throw err;
      }
    }
  }

  async _dismissUploadOverlayMenu(page) {
    await page?.keyboard?.press?.('Escape').catch(() => {});
    await page?.waitForTimeout?.(150).catch(() => {});
  }

  async _openUploadToolsMenuAndFindFileItem(page) {
    const menuTrigger = await this._findUploadToolsMenuTrigger(page);
    if (!menuTrigger) {
      return { opened: false, itemLocator: null };
    }

    await menuTrigger.click({ timeout: 5000 });
    await page.waitForTimeout(450).catch(() => {});

    const FILE_ITEM_EXCLUDE_RE =
      /云端硬盘|雲端硬碟|Google\s*Drive|\bDrive\b|相册|相簿|照片|Photos|更多上传选项|更多上傳選項|More\s+upload|GitHub|导入代码|匯入程式碼|Import\s+code|NotebookLM|Deep\s*Research|Canvas|工具|Tools|拍照|相机|相機|Camera/i;
    const FILE_ITEM_MATCH_RE =
      /^(?:文件|檔案|上传文件|上傳檔案|从本地上传|從本地上傳|从计算机上传|從電腦上傳|从设备上传|從裝置上傳|Upload\s+files?|Add\s+files?|Files?)(?:\s|[.。·:：]|$)/i;
    const overlayItems = page.locator(
      '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane button, mat-menu-panel button, [role="menu"] [role="menuitem"]',
    );
    const count = await overlayItems.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const candidate = overlayItems.nth(i);
      const vis = await candidate.isVisible().catch(() => false);
      if (!vis) continue;
      const info = await candidate
        .evaluate((el) => {
          const skipSel =
            'mat-icon, gem-icon, svg, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, .material-symbols-rounded, [aria-hidden="true"]';
          let text = '';
          if (el && typeof el.cloneNode === 'function' && typeof document !== 'undefined' && typeof document.createTreeWalker === 'function') {
            const clone = el.cloneNode(true);
            for (const icon of clone.querySelectorAll?.(skipSel) || []) {
              icon.remove?.();
            }
            const parts = [];
            const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode();
            while (node) {
              const piece = String(node.nodeValue || '').trim();
              if (piece) parts.push(piece);
              node = walker.nextNode();
            }
            text = parts.join(' ').replace(/\s+/g, ' ').trim();
          }
          if (!text) {
            text = String(el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
          }
          return {
            text,
            aria: String(el?.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim(),
            hasPopupMenu: el?.getAttribute?.('aria-haspopup') === 'menu',
          };
        })
        .catch(() => ({ text: '', aria: '', hasPopupMenu: false }));
      if (info.hasPopupMenu) continue;
      const combined = `${info.text} ${info.aria}`.trim();
      if (!combined || FILE_ITEM_EXCLUDE_RE.test(combined)) continue;
      if (FILE_ITEM_MATCH_RE.test(info.text) || FILE_ITEM_MATCH_RE.test(info.aria)) {
        return { opened: true, itemLocator: candidate };
      }
    }
    return { opened: true, itemLocator: null };
  }

  async uploadFiles(
    page,
    filePaths,
    {
      mountWaitMs = DEFAULTS.FILE_INPUT_MOUNT_WAIT_MS,
      pollIntervalMs = DEFAULTS.FILE_INPUT_MOUNT_POLL_INTERVAL_MS,
    } = {},
  ) {
    if (!Array.isArray(filePaths) || filePaths.length === 0) return;
    for (const fp of filePaths) {
      if (!fs.existsSync(fp)) {
        throw new Error(`待上传本地附件不存在：${path.basename(fp)}`);
      }
    }

    const domAttempt = await this._tryUploadViaDomFileInputs(page, filePaths, {
      waitMs: mountWaitMs,
      pollIntervalMs,
      allowEarlyMenuFallback: true,
    });
    if (domAttempt.uploaded) {
      return;
    }
    let lastDescriptorsCount = domAttempt.descriptorsCount;

    const NOT_SIDENAV_OR_MENU =
      ':not([aria-haspopup="menu"]):not([aria-expanded]):not([aria-label*="上传和工具"]):not([aria-label*="Upload and tools" i]):not(.mat-mdc-menu-trigger):not(bard-sidenav *):not(side-navigation-content *):not([data-test-id*="sidenav"] *):not(nav *):not(aside *):not(.gem-nav-list-item *)';
    const uploadTrigger = page
      .locator(
        [
          `input-container button[aria-label*="Upload" i]${NOT_SIDENAV_OR_MENU}:visible`,
          `input-container button[aria-label*="Add file" i]${NOT_SIDENAV_OR_MENU}:visible`,
          `input-container button[aria-label*="上传"]${NOT_SIDENAV_OR_MENU}:visible`,
          `input-container button[aria-label*="添加文件"]${NOT_SIDENAV_OR_MENU}:visible`,
          `button[aria-label*="Upload" i]${NOT_SIDENAV_OR_MENU}:visible`,
          `button[aria-label*="Add file" i]${NOT_SIDENAV_OR_MENU}:visible`,
          `button[aria-label*="上传"]${NOT_SIDENAV_OR_MENU}:visible`,
          `button[aria-label*="添加文件"]${NOT_SIDENAV_OR_MENU}:visible`,
        ].join(', '),
      )
      .first();
    const triggerVisible = await uploadTrigger.isVisible().catch(() => false);
    if (triggerVisible) {
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null);
      await uploadTrigger.click({ timeout: 5000 });
      const chooser = await chooserPromise;
      if (chooser) {
        await this._applyFileChooserUpload(page, chooser, filePaths, async () => {
          await uploadTrigger.click({ timeout: 5000 });
          return true;
        });
        return;
      }
      const postClickDom = await this._tryUploadViaDomFileInputs(page, filePaths, {
        waitMs: Math.min(mountWaitMs, 1000),
        pollIntervalMs,
      });
      if (postClickDom.uploaded) {
        return;
      }
      lastDescriptorsCount = postClickDom.descriptorsCount;
      throw new Error(`触发上传按钮后仍未检测到文件选择器或文件输入框（descriptors=${lastDescriptorsCount}）`);
    }

    // 回退链二：适配新版 Gemini 输入区「上传和工具」（aria-haspopup="menu"）→「文件」菜单项；
    // 任意未完成路径（抛错、无选择器、未命中文件项或续传失败）一律在 finally 中按 Escape 收起浮层。
    const menuRes = await this._openUploadToolsMenuAndFindFileItem(page).catch(() => ({
      opened: false,
      itemLocator: null,
    }));
    let uploadSucceeded = false;
    let menuDismissed = false;
    try {
      if (menuRes.opened && menuRes.itemLocator) {
        const chooserPromise = page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null);
        await menuRes.itemLocator.click({ timeout: 5000 });
        const chooser = await chooserPromise;
        if (chooser) {
          await this._applyFileChooserUpload(
            page,
            chooser,
            filePaths,
            async () => {
              const nextMenu = await this._openUploadToolsMenuAndFindFileItem(page).catch(() => ({
                opened: false,
                itemLocator: null,
              }));
              if (!nextMenu.opened || !nextMenu.itemLocator) {
                if (nextMenu.opened) await this._dismissUploadOverlayMenu(page);
                return false;
              }
              await nextMenu.itemLocator.click({ timeout: 5000 });
              return true;
            },
            () => this._dismissUploadOverlayMenu(page),
          );
          uploadSucceeded = true;
          return;
        }
        const postMenuDom = await this._tryUploadViaDomFileInputs(page, filePaths, {
          waitMs: Math.min(mountWaitMs, 1200),
          pollIntervalMs: Math.min(pollIntervalMs, 200),
        });
        if (postMenuDom.uploaded) {
          uploadSucceeded = true;
          return;
        }
        lastDescriptorsCount = postMenuDom.descriptorsCount;
        throw new Error(`展开「上传和工具」并点击「文件」后仍未检测到文件选择器或文件输入框（descriptors=${lastDescriptorsCount}）`);
      }

      if (menuRes.opened) {
        await this._dismissUploadOverlayMenu(page);
        menuDismissed = true;
        const postOpenDom = await this._tryUploadViaDomFileInputs(page, filePaths, {
          waitMs: Math.min(mountWaitMs, 800),
          pollIntervalMs: Math.min(pollIntervalMs, 200),
        });
        if (postOpenDom.uploaded) {
          uploadSucceeded = true;
          return;
        }
        lastDescriptorsCount = postOpenDom.descriptorsCount;
      }

      throw new Error(`页面未找到可用的附件上传控件（descriptors=${lastDescriptorsCount}）`);
    } finally {
      if (menuRes.opened && !uploadSucceeded && !menuDismissed) {
        await this._dismissUploadOverlayMenu(page);
      }
    }
  }

  async _clearContentEditableEditor(page, editor) {
    try {
      await editor.focus({ timeout: 2500 }).catch(() => {});
      const initial = await editor.evaluate((el) => (el.innerText || el.textContent || '')).catch(() => '');
      if (initial.length > 0 && initial.length <= 8) {
        for (let i = 0; i < initial.length; i += 1) {
          await page.keyboard.press('Backspace').catch(() => {});
        }
      }
      const afterBs = await editor.evaluate((el) => (el.innerText || el.textContent || '').trim()).catch(() => '');
      if (afterBs.length > 0) {
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
      }
      const afterSelectClear = await editor.evaluate((el) => (el.innerText || el.textContent || '').trim()).catch(() => '');
      if (afterSelectClear.length > 0) {
        await editor.evaluate((el) => {
          el.textContent = '';
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        }).catch(() => {});
      }
    } catch {
      // 忽略清理异常，由外层纯文本写入继续兜底
    }
  }

  async _ensureCaretAfterMentionEntity(editor) {
    await editor.evaluate((el) => {
      const sel = window.getSelection();
      const activeInside = el === document.activeElement || el.contains(document.activeElement);
      const anchorNode = sel && sel.rangeCount > 0 ? sel.anchorNode : null;
      const anchorEl = anchorNode
        ? (anchorNode.nodeType === Node.ELEMENT_NODE ? anchorNode : anchorNode.parentElement)
        : null;
      const insideEntity = Boolean(
        anchorEl && anchorEl.closest('strong, [data-lexical-mention], [data-mention], [data-at-mention-chip="true"], [data-chip-raw-text], .inline-chip, [contenteditable="false"]'),
      );
      if (activeInside && anchorNode && el.contains(anchorNode) && !insideEntity) {
        return;
      }
      el.focus();
      if (!sel) return;
      const range = document.createRange();
      const lastP = el.lastElementChild && el.lastElementChild.tagName.toLowerCase() === 'p'
        ? el.lastElementChild
        : el;
      range.selectNodeContents(lastP);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }).catch(() => {});
  }

  async _readMentionEntitySnapshot(editor) {
    return editor.evaluate((el) => {
      const nodes = Array.from(
        el.querySelectorAll(
          'strong, [data-lexical-mention], [data-mention], [data-at-mention-chip="true"], [data-chip-raw-text], [contenteditable="false"]',
        ),
      );
      const entities = nodes.map((n) => ({
        tag: n.tagName.toLowerCase(),
        text: (n.innerText || n.textContent || '').trim(),
        isLexicalText: n.getAttribute('data-lexical-text') === 'true',
        isMentionAttr: n.hasAttribute('data-lexical-mention') || n.hasAttribute('data-mention'),
        isAtMentionChip: n.getAttribute('data-at-mention-chip') === 'true',
        chipRawText: n.getAttribute('data-chip-raw-text') || null,
        docChipTitle: n.getAttribute('data-doc-chip-title') || null,
        contentEditable: n.getAttribute('contenteditable'),
      }));
      return {
        editorText: el.innerText || el.textContent || '',
        entities,
      };
    }).catch(() => ({ editorText: '', entities: [] }));
  }

  /**
   * follow_up 填入正文前尝试经 `@` 关联应用菜单严格精确点选 `Superswarm Mcp`，
   * 同时兼容 Gemini 2026 Island Lexical `<strong>` 与老 Angular Quill `inline-chip`（裸 `@` 截断前 5 项时自动追打 `Super` 过滤）。
   * 任何环节未命中或老 DOM 无菜单时安全关闭菜单、彻底清理残留 `@` / `@Super` 并返回降级原因，绝不阻断续聊。
   */
  async _tryReattachSuperswarmMcpMention(
    page,
    editor,
    {
      mentionMenuWaitMs = DEFAULTS.FOLLOW_UP_MCP_REATTACH_MENU_WAIT_MS,
      targetAppName = DEFAULTS.FOLLOW_UP_MCP_REATTACH_APP_NAME,
    } = {},
  ) {
    const startedAt = Date.now();
    const waitMs = Math.max(300, Number(mentionMenuWaitMs) || DEFAULTS.FOLLOW_UP_MCP_REATTACH_MENU_WAIT_MS);
    let sawMenu = false;
    let lastMenuItemCount = 0;
    let filterApplied = false;

    const scanVisibleMentionMenus = () => page.evaluate(() => {
      const isInSidenav = (el) => Boolean(
        el.closest('bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item'),
      );
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const st = window.getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
      };
      const menus = Array.from(document.querySelectorAll('[role="menu"], [role="listbox"]'))
        .filter((m) => !isInSidenav(m) && isVisible(m));
      const items = [];
      let domIndex = 0;
      for (const m of menus) {
        const els = Array.from(m.querySelectorAll('button[role="menuitem"], [role="menuitem"], [role="option"]'));
        for (const el of els) {
          const idx = domIndex;
          domIndex += 1;
          if (!isVisible(el)) continue;
          const rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          const titleEl = el.querySelector('.at-mentions-v2-item-title');
          const titleText = titleEl ? (titleEl.innerText || titleEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
          const ariaLabel = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          const clone = el.cloneNode(true);
          if (clone && typeof clone.querySelectorAll === 'function') {
            clone.querySelectorAll('[aria-hidden="true"], mat-icon, svg').forEach((n) => n.remove());
          }
          const cleanText = (clone.textContent || '').replace(/\s+/g, ' ').trim();
          items.push({
            domIndex: idx,
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute('role') || '',
            disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
            visible: true,
            rawText,
            cleanText,
            titleText,
            ariaLabel,
          });
        }
      }
      return {
        menuCount: menus.length,
        items,
      };
    }).catch(() => ({ menuCount: 0, items: [] }));

    try {
      await this._clearContentEditableEditor(page, editor);
      await editor.focus({ timeout: 2500 }).catch(() => {});
      await page.keyboard.type('@', { delay: 30 });
      await page.waitForTimeout(120);

      const textAfterAt = await editor.evaluate((el) => (el.innerText || el.textContent || '')).catch(() => '');
      if (!textAfterAt.includes('@')) {
        return {
          attempted: true,
          reattached: false,
          reason: 'at_trigger_not_inserted',
          matchedItemText: null,
          menuItemCount: 0,
          entityTag: null,
          filterApplied: false,
          elapsedMs: Date.now() - startedAt,
        };
      }

      const deadline = Date.now() + waitMs;
      let menuFirstSeenAt = null;
      let chosen = null;

      while (true) {
        const menuScan = await scanVisibleMentionMenus();
        if (menuScan.menuCount > 0) {
          sawMenu = true;
          lastMenuItemCount = menuScan.items.length;
          if (menuFirstSeenAt === null && menuScan.items.length > 0) {
            menuFirstSeenAt = Date.now();
          }
          const candidate = findSuperswarmMcpMentionCandidate(menuScan.items, targetAppName);
          if (candidate) {
            chosen = candidate;
            break;
          }
          // 裸 `@` 已弹出菜单但未直接见到 Superswarm Mcp（如老 Angular 默认截断只显示前 5 个关联应用）：
          // 稳定 250ms 后补键入 `Super` 触发过滤再扫，仍无精确匹配则安全降级，绝不误点其他扩展。
          if (!filterApplied && menuFirstSeenAt !== null && Date.now() - menuFirstSeenAt >= 250) {
            filterApplied = true;
            await editor.focus({ timeout: 2000 }).catch(() => {});
            await page.keyboard.type('Super', { delay: 25 });
            const filterDeadline = Math.min(Date.now() + Math.min(1000, waitMs), startedAt + waitMs + 900);
            while (true) {
              await page.waitForTimeout(100);
              const filteredScan = await scanVisibleMentionMenus();
              if (filteredScan.menuCount > 0) {
                lastMenuItemCount = filteredScan.items.length;
                const filteredCand = findSuperswarmMcpMentionCandidate(filteredScan.items, targetAppName);
                if (filteredCand) {
                  chosen = filteredCand;
                  break;
                }
              }
              if (Date.now() >= filterDeadline) {
                break;
              }
            }
            break;
          }
        }

        if (Date.now() >= deadline) {
          break;
        }
        await page.waitForTimeout(100);
      }

      if (!chosen) {
        return {
          attempted: true,
          reattached: false,
          reason: sawMenu ? 'menu_item_not_found' : 'menu_not_opened',
          matchedItemText: null,
          menuItemCount: lastMenuItemCount,
          entityTag: null,
          filterApplied,
          elapsedMs: Date.now() - startedAt,
        };
      }

      // 标记唯一精确匹配节点并用 Playwright 发起真实点击，finally 中必移除临时标记属性
      const marked = await page.evaluate((targetIdx) => {
        const isInSidenav = (el) => Boolean(
          el.closest('bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item'),
        );
        const isVisible = (el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
        };
        document.querySelectorAll('[data-superswarm-reattach-target]').forEach((n) => {
          n.removeAttribute('data-superswarm-reattach-target');
        });
        const menus = Array.from(document.querySelectorAll('[role="menu"], [role="listbox"]'))
          .filter((m) => !isInSidenav(m) && isVisible(m));
        let idx = 0;
        for (const m of menus) {
          const els = Array.from(m.querySelectorAll('button[role="menuitem"], [role="menuitem"], [role="option"]'));
          for (const el of els) {
            if (idx === targetIdx) {
              if (!isVisible(el)) return false;
              el.setAttribute('data-superswarm-reattach-target', '1');
              return true;
            }
            idx += 1;
          }
        }
        return false;
      }, chosen.domIndex).catch(() => false);

      if (!marked) {
        return {
          attempted: true,
          reattached: false,
          reason: 'menu_item_detached',
          matchedItemText: chosen.matchedLabel,
          menuItemCount: lastMenuItemCount,
          entityTag: null,
          filterApplied,
          elapsedMs: Date.now() - startedAt,
        };
      }

      let clickedOk = false;
      try {
        const targetLoc = page.locator('[data-superswarm-reattach-target="1"]').first();
        try {
          await targetLoc.click({ timeout: 2500 });
          clickedOk = true;
        } catch {
          clickedOk = await page.evaluate(() => {
            const el = document.querySelector('[data-superswarm-reattach-target="1"]');
            if (!el) return false;
            el.click();
            return true;
          }).catch(() => false);
        }
      } finally {
        await page.evaluate(() => {
          document.querySelectorAll('[data-superswarm-reattach-target]').forEach((n) => {
            n.removeAttribute('data-superswarm-reattach-target');
          });
        }).catch(() => {});
      }

      if (!clickedOk) {
        return {
          attempted: true,
          reattached: false,
          reason: 'click_failed',
          matchedItemText: chosen.matchedLabel,
          menuItemCount: lastMenuItemCount,
          entityTag: null,
          filterApplied,
          elapsedMs: Date.now() - startedAt,
        };
      }

      // 短轮询核实编辑器已真实注入结构化实体（Island Lexical <strong> 或老 Angular Quill inline-chip）
      const verifyDeadline = Date.now() + 1000;
      let verified = { verified: false, entityTag: null, entityText: null };
      while (true) {
        const snap = await this._readMentionEntitySnapshot(editor);
        verified = verifyLexicalMcpMentionEntity(snap, targetAppName);
        if (verified.verified) break;
        if (Date.now() >= verifyDeadline) break;
        await page.waitForTimeout(100);
      }

      if (!verified.verified) {
        return {
          attempted: true,
          reattached: false,
          reason: 'entity_not_verified',
          matchedItemText: chosen.matchedLabel,
          menuItemCount: lastMenuItemCount,
          entityTag: null,
          filterApplied,
          elapsedMs: Date.now() - startedAt,
        };
      }

      return {
        attempted: true,
        reattached: true,
        reason: 'ok',
        matchedItemText: chosen.matchedLabel,
        menuItemCount: lastMenuItemCount,
        entityTag: verified.entityTag,
        filterApplied,
        elapsedMs: Date.now() - startedAt,
      };
    } catch {
      return {
        attempted: true,
        reattached: false,
        reason: 'reattach_exception',
        matchedItemText: null,
        menuItemCount: lastMenuItemCount,
        entityTag: null,
        filterApplied,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  async _fillPlainPromptToEditor(page, editor, tagName, text) {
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
  }

  /**
   * 聚焦输入区编辑器：若带附件上传后鼠标悬停触发了 Angular Material 文件名 tooltip（.mat-mdc-tooltip-surface）
   * 或其它透明遮罩挡住点击中心，先将指针移至中性空白区消隐 tooltip，仍被纯提示层遮挡时自动降级 focus()/force 点击，
   * 避免 editor.click() 卡满 5000ms 超时引发无谓 DISPATCH_ERROR。
   */
  async _focusPromptEditorSafely(page, editor) {
    const checkBlockingTooltip = () => page.evaluate(() => {
      const tips = Array.from(document.querySelectorAll('.mat-mdc-tooltip-surface, .mdc-tooltip__surface, [role="tooltip"]'));
      return tips.some((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const st = window.getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
      });
    }).catch(() => false);

    let hasBlockingTooltip = await checkBlockingTooltip();
    if (hasBlockingTooltip && page.mouse && typeof page.mouse.move === 'function') {
      await page.mouse.move(1, 1).catch(() => {});
      await page.waitForTimeout(150).catch(() => {});
      hasBlockingTooltip = await checkBlockingTooltip();
    }

    // 若移开指针后纯文件名 tooltip 仍顽固盖住输入区，先直接 focus()，失败再回退常规 click
    if (hasBlockingTooltip) {
      const focusedFast = await editor.evaluate((el) => {
        el.focus();
        return el === document.activeElement || el.contains(document.activeElement);
      }).catch(() => false);
      if (focusedFast) {
        return;
      }
    }

    try {
      await editor.click({ timeout: 2500 });
      return;
    } catch {
      await this._dismissBlockingOverlayBackdrop(page);
      if (page.mouse && typeof page.mouse.move === 'function') {
        await page.mouse.move(1, 1).catch(() => {});
      }
      await page.waitForTimeout(150).catch(() => {});
    }

    try {
      await editor.click({ timeout: 2000 });
      return;
    } catch {
      const focused = await editor.evaluate((el) => {
        el.focus();
        return el === document.activeElement || el.contains(document.activeElement);
      }).catch(() => false);
      if (focused) {
        return;
      }
      await editor.click({ timeout: 2500, force: true });
    }
  }

  /**
   * 在已注入结构化 `@Superswarm Mcp` 实体后写入正文：
   * - 单行文本直接沿用 page.keyboard.insertText（零额外开销）；
   * - 多行文本（含 \r/\n）：Gemini 2026 Island Lexical 对 CDP insertText 含换行会在首个 \n 处截断后段，
   *   因此优先派发原生合成 ClipboardEvent('paste') 原子粘贴（双槽实测 ~20ms 完整保实体保换行），
   *   若编辑器未消费合成粘贴事件（如裸 contenteditable 测试页），自动回退逐行 insertText + Shift+Enter（绝不按裸 Enter）。
   */
  async _insertTextAfterMentionEntity(page, editor, textToInsert) {
    const raw = String(textToInsert ?? '');
    if (!raw) return { method: 'empty' };
    if (!/[\r\n]/.test(raw)) {
      await page.keyboard.insertText(raw);
      return { method: 'insert_text' };
    }

    const normalized = raw.replace(/\r\n?/g, '\n');
    const normExpected = normalized.replace(/\s+/g, ' ').trim();
    const isPayloadPresent = (editorText) => {
      const normEditor = String(editorText || '').replace(/\s+/g, ' ').trim();
      if (!normExpected) return true;
      if (normEditor.includes(normExpected)) return true;
      return (
        normExpected.length > 160
        && normEditor.includes(normExpected.slice(0, 80))
        && normEditor.includes(normExpected.slice(-80))
        && normEditor.length >= normExpected.length
      );
    };

    const beforePasteText = await editor.evaluate((el) => (el.innerText || el.textContent || '')).catch(() => '');
    const pastedDispatched = await editor
      .evaluate((el, txt) => {
        try {
          if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
            const dt = new DataTransfer();
            dt.setData('text/plain', txt);
            el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
            return true;
          }
        } catch {
          // 降级逐行输入
        }
        return false;
      }, normalized)
      .catch(() => false);

    if (pastedDispatched) {
      await page.waitForTimeout(120);
      const afterPasteText = await editor.evaluate((el) => (el.innerText || el.textContent || '')).catch(() => '');
      if (isPayloadPresent(afterPasteText)) {
        return { method: 'clipboard_paste' };
      }
      // 若已写入部分内容（而非完全未消费），严禁叠加逐行双写，交由后续完整性校验安全兜底
      if (afterPasteText.trim().length > beforePasteText.trim().length) {
        return { method: 'clipboard_paste_partial' };
      }
    }

    // 回退逐行输入（Shift+Enter 换行，绝不误按裸 Enter 触发提前发送）
    await this._ensureCaretAfterMentionEntity(editor);
    const lines = normalized.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (i > 0) {
        await page.keyboard.press('Shift+Enter');
      }
      if (lines[i].length > 0) {
        await page.keyboard.insertText(lines[i]);
      }
    }
    return { method: 'line_by_line_shift_enter' };
  }

  /**
   * 按严格分档优先级定位真实 Gemini 主对话输入框，绝不使用宽泛逗号选择器 .first()，
   * 彻底杜绝 Canvas 代码编辑器（textarea[aria-label="代码编辑器"]）或 Canvas 正文编辑器
   * （div[contenteditable="true"][role="textbox"][aria-label="Canvas 编辑器"]）因 DOM 顺序靠前抢占焦点。
   */
  async _locatePromptEditor(page, { timeoutMs = 10000 } = {}) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (true) {
      for (const selector of PROMPT_EDITOR_TIER_SELECTORS) {
        const candidate = page.locator(`${selector}:visible`).first();
        if (await candidate.isVisible().catch(() => false)) {
          return candidate;
        }
      }
      if (Date.now() >= deadline) {
        break;
      }
      await page.waitForTimeout(150).catch(() => {});
    }
    return null;
  }

  async fillPrompt(page, prompt, options = {}) {
    const text = String(prompt ?? '');
    const reattachSuperswarmMcp = Boolean(options?.reattachSuperswarmMcp);

    await this._dismissBlockingOverlayBackdrop(page);
    const editor = await this._locatePromptEditor(page, { timeoutMs: 10000 });
    if (!editor) {
      throw new Error('未在输入区找到可见的主对话输入框（已排除侧边栏、Canvas 及代码编辑器）');
    }
    await this._focusPromptEditorSafely(page, editor);
    const tagName = await editor.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'div');

    if (reattachSuperswarmMcp) {
      const targetAppName = options?.targetAppName || DEFAULTS.FOLLOW_UP_MCP_REATTACH_APP_NAME;
      if (tagName === 'textarea' || tagName === 'input') {
        await this._fillPlainPromptToEditor(page, editor, tagName, text);
        await page.waitForTimeout(200);
        return {
          attempted: true,
          reattached: false,
          reason: 'plain_textarea_unsupported',
          matchedItemText: null,
          menuItemCount: 0,
          entityTag: null,
          elapsedMs: 0,
        };
      }

      const reattachResult = await this._tryReattachSuperswarmMcpMention(page, editor, {
        mentionMenuWaitMs: options?.mentionMenuWaitMs,
        targetAppName,
      });

      if (reattachResult.reattached) {
        // 严禁对已注入结构化实体的 Lexical 编辑器调 editor.fill()（会清空实体）：
        // 优先保活 Lexical 点选后的原生末尾光标（异常时精准折到 <p> 末且实体外），以 textContent 精确核对尾随空格后写入原正文（多行优先原子粘贴防 Island Lexical 首换行截断）。
        await this._ensureCaretAfterMentionEntity(editor);
        const beforeInsertText = await editor.evaluate((el) => (el.textContent || el.innerText || '')).catch(() => '');
        const needsSpace = beforeInsertText.length > 0 && !/[\s\u00a0]$/.test(beforeInsertText);
        await this._insertTextAfterMentionEntity(page, editor, needsSpace ? ` ${text}` : text);
        await page.waitForTimeout(200);

        // 写后完整性复核：确认实体仍在且原正文已完整落盘，否则安全清理并降级纯文本写入
        const afterSnap = await this._readMentionEntitySnapshot(editor);
        const entityStillPresent = verifyLexicalMcpMentionEntity(afterSnap, targetAppName).verified;
        const normPrompt = text.replace(/\s+/g, ' ').trim();
        const normEditor = String(afterSnap.editorText || '').replace(/\s+/g, ' ').trim();
        const promptPresent = !normPrompt
          || normEditor.includes(normPrompt)
          || (
            normPrompt.length > 160
            && normEditor.includes(normPrompt.slice(0, 80))
            && normEditor.includes(normPrompt.slice(-80))
            && normEditor.length >= normPrompt.length
          );

        if (entityStillPresent && promptPresent) {
          return reattachResult;
        }

        // 极罕见异常兜底：实体丢失或正文未完整写入，清理后无损降级纯文本发送
        await page.keyboard.press('Escape').catch(() => {});
        await this._clearContentEditableEditor(page, editor);
        await this._fillPlainPromptToEditor(page, editor, tagName, text);
        await page.waitForTimeout(200);
        return {
          ...reattachResult,
          reattached: false,
          reason: 'post_insert_verify_failed',
        };
      }

      // 安全降级：关掉可能残留的菜单、彻底清除残留 `@` 后无损写入原纯文本正文
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(100);
      await this._clearContentEditableEditor(page, editor);
      await this._fillPlainPromptToEditor(page, editor, tagName, text);
      await page.waitForTimeout(200);
      return reattachResult;
    }

    await this._fillPlainPromptToEditor(page, editor, tagName, text);
    await page.waitForTimeout(200);
    return null;
  }

  /**
   * 按严格优先级定位真实输入区发送按钮，绝不使用全局宽泛逗号选择器 .first()，
   * 彻底杜绝侧边栏历史对话标题含「发送/Send」的三点菜单触发器（aria-haspopup="menu" / .mat-mdc-menu-trigger）
   * 或「发送反馈 / Send feedback」/ 停止生成按钮抢占发送点击。
   */
  async _locateSendButton(page, { timeoutMs = 10000 } = {}) {
    const EXCLUDE =
      ':not(.stop):not([aria-haspopup="menu"]):not(.mat-mdc-menu-trigger)' +
      ':not([aria-label*="停止"]):not([aria-label*="Stop" i])' +
      ':not([aria-label*="反馈"]):not([aria-label*="feedback" i])' +
      ':not(bard-sidenav *):not(side-navigation-content *):not([data-test-id*="sidenav"] *):not(nav *):not(aside *):not(.gem-nav-list-item *)';

    const inputScope = page.locator(
      'input-container, .input-area-container, .input-buttons-wrapper-bottom, .send-button-container, .bottom-container',
    );
    const tierLocators = [
      // 第 1 优先级：输入区容器内的专用发送按钮（button.send-button / data-test-id*="send"）
      inputScope.locator(`button.send-button${EXCLUDE}:visible`),
      inputScope.locator(`button[data-test-id*="send"]${EXCLUDE}:visible`),
      // 第 2 优先级：输入区容器内带发送/Send 标签的按钮
      inputScope.locator(`button[aria-label*="发送"]${EXCLUDE}:visible, button[aria-label*="Send" i]${EXCLUDE}:visible`),
      // 第 3 优先级：页面级非侧边栏专用发送按钮（兼容无 input-container 封装的页面）
      page.locator(`button.send-button${EXCLUDE}:visible`),
      page.locator(`button[data-test-id*="send"]${EXCLUDE}:visible`),
      // 第 4 优先级：页面级非侧边栏、非菜单触发器的发送/Send 按钮
      page.locator(`button[aria-label*="发送"]${EXCLUDE}:visible, button[aria-label*="Send" i]${EXCLUDE}:visible`),
    ];

    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (true) {
      for (const tier of tierLocators) {
        const candidate = tier.first();
        if (await candidate.isVisible().catch(() => false)) {
          return candidate;
        }
      }
      if (Date.now() >= deadline) {
        break;
      }
      await page.waitForTimeout(150).catch(() => {});
    }
    return null;
  }

  /**
   * 在不可逆 beforeClickSend() 门控之前预检真实输入区发送按钮是否可见：
   * - 先清理可能异步浮出的遮罩/推广弹窗；
   * - 仅核按钮可见（不强求 enabled，大附件上传解锁仍由 clickSend 内 5s 轮询负责）；
   * - 超时未见发送按钮时在 begin_send 之前直接抛预发送错干净退回 not_sent，避免触发 POST_PERMIT_ERROR 冻锁整槽。
   */
  async ensureSendButtonReady(page, { timeoutMs = 3500 } = {}) {
    await this._dismissBlockingOverlayBackdrop(page).catch(() => {});
    const sendBtn = await this._locateSendButton(page, { timeoutMs });
    if (!sendBtn) {
      throw new Error('发送前预检失败：未在输入区找到可见的发送按钮（已排除侧边栏、菜单触发器及停止按钮）');
    }
    return true;
  }

  async clickSend(page, { waitForUrlChange = true, skipOnboardingWait = false } = {}) {
    const previousUrl = page.url();
    // 点发送前主动清理可能异步浮出的推广广告弹窗或透明遮罩，防止刚过 begin_send 即被拦截
    await this._dismissBlockingOverlayBackdrop(page).catch(() => {});
    const sendBtn = await this._locateSendButton(page, { timeoutMs: 10000 });
    if (!sendBtn) {
      throw new Error('未在输入区找到可见的发送按钮（已排除侧边栏、菜单触发器及停止按钮）');
    }
    // 等待发送按钮进入可点击态（如附件上传完成后自动解除 disabled）
    const enableDeadline = Date.now() + 5000;
    while (Date.now() < enableDeadline) {
      const enabled = await sendBtn.isEnabled().catch(() => false);
      if (enabled) break;
      await page.waitForTimeout(150);
    }

    const beforeUserQueryCount = await page
      .evaluate(() => document.querySelectorAll('user-query, [data-test-id="user-query"]').length)
      .catch(() => 0);

    let sendClicked = false;
    let clickedAtNodeMs = globalThis.performance.now();
    let lastClickErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        clickedAtNodeMs = globalThis.performance.now();
        await sendBtn.click({ timeout: 5000 });
        sendClicked = true;
        break;
      } catch (err) {
        lastClickErr = err;
        if (attempt >= 2) break;
        const errMsg = String(err?.message || '');
        const isOverlayBlocked = /intercepts pointer events|cdk-overlay-backdrop|element is not clickable|timeout/i.test(errMsg);
        if (!isOverlayBlocked) break;

        // 严守零双投红线：仅实核尚未发出（user-query 未增、真实主输入框仍非空且页面未跳转）才清遮罩重试；
        // 按严格分档定位可见主输入框，绝不误读 Canvas 编辑器正文导致把已发消息错判为未发而双投！
        const probe = await page
          .evaluate((composerSelectors) => {
            const isVis = (el) => {
              if (!el || el.nodeType !== 1) return false;
              let cur = el;
              while (cur && cur.nodeType === 1) {
                if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
                const st = window.getComputedStyle(cur);
                if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                cur = cur.parentElement;
              }
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            };
            const userQueries = document.querySelectorAll('user-query, [data-test-id="user-query"]').length;
            let editor = null;
            for (const sel of composerSelectors) {
              for (const cand of document.querySelectorAll(sel)) {
                if (isVis(cand)) {
                  editor = cand;
                  break;
                }
              }
              if (editor) break;
            }
            const raw = editor
              ? ('value' in editor && typeof editor.value === 'string' ? editor.value : (editor.innerText || editor.textContent || ''))
              : '';
            return {
              userQueries,
              composerLen: String(raw).trim().length,
            };
          }, PROMPT_EDITOR_TIER_SELECTORS)
          .catch(() => ({ userQueries: -1, composerLen: 0 }));

        const urlChanged = Boolean(page.url() && page.url() !== previousUrl);
        if (
          !canSafelyRetryBlockedSend({
            beforeUserQueryCount,
            currentUserQueryCount: probe.userQueries,
            composerTextLength: probe.composerLen,
            urlChanged,
          })
        ) {
          break;
        }
        await this._dismissBlockingOverlayBackdrop(page).catch(() => {});
        await page.waitForTimeout(200).catch(() => {});
      }
    }
    if (!sendClicked) {
      throw lastClickErr || new Error('点击发送按钮失败');
    }

    if (!waitForUrlChange && skipOnboardingWait) {
      return { chatUrl: page.url(), clickedAtNodeMs };
    }

    // 兼容新号首次使用「任务」模式弹出的一次性条款引导卡「将任务交给 Gemini -> 继续」
    await page.waitForTimeout(600);
    if (!skipOnboardingWait && page.url() === previousUrl) {
      await this.dismissTaskOnboardingAndApproveTools(page, {
        clickedKeys: new Set(),
        allowOnboarding: true,
        allowToolCards: false,
      }).catch(() => {});
    }

    // 若发送前已是具体会话 URL（follow_up / steer 续聊）或调用方无需等待 URL 切换，直接返回
    if (!waitForUrlChange || isSpecificChatUrl(previousUrl)) {
      return { chatUrl: page.url(), clickedAtNodeMs };
    }

    // 等待新对话 URL 落地或短暂稳定期（Gemini 服务端建线程有时需 5～8s，未变化时后续由观察器异步回写）
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const currentUrl = page.url();
      if (currentUrl && currentUrl !== previousUrl) {
        return { chatUrl: currentUrl, clickedAtNodeMs };
      }
      await page.waitForTimeout(200);
    }
    return { chatUrl: page.url(), clickedAtNodeMs };
  }

  /**
   * 严格白名单单拍巡检：
   * 0) 先自动清理可能拦路的 Google 推广广告弹窗（如 gem-discovery-card-dialog-panel ->「以后再说」）；
   * 1) 若弹出新号首次「将任务交给 Gemini」一次性条款引导卡，自动点「继续」（必要时在零已发消息时补发）；
   * 2) 按传入显式开关执行白名单/黑名单硬护栏审批，仅点一次性「允许/允许一次/Allow/Allow once」（严禁点「始终允许」）；
   * 3) 支持点击失败重试与冷却重试（仅在 click() 真正成功后记账，若冷却期后同按钮仍挂屏允许最多重试 3 次，防动画吞点）。
   */
  async dismissTaskOnboardingAndApproveTools(
    page,
    {
      clickedKeys = new Map(),
      allowOnboarding = true,
      allowToolCards = false,
      allowSandboxCards = false,
      allowBlacklistCards = false,
      retryCooldownMs = 8000,
      maxAttemptsPerCard = 3,
    } = {},
  ) {
    const actions = [];
    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
      return actions;
    }

    // 兼容旧调用传入 Set 与新版 Map<key, { succeeded, attempts, failedAttempts, lastAttemptAt }>
    const isMapTracker = clickedKeys instanceof Map;
    const canAttemptKey = (key, nowMs) => {
      if (!isMapTracker) {
        return !clickedKeys.has(key);
      }
      const rec = clickedKeys.get(key);
      if (!rec) return true;
      if (rec.failedAttempts >= 5) return false;
      if (rec.attempts >= maxAttemptsPerCard) return false;
      // 若上次点击抛错失败，允许下一拍立即重试；若上次成功但按钮仍未消失，等冷却期后重试
      if (rec.lastSucceeded && nowMs - rec.lastAttemptAt < retryCooldownMs) {
        return false;
      }
      return true;
    };
    const recordAttemptResult = (key, succeeded, nowMs) => {
      if (!isMapTracker) {
        if (succeeded) clickedKeys.add(key);
        return;
      }
      const prev = clickedKeys.get(key) || { attempts: 0, failedAttempts: 0, lastSucceeded: false, lastAttemptAt: 0 };
      clickedKeys.set(key, {
        attempts: prev.attempts + (succeeded ? 1 : 0),
        failedAttempts: prev.failedAttempts + (succeeded ? 0 : 1),
        lastSucceeded: Boolean(succeeded),
        lastAttemptAt: nowMs,
      });
    };

    // 先清掉 Google 推广广告弹窗或遮罩，防止挡住后续点击
    await this._dismissBlockingOverlayBackdrop(page).catch(() => {});

    if (allowOnboarding) {
      const dialogs = await page
        .evaluate(() => {
          const overlays = Array.from(document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane'));
          return overlays.map((el, idx) => ({
            idx,
            dialogText: (el.innerText || '').trim().slice(0, 600),
            buttonTexts: Array.from(el.querySelectorAll('button'))
              .filter((b) => b.offsetParent !== null && !b.disabled && b.getAttribute('aria-disabled') !== 'true')
              .map((b) => (b.innerText || '').trim())
              .filter(Boolean),
          }));
        })
        .catch(() => []);

      for (const dlg of dialogs) {
        const check = isTaskOnboardingDialog(dlg);
        if (!check.shouldClick) continue;
        const key = `onboarding:${check.buttonText}`;
        const nowMs = Date.now();
        if (!canAttemptKey(key, nowMs)) continue;
        const btn = page
          .locator('[role="dialog"] button, mat-dialog-container button, .cdk-overlay-pane button')
          .filter({ hasText: new RegExp(`^\\s*${escapeRegExp(check.buttonText)}\\s*$`, 'i') })
          .first();
        if (await btn.isVisible().catch(() => false)) {
          const clickOk = await btn.click({ timeout: 3000 }).then(() => true).catch(() => false);
          recordAttemptResult(key, clickOk, nowMs);
          if (!clickOk) continue;
          await page.waitForTimeout(1500).catch(() => {});
          // 若点击「继续」后消息未自动发出且页面确认尚无已发 user-query，补点一次发送按钮（绝不制造双投）
          const needsResend = await page
            .evaluate((composerSelectors) => {
              const isVis = (el) => {
                if (!el || el.nodeType !== 1) return false;
                let cur = el;
                while (cur && cur.nodeType === 1) {
                  if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
                  const st = window.getComputedStyle(cur);
                  if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                  cur = cur.parentElement;
                }
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              };
              const userQueries = document.querySelectorAll('user-query, [data-test-id="user-query"]').length;
              let composer = null;
              for (const sel of composerSelectors) {
                for (const cand of document.querySelectorAll(sel)) {
                  if (isVis(cand)) {
                    composer = cand;
                    break;
                  }
                }
                if (composer) break;
              }
              const raw = composer
                ? ('value' in composer && typeof composer.value === 'string' ? composer.value : (composer.innerText || composer.textContent || ''))
                : '';
              const compLen = String(raw).trim().length;
              return userQueries === 0 && compLen > 0;
            }, PROMPT_EDITOR_TIER_SELECTORS)
            .catch(() => false);
          if (needsResend) {
            const retrySend = await this._locateSendButton(page, { timeoutMs: 1500 });
            if (retrySend && (await retrySend.isVisible().catch(() => false))) {
              await retrySend.click({ timeout: 3000 }).catch(() => {});
            }
          }
          actions.push({ kind: 'task_onboarding', buttonText: check.buttonText, resent: needsResend });
          break;
        }
      }
    }

    if (allowToolCards || allowSandboxCards || allowBlacklistCards) {
      // 统一走原沙箱/官方 MCP 白名单 + 可选黑名单硬护栏 + 全局 TOCTOU 复核 + 仅一次性放行按钮（严禁点「始终允许」或绕过黑名单）
      const cards = await this.inspectApprovalCards(page, { settleWaitMs: 0 });
      const evaluation = evaluateApprovalCards(cards, { blacklistMode: Boolean(allowBlacklistCards) });
      const kindAllowed =
        evaluation.hasActiveApproval &&
        evaluation.canAutoApprove &&
        (
          (evaluation.approvalKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL &&
            (allowToolCards || allowBlacklistCards) &&
            Boolean(evaluation.toolName)) ||
          (evaluation.approvalKind === APPROVAL_KINDS.SANDBOX_RUN_COMMAND &&
            (allowSandboxCards || allowBlacklistCards)) ||
          (evaluation.approvalKind === APPROVAL_KINDS.CLOUD_TOOL_ACTION &&
            Boolean(allowBlacklistCards))
        );
      if (kindAllowed) {
        const key = `card:${evaluation.targetCardIndex}:${evaluation.approvalKind}:${evaluation.toolName || 'none'}:${evaluation.approveButtonText}`;
        const nowMs = Date.now();
        if (canAttemptKey(key, nowMs)) {
          const clickRes = await this.clickSandboxApprovalButton(page, {
            cardIndex: evaluation.targetCardIndex,
            buttonText: evaluation.approveButtonText,
            expectedKind: evaluation.approvalKind,
            expectedToolName: evaluation.toolName || null,
            blacklistMode: Boolean(allowBlacklistCards),
            verifyWaitMs: DEFAULTS.APPROVAL_CLICK_VERIFY_WAIT_MS,
          });
          const clickOk = Boolean(clickRes?.approved);
          recordAttemptResult(key, clickOk, nowMs);
          if (clickOk) {
            if (evaluation.approvalKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL) {
              actions.push({
                kind: 'mcp_tool_permission',
                approvalKind: APPROVAL_KINDS.SUPERSWARM_MCP_TOOL,
                toolName: evaluation.toolName,
                buttonText: evaluation.approveButtonText,
                reason: 'allow_once',
              });
            } else {
              actions.push({
                kind: 'approval_card',
                approvalKind: evaluation.approvalKind,
                toolName: null,
                buttonText: evaluation.approveButtonText,
                reason: evaluation.approvalKind === APPROVAL_KINDS.CLOUD_TOOL_ACTION ? 'blacklist_allow_once' : 'sandbox_allow_once',
              });
            }
          }
        }
      }
    }

    return actions;
  }

  /**
   * 只读采集 Gemini 官方用量页（https://gemini.google.com/usage?hl=zh），
   * 优先仅从独立隔离容器 [data-usage-island-root] 提取文本与计划徽章，天然隔绝侧边栏昵称与邮箱。
   */
  async readUsagePage(page, { timeoutMs = 12000 } = {}) {
    await page
      .waitForFunction(
        () => {
          const root = document.querySelector('[data-usage-island-root]') || document.querySelector('main') || document.body;
          const txt = (root?.innerText || '').trim();
          return /\d+\s*%/.test(txt) && /(当前用量|每周限额|Current\s+usage|Weekly\s+limit)/i.test(txt);
        },
        { timeout: timeoutMs },
      )
      .catch(() => {});
    await page.waitForTimeout(400).catch(() => {});

    const url = page.url();
    const title = await page.title().catch(() => '');
    const extracted = await page
      .evaluate(() => {
        const island = document.querySelector('[data-usage-island-root]');
        const root = island || document.querySelector('main') || document.body;
        const usageText = (root?.innerText || '').trim().slice(0, 4000);
        const tierScope = island || root;
        const tierHints = Array.from(tierScope.querySelectorAll('span, div, p'))
          .map((el) => {
            const direct = Array.from(el.childNodes)
              .filter((n) => n.nodeType === 3)
              .map((n) => n.textContent)
              .join('')
              .trim();
            return direct;
          })
          .filter((txt) => /^(?:Google\s+AI\s+|AI\s+)?(Ultra|Pro|Advanced|Free|免费)$/i.test(txt))
          .slice(0, 6);
        return {
          usageText,
          tierHints,
          hasIslandRoot: Boolean(island),
        };
      })
      .catch(() => ({ usageText: '', tierHints: [], hasIslandRoot: false }));

    return {
      url,
      title,
      bodyText: extracted.usageText,
      usageText: extracted.usageText,
      tierHints: extracted.tierHints,
      hasIslandRoot: extracted.hasIslandRoot,
    };
  }

  /**
   * 采集页面上所有可见、非侧边栏的确认卡片结构（双兼容旧版 remy-confirmation-card-v2 与
   * Gemini 2026 StyleX Island section[data-test-id="confirmation-action-card"]，
   * 同时兜底扫描其它可见确认弹窗以识别非沙箱审批报 waiting_approval）。
   * 仅作纯只读 DOM 提取，绝不点击任何按钮。
   */
  async inspectApprovalCards(page, { settleWaitMs = DEFAULTS.APPROVAL_PROBE_SETTLE_WAIT_MS } = {}) {
    const waitMs = Math.max(0, Number(settleWaitMs) || 0);
    if (waitMs > 0) {
      await page
        .waitForFunction(
          (cardSel) => {
            const hasCard = Boolean(document.querySelector(cardSel));
            const hasTurn = Boolean(
              document.querySelector(
                'user-query, [data-test-id="user-query"], model-response, section[data-test-id="model-response"], [data-test-id="model-response"], message-content',
              ),
            );
            return hasCard || hasTurn;
          },
          CONFIRMATION_CARD_SELECTOR,
          { timeout: waitMs },
        )
        .catch(() => {});
      await page.waitForTimeout(350).catch(() => {});
    }

    return page
      .evaluate(async ({ cardSel, scrollSettleMs, invisiblePatternSource, alwaysAllowSource }) => {
        const invisibleRe = new RegExp(invisiblePatternSource, 'gu');
        const alwaysAllowRe = new RegExp(alwaysAllowSource, 'i');
        const substantiveRe = /[\p{L}\p{N}]/u;
        const stripInvisible = (s) => String(s || '').replace(invisibleRe, '');
        const normalizeSingle = (s) => stripInvisible(s).replace(/\s+/g, ' ').trim();
        const isCssHidden = (el) => {
          if (!el) return true;
          const st = window.getComputedStyle(el);
          return !st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0;
        };
        const isVis = (el) => {
          if (isCssHidden(el)) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const isBtnDisabled = (btn) => {
          if (!btn) return true;
          if (btn.disabled || btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') return true;
          if (btn.classList?.contains('mat-mdc-button-disabled')) return true;
          const gemBtn = btn.closest('gem-button');
          if (gemBtn && (gemBtn.classList?.contains('gem-button-disabled') || gemBtn.hasAttribute('disabled'))) return true;
          return false;
        };
        const inSidenavEl = (el) => Boolean(el?.closest?.('bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside'));
        const nonActionTestIdRe = /(?:expand|collapse|toggle|detail|copy)/i;
        const nonActionIconTextRe =
          /^(?:keyboard_arrow_(?:down|up|left|right)|expand_(?:more|less)|chevron_(?:left|right)|content_copy|more_(?:vert|horiz))$/i;
        const noiseRemoveSel =
          '[data-test-id="confirmation-buttons-row"], .button-row, .button-group, button, mat-icon, gem-icon, svg, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, .material-symbols-rounded, style, script, noscript, template, [hidden], [aria-hidden="true"]';

        const readCardContentText = (card) => {
          // 摒弃 detached clone.innerText（按规范会退化为 textContent 并泄漏 <style>/<script>/CSS 隐藏占位文），
          // 直接在活 DOM 上以 TreeWalker 仅采集真实可见、非噪声子树内的文本节点。
          if (!card || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') {
            return '';
          }
          const showTextFlag = typeof NodeFilter !== 'undefined' && NodeFilter.SHOW_TEXT ? NodeFilter.SHOW_TEXT : 4;
          try {
            const parts = [];
            const walker = document.createTreeWalker(card, showTextFlag);
            let node = walker.nextNode();
            while (node) {
              const rawVal = stripInvisible(node.nodeValue || '').trim();
              if (rawVal) {
                const parentEl = node.parentElement;
                let skip = !parentEl;
                if (!skip && !isVis(parentEl)) {
                  skip = true;
                }
                let cur = parentEl;
                while (!skip && cur && cur !== card) {
                  if (typeof cur.matches === 'function' && cur.matches(noiseRemoveSel)) {
                    skip = true;
                    break;
                  }
                  if (isCssHidden(cur)) {
                    skip = true;
                    break;
                  }
                  cur = cur.parentElement;
                }
                if (!skip) {
                  parts.push(rawVal);
                }
              }
              node = walker.nextNode();
            }
            return parts.join(' ').replace(/\s+/g, ' ').trim();
          } catch {
            return '';
          }
        };

        const readCardFields = (card, isIslandCard) => {
          const titleEl = isIslandCard
            ? card.querySelector('h3, h2, [role="heading"], [data-test-id="gem-banner-title-slot"] h3, [data-test-id="gem-banner-title-slot"]')
            : card.querySelector('[data-test-id="gem-banner-title-slot"] h3, [data-test-id="gem-banner-title-slot"], h3, h2');
          const bodyRowEl = isIslandCard
            ? card.querySelector('[data-test-id="confirmation-body"], .v2-body-content .body-row, .body-row')
            : card.querySelector('.v2-body-content .body-row, .body-row, [data-test-id="confirmation-body"]');
          const collapsedDetailsEl = isIslandCard
            ? card.querySelector('[data-test-id="confirmation-collapsed-details"], .collapsed-details')
            : card.querySelector('.collapsed-details, [data-test-id="confirmation-collapsed-details"]');
          const detailItems = Array.from(card.querySelectorAll('[data-test-id="confirmation-detail-item"]'))
            .map((el) => stripInvisible(el.innerText || '').trim())
            .filter(Boolean);
          let detailsRaw = stripInvisible(collapsedDetailsEl?.innerText || '').trim();
          if (!detailsRaw && detailItems.length > 0) {
            detailsRaw = detailItems.join('\n');
          }
          const cardFullRaw = stripInvisible(card.innerText || '').trim();
          const contentRaw = readCardContentText(card);
          const extractCwdLines = (...sources) => {
            const found = [];
            const seen = new Set();
            for (const src of sources) {
              const str = String(src || '');
              const matches = str.match(/\bCwd\s*:[^\r\n]{0,200}/gi) || [];
              for (const rawLine of matches) {
                const line = rawLine.trim();
                if (line && !seen.has(line)) {
                  seen.add(line);
                  found.push(line);
                }
              }
            }
            return found.slice(-4);
          };
          const cwdDetailLines = extractCwdLines(...detailItems, detailsRaw, contentRaw, cardFullRaw);
          let hasTruncatedText = false;
          const preserveHeadTailAndCwd = (rawText, headLen, tailLen) => {
            const str = String(rawText || '');
            let base;
            if (str.length <= headLen + tailLen) {
              base = str;
            } else {
              hasTruncatedText = true;
              base = `${str.slice(0, headLen)}\n...\n${str.slice(-tailLen)}`;
            }
            const missingCwd = cwdDetailLines.filter((line) => !base.includes(line));
            if (missingCwd.length > 0) {
              base = base ? `${base}\n${missingCwd.join('\n')}` : missingCwd.join('\n');
            }
            return base;
          };
          return {
            titleText: normalizeSingle(titleEl?.innerText || ''),
            bodyRowText: normalizeSingle(bodyRowEl?.innerText || ''),
            detailsText: preserveHeadTailAndCwd(detailsRaw, 1000, 600),
            contentText: preserveHeadTailAndCwd(contentRaw, 1600, 800),
            fullText: preserveHeadTailAndCwd(cardFullRaw, 1600, 800),
            hasTruncatedText,
          };
        };

        const readCardButtons = (card) => {
          const actionRowContainer = card.querySelector(
            '[data-test-id="confirmation-buttons-row"], .button-row, .button-group',
          );
          const btnNodes = Array.from(
            actionRowContainer
              ? card.querySelectorAll(
                  '[data-test-id="confirmation-buttons-row"] button, .button-row button, .button-group button',
                )
              : card.querySelectorAll('button'),
          );
          const seenBtns = new Set();
          const buttons = [];
          for (const b of btnNodes) {
            if (seenBtns.has(b)) continue;
            seenBtns.add(b);
            const innerNorm = normalizeSingle(b.innerText || '');
            const tcNorm = normalizeSingle(b.textContent || '');
            const ariaNorm = normalizeSingle(b.getAttribute?.('aria-label') || '');
            const titleNorm = normalizeSingle(b.getAttribute?.('title') || '');
            const text = innerNorm || tcNorm;
            if (!text) continue;
            const dtid = String(b.getAttribute?.('data-test-id') || '');
            if (
              b.hasAttribute?.('aria-expanded') ||
              (dtid && nonActionTestIdRe.test(dtid)) ||
              nonActionIconTextRe.test(text)
            ) {
              continue;
            }
            const isAlwaysAllowForbidden = [innerNorm, tcNorm, ariaNorm, titleNorm].some(
              (v) => v && alwaysAllowRe.test(v),
            );
            buttons.push({
              text,
              textContent: tcNorm,
              ariaLabel: ariaNorm,
              title: titleNorm,
              isAlwaysAllowForbidden,
              visible: isVis(b),
              cssHidden: isCssHidden(b),
              disabled: isBtnDisabled(b),
              isPrimary: Boolean(dtid.startsWith('confirmation-primary-button') || b.closest?.('gem-button.primary-button')),
              isSecondary: Boolean(dtid.startsWith('confirmation-secondary-button') || b.closest?.('gem-button.secondary-button')),
            });
          }
          return buttons;
        };

        const snapshotCard = (card, idx) => {
          const isLegacyRemy = card.tagName.toLowerCase() === 'remy-confirmation-card-v2';
          const isIslandCard = !isLegacyRemy && card.getAttribute('data-test-id') === 'confirmation-action-card';
          const fields = readCardFields(card, isIslandCard);
          const buttons = readCardButtons(card);
          return {
            cardIndex: idx,
            cardVariant: isLegacyRemy ? 'remy_v2' : 'island_action_card',
            isRemyConfirmationCard: isLegacyRemy,
            isIslandConfirmationCard: isIslandCard,
            visible: isVis(card),
            inSidenav: inSidenavEl(card),
            titleText: fields.titleText,
            bodyRowText: fields.bodyRowText,
            detailsText: fields.detailsText,
            contentText: fields.contentText,
            fullText: fields.fullText,
            hasTruncatedText: Boolean(fields.hasTruncatedText),
            buttons: buttons.map(({ cssHidden: _drop, ...rest }) => rest),
            _hasCandidateActionBtn: buttons.some((b) => !b.cssHidden && !b.disabled),
          };
        };

        let cardNodes = Array.from(document.querySelectorAll(cardSel));
        let scrolledCount = 0;
        const MAX_OFFSCREEN_SCROLLS = 3;

        // 优先从末尾最新确认卡向前检查：仅对可见、非侧边栏、含非禁用且非显式 CSS 隐藏动作按钮
        // （兼容 content-visibility: auto 下离屏子按钮 rect=0x0），且实质净正文为空的卡片执行滚入重绘。
        for (let idx = cardNodes.length - 1; idx >= 0 && scrolledCount < MAX_OFFSCREEN_SCROLLS; idx -= 1) {
          const card = cardNodes[idx];
          if (!card || card.isConnected === false) continue;
          const snap = snapshotCard(card, idx);
          const substantive = `${snap.titleText} ${snap.bodyRowText} ${snap.detailsText} ${snap.contentText}`;
          if (snap.visible && !snap.inSidenav && snap._hasCandidateActionBtn && !substantiveRe.test(substantive)) {
            if (typeof card.scrollIntoView === 'function') {
              try {
                card.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
              } catch {
                try {
                  card.scrollIntoView();
                } catch {
                  // 忽略个别宿主不支持 scrollIntoView 的异常
                }
              }
            }
            void card.offsetHeight;
            scrolledCount += 1;
            if (scrollSettleMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, scrollSettleMs));
            }
          }
        }

        // 若发生过任意滚动等待，重新全量采集 DOM 节点以彻底消除异步增删/分离引起的 cardIndex 漂移
        if (scrolledCount > 0) {
          cardNodes = Array.from(document.querySelectorAll(cardSel)).filter((el) => el && el.isConnected !== false);
        }

        const results = cardNodes.map((card, idx) => {
          const { _hasCandidateActionBtn: _drop, ...clean } = snapshotCard(card, idx);
          return clean;
        });

        // 兜底检查非正规确认卡容器的可见确认弹窗（如账号/OAuth/MCP 弹窗），
        // 仅在同时含未禁用「允许/始终允许」与「不允许/拒绝/取消」双按钮时记为 other_confirmation，严禁误报常规页面按钮。
        const otherContainers = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, action-card'));
        const allowRe = /^(允许|始终允许|Allow|Always allow)$/i;
        const denyRe = /^(不允许|拒绝|取消|Deny|Don't allow|Decline|Cancel)$/i;
        for (const box of otherContainers) {
          if (box.closest(cardSel) || box.querySelector(cardSel)) continue;
          if (!isVis(box) || inSidenavEl(box)) continue;
          const btns = Array.from(box.querySelectorAll('button'))
            .filter((b) => isVis(b) && !isBtnDisabled(b))
            .map((b) => ({
              text: normalizeSingle(b.innerText || b.textContent || ''),
              visible: true,
              disabled: false,
              isPrimary: false,
              isSecondary: false,
            }))
            .filter((b) => b.text.length > 0);
          if (btns.some((b) => allowRe.test(b.text)) && btns.some((b) => denyRe.test(b.text))) {
            results.push({
              cardIndex: -1,
              cardVariant: 'generic_dialog',
              isRemyConfirmationCard: false,
              isIslandConfirmationCard: false,
              visible: true,
              inSidenav: false,
              titleText: normalizeSingle(box.querySelector('h1, h2, h3, [role="heading"]')?.innerText || ''),
              bodyRowText: '',
              detailsText: '',
              contentText: '',
              fullText: stripInvisible(box.innerText || '').slice(0, 1200),
              buttons: btns,
            });
          }
        }
        return results;
      }, {
        cardSel: CONFIRMATION_CARD_SELECTOR,
        scrollSettleMs: DEFAULTS.APPROVAL_OFFSCREEN_SCROLL_SETTLE_MS,
        invisiblePatternSource: INVISIBLE_FORMAT_RE.source,
        alwaysAllowSource: ALWAYS_ALLOW_FORBIDDEN_BTN_PATTERN.source,
      })
      .catch(() => []);
  }

  /**
   * 仅针对通过四重正向白名单的活跃沙箱「运行命令」卡或自家 Superswarm Mcp 官方 12 工具偶发一次性确认卡
   * （双兼容旧版 remy-confirmation-card-v2 与新版 StyleX Island confirmation-action-card），
   * 点击同一卡片按钮行内的未禁用一次性「允许/Allow」按钮（绝不点「始终允许」），
   * 并在 verifyWaitMs（默认 1.8s）内轮询复核按钮变为 disabled 或卡片消失后才返回 approved=true。
   */
  async clickSandboxApprovalButton(page, {
    cardIndex,
    buttonText,
    expectedKind = APPROVAL_KINDS.SANDBOX_RUN_COMMAND,
    expectedToolName = null,
    blacklistMode = false,
    verifyWaitMs = DEFAULTS.APPROVAL_CLICK_VERIFY_WAIT_MS,
    postClickMinDwellMs = DEFAULTS.APPROVAL_POST_CLICK_MIN_DWELL_MS,
    postClickMaxWaitMs = DEFAULTS.APPROVAL_POST_CLICK_MAX_WAIT_MS,
    postClickGraceMs = DEFAULTS.APPROVAL_POST_SETTLE_GRACE_MS,
  } = {}) {
    if (!Number.isInteger(cardIndex) || cardIndex < 0) {
      return { approved: false, reason: 'invalid_card_index' };
    }
    const expectedBtnText = String(buttonText || '').trim();
    if (ALWAYS_ALLOW_FORBIDDEN_BTN_PATTERN.test(expectedBtnText)) {
      return { approved: false, reason: 'always_allow_forbidden' };
    }
    const isMcpKind = expectedKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL;
    const isCloudToolKind = expectedKind === APPROVAL_KINDS.CLOUD_TOOL_ACTION;
    const validBtnPattern = (isMcpKind || isCloudToolKind)
      ? MCP_APPROVE_ONCE_BTN_PATTERN
      : SANDBOX_APPROVE_BTN_PATTERN;
    if (!validBtnPattern.test(expectedBtnText)) {
      return { approved: false, reason: 'invalid_approve_button_text' };
    }
    if (isMcpKind && (!expectedToolName || !SUPERSWARM_ALLOWED_TOOL_NAMES.has(expectedToolName))) {
      return { approved: false, reason: 'invalid_expected_mcp_tool' };
    }

    // 先清理可能遮挡按钮的推广/模态遮罩，再做全局 TOCTOU 复核，严防遮罩清理期间 DOM 位移或新弹非法卡
    await this._dismissBlockingOverlayBackdrop(page).catch(() => {});

    // 点击前全局 TOCTOU 二次核对：确保整页无新出现的 other_confirmation，且目标 cardIndex、种类与工具名均完全一致
    const preCards = await this.inspectApprovalCards(page, { settleWaitMs: 0 });
    const preEval = evaluateApprovalCards(preCards, {
      blacklistMode: Boolean(blacklistMode || isCloudToolKind),
    });
    if (
      !preEval.hasActiveApproval ||
      !preEval.canAutoApprove ||
      preEval.approvalKind !== expectedKind ||
      preEval.targetCardIndex !== cardIndex ||
      (isMcpKind && preEval.toolName !== expectedToolName)
    ) {
      return { approved: false, reason: 'card_changed_before_click' };
    }

    const cardLocator = page.locator(CONFIRMATION_CARD_SELECTOR).nth(cardIndex);
    const exactBtnRe = new RegExp(`^\\s*${escapeRegExp(expectedBtnText)}\\s*$`, 'i');
    const primaryBtn = cardLocator
      .locator(
        [
          '[data-test-id="confirmation-buttons-row"] button[data-test-id^="confirmation-primary-button"]',
          'button[data-test-id^="confirmation-primary-button"]',
          '.button-row gem-button.primary-button button',
          '.button-group gem-button.primary-button button',
          'gem-button.primary-button button',
        ].join(', '),
      )
      .filter({ hasText: exactBtnRe })
      .first();
    const fallbackBtn = cardLocator
      .locator('[data-test-id="confirmation-buttons-row"] button, .button-row button, .button-group button')
      .filter({ hasText: exactBtnRe })
      .first();

    let btnLocator = primaryBtn;
    if (!(await btnLocator.isVisible().catch(() => false))) {
      btnLocator = fallbackBtn;
    }
    if (!(await btnLocator.isVisible().catch(() => false))) {
      return { approved: false, reason: 'approve_button_not_visible' };
    }

    // 硬要求物理锁死同一具体 DOM 元素实例（ElementHandle），彻底禁止惰性 nth() Locator 兜底重绑
    const supportsElementHandle =
      typeof cardLocator?.elementHandle === 'function' &&
      typeof btnLocator?.elementHandle === 'function' &&
      typeof page?.evaluate === 'function';
    if (!supportsElementHandle) {
      return { approved: false, reason: 'card_handle_unavailable' };
    }

    let cardHandle = null;
    let btnHandle = null;
    const disposeHandles = async () => {
      if (btnHandle && typeof btnHandle.dispose === 'function') {
        await btnHandle.dispose().catch(() => {});
      }
      if (cardHandle && typeof cardHandle.dispose === 'function') {
        await cardHandle.dispose().catch(() => {});
      }
      btnHandle = null;
      cardHandle = null;
    };

    // 提前解析 pageOrigin 并挂载轻量同源 POST 监听（finally 中统一解绑），
    // 确保 atomicCheck 通过后零多余操作立刻执行 btnHandle.click({ timeout: 1500 })。
    let pageOrigin = '';
    try {
      const curUrl = typeof page?.url === 'function' ? page.url() : '';
      if (curUrl) pageOrigin = new URL(curUrl).origin;
    } catch {
      pageOrigin = '';
    }
    const canTrackNetwork = typeof page?.on === 'function' && typeof page?.off === 'function';
    const trackedRequests = new Set();
    const inFlightPosts = new Set();
    let postSettledCount = 0;
    let postFailedCount = 0;
    let listenersAttached = false;

    const onRequest = (req) => {
      try {
        const relevant = isRelevantApprovalPostRequest({
          method: typeof req?.method === 'function' ? req.method() : '',
          url: typeof req?.url === 'function' ? req.url() : '',
          resourceType: typeof req?.resourceType === 'function' ? req.resourceType() : '',
          pageOrigin,
        });
        if (relevant) {
          trackedRequests.add(req);
          inFlightPosts.add(req);
        }
      } catch {
        // 忽略单条网络事件解析异常
      }
    };
    const onResponse = (res) => {
      try {
        const req = typeof res?.request === 'function' ? res.request() : null;
        if (!req || !trackedRequests.has(req)) return;
        inFlightPosts.delete(req);
        const status = typeof res?.status === 'function' ? Number(res.status()) : 0;
        if (status >= 200 && status < 300) {
          postSettledCount += 1;
        } else {
          postFailedCount += 1;
        }
      } catch {
        // 忽略响应解析异常
      }
    };
    const onRequestFailed = (req) => {
      try {
        if (!req || !trackedRequests.has(req)) return;
        inFlightPosts.delete(req);
        postFailedCount += 1;
      } catch {
        // 忽略失败事件异常
      }
    };

    try {
      cardHandle = await cardLocator.elementHandle({ timeout: 1000 }).catch(() => null);
      btnHandle = await btnLocator.elementHandle({ timeout: 1000 }).catch(() => null);
      if (!cardHandle || !btnHandle) {
        return { approved: false, reason: 'card_handle_unavailable' };
      }

      await btnHandle
        .evaluate((el) => {
          if (typeof el.scrollIntoView === 'function') {
            try {
              el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            } catch {
              el.scrollIntoView();
            }
          }
        })
        .catch(() => {});
      if (typeof btnHandle.scrollIntoViewIfNeeded === 'function') {
        await btnHandle.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      }
      await page.waitForTimeout(DEFAULTS.APPROVAL_OFFSCREEN_SCROLL_SETTLE_MS).catch(() => {});

      // 滚动与重绘等待期 TOCTOU 防护：零等待二次全页重审，严防换卡、重绘出黑名单正文或新弹不可放行确认卡
      const postCards = await this.inspectApprovalCards(page, { settleWaitMs: 0 });
      const postEval = evaluateApprovalCards(postCards, {
        blacklistMode: Boolean(blacklistMode || isCloudToolKind),
      });
      if (
        !postEval.hasActiveApproval ||
        !postEval.canAutoApprove ||
        postEval.approvalKind !== expectedKind ||
        postEval.targetCardIndex !== cardIndex ||
        (isMcpKind && postEval.toolName !== expectedToolName) ||
        normalizeSingleLineCardText(postEval.approveButtonText || '').toLowerCase() !==
          normalizeSingleLineCardText(expectedBtnText).toLowerCase()
      ) {
        return { approved: false, reason: 'card_changed_after_scroll' };
      }

      const expectedPostCard = postCards.find((c) => c.cardIndex === postEval.targetCardIndex) || postCards[postEval.targetCardIndex] || null;
      if (!expectedPostCard) {
        return { approved: false, reason: 'card_changed_after_scroll' };
      }
      const expectedCardCount = postCards.filter((c) => Number.isInteger(c?.cardIndex) && c.cardIndex >= 0).length;

      if (canTrackNetwork) {
        page.on('request', onRequest);
        page.on('response', onResponse);
        page.on('requestfailed', onRequestFailed);
        listenersAttached = true;
      }

      // 单次原子 evaluate 同时校验：同一 DOM 节点存活与包含关系、实时卡片总数与下标未变、
      // 完整可见内容（title/body/details/content/full）指纹未变、页面无新叠出双按钮确认弹窗、
      // 按钮可见未禁用及四通道文本安全；通过后零多余操作立刻点击已锁定 btnHandle。
      const atomicCheck = await page
        .evaluate(
          ({
            cardEl,
            btnEl,
            cardSel,
            expectedIdx,
            expectedCardCount: expCount,
            expectedBtn,
            expectedTitle,
            expectedBody,
            expectedDetails,
            expectedContent,
            expectedFull,
            validBtnSource,
            alwaysAllowSource,
            invisiblePatternSource,
          }) => {
            const invisibleRe = new RegExp(invisiblePatternSource, 'gu');
            const alwaysAllowRe = new RegExp(alwaysAllowSource, 'i');
            const validBtnRe = new RegExp(validBtnSource, 'i');
            const stripInv = (s) => String(s || '').replace(invisibleRe, '');
            const normSingle = (s) => stripInv(s).replace(/\s+/g, ' ').trim();
            const isCssHidden = (el) => {
              if (!el) return true;
              if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
              const st = window.getComputedStyle(el);
              return !st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0;
            };
            const isVis = (el) => {
              if (isCssHidden(el)) return false;
              const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
              return !r || (r.width > 0 && r.height > 0);
            };
            const isBtnDis = (btn) => {
              const gemBtn = btn?.closest?.('gem-button');
              return Boolean(
                btn?.disabled ||
                btn?.hasAttribute?.('disabled') ||
                btn?.getAttribute?.('aria-disabled') === 'true' ||
                btn?.classList?.contains('mat-mdc-button-disabled') ||
                gemBtn?.classList?.contains('gem-button-disabled') ||
                gemBtn?.hasAttribute?.('disabled'),
              );
            };

            if (!cardEl || !btnEl || !cardEl.isConnected || !btnEl.isConnected) {
              return { ok: false, reason: 'card_changed_after_scroll' };
            }
            if (typeof cardEl.contains === 'function' && !cardEl.contains(btnEl)) {
              return { ok: false, reason: 'card_changed_after_scroll' };
            }
            const liveCards = document.querySelectorAll(cardSel);
            if (liveCards.length !== expCount || liveCards[expectedIdx] !== cardEl) {
              return { ok: false, reason: 'card_changed_after_scroll' };
            }

            // 校验页面无新叠出的含允许/拒绝双按钮确认弹窗
            const otherContainers = Array.from(
              document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, action-card'),
            );
            const allowDlgRe = /^(允许|始终允许|Allow|Always allow)$/i;
            const denyDlgRe = /^(不允许|拒绝|取消|Deny|Don't allow|Decline|Cancel)$/i;
            for (const box of otherContainers) {
              if (box.closest?.(cardSel) || box.querySelector?.(cardSel)) continue;
              if (!isVis(box) || box.closest?.('bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside')) continue;
              const dlgBtns = Array.from(box.querySelectorAll?.('button') || [])
                .filter((b) => isVis(b) && !isBtnDis(b))
                .map((b) => normSingle(b.innerText || b.textContent || ''))
                .filter(Boolean);
              if (dlgBtns.some((t) => allowDlgRe.test(t)) && dlgBtns.some((t) => denyDlgRe.test(t))) {
                return { ok: false, reason: 'card_changed_after_scroll' };
              }
            }

            // 校验同一 cardEl 的完整可见内容（title / body / details / TreeWalker 净正文 content / full）未发生变化
            const isLegacyRemy = String(cardEl.tagName || '').toLowerCase() === 'remy-confirmation-card-v2';
            const isIslandCard = !isLegacyRemy && cardEl.getAttribute?.('data-test-id') === 'confirmation-action-card';
            const titleEl = isIslandCard
              ? cardEl.querySelector?.('h3, h2, [role="heading"], [data-test-id="gem-banner-title-slot"] h3, [data-test-id="gem-banner-title-slot"]')
              : cardEl.querySelector?.('[data-test-id="gem-banner-title-slot"] h3, [data-test-id="gem-banner-title-slot"], h3, h2');
            const bodyRowEl = isIslandCard
              ? cardEl.querySelector?.('[data-test-id="confirmation-body"], .v2-body-content .body-row, .body-row')
              : cardEl.querySelector?.('.v2-body-content .body-row, .body-row, [data-test-id="confirmation-body"]');
            const collapsedDetailsEl = isIslandCard
              ? cardEl.querySelector?.('[data-test-id="confirmation-collapsed-details"], .collapsed-details')
              : cardEl.querySelector?.('.collapsed-details, [data-test-id="confirmation-collapsed-details"]');
            const detailItems = Array.from(cardEl.querySelectorAll?.('[data-test-id="confirmation-detail-item"]') || [])
              .map((el) => stripInv(el.innerText || '').trim())
              .filter(Boolean);
            let detailsRaw = stripInv(collapsedDetailsEl?.innerText || '').trim();
            if (!detailsRaw && detailItems.length > 0) {
              detailsRaw = detailItems.join('\n');
            }
            const noiseRemoveSel =
              '[data-test-id="confirmation-buttons-row"], .button-row, .button-group, button, mat-icon, gem-icon, svg, .mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, .material-symbols-rounded, style, script, noscript, template, [hidden], [aria-hidden="true"]';
            let contentRaw = '';
            if (typeof document !== 'undefined' && typeof document.createTreeWalker === 'function') {
              const showTextFlag = typeof NodeFilter !== 'undefined' && NodeFilter.SHOW_TEXT ? NodeFilter.SHOW_TEXT : 4;
              const parts = [];
              const walker = document.createTreeWalker(cardEl, showTextFlag);
              let node = walker.nextNode();
              while (node) {
                const rawVal = stripInv(node.nodeValue || '').trim();
                if (rawVal) {
                  const parentEl = node.parentElement;
                  let skip = !parentEl || !isVis(parentEl);
                  let cur = parentEl;
                  while (!skip && cur && cur !== cardEl) {
                    if ((typeof cur.matches === 'function' && cur.matches(noiseRemoveSel)) || isCssHidden(cur)) {
                      skip = true;
                      break;
                    }
                    cur = cur.parentElement;
                  }
                  if (!skip) parts.push(rawVal);
                }
                node = walker.nextNode();
              }
              contentRaw = parts.join(' ').replace(/\s+/g, ' ').trim();
            }
            const cardFullRaw = stripInv(cardEl.innerText || '').trim();
            const cwdLines = [];
            const seenCwd = new Set();
            for (const src of [...detailItems, detailsRaw, contentRaw, cardFullRaw]) {
              const matches = String(src || '').match(/\bCwd\s*:[^\r\n]{0,200}/gi) || [];
              for (const rawLine of matches) {
                const line = rawLine.trim();
                if (line && !seenCwd.has(line)) {
                  seenCwd.add(line);
                  cwdLines.push(line);
                }
              }
            }
            const cappedCwd = cwdLines.slice(-4);
            const preserveHeadTail = (rawText, headLen, tailLen) => {
              const str = String(rawText || '');
              let base = str.length <= headLen + tailLen
                ? str
                : `${str.slice(0, headLen)}\n...\n${str.slice(-tailLen)}`;
              const missing = cappedCwd.filter((line) => !base.includes(line));
              if (missing.length > 0) {
                base = base ? `${base}\n${missing.join('\n')}` : missing.join('\n');
              }
              return base;
            };
            const liveTitle = normSingle(titleEl?.innerText || '');
            const liveBody = normSingle(bodyRowEl?.innerText || '');
            const liveDetails = preserveHeadTail(detailsRaw, 1000, 600);
            const liveContent = preserveHeadTail(contentRaw, 1600, 800);
            const liveFull = preserveHeadTail(cardFullRaw, 1600, 800);
            if (
              liveTitle !== normSingle(expectedTitle) ||
              liveBody !== normSingle(expectedBody) ||
              liveDetails !== stripInv(expectedDetails) ||
              liveContent !== stripInv(expectedContent) ||
              liveFull !== stripInv(expectedFull)
            ) {
              return { ok: false, reason: 'card_changed_after_scroll' };
            }

            if (!isVis(btnEl)) {
              return { ok: false, reason: 'approve_button_not_visible' };
            }
            if (isBtnDis(btnEl)) {
              return { ok: false, reason: 'card_changed_after_scroll' };
            }
            const actualInner = normSingle(btnEl.innerText || '');
            const actualTc = normSingle(btnEl.textContent || '');
            const actualAria = normSingle(btnEl.getAttribute?.('aria-label') || '');
            const actualTitleAttr = normSingle(btnEl.getAttribute?.('title') || '');
            if (
              [actualInner, actualTc, actualAria, actualTitleAttr].some(
                (v) => v && alwaysAllowRe.test(v),
              )
            ) {
              return { ok: false, reason: 'always_allow_forbidden' };
            }
            if (
              !actualInner ||
              !validBtnRe.test(actualInner) ||
              actualInner.toLowerCase() !== normSingle(expectedBtn).toLowerCase()
            ) {
              return { ok: false, reason: 'approve_button_text_mismatch' };
            }
            return { ok: true, reason: null };
          },
          {
            cardEl: cardHandle,
            btnEl: btnHandle,
            cardSel: CONFIRMATION_CARD_SELECTOR,
            expectedIdx: postEval.targetCardIndex,
            expectedCardCount,
            expectedBtn: expectedBtnText,
            expectedTitle: expectedPostCard.titleText || '',
            expectedBody: expectedPostCard.bodyRowText || '',
            expectedDetails: expectedPostCard.detailsText || '',
            expectedContent: expectedPostCard.contentText || '',
            expectedFull: expectedPostCard.fullText || '',
            validBtnSource: validBtnPattern.source,
            alwaysAllowSource: ALWAYS_ALLOW_FORBIDDEN_BTN_PATTERN.source,
            invisiblePatternSource: INVISIBLE_FORMAT_RE.source,
          },
        )
        .catch(() => ({ ok: false, reason: 'card_changed_after_scroll' }));

      if (!atomicCheck?.ok) {
        return { approved: false, reason: atomicCheck?.reason || 'card_changed_after_scroll' };
      }

      const clickStartedAt = Date.now();
      const clicked = await btnHandle.click({ timeout: 1500 }).then(() => true).catch(() => false);
      if (!clicked) {
        return { approved: false, reason: 'approve_button_click_failed' };
      }

      // 第一阶段（1.5~2.5s）：确认目标卡片消失或对应按钮已变为 disabled / gem-button-disabled
      const waitBudget = Math.max(200, Number(verifyWaitMs) || DEFAULTS.APPROVAL_CLICK_VERIFY_WAIT_MS);
      const deadline = Date.now() + waitBudget;
      let domVerifiedBy = null;
      while (true) {
        const state = await page
          .evaluate(({ idx, expected, cardSel }) => {
            const cards = document.querySelectorAll(cardSel);
            const card = cards[idx];
            if (!card) return { settled: true, verifiedBy: 'card_removed' };
            const st = window.getComputedStyle(card);
            const rect = card.getBoundingClientRect();
            if (!st || st.display === 'none' || st.visibility === 'hidden' || rect.width === 0 || rect.height === 0) {
              return { settled: true, verifiedBy: 'card_hidden' };
            }
            const btns = Array.from(
              card.querySelectorAll('[data-test-id="confirmation-buttons-row"] button, .button-row button, .button-group button, button'),
            );
            const matched = btns.filter((b) => {
              const t = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
              return t.toLowerCase() === expected.toLowerCase();
            });
            if (matched.length === 0) {
              return { settled: true, verifiedBy: 'button_removed' };
            }
            const allDisabled = matched.every((b) => {
              const gemBtn = b.closest('gem-button');
              return Boolean(
                b.disabled ||
                b.hasAttribute('disabled') ||
                b.getAttribute('aria-disabled') === 'true' ||
                b.classList?.contains('mat-mdc-button-disabled') ||
                gemBtn?.classList?.contains('gem-button-disabled') ||
                gemBtn?.hasAttribute('disabled'),
              );
            });
            if (allDisabled) {
              return { settled: true, verifiedBy: 'button_disabled' };
            }
            return { settled: false, verifiedBy: null };
          }, { idx: cardIndex, expected: expectedBtnText, cardSel: CONFIRMATION_CARD_SELECTOR })
          .catch(() => ({ settled: false, verifiedBy: null }));

        if (state.settled) {
          domVerifiedBy = state.verifiedBy;
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await page.waitForTimeout(Math.min(250, remaining)).catch(() => {});
      }

      if (!domVerifiedBy) {
        return { approved: false, reason: 'approval_click_unconfirmed' };
      }

      // 第二阶段（防秒关页砍断审批 RPC）：
      // - 若捕获到点击后发出的同源审批 POST 返回 2xx 且无新在途 POST，宽限 graceMs(600ms) 后放行关页；
      // - 或在无在途 POST 时观测到页面恢复活跃生成态（可见 Stop / 进度指示器），宽限 graceMs 后放行关页；
      // - 若始终未捕获独立 POST（如走 WS/长连帧），强制最少驻留 minDwellMs(4000ms)；
      // - 全程严格受 maxWaitMs(8000ms) 硬上限约束，绝不无限挂页。
      const minDwell = Math.max(0, Number(postClickMinDwellMs ?? DEFAULTS.APPROVAL_POST_CLICK_MIN_DWELL_MS));
      const maxWait = Math.max(minDwell, Number(postClickMaxWaitMs ?? DEFAULTS.APPROVAL_POST_CLICK_MAX_WAIT_MS));
      const graceMs = Math.max(0, Number(postClickGraceMs ?? DEFAULTS.APPROVAL_POST_SETTLE_GRACE_MS));
      const minDwellDeadline = clickStartedAt + minDwell;
      const maxWaitDeadline = clickStartedAt + maxWait;

      const isPageResumedGenerating = async () => {
        const gen = await this._probeGeneratingOnce(page).catch(() => ({ isGenerating: false }));
        if (gen?.isGenerating) return true;
        return page
          .evaluate(() => {
            const sels = 'mat-progress-bar, mat-progress-spinner, [role="progressbar"], [aria-busy="true"], .thinking-indicator, .streaming-indicator';
            for (const el of document.querySelectorAll(sels)) {
              const st = window.getComputedStyle(el);
              if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
              const r = el.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) return true;
            }
            return false;
          })
          .catch(() => false);
      };

      let graceReason = null;
      let graceDeadline = 0;
      let rpcSettleReason = 'min_dwell_elapsed';

      while (true) {
        const now = Date.now();
        if (now >= maxWaitDeadline) {
          rpcSettleReason = postSettledCount > 0 && inFlightPosts.size === 0 ? 'post_rpc_2xx' : 'max_wait_timeout';
          break;
        }

        if (inFlightPosts.size > 0) {
          // 仍有在途审批 POST，重置宽限倒计时并继续等待（直至 2xx 或 maxWaitDeadline）
          graceReason = null;
          graceDeadline = 0;
        } else if (postSettledCount > 0) {
          if (graceReason !== 'post_rpc_2xx') {
            graceReason = 'post_rpc_2xx';
            graceDeadline = Math.min(maxWaitDeadline, now + graceMs);
          }
          if (now >= graceDeadline) {
            rpcSettleReason = 'post_rpc_2xx';
            break;
          }
        } else {
          const resumed = await isPageResumedGenerating();
          if (resumed && inFlightPosts.size === 0) {
            if (graceReason !== 'generating_resumed') {
              graceReason = 'generating_resumed';
              graceDeadline = Math.min(maxWaitDeadline, now + graceMs);
            }
            if (Date.now() >= graceDeadline && inFlightPosts.size === 0) {
              rpcSettleReason = 'generating_resumed';
              break;
            }
          } else {
            graceReason = null;
            graceDeadline = 0;
            if (now >= minDwellDeadline && inFlightPosts.size === 0) {
              rpcSettleReason = postFailedCount > 0 ? 'post_rpc_failed_min_dwell' : 'min_dwell_elapsed';
              break;
            }
          }
        }

        const nextTarget = graceDeadline > 0
          ? Math.min(graceDeadline, maxWaitDeadline)
          : Math.min(now + 200, maxWaitDeadline);
        const sleepMs = Math.max(40, Math.min(200, nextTarget - Date.now()));
        await page.waitForTimeout(sleepMs).catch(() => {});
      }

      const postClickDwellMs = Math.max(0, Date.now() - clickStartedAt);
      return {
        approved: true,
        verifiedBy: domVerifiedBy,
        rpcSettleReason,
        postSettledCount,
        postClickDwellMs,
      };
    } finally {
      if (listenersAttached) {
        page.off('request', onRequest);
        page.off('response', onResponse);
        page.off('requestfailed', onRequestFailed);
      }
      await disposeHandles();
    }
  }

  /**
   * 采集单拍页面「是否已停笔且产出实质内容但未调 complete_task」的脱敏结构快照（仅布尔与数字，零正文外泄）。
   */
  /**
   * 静默巡检专用只读单拍快照（内存态供 classifyIdleWithoutComplete 双拍稳态判定；
   * 含最多 240 字符的内存态 lastResponseText，严禁写入事件日志或随任何接口出站）。
   */
  async _probeCompletionSnapshotOnce(page) {
    const gen = await this._probeGeneratingOnce(page);
    const cards = await this.inspectApprovalCards(page, { settleWaitMs: 0 });
    const evalCards = evaluateApprovalCards(cards);
    const domState = await page
      .evaluate(({ cardSel, composerSelectors, promoPosSrc, promoExclSrc }) => {
        const SIDENAV_SELECTOR =
          'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
        const isHiddenSelf = (el) => {
          if (!el || el.nodeType !== 1) return true;
          if (
            el.hasAttribute('hidden') ||
            el.getAttribute('aria-hidden') === 'true' ||
            el.classList?.contains('cdk-visually-hidden') ||
            el.classList?.contains('sr-only')
          ) {
            return true;
          }
          const st = window.getComputedStyle(el);
          return !st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0;
        };
        const isVis = (el) => {
          if (!el || el.nodeType !== 1) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (isHiddenSelf(cur)) return false;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };

        let composerEl = null;
        for (const sel of composerSelectors) {
          for (const cand of document.querySelectorAll(sel)) {
            if (isVis(cand)) {
              composerEl = cand;
              break;
            }
          }
          if (composerEl) break;
        }
        const hasComposer = Boolean(composerEl);

        const errRe = /(?:something went wrong|failed to send|message not sent|could(?:n't| not) send|conversation not found|chat not found|unable to load|unable to process|error sending|too many requests|rate limit|quota exceeded|network error|\b429\b|发送失败|消息未发送|无法加载对话|对话不存在|出了点问题|出错了|发生错误|请求过于频繁|达到.*上限|暂时无法处理|目前无法回答|请稍后重试|网络错误)/i;
        const promoPosRe = promoPosSrc ? new RegExp(promoPosSrc, 'i') : null;
        const promoExclRe = promoExclSrc ? new RegExp(promoExclSrc, 'i') : null;
        let hasErrorBanner = false;
        for (const el of document.querySelectorAll('[role="alert"], .error-banner, [data-test-id*="error"]')) {
          if (!isVis(el) || (el.closest && el.closest(SIDENAV_SELECTOR))) continue;
          const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (!t) continue;
          if (promoPosRe && promoPosRe.test(t) && (!promoExclRe || !promoExclRe.test(t))) continue;
          if (errRe.test(t)) {
            hasErrorBanner = true;
            break;
          }
        }

        const pendingSelectors = [
          'mat-progress-bar',
          'mat-progress-spinner',
          '[role="progressbar"]',
          '[aria-busy="true"]',
          '.thinking-indicator',
          '.streaming-indicator',
          '.loading-spinner',
          'bard-avatar.is-thinking',
          '[data-test-id*="loading"]',
          '[data-test-id*="thinking-spinner"]',
          '[data-test-id*="in-progress"]',
        ];
        let hasPendingActivityIndicator = false;
        for (const el of document.querySelectorAll(pendingSelectors.join(', '))) {
          if (isVis(el) && !(el.closest && el.closest(SIDENAV_SELECTOR))) {
            hasPendingActivityIndicator = true;
            break;
          }
        }

        const pendingTextRe = /(?:思考中|运行中|正在执行|正在运行|正在处理|进行中|生成中|调用中|加载中|正在深入思考|Thinking|Working|Running|In progress|Generating|Calling|Loading)/i;
        const donePillRe = /^(?:已完成|完成|Done|Completed|Finished)$/i;
        const donePillPhraseRe = /(?:已完成任务|任务已完成|Task\s+completed|Plan\s+completed)/i;
        const pillSelector = 'remy-plan-pill, [data-test-id*="plan-pill"], [data-test-id*="task-status"], [data-test-id*="tool-status"]';
        for (const pill of document.querySelectorAll(pillSelector)) {
          if (!isVis(pill) || (pill.closest && pill.closest(SIDENAV_SELECTOR))) continue;
          const txt = (pill.innerText || pill.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt && pendingTextRe.test(txt)) {
            hasPendingActivityIndicator = true;
          }
        }
        // 同步检查非侧边栏可见 role="status" 是否处于「正在深入思考…」等生成中提示（严禁跨会话被侧边栏并发任务污染）
        for (const statusEl of document.querySelectorAll('[role="status"]')) {
          if (!isVis(statusEl) || (statusEl.closest && statusEl.closest(SIDENAV_SELECTOR))) continue;
          const stTxt = (statusEl.innerText || statusEl.textContent || '').replace(/\s+/g, ' ').trim();
          if (stTxt && pendingTextRe.test(stTxt)) {
            hasPendingActivityIndicator = true;
            break;
          }
        }

        const panelCanvasSelectors = [
          'immersive-panel',
          'code-immersive-panel',
          'response-container-canvas',
          'deep-research-immersive-panel',
          '[data-test-id*="canvas-panel"]',
          '[data-test-id*="immersive-panel"]',
          '[data-test-id*="canvas-card"]',
          '[data-test-id="artifact-card"]',
        ];
        const allCanvasCandidateSelector = [
          ...panelCanvasSelectors,
          'immersive-entry-chip',
          '.ProseMirror',
          '.monaco-editor',
        ].join(', ');
        let hasCanvas = false;
        let canvasTextLen = 0;

        // 去重统计顶层提问与模型回答块（保证 userQueryCount <= modelResponseCount 防续聊未出回复误看上轮）
        const userQuerySelector = 'user-query, [data-test-id="user-query"]';
        const rawUserNodes = Array.from(document.querySelectorAll(userQuerySelector));
        const topUserNodes = rawUserNodes.filter((node) => {
          if (node.closest && node.closest(SIDENAV_SELECTOR)) return false;
          let p = node.parentElement;
          while (p) {
            if (p.matches && p.matches(userQuerySelector)) return false;
            p = p.parentElement;
          }
          return true;
        });

        const respSelector =
          'model-response, section[data-test-id="model-response"], [data-test-id="model-response"], message-content, [data-message-author-role="model"]';
        const rawRespNodes = Array.from(document.querySelectorAll(respSelector));
        const topRespNodes = rawRespNodes.filter((node) => {
          if (node.closest && node.closest(SIDENAV_SELECTOR)) return false;
          let p = node.parentElement;
          while (p) {
            if (p.matches && p.matches(respSelector)) return false;
            p = p.parentElement;
          }
          return true;
        });

        // 严禁把常规英文单词 spark 纳入全局正则替换（防误删 Apache Spark）；独立混淆类名图标叶子节点由 soloIconWordRe 单独跳过
        const stripIconWords = (raw) =>
          String(raw || '')
            .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
            .replace(/\b(?:keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|arrow_drop_up|more_horiz|more_vert|content_copy|thumb_up|thumb_down|auto_awesome|progress_activity|chevron_right|chevron_left|cloud_done|check_circle|volume_up)\b/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
        const soloIconWordRe =
          /^(?:spark|keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|arrow_drop_up|more_horiz|more_vert|content_copy|thumb_up|thumb_down|auto_awesome|progress_activity|chevron_right|chevron_left|cloud_done|check_circle|refresh|share|edit|flag|volume_up)$/i;

        const explicitThoughtLabelRe = /(?:思考|思路|推理|\bthoughts?\b|\bthinking\b|\breasoning\b|show\s+thinking|hide\s+thinking)/i;
        const thoughtHintRe = /(?:思考|思路|推理|\bthoughts?\b|\bthinking\b|\breasoning\b|finished\s+the\s+(?:requested\s+)?task|completed\s+the\s+(?:requested\s+)?task|task\s+completed|show\s+thinking|hide\s+thinking)/i;
        const collapseIconRe = /(?:keyboard_arrow_(?:down|up)|expand_(?:more|less)|arrow_drop_(?:down|up)|chevron_(?:right|left))/i;
        const collapseAriaRe = /(?:思考|展开|收起|显示|隐藏|thought|thinking|expand|collapse|show|hide|detail)/i;
        const codeOrCanvasSelector =
          'pre, code, canvas, immersive-panel, code-immersive-panel, response-container-canvas, deep-research-immersive-panel, immersive-entry-chip, .ProseMirror, .monaco-editor, [data-test-id*="canvas"], [data-test-id*="immersive"], [data-test-id="artifact-card"]';
        const nonCodeCanvasSelector =
          'canvas, immersive-panel, code-immersive-panel, response-container-canvas, deep-research-immersive-panel, immersive-entry-chip, .ProseMirror, .monaco-editor, [data-test-id*="canvas"], [data-test-id*="immersive"], [data-test-id="artifact-card"]';
        const toolCardSelector =
          'remy-confirmation-card-v2, [data-test-id="confirmation-action-card"], [data-test-id="remy-vm-command-execution-button"], [data-test-id="remy-plan-pill"], [data-test-id*="tool-call"], [data-test-id*="tool-status"]';
        const iconClassNames = ['mat-icon', 'google-symbols', 'material-icons', 'material-symbols-outlined', 'material-symbols-rounded'];
        const isIconEl = (el) => {
          if (!el || el.nodeType !== 1) return false;
          const tag = el.tagName.toLowerCase();
          if (tag === 'mat-icon' || tag === 'gem-icon' || tag === 'svg') return true;
          if (iconClassNames.some((c) => el.classList?.contains(c))) return true;
          // 兼容 StyleX 混淆类名单字形图标叶子节点（如 <span class="x123">spark</span>），绝不触及含其他文字的普通段落
          if ((tag === 'span' || tag === 'i') && (el.children || []).length === 0) {
            const ownTxt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            if (ownTxt && soloIconWordRe.test(ownTxt)) return true;
          }
          return false;
        };

        const isToolbarOrMetaSib = (el) => {
          if (!el || el.nodeType !== 1) return true;
          const role = (el.getAttribute('role') || '').toLowerCase();
          if (role === 'toolbar' || role === 'status' || role === 'tooltip' || role === 'progressbar') return true;
          const tag = el.tagName.toLowerCase();
          if (tag === 'button' || isIconEl(el)) return true;
          return false;
        };

        // 沿祖先链（严格限定在 rootNode 内）检查 el 之后是否仍有可见正文兄弟节点
        const hasFollowingVisibleProseIn = (el, rootNode) => {
          let cur = el;
          while (cur && cur !== rootNode) {
            let nextSib = cur.nextElementSibling;
            while (nextSib) {
              if (isVis(nextSib) && !isToolbarOrMetaSib(nextSib)) {
                const nText = stripIconWords(nextSib.innerText || nextSib.textContent || '');
                if (nText.length > 0) return true;
              }
              nextSib = nextSib.nextElementSibling;
            }
            cur = cur.parentElement;
          }
          return false;
        };

        const blockElemTags = new Set(['p', 'div', 'li', 'pre', 'table', 'article', 'section', 'blockquote', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

        const isIslandThoughtBlock = (el, rootNode) => {
          if (!el || el.nodeType !== 1 || el === rootNode) return false;
          const tag = el.tagName.toLowerCase();
          if (tag === 'model-thoughts') return true;
          const dtid = (el.getAttribute('data-test-id') || '').toLowerCase();
          if (dtid.includes('thought')) return true;
          const role = (el.getAttribute('role') || '').toLowerCase();
          if (role === 'toolbar' || role === 'status') return false;
          if (el.matches && (el.matches(cardSel) || el.matches(codeOrCanvasSelector) || el.matches(toolCardSelector))) {
            return false;
          }
          // 最多向下看 2 层，绝不跨多层外层 wrapper 穿透
          const expBtn = el.querySelector
            ? el.querySelector(':scope > button[aria-expanded], :scope > div > button[aria-expanded]')
            : null;
          if (!expBtn) return false;

          // 在任何 expBtn 分支放行前，先检查容器内不得包含可见确认卡、Canvas、工具卡、代码块 <pre> 或回复操作栏 [role="toolbar"]
          const forbiddenInsideSel = `${nonCodeCanvasSelector}, ${cardSel}, ${toolCardSelector}, pre, [role="toolbar"]`;
          if (el.querySelector && Array.from(el.querySelectorAll(forbiddenInsideSel)).some((n) => isVis(n))) {
            return false;
          }

          const expanded = expBtn.getAttribute('aria-expanded') === 'true';
          const btnLabel = `${expBtn.textContent || ''} ${expBtn.getAttribute('aria-label') || ''}`;
          const hasFollowingProse = hasFollowingVisibleProseIn(el, rootNode);

          if (!expanded) {
            // 折叠态护栏：沿 expBtn 向上回溯到 el 的每一级中间祖先，检查全部兄弟元素与直接文本节点
            // 仅允许与 expBtn 直属同一父层的简短行内标题 <span>（<=160 字、无子块级元素）；任何其他块级/正文兄弟均视为外层 wrapper，返回 false 继续下钻
            let childBranch = expBtn;
            let parent = expBtn.parentElement;
            while (parent) {
              const isDirectBtnParent = parent === expBtn.parentElement;
              // 检查直接非空文本节点
              for (let cn = parent.firstChild; cn; cn = cn.nextSibling) {
                if (cn.nodeType === 3) {
                  const t = stripIconWords(cn.nodeValue || '');
                  if (t.length > 0 && !(isDirectBtnParent && t.length <= 160 && hasFollowingProse)) {
                    return false;
                  }
                }
              }
              for (const sib of Array.from(parent.children || [])) {
                if (sib === childBranch || !isVis(sib) || isToolbarOrMetaSib(sib)) continue;
                const sibTag = sib.tagName.toLowerCase();
                if (blockElemTags.has(sibTag)) return false;
                if (sib.querySelector && sib.querySelector('p, div, li, pre, table, h1, h2, h3, h4, h5, h6')) {
                  return false;
                }
                const sibText = stripIconWords(sib.innerText || sib.textContent || '');
                if (!isDirectBtnParent || sibText.length > 160) {
                  return false;
                }
              }
              if (parent === el) break;
              childBranch = parent;
              parent = parent.parentElement;
            }

            if (explicitThoughtLabelRe.test(btnLabel)) {
              return true;
            }
            // 非显式思考词（如 Finished the requested task successfully. / 任务标题摘要 + 折叠箭头）：
            // 强制要求后续存在可见回复正文兄弟，彻底杜绝误吞唯一可折叠业务结果卡片
            if (!hasFollowingProse) return false;
            const selfHeaderText = stripIconWords(el.textContent || '');
            const hasCollapseCue =
              collapseIconRe.test(expBtn.textContent || '') ||
              collapseAriaRe.test(expBtn.getAttribute('aria-label') || '') ||
              Boolean(expBtn.querySelector && expBtn.querySelector('svg'));
            if ((thoughtHintRe.test(btnLabel) || thoughtHintRe.test(selfHeaderText)) && selfHeaderText.length <= 200) {
              return true;
            }
            if (hasCollapseCue && selfHeaderText.length <= 200) {
              return true;
            }
            return false;
          }

          // 展开态思考面板（aria-expanded="true"）：仅当按钮文本明确命中显式思考标签，且不是外层混合 wrapper
          if (!explicitThoughtLabelRe.test(btnLabel)) return false;
          let btnDirectChild = expBtn;
          while (btnDirectChild && btnDirectChild.parentElement && btnDirectChild.parentElement !== el) {
            btnDirectChild = btnDirectChild.parentElement;
          }
          // 若 expBtn 在子容器内且该子容器自身已含思考正文块（说明 el 是更外层 wrapper），返回 false 下钻到真正思考子容器
          if (btnDirectChild !== expBtn) {
            const subBlocks = Array.from(btnDirectChild.children || []).filter(
              (c) => c !== expBtn && isVis(c) && !isToolbarOrMetaSib(c) && stripIconWords(c.innerText || c.textContent || '').length > 0,
            );
            if (subBlocks.length > 0) return false;
          }
          // 防外层 wrapper：若 el 是 rootNode 唯一的非 toolbar 直接子容器且其后无其他可见正文兄弟，保守仅在确认直接子块数 <= 2（header + body）且不含独立正文段落容器时剥离
          if (!hasFollowingProse && el.parentElement === rootNode) {
            const rootContentSibs = Array.from(rootNode.children || []).filter(
              (c) => c !== el && isVis(c) && !isToolbarOrMetaSib(c),
            );
            if (rootContentSibs.length === 0) {
              const elContentChildren = Array.from(el.children || []).filter((c) => isVis(c) && !isToolbarOrMetaSib(c));
              if (elContentChildren.length > 1) return false;
            }
          }
          return true;
        };

        const visibleTextSkipTags = new Set(['script', 'style', 'svg', 'mat-icon', 'gem-icon', 'noscript']);
        const getVisibleNonIconTextLen = (rootEl) => {
          if (!rootEl || isHiddenSelf(rootEl)) return 0;
          const chunks = [];
          const walk = (node, isRoot = false) => {
            if (!node) return;
            if (node.nodeType === 3) {
              const v = node.nodeValue || '';
              if (v) chunks.push(v);
              return;
            }
            if (node.nodeType !== 1) return;
            const tag = node.tagName.toLowerCase();
            if (!isRoot && (visibleTextSkipTags.has(tag) || isIconEl(node))) return;
            if (isHiddenSelf(node)) return;
            for (let c = node.firstChild; c; c = c.nextSibling) {
              walk(c, false);
            }
          };
          walk(rootEl, true);
          return stripIconWords(chunks.join(' ')).length;
        };

        let lastResponseTextLen = 0;
        let lastResponseText = '';
        let lastResponseHasCodeOrCanvas = false;
        let lastResponseHasToolCard = false;
        let planPillDone = false;
        let hasResponseToolbar = false;
        let lastNode = null;
        let isInsideThoughtBlock = () => false;
        if (topRespNodes.length > 0) {
          lastNode = topRespNodes[topRespNodes.length - 1];
          // planPillDone 仅在末条回答块内检查，杜绝历史回合已完成胶囊串台
          for (const pill of lastNode.querySelectorAll(pillSelector)) {
            if (!isVis(pill)) continue;
            const txt = (pill.innerText || pill.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt && !pendingTextRe.test(txt) && (donePillRe.test(txt) || donePillPhraseRe.test(txt))) {
              planPillDone = true;
            }
          }
          // 检测末条回答可见操作栏（复制/赞踩/toolbar），作为强完工信号
          for (const tb of lastNode.querySelectorAll('[role="toolbar"], button[aria-label*="复制"], button[aria-label*="Copy"], button[aria-label*="答得好"], button[aria-label*="Good response"]')) {
            if (isVis(tb)) {
              hasResponseToolbar = true;
              break;
            }
          }

          // 判定节点是否处于思考块内部（防止 <model-thoughts> 或展开思考面板里的行内 <code>/Canvas 污染末轮判定）
          isInsideThoughtBlock = (el) => {
            let cur = el;
            while (cur && cur !== lastNode) {
              if (isIslandThoughtBlock(cur, lastNode)) return true;
              cur = cur.parentElement;
            }
            return false;
          };

          // 末轮代码/Canvas/内联 cloud_done 卡片与工具卡片独立检测（严格限定末轮容器且排除思考块内部）
          for (const cc of lastNode.querySelectorAll(codeOrCanvasSelector)) {
            if (isVis(cc) && !isInsideThoughtBlock(cc)) {
              lastResponseHasCodeOrCanvas = true;
              break;
            }
          }
          if (!lastResponseHasCodeOrCanvas) {
            for (const stEl of lastNode.querySelectorAll('[role="status"]')) {
              if (!isVis(stEl) || isInsideThoughtBlock(stEl)) continue;
              if (/\bcloud_done\b/i.test(stEl.textContent || '')) {
                lastResponseHasCodeOrCanvas = true;
                break;
              }
            }
          }
          for (const tc of lastNode.querySelectorAll(toolCardSelector)) {
            if (isVis(tc) && !isInsideThoughtBlock(tc)) {
              lastResponseHasToolCard = true;
              break;
            }
          }

          // 原 DOM 可见性遍历，彻底排除不可见节点、sr-only、图标、确认卡、工具卡、Island 折叠/展开思考块、内嵌 Canvas 编辑器（immersive-entry-chip/ProseMirror/Monaco）、胶囊、按钮、状态栏与工具栏
          const skipTags = new Set([
            'script',
            'style',
            'svg',
            'button',
            'mat-icon',
            'gem-icon',
            'model-thoughts',
            'remy-confirmation-card-v2',
            'remy-plan-pill',
            'noscript',
            'immersive-entry-chip',
            'immersive-panel',
            'code-immersive-panel',
            'response-container-canvas',
            'deep-research-immersive-panel',
          ]);
          const blockTags = new Set(['p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'blockquote', 'tr', 'br']);
          const pieces = [];
          const walkVisible = (node, isRoot = false) => {
            if (!node) return;
            if (node.nodeType === 3) {
              const v = node.nodeValue || '';
              if (v) pieces.push(v);
              return;
            }
            if (node.nodeType !== 1) return;
            const tag = node.tagName.toLowerCase();
            if (!isRoot) {
              if (skipTags.has(tag) || isIconEl(node)) return;
              if (node.classList?.contains('ProseMirror') || node.classList?.contains('monaco-editor')) return;
              if (node.matches && (node.matches(cardSel) || node.matches(pillSelector) || node.matches(toolCardSelector))) return;
              const role = (node.getAttribute('role') || '').toLowerCase();
              if (role === 'toolbar' || role === 'status' || role === 'tooltip' || role === 'button' || role === 'progressbar') return;
              if (isIslandThoughtBlock(node, lastNode)) return;
            }
            if (isHiddenSelf(node)) return;
            if (!isRoot && blockTags.has(tag) && pieces.length > 0) pieces.push(' ');
            for (let c = node.firstChild; c; c = c.nextSibling) {
              walkVisible(c, false);
            }
            if (!isRoot && blockTags.has(tag) && pieces.length > 0) pieces.push(' ');
          };
          walkVisible(lastNode, true);
          const cleanLastResponseText = stripIconWords(pieces.join(''));
          lastResponseTextLen = cleanLastResponseText.length;
          // 仅内存保留前 240 字符供纯函数做 <=160 字白名单短句判定，严禁写入日志或出站上报
          lastResponseText = cleanLastResponseText.slice(0, 240);
        }

        // V2.2.10 单趟文档序跨轮防污染 Canvas 统计：
        // 1. 位于某条 model-response 内的 Canvas（含 immersive-entry-chip/.ProseMirror/.monaco-editor/canvas-card 等）严格限定必须属于末条回答 lastNode 且不在思考块内；
        // 2. 位于顶层右侧的侧挂面板（不在任何 model-response 内），单轮直接计入，多轮仅在末轮自身命中 lastResponseHasCodeOrCanvas 时计入（防历史未关侧板误催 Turn 2 假空闲）；
        // 3. 统一要求真实可见非图标文本 len > 0 且单趟祖先去重，彻底封死 0 字空壳、隐藏模板与嵌套双计。
        const panelOnlySelector = panelCanvasSelectors.join(', ');
        const seenCanvas = new Set();
        for (const el of document.querySelectorAll(allCanvasCandidateSelector)) {
          if (!isVis(el) || (el.closest && el.closest(SIDENAV_SELECTOR))) continue;
          const ownerResp = el.closest ? el.closest(respSelector) : null;
          if (ownerResp) {
            if (!lastNode) continue;
            let belongsToLast = false;
            let rCur = ownerResp;
            while (rCur) {
              if (rCur === lastNode) { belongsToLast = true; break; }
              rCur = rCur.parentElement;
            }
            if (!belongsToLast) continue;
            if (isInsideThoughtBlock(el)) continue;
          } else {
            if (!el.matches || !el.matches(panelOnlySelector)) continue;
            if (topRespNodes.length > 1 && !lastResponseHasCodeOrCanvas) continue;
          }
          if (seenCanvas.has(el)) continue;
          let nested = false;
          let p = el.parentElement;
          while (p) {
            if (seenCanvas.has(p)) { nested = true; break; }
            p = p.parentElement;
          }
          if (nested) continue;
          const visLen = getVisibleNonIconTextLen(el);
          if (visLen > 0) {
            seenCanvas.add(el);
            hasCanvas = true;
            canvasTextLen += visLen;
          }
        }

        return {
          hasComposer,
          hasErrorBanner,
          hasPendingActivityIndicator,
          hasCanvas,
          canvasTextLen,
          planPillDone,
          hasResponseToolbar,
          userQueryCount: topUserNodes.length,
          modelResponseCount: topRespNodes.length,
          lastResponseTextLen,
          lastResponseText,
          lastResponseHasCodeOrCanvas,
          lastResponseHasToolCard,
        };
      }, {
        cardSel: CONFIRMATION_CARD_SELECTOR,
        composerSelectors: PROMPT_EDITOR_TIER_SELECTORS,
        promoPosSrc: PROMO_BANNER_POSITIVE_PATTERN.source,
        promoExclSrc: PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN.source,
      })
      .catch(() => ({
        hasComposer: false,
        hasErrorBanner: false,
        hasPendingActivityIndicator: false,
        hasCanvas: false,
        canvasTextLen: 0,
        planPillDone: false,
        hasResponseToolbar: false,
        userQueryCount: 0,
        modelResponseCount: 0,
        lastResponseTextLen: 0,
        lastResponseText: '',
        lastResponseHasCodeOrCanvas: false,
        lastResponseHasToolCard: false,
      }));

    return {
      isGenerating: Boolean(gen.isGenerating),
      hasActiveApproval: Boolean(evalCards.hasActiveApproval),
      ...domState,
    };
  }

  /**
   * 静默巡检专用双拍稳态检测（V2.2.10 含 ProseMirror/Monaco 懒水合最多补 1 拍第 3 拍确认）：
   * 确认页面已停笔且命中平台临时报错、安全指南拒答或实质内容/Canvas 未交卷（两拍间隔 idleVerifyWaitMs 严格稳定）。
   * - 若第 1 拍即返回 clear（仍在生成/加载中/有确认卡/未水合/证据不足），立刻保守快退并保留精确 reason/clearReason；
   * - 仅当 1->2 拍返回 response_or_canvas_not_stable 且第 2 拍已完全静态且有底栏或末轮 Canvas 时，最多补 1 拍第 3 拍确认 2==3 稳态。
   */
  async inspectCompletionReadiness(page, {
    idleVerifyWaitMs = DEFAULTS.APPROVAL_IDLE_VERIFY_WAIT_MS,
  } = {}) {
    const isHydratedStatic = (snap) =>
      Boolean(
        snap &&
          !snap.hasActiveApproval &&
          !snap.isGenerating &&
          !snap.hasPendingActivityIndicator &&
          !snap.hasErrorBanner &&
          snap.hasComposer &&
          Number(snap.modelResponseCount || 0) > 0 &&
          (Number(snap.userQueryCount || 0) === 0 ||
            Number(snap.modelResponseCount || 0) >= Number(snap.userQueryCount || 0)),
      );

    const firstSnap = await this._probeCompletionSnapshotOnce(page);
    const firstQuick = classifyIdleWithoutComplete({ firstSnap, secondSnap: firstSnap });
    if (firstQuick.outcome === APPROVAL_OUTCOMES.CLEAR) {
      // 冷开页若末轮已挂出空壳 Canvas/代码节点或可见底栏但首拍尚未水合出正文，允许进入第 2 拍观察一次（其余无证据假空闲仍 0 等待快退）
      const allowHydrationFollowup =
        firstQuick.reason === 'insufficient_completion_evidence' &&
        isHydratedStatic(firstSnap) &&
        (Boolean(firstSnap.lastResponseHasCodeOrCanvas) || Boolean(firstSnap.hasResponseToolbar));
      if (!allowHydrationFollowup) {
        return firstQuick;
      }
    }

    const waitMs = Math.max(200, Number(idleVerifyWaitMs) || DEFAULTS.APPROVAL_IDLE_VERIFY_WAIT_MS);
    await page.waitForTimeout(waitMs).catch(() => {});
    const secondSnap = await this._probeCompletionSnapshotOnce(page);
    const secondDecision = classifyIdleWithoutComplete({ firstSnap, secondSnap });
    if (
      secondDecision.outcome === APPROVAL_OUTCOMES.CLEAR &&
      secondDecision.reason === 'response_or_canvas_not_stable' &&
      isHydratedStatic(secondSnap) &&
      (Boolean(secondSnap.hasResponseToolbar) || Boolean(secondSnap.hasCanvas))
    ) {
      await page.waitForTimeout(waitMs).catch(() => {});
      const thirdSnap = await this._probeCompletionSnapshotOnce(page);
      return classifyIdleWithoutComplete({ firstSnap: secondSnap, secondSnap: thirdSnap });
    }
    return secondDecision;
  }

  /**
   * 单拍只读采集当前会话（严格排除侧边栏 bard-sidenav / nav / aside）的平台并发上限拒单特征。
   */
  async _probePlatformTaskLimitOnce(page) {
    const gen = await this._probeGeneratingOnce(page);
    if (gen.isGenerating) {
      return { detected: false, reason: 'generating_active', isGenerating: true };
    }

    const snap = await page
      .evaluate(({ promoPosSrc, promoExclSrc }) => {
        const SIDENAV_SELECTOR =
          'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, .gem-nav-list-item';
        const isVis = (el) => {
          if (!el || el.nodeType !== 1) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
            const style = window.getComputedStyle(cur);
            if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
              return false;
            }
            cur = cur.parentElement;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const extractCleanResponseText = (root) => {
          const clone = root.cloneNode(true);
          for (const junk of clone.querySelectorAll(
            '[role="toolbar"], message-actions, button, mat-icon, .mat-icon, .google-symbols, .material-icons, .sr-only, .cdk-visually-hidden, [aria-hidden="true"]',
          )) {
            junk.remove();
          }
          return String(clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
        };

        const respNodes = Array.from(
          document.querySelectorAll('model-response, section[data-test-id="model-response"], [data-test-id="model-response"]'),
        ).filter((el) => !el.closest(SIDENAV_SELECTOR) && isVis(el));

        const responses = respNodes.map((el) => {
          const text = extractCleanResponseText(el);
          const hasCodeOrCanvas = Boolean(
            el.querySelector('pre, code, immersive-entry-chip, [data-test-id*="canvas"], [data-test-id*="immersive"], canvas'),
          );
          const hasToolCall = Boolean(
            el.querySelector(
              'remy-confirmation-card-v2, section[data-test-id="confirmation-action-card"], [data-test-id="confirmation-action-card"], [data-test-id="remy-plan-pill"], [data-test-id*="tool-call"]',
            ),
          );
          return {
            text: text.slice(0, 400),
            rawLen: text.length,
            hasCodeOrCanvas,
            hasToolCall,
          };
        });

        const promoPosRe = promoPosSrc ? new RegExp(promoPosSrc, 'i') : null;
        const promoExclRe = promoExclSrc ? new RegExp(promoExclSrc, 'i') : null;
        const alertNodes = Array.from(
          document.querySelectorAll('[role="alert"], .error-banner, [data-test-id*="error"], mat-snack-bar-container, simple-snack-bar'),
        ).filter((el) => !el.closest(SIDENAV_SELECTOR) && isVis(el));
        const alerts = alertNodes
          .map((el) => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300))
          .filter((txt) => Boolean(txt) && !(promoPosRe && promoPosRe.test(txt) && (!promoExclRe || !promoExclRe.test(txt))));

        return {
          title: String(document.title || ''),
          responses,
          alerts,
        };
      }, {
        promoPosSrc: PROMO_BANNER_POSITIVE_PATTERN.source,
        promoExclSrc: PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN.source,
      })
      .catch(() => ({ title: '', responses: [], alerts: [] }));

    const result = classifyPlatformTaskLimitSnapshot({
      ...snap,
      isGenerating: false,
    });
    return {
      ...result,
      isGenerating: false,
      hasSubstantiveOutput:
        result.reason === 'substantive_output_present' ||
        result.reason === 'response_too_long_substantive' ||
        result.reason === 'multi_turn_conversation',
    };
  }

  /**
   * 发单后/活跃页巡检入口：在给定窗口内检测 Google 平台 15 并发上限拒单；
   * 一旦看到正常生成（Stop 可见）、实质输出（代码/Canvas/工具卡/长文）或确凿拒单，立刻提前返回（正常任务零额外延迟）。
   */
  async inspectPlatformTaskLimit(page, { waitMs = DEFAULTS.PLATFORM_TASK_LIMIT_CHECK_WAIT_MS } = {}) {
    const first = await this._probePlatformTaskLimitOnce(page);
    if (first.detected || first.isGenerating || first.hasSubstantiveOutput || !waitMs || waitMs <= 0) {
      return first;
    }

    const deadline = Date.now() + Number(waitMs);
    while (Date.now() < deadline) {
      await page.waitForTimeout(250).catch(() => {});
      if (typeof page.isClosed === 'function' && page.isClosed()) {
        return { detected: false, reason: 'page_closed' };
      }
      const probe = await this._probePlatformTaskLimitOnce(page);
      if (probe.detected || probe.isGenerating || probe.hasSubstantiveOutput) {
        return probe;
      }
    }
    return { detected: false, reason: 'window_elapsed_clear' };
  }

  /**
   * 黄金关页协议（共享总预算 + 全步骤硬超时 + 迟到 CDP session 自动 detach + Target.closeTarget 严格先于 browser.close()）：
   * 1) 保底留 1 个 about:blank 占位页并最多清理 2 个多余空白页；
   * 2) page.close({ runBeforeUnload: true }) 带超时；
   * 3) 若 page 仍未确认关闭，**先于 browser.close()** 走 CDP Target.closeTarget 强关该 Tab；
   * 4) 当 keepBrowserOnUnconfirmed=true 且关页未证实成功时，不提前断开 browser.close()（既防 Playwright browserClosed()
   *    污染 page.isClosed() 击穿未证实守卫，又保留下一拍继续走 Target.closeTarget 重试的能力）。
   */
  async closePage(page, browser, { targetId = null, keepBrowserOnUnconfirmed = false, totalBudgetMs = PAGE_CLOSE_TOTAL_BUDGET_MS } = {}) {
    if (!page && !browser) return true;
    // 无 isClosed() 方法时不得默认当已关（避免跳过 page.close）
    let closed = !page || (typeof page.isClosed === 'function' && Boolean(page.isClosed()));
    let ownTargetId = targetId || page?.__superswarmTargetId || null;
    const deadline = Date.now() + Math.max(PAGE_CLOSE_STEP_TIMEOUT_MS, Number(totalBudgetMs) || PAGE_CLOSE_TOTAL_BUDGET_MS);
    const stepMs = (reserveMs = 0) => Math.max(200, Math.min(PAGE_CLOSE_STEP_TIMEOUT_MS, deadline - Date.now() - reserveMs));

    try {
      if (page && !closed && !ownTargetId && typeof page.context === 'function' && Date.now() < deadline - 2500) {
        const ctx = page.context();
        if (ctx && typeof ctx.newCDPSession === 'function') {
          const cdp = await withCdpSessionTimeout(ctx.newCDPSession(page), stepMs(2500));
          if (cdp) {
            const info = await withCloseTimeout(cdp.send('Target.getTargetInfo'), stepMs(2000));
            ownTargetId = info?.targetInfo?.targetId || null;
            if (ownTargetId) page.__superswarmTargetId = ownTargetId;
            await withCloseTimeout(cdp.detach(), Math.min(500, stepMs(1800)));
          }
        }
      }

      if (page && !closed && typeof page.context === 'function' && Date.now() < deadline - 2000) {
        try {
          const ctx = page.context();
          if (ctx && typeof ctx.pages === 'function') {
            const openPages = ctx.pages().filter((p) => typeof p.isClosed !== 'function' || !p.isClosed());
            const others = openPages.filter((p) => p !== page);
            if (others.length === 0 && typeof ctx.newPage === 'function') {
              await withCloseTimeout(ctx.newPage(), stepMs(2000));
            } else {
              const extraBlanks = others.filter((p) => {
                try {
                  return typeof p.url === 'function' && p.url() === 'about:blank';
                } catch {
                  return false;
                }
              });
              const maxClean = Math.min(extraBlanks.length, 3);
              for (let i = 1; i < maxClean && Date.now() < deadline - 2200; i += 1) {
                await withCloseTimeout(
                  extraBlanks[i].close({ runBeforeUnload: false }),
                  Math.min(600, stepMs(2000)),
                );
              }
            }
          }
        } catch {
          // 忽略上下文检查异常，继续关闭目标页
        }
      }

      if (page && !closed && typeof page.close === 'function') {
        const closeRes = await withCloseTimeout(
          page.close({ runBeforeUnload: true }).then(() => true),
          stepMs(ownTargetId ? 1500 : 300),
          false,
        );
        closed = typeof page.isClosed === 'function' ? Boolean(page.isClosed()) : Boolean(closeRes);
      }

      // 必须在 browser.close() 断开 CDP 之前通过 Target.closeTarget 兜底强杀未关页面
      if (!closed && browser && ownTargetId && typeof browser.newBrowserCDPSession === 'function') {
        const bcdp = await withCdpSessionTimeout(browser.newBrowserCDPSession(), stepMs(300));
        if (bcdp) {
          const res = await withCloseTimeout(
            bcdp.send('Target.closeTarget', { targetId: ownTargetId }),
            stepMs(200),
          );
          await withCloseTimeout(bcdp.detach(), 400);
          if (res?.success || (typeof page?.isClosed === 'function' && page.isClosed())) {
            closed = true;
          }
        }
      }
    } finally {
      // 仅在关页已证实成功，或非保留重试模式（一次性临时页）时断开 CDP WebSocket 句柄
      if ((closed || !keepBrowserOnUnconfirmed) && browser && typeof browser.close === 'function') {
        await withCloseTimeout(browser.close(), PAGE_CLOSE_STEP_TIMEOUT_MS);
      }
    }

    return closed;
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
    this._onChatUrlObserved = null;
    this._onPlatformTaskLimitObserved = null;
    this._onActivePageClosedExternally = null;
    this._mcpAutoApprovalPolicy = null;
  }

  /**
   * 注册活跃页异步捕获真实会话网址（/app/<thread>）时的回写回调。
   */
  setChatUrlObserver(fn) {
    this._onChatUrlObserved = typeof fn === 'function' ? fn : null;
  }

  /**
   * 注册活跃页观察器捕获 Gemini 平台并发任务数硬上限拒单（如上限 15 个）时的异步速败回调。
   */
  setPlatformTaskLimitObserver(fn) {
    this._onPlatformTaskLimitObserved = typeof fn === 'function' ? fn : null;
  }

  /**
   * 注册活跃页观察器检测到页面被外部关闭（page.isClosed() === true）时的引擎状态同步回调。
   */
  setActivePageClosedExternallyObserver(fn) {
    this._onActivePageClosedExternally = typeof fn === 'function' ? fn : null;
  }

  /**
   * 注册活跃页后台观察器的 MCP 自动放行策略与共享账本计数回调，确保与巡检/follow_up 共守同一独立开关与单任务上限。
   */
  setMcpAutoApprovalPolicy(policy) {
    if (policy && typeof policy === 'object' && (typeof policy.canApprove === 'function' || typeof policy.canApproveKind === 'function')) {
      this._mcpAutoApprovalPolicy = {
        canApprove: typeof policy.canApprove === 'function' ? policy.canApprove : null,
        canApproveKind: typeof policy.canApproveKind === 'function' ? policy.canApproveKind : null,
        recordApproved: typeof policy.recordApproved === 'function' ? policy.recordApproved : null,
      };
    } else {
      this._mcpAutoApprovalPolicy = null;
    }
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

  async _checkPageGenerating(adapter, page, snapshot = null, { settleWaitMs = 2000 } = {}) {
    if (typeof adapter.detectGeneratingState === 'function') {
      const res = await adapter.detectGeneratingState(page, { settleWaitMs });
      if (res && typeof res === 'object') {
        return {
          isGenerating: Boolean(res.isGenerating),
          indicator: res.indicator || null,
        };
      }
    }
    if (snapshot && snapshot.isGenerating === true) {
      return {
        isGenerating: true,
        indicator: snapshot.generatingIndicator || 'snapshot_is_generating',
      };
    }
    if (snapshot && Array.isArray(snapshot.generatingControls)) {
      return classifyGeneratingControls(snapshot.generatingControls);
    }
    return { isGenerating: false, indicator: null };
  }

  /**
   * 检测当前打开会话页上的活跃安全确认卡，并严格按各自独立开关与四重正向白名单决策：
   * - 命中活跃 sandbox_run_command 且 allowAutoApprove===true 时尝试点击并复核；
   * - 命中活跃 superswarm_mcp_tool 且 allowAutoApproveMcp===true 时尝试点击一次性「允许/Allow」并复核；
   * - 任何非白名单确认、对应开关关闭、达上限或点击未证实均严禁冒报 auto_approved，仅返回 waiting_approval。
   */
  async _inspectAndHandleApprovalOnPage(adapter, page, snapshot = null, {
    allowAutoApprove = false,
    allowAutoApproveMcp = false,
    allowAutoApproveBlacklist = false,
    settleWaitMs = DEFAULTS.APPROVAL_PROBE_SETTLE_WAIT_MS,
    verifyWaitMs = DEFAULTS.APPROVAL_CLICK_VERIFY_WAIT_MS,
    postClickMinDwellMs = DEFAULTS.APPROVAL_POST_CLICK_MIN_DWELL_MS,
    postClickMaxWaitMs = DEFAULTS.APPROVAL_POST_CLICK_MAX_WAIT_MS,
    postClickGraceMs = DEFAULTS.APPROVAL_POST_SETTLE_GRACE_MS,
  } = {}) {
    let cards = null;
    if (typeof adapter.inspectApprovalCards === 'function') {
      cards = await adapter.inspectApprovalCards(page, { settleWaitMs });
    } else if (snapshot && Array.isArray(snapshot.approvalCards)) {
      cards = snapshot.approvalCards;
    } else {
      return {
        hasActiveApproval: false,
        outcome: APPROVAL_OUTCOMES.CLEAR,
        approvalKind: null,
        toolName: null,
        clicked: false,
        reason: 'adapter_no_approval_inspector',
      };
    }

    const evaluation = evaluateApprovalCards(cards, { blacklistMode: Boolean(allowAutoApproveBlacklist) });
    if (!evaluation.hasActiveApproval) {
      return {
        hasActiveApproval: false,
        outcome: APPROVAL_OUTCOMES.CLEAR,
        approvalKind: null,
        toolName: null,
        clicked: false,
        reason: evaluation.reason,
      };
    }

    const isSandboxAllowed =
      (allowAutoApprove || allowAutoApproveBlacklist) &&
      evaluation.canAutoApprove &&
      evaluation.approvalKind === APPROVAL_KINDS.SANDBOX_RUN_COMMAND;
    const isMcpAllowed =
      (allowAutoApproveMcp || allowAutoApproveBlacklist) &&
      evaluation.canAutoApprove &&
      evaluation.approvalKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL;
    const isCloudToolAllowed =
      allowAutoApproveBlacklist &&
      evaluation.canAutoApprove &&
      evaluation.approvalKind === APPROVAL_KINDS.CLOUD_TOOL_ACTION;

    if ((isSandboxAllowed || isMcpAllowed || isCloudToolAllowed) && typeof adapter.clickSandboxApprovalButton === 'function') {
      const clickRes = await adapter.clickSandboxApprovalButton(page, {
        cardIndex: evaluation.targetCardIndex,
        buttonText: evaluation.approveButtonText,
        expectedKind: evaluation.approvalKind,
        expectedToolName: evaluation.toolName || null,
        blacklistMode: Boolean(allowAutoApproveBlacklist),
        verifyWaitMs,
        postClickMinDwellMs,
        postClickMaxWaitMs,
        postClickGraceMs,
      });
      if (clickRes?.approved === true) {
        return {
          hasActiveApproval: true,
          outcome: APPROVAL_OUTCOMES.AUTO_APPROVED,
          approvalKind: evaluation.approvalKind,
          toolName: evaluation.toolName || null,
          clicked: true,
          verifiedBy: clickRes.verifiedBy || 'confirmed',
          rpcSettleReason: clickRes.rpcSettleReason ?? null,
          postSettledCount: Number.isInteger(clickRes.postSettledCount) ? clickRes.postSettledCount : 0,
          postClickDwellMs: Number.isFinite(Number(clickRes.postClickDwellMs)) ? Math.round(Number(clickRes.postClickDwellMs)) : null,
          reason: evaluation.approvalKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL
            ? 'superswarm_mcp_tool_auto_approved'
            : (evaluation.approvalKind === APPROVAL_KINDS.CLOUD_TOOL_ACTION
              ? 'cloud_tool_action_auto_approved'
              : 'sandbox_run_command_auto_approved'),
        };
      }
      return {
        hasActiveApproval: true,
        outcome: APPROVAL_OUTCOMES.WAITING_APPROVAL,
        approvalKind: evaluation.approvalKind,
        toolName: evaluation.toolName || null,
        clicked: false,
        reason: clickRes?.reason || 'approval_click_unconfirmed',
      };
    }

    const switchAllowedForKind = evaluation.approvalKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL
      ? Boolean(allowAutoApproveMcp || allowAutoApproveBlacklist)
      : (evaluation.approvalKind === APPROVAL_KINDS.SANDBOX_RUN_COMMAND
        ? Boolean(allowAutoApprove || allowAutoApproveBlacklist)
        : (evaluation.approvalKind === APPROVAL_KINDS.CLOUD_TOOL_ACTION ? Boolean(allowAutoApproveBlacklist) : true));
    return {
      hasActiveApproval: true,
      outcome: APPROVAL_OUTCOMES.WAITING_APPROVAL,
      approvalKind: evaluation.approvalKind,
      toolName: evaluation.toolName || null,
      clicked: false,
      reason: switchAllowedForKind ? evaluation.reason : 'auto_approve_disabled_or_limit_reached',
    };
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

  async _safeClosePage(adapter, page, browser, { keepBrowserOnUnconfirmed = false } = {}) {
    // 外层总预算必须严格大于 closePage 内部总预算（6.5s + browser.close 1.5s），彻底消除预算倒挂
    const SAFE_CLOSE_BUDGET_MS = 10000;
    let closeErrored = false;
    let adapterReturned = undefined;
    let fallbackPageClosedBeforeDisconnect = null;
    try {
      if (typeof adapter.closePage === 'function') {
        adapterReturned = await withCloseTimeout(
          adapter.closePage(page, browser, {
            targetId: page?.__superswarmTargetId || null,
            keepBrowserOnUnconfirmed,
            totalBudgetMs: PAGE_CLOSE_TOTAL_BUDGET_MS,
          }),
          SAFE_CLOSE_BUDGET_MS,
          false,
        );
        if (adapterReturned === false) {
          closeErrored = true;
        }
      } else {
        // 无自定义 closePage 时同样严守先关 page、带超时、在 browser.close() 前采集 isClosed() 真值
        let closeOk = true;
        if (page && typeof page.close === 'function') {
          closeOk = await withCloseTimeout(
            page.close({ runBeforeUnload: true }).then(() => true),
            PAGE_CLOSE_STEP_TIMEOUT_MS,
            false,
          );
        }
        if (page && typeof page.isClosed === 'function') {
          try {
            fallbackPageClosedBeforeDisconnect = Boolean(page.isClosed());
          } catch {
            fallbackPageClosedBeforeDisconnect = false;
            closeErrored = true;
          }
        } else {
          fallbackPageClosedBeforeDisconnect = Boolean(closeOk);
        }
        if ((fallbackPageClosedBeforeDisconnect || !keepBrowserOnUnconfirmed) && browser && typeof browser.close === 'function') {
          await withCloseTimeout(browser.close(), PAGE_CLOSE_STEP_TIMEOUT_MS);
        }
      }
    } catch {
      closeErrored = true;
    }

    if (typeof adapter.closePage === 'function') {
      if (adapterReturned === false || closeErrored) {
        return false;
      }
      // 真实 PlaywrightPageAdapter.closePage 严格返回布尔 true/false；返回 undefined 仅见于无返回值的轻量单测 mock 适配器
      return true;
    }

    return !closeErrored && fallbackPageClosedBeforeDisconnect === true;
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
    effort = null,
    prompt,
    chatUrl = null,
    fallbackFiles = [],
    allowAutoApprove = false,
    allowAutoApproveMcp = false,
    allowAutoApproveBlacklist = false,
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

    // new_chat 入口零浏览器开销前置契约拦截：下线模型 4_hydrogen、非法/空白 mode、task+effort 或非法 effort 绝不白开浏览器页
    if (actionKind === ACTION_KINDS.NEW_CHAT) {
      if (mode !== undefined && mode !== null) {
        const normMode = normalizeModeLabel(mode);
        if (!normMode) {
          throw new DomVerificationError(`非法的目标模式 mode：${String(mode)}（仅支持 chat / task）`, {
            expectedMode: null,
            retryable: false,
          });
        }
      }
      if (model !== undefined && model !== null) {
        const resolvedModel = resolveRequestedGeminiModel(model);
        if (!resolvedModel.ok) {
          throw new ModelUnavailableError(resolvedModel.message, {
            expectedModel: String(model),
            deprecated: Boolean(resolvedModel.deprecated),
          });
        }
      }
      const hasEffort = effort !== undefined && effort !== null && String(effort).trim() !== '';
      if (hasEffort) {
        const normMode = mode !== undefined && mode !== null ? normalizeModeLabel(mode) : GEMINI_MODES.TASK;
        const normEffort = normalizeEffortRequest(effort);
        if (normMode !== GEMINI_MODES.CHAT) {
          throw new DomVerificationError(`task 模式不支持思考等级 effort（收到：${String(effort)}）`, {
            expectedMode: normMode,
            expectedEffort: String(effort),
            retryable: false,
          });
        }
        if (!normEffort) {
          throw new DomVerificationError(`非法的对话思考等级 effort：${String(effort)}（仅支持 low / medium / high）`, {
            expectedMode: normMode,
            expectedEffort: String(effort),
            retryable: false,
          });
        }
      }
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

      // follow_up 进门前优先检安全确认卡（早于 Stop 检测、fillPrompt 与 begin_send）：
      // 命中活跃确认卡时严禁白发续聊消息，按开关放行或仅报 waiting_approval 后关闭临时探查页退回心跳队列。
      if (actionKind === ACTION_KINDS.FOLLOW_UP) {
        const approvalCheck = await this._inspectAndHandleApprovalOnPage(adapter, page, snapshot, {
          allowAutoApprove: Boolean(allowAutoApprove),
          allowAutoApproveMcp: Boolean(allowAutoApproveMcp),
          allowAutoApproveBlacklist: Boolean(allowAutoApproveBlacklist),
          settleWaitMs: Number(this.config.approvalProbeSettleWaitMs ?? DEFAULTS.APPROVAL_PROBE_SETTLE_WAIT_MS),
          verifyWaitMs: Number(this.config.approvalClickVerifyWaitMs ?? DEFAULTS.APPROVAL_CLICK_VERIFY_WAIT_MS),
        });
        if (approvalCheck.hasActiveApproval) {
          this._emitEvent('follow_up_intercepted_by_approval_card', {
            task_id: taskId,
            slot_id: slotId,
            lease_generation: leaseGeneration,
            message_seq: messageSeq,
            outcome: approvalCheck.outcome,
            approval_kind: approvalCheck.approvalKind,
            mcp_tool_name: approvalCheck.toolName || null,
            rpc_settle_reason: approvalCheck.rpcSettleReason ?? null,
            post_settled_count: Number.isInteger(approvalCheck.postSettledCount) ? approvalCheck.postSettledCount : 0,
            post_click_dwell_ms: Number.isFinite(Number(approvalCheck.postClickDwellMs)) ? approvalCheck.postClickDwellMs : null,
            reason: approvalCheck.reason,
          });
          throw new FollowUpApprovalInterceptError(
            approvalCheck.outcome === APPROVAL_OUTCOMES.AUTO_APPROVED
              ? (approvalCheck.approvalKind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL
                ? `follow_up 进门前命中 Superswarm Mcp 工具（${approvalCheck.toolName || 'unknown'}）确认卡并已自动一次性放行，退回本次续聊让云端继续执行`
                : (approvalCheck.approvalKind === APPROVAL_KINDS.CLOUD_TOOL_ACTION
                  ? 'follow_up 进门前命中云端能力确认卡并已按黑名单护栏自动一次性放行，退回本次续聊让云端继续执行'
                  : 'follow_up 进门前命中沙箱「运行命令」确认卡并已自动放行，退回本次续聊让云端继续执行'))
              : `follow_up 进门前命中待审批确认卡（${approvalCheck.approvalKind}），未点击并退回本次续聊`,
            {
              outcome: approvalCheck.outcome,
              approvalKind: approvalCheck.approvalKind,
              toolName: approvalCheck.toolName || null,
              slotId,
              taskId,
              reason: approvalCheck.reason,
            },
          );
        }

        // follow_up 发前防误杀：再检测目标会话页是否正在生成中（Stop 按钮可见），
        // 命中则绝不碰输入框、绝不调 begin_send、立即关闭临时探查页交由核心 pending_steers 兜底
        const preGenCheck = await this._checkPageGenerating(adapter, page, snapshot, {
          settleWaitMs: Number(this.config.generatingProbeWaitMs ?? 2000),
        });
        if (preGenCheck.isGenerating) {
          this._emitEvent('follow_up_deferred_page_generating', {
            task_id: taskId,
            slot_id: slotId,
            lease_generation: leaseGeneration,
            message_seq: messageSeq,
            indicator: preGenCheck.indicator || 'stop_button',
            check_point: 'pre_fill',
          });
          throw new PageGeneratingBusyError(
            `follow_up 目标页面正在生成中（命中控件：${preGenCheck.indicator || 'stop_button'}），已关闭临时探查页等待稍后重试`,
            { indicator: preGenCheck.indicator || 'stop_button', slotId, taskId },
          );
        }
      }

      // 仅新建对话时切换模式、模型与（仅 chat 模式）思考等级并完成 DOM 二次核验，构造白名单 observedRuntime
      let observedRuntime = null;
      if (actionKind === ACTION_KINDS.NEW_CHAT) {
        const observed = typeof adapter.selectModeAndModel === 'function'
          ? await adapter.selectModeAndModel(page, { mode, model, effort })
          : { observedMode: null, observedModel: null, observedEffort: null };
        const verified = verifySelectedModeAndModel({
          observedMode: observed?.observedMode,
          observedModel: observed?.observedModel,
          observedEffort: observed?.observedEffort ?? null,
          expectedMode: mode,
          expectedModel: model,
          expectedEffort: effort,
        });
        observedRuntime = buildObservedRuntime({
          mode: verified.mode,
          model: verified.model,
          effort: verified.effort,
        });
      }

      const filePaths = normalizeFilePaths(fallbackFiles);
      if (filePaths.length > 0) {
        if (typeof adapter.uploadFiles !== 'function') {
          throw new Error('当前页面适配器未实现 uploadFiles，无法上传兜底附件');
        }
        await adapter.uploadFiles(page, filePaths);

        // follow_up 若存在附件上传耗时，在触碰输入框 fillPrompt 之前再做零等待瞬时复检，严守绝不先填输入框再判忙
        if (actionKind === ACTION_KINDS.FOLLOW_UP) {
          const postUploadGenCheck = await this._checkPageGenerating(adapter, page, null, { settleWaitMs: 0 });
          if (postUploadGenCheck.isGenerating) {
            this._emitEvent('follow_up_deferred_page_generating', {
              task_id: taskId,
              slot_id: slotId,
              lease_generation: leaseGeneration,
              message_seq: messageSeq,
              indicator: postUploadGenCheck.indicator || 'stop_button',
              check_point: 'pre_fill_after_upload',
            });
            throw new PageGeneratingBusyError(
              `follow_up 上传附件后、触碰输入框前复检发现页面正在生成中（命中控件：${postUploadGenCheck.indicator || 'stop_button'}），已取消发送并关闭临时页`,
              { indicator: postUploadGenCheck.indicator || 'stop_button', slotId, taskId },
            );
          }
        }
      }

      if (typeof adapter.fillPrompt !== 'function') {
        throw new Error('当前页面适配器未实现 fillPrompt');
      }
      let mcpReattach = null;
      const isFollowUp = actionKind === ACTION_KINDS.FOLLOW_UP;
      const isNewChatModeChat = actionKind === ACTION_KINDS.NEW_CHAT && observedRuntime?.mode === GEMINI_MODES.CHAT;
      if (isFollowUp || isNewChatModeChat) {
        const mentionMenuWaitMs = Number(
          this.config.followUpMcpReattachMenuWaitMs ?? DEFAULTS.FOLLOW_UP_MCP_REATTACH_MENU_WAIT_MS,
        );
        const fillRes = await adapter.fillPrompt(page, prompt, {
          reattachSuperswarmMcp: true,
          mentionMenuWaitMs,
        });
        mcpReattach = fillRes && typeof fillRes === 'object' && 'attempted' in fillRes
          ? fillRes
          : {
              attempted: false,
              reattached: false,
              reason: 'adapter_not_supported',
              matchedItemText: null,
              menuItemCount: 0,
              entityTag: null,
              elapsedMs: null,
            };
        this._emitEvent(isFollowUp ? 'follow_up_mcp_reattached' : 'new_chat_mcp_attached', {
          task_id: taskId,
          slot_id: slotId,
          lease_generation: leaseGeneration,
          message_seq: messageSeq,
          ...(isNewChatModeChat ? { mode: GEMINI_MODES.CHAT } : {}),
          attempted: Boolean(mcpReattach.attempted),
          reattached: Boolean(mcpReattach.reattached),
          degraded: !mcpReattach.reattached,
          reason: mcpReattach.reason || 'unknown',
          matched_item_text: mcpReattach.matchedItemText || null,
          menu_item_count: Number.isFinite(mcpReattach.menuItemCount) ? mcpReattach.menuItemCount : 0,
          entity_tag: mcpReattach.entityTag || null,
          filter_applied: Boolean(mcpReattach.filterApplied),
          elapsed_ms: Number.isFinite(mcpReattach.elapsedMs) ? mcpReattach.elapsedMs : null,
        });
      } else {
        await adapter.fillPrompt(page, prompt);
      }

      // 在不可逆 begin_send 持久门控前预检输入区发送按钮是否可见（仅在适配器支持预检时执行，兼容轻量单测 mock）：
      // 找不到可见发送按钮则在 permit 前干净退回 not_sent，绝不触发 POST_PERMIT_ERROR 冻锁整槽。
      await this._ensureSendButtonReadyBeforePermit(adapter, page);

      // 点击发送前一瞬执行两阶段持久门控：主路径附带 DOM 核验后的 observedRuntime，被拒绝不点击发送并立即关闭临时页
      const permit = await beforeClickSend({ observedRuntime });
      if (!isPermitGranted(permit)) {
        const deniedReason = permit?.reason || 'denied';
        const closeConfirmed = await this._safeClosePage(adapter, page, browser, { keepBrowserOnUnconfirmed: true });
        if (!closeConfirmed && !this.activePages.has(taskId) && page) {
          this.activePages.set(taskId, {
            slotId,
            cdpPort: browserInfo.cdpPort,
            actionKind,
            leaseGeneration,
            messageSeq,
            chatUrl: targetUrl,
            page,
            browser,
            openedAt: Date.now(),
            watcherTimer: null,
            watcherBusy: false,
            clickedApprovalKeys: new Map(),
          });
          this._emitEvent('dispatch_denied_page_close_unconfirmed', {
            task_id: taskId,
            slot_id: slotId,
            lease_generation: leaseGeneration,
            message_seq: messageSeq,
          }, 'warn');
        }
        this._emitEvent('dispatch_send_denied', {
          task_id: taskId,
          slot_id: slotId,
          lease_generation: leaseGeneration,
          message_seq: messageSeq,
          reason: deniedReason,
          page_closed: closeConfirmed,
        });
        return {
          sent: false,
          deniedReason,
          pageCloseConfirmed: closeConfirmed,
        };
      }

      if (typeof adapter.clickSend !== 'function') {
        throw new Error('当前页面适配器未实现 clickSend');
      }
      const sendResult = await adapter.clickSend(page);
      let rawChatUrl = (typeof sendResult === 'string' ? sendResult : sendResult?.chatUrl)
        || (await this._readPageUrl(adapter, page))
        || null;
      const baseUrl = this.config.geminiBaseUrl || DEFAULTS.GEMINI_BASE_URL;
      let finalChatUrl = actionKind === ACTION_KINDS.FOLLOW_UP
        ? (rawChatUrl || targetUrl)
        : (isSpecificChatUrl(rawChatUrl, baseUrl) ? rawChatUrl : null);

      // 发单后快速检测 Google 平台并发任务硬上限拒单（如「当前正在运行的任务过多（上限：15 个）」）：
      // 正常任务见 Stop 按钮或实质输出 0ms/首拍即退；确凿命中拒单则立即抛 PlatformTaskLimitError 秒关页释槽
      if (actionKind === ACTION_KINDS.NEW_CHAT && typeof adapter.inspectPlatformTaskLimit === 'function') {
        const checkWaitMs = Number(
          this.config.platformTaskLimitCheckWaitMs ?? DEFAULTS.PLATFORM_TASK_LIMIT_CHECK_WAIT_MS,
        );
        const limitCheck = await adapter.inspectPlatformTaskLimit(page, { waitMs: checkWaitMs }).catch(() => null);
        if (limitCheck?.detected === true) {
          if (!finalChatUrl) {
            const refreshedUrl = await this._readPageUrl(adapter, page).catch(() => null);
            if (isSpecificChatUrl(refreshedUrl, baseUrl)) {
              finalChatUrl = refreshedUrl;
            }
          }
          this._emitEvent('platform_task_limit_detected_post_send', {
            task_id: taskId,
            slot_id: slotId,
            lease_generation: leaseGeneration,
            message_seq: messageSeq,
            matched_by: limitCheck.matchedBy || null,
            title_matched: Boolean(limitCheck.titleMatched),
            response_length: Number(limitCheck.responseLength) || 0,
            has_chat_url: Boolean(finalChatUrl),
          });
          throw new PlatformTaskLimitError(
            'Gemini 平台返回并发任务上限拒单（上限：15 个），已中止占页并触发单槽冷却',
            {
              slotId,
              taskId,
              chatUrl: finalChatUrl,
              matchedBy: limitCheck.matchedBy || null,
              titleMatched: Boolean(limitCheck.titleMatched),
              responseLength: Number(limitCheck.responseLength) || 0,
              detectedAtStage: 'post_send',
              reason: limitCheck.reason || 'platform_task_limit_15',
            },
          );
        }
      }

      if (this.activePages.has(taskId)) {
        await this.releasePage(taskId);
      }

      const entry = {
        slotId,
        cdpPort: browserInfo.cdpPort,
        actionKind,
        leaseGeneration,
        messageSeq,
        chatUrl: finalChatUrl,
        page,
        browser,
        openedAt: Date.now(),
        watcherTimer: null,
        watcherBusy: false,
        platformTaskLimitReported: false,
        clickedApprovalKeys: new Map(),
      };
      this.activePages.set(taskId, entry);
      registered = true;
      this._startPageApprovalWatcher(taskId, entry);

      this._emitEvent('dispatch_sent', {
        task_id: taskId,
        slot_id: slotId,
        lease_generation: leaseGeneration,
        message_seq: messageSeq,
        action_kind: actionKind,
        ...(observedRuntime ? { observed_runtime: observedRuntime } : {}),
      });

      return {
        sent: true,
        chatUrl: finalChatUrl,
        observedRuntime,
        ...(mcpReattach ? { mcpReattach } : {}),
      };
    } catch (err) {
      if (!registered && page) {
        const closeConfirmed = await this._safeClosePage(adapter, page, browser, { keepBrowserOnUnconfirmed: true });
        if (err && typeof err === 'object') {
          err.pageCloseConfirmed = closeConfirmed;
        }
        if (!closeConfirmed) {
          // 任意异常路径下若临时页未证实关闭：严禁谎报 page_open=false 或遗弃成孤儿页，统一挂回 activePages 保持追踪与后续回收
          if (!this.activePages.has(taskId)) {
            this.activePages.set(taskId, {
              slotId,
              cdpPort: browserInfo.cdpPort,
              actionKind,
              leaseGeneration,
              messageSeq,
              chatUrl: targetUrl,
              page,
              browser,
              openedAt: Date.now(),
              watcherTimer: null,
              watcherBusy: false,
              clickedApprovalKeys: new Map(),
            });
          }
          const unconfirmedEvent = err instanceof FollowUpApprovalInterceptError
            ? 'follow_up_approval_page_close_unconfirmed'
            : (err instanceof PageGeneratingBusyError
              ? 'follow_up_busy_page_close_unconfirmed'
              : 'dispatch_error_page_close_unconfirmed');
          this._emitEvent(unconfirmedEvent, {
            task_id: taskId,
            slot_id: slotId,
            lease_generation: leaseGeneration,
            message_seq: messageSeq,
          }, 'warn');
        }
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

    // 在不可逆 begin_send 门控前预检输入区发送按钮可见性，缺失时以普通预发送错退回不冻槽
    await this._ensureSendButtonReadyBeforePermit(adapter, entry.page);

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
   * 采样指定槽位的 Gemini 官方用量页（纯数值 6 字段，零自由文本）：
   * - 默认 allowLaunch=false（自动顺风车模式）：仅当该槽 Chrome 本来活着才附着采样，绝不唤醒休眠浏览器；
   * - 仅当手动按需采样显式传 allowLaunch=true 时允许临时拉起，且 closeAfterIfLaunched=true 时采完立即关闭零残留；
   * - 任何读取或解析失败均静默降级返回 probed=false，绝不中断或暂停正常槽位调度。
   */
  async probeSlotUsage({
    slotId,
    allowLaunch = false,
    closeAfterIfLaunched = false,
    usageUrl = null,
    nowMs = null,
  } = {}) {
    const adapter = this._getAdapter();
    let browserInfo = null;
    let launchedTemporarily = false;

    if (typeof this.chromePool.getExistingSlotCdp === 'function') {
      browserInfo = await this.chromePool.getExistingSlotCdp(slotId).catch(() => null);
    }

    if (!browserInfo) {
      if (!allowLaunch) {
        return {
          probed: false,
          reason: 'browser_not_running',
          quotaObservation: null,
          launchedTemporarily: false,
        };
      }
      browserInfo = await this.chromePool.ensureSlotBrowser(slotId);
      launchedTemporarily = !browserInfo.reused;
    }

    if (typeof this.chromePool.acquireReadonly === 'function') {
      this.chromePool.acquireReadonly(slotId);
    }

    let page = null;
    let browser = null;
    try {
      const targetUrl = String(usageUrl || this.config.geminiUsageUrl || DEFAULTS.GEMINI_USAGE_URL).trim();
      const opened = await adapter.openPage({
        slotId,
        cdpPort: browserInfo.cdpPort,
        wsEndpoint: browserInfo.wsEndpoint,
        url: targetUrl,
        readonly: true,
        skipComposerWait: true,
      });
      page = opened && typeof opened === 'object' && 'page' in opened ? opened.page : opened;
      browser = opened && typeof opened === 'object' && 'browser' in opened ? opened.browser : null;

      let snapshot;
      if (typeof adapter.readUsagePage === 'function') {
        snapshot = await adapter.readUsagePage(page);
      } else {
        snapshot = await this._inspectPage(adapter, page);
      }

      const authCheck = checkPageForAuthOrChallenge(snapshot);
      if (authCheck.paused) {
        return {
          probed: false,
          reason: 'auth_or_challenge',
          quotaObservation: null,
          launchedTemporarily,
        };
      }

      const sampleNowMs = nowMs !== null && nowMs !== undefined && Number.isFinite(Number(nowMs)) && Number(nowMs) > 0
        ? Number(nowMs)
        : Date.now();
      const parsed = parseGeminiUsagePageText(snapshot?.usageText || snapshot?.bodyText || '', {
        nowMs: sampleNowMs,
        tierHints: snapshot?.tierHints || [],
      });
      if (!parsed) {
        return {
          probed: false,
          reason: 'usage_dom_not_parsed',
          quotaObservation: null,
          launchedTemporarily,
        };
      }

      return {
        probed: true,
        reason: 'ok',
        quotaObservation: parsed,
        launchedTemporarily,
      };
    } catch (err) {
      return {
        probed: false,
        reason: err?.code || 'probe_error',
        quotaObservation: null,
        launchedTemporarily,
      };
    } finally {
      await this._safeClosePage(adapter, page, browser);
      if (typeof this.chromePool.releaseReadonly === 'function') {
        this.chromePool.releaseReadonly(slotId);
      }
      if (launchedTemporarily && closeAfterIfLaunched && typeof this.chromePool.closeSlotBrowser === 'function') {
        await this.chromePool.closeSlotBrowser(slotId).catch(() => {});
      }
    }
  }

  /**
   * V2.1.2 / V2.2.1-B 静默审批与停笔忘交卷巡检（响应心跳 approval_probes）：
   * - 针对已早关页、本机存有 chat_url 的静默云端任务，临时打开页面检查活跃安全确认卡；
   * - 沙箱命令与自家 Superswarm Mcp 官方 12 工具分别受 allowAutoApprove 与 allowAutoApproveMcp 独立开关控制；
   * - 若页面无活跃确认卡（clear），再执行双拍稳态检查识别「网页已停笔/只写 Canvas 忘调 complete_task」，命中报 finished_without_complete；
   * - 扫完立即关闭标签页并回收临时拉起的 Chrome（0 残留），严禁向返回值或日志暴露命令正文、URL 或路径。
   */
  async probeTaskApproval({
    slotId,
    taskId,
    chatUrl,
    allowAutoApprove = false,
    allowAutoApproveMcp = false,
    allowAutoApproveBlacklist = false,
    allowLaunch = true,
    closeAfterIfLaunched = false,
    settleWaitMs = null,
    verifyWaitMs = null,
    idleVerifyWaitMs = null,
    postClickMinDwellMs = null,
    postClickMaxWaitMs = null,
    postClickGraceMs = null,
  } = {}) {
    if (!chatUrl || !String(chatUrl).trim()) {
      return {
        probed: false,
        outcome: null,
        approvalKind: null,
        toolName: null,
        reason: 'chat_url_missing',
        launchedTemporarily: false,
      };
    }
    if (this.hasActivePage(taskId)) {
      return {
        probed: false,
        outcome: null,
        approvalKind: null,
        toolName: null,
        reason: 'active_page_already_open',
        launchedTemporarily: false,
      };
    }

    const adapter = this._getAdapter();
    let browserInfo = null;
    let launchedTemporarily = false;

    if (typeof this.chromePool.getExistingSlotCdp === 'function') {
      browserInfo = await this.chromePool.getExistingSlotCdp(slotId).catch(() => null);
    }
    if (!browserInfo) {
      if (!allowLaunch) {
        return {
          probed: false,
          outcome: null,
          approvalKind: null,
          toolName: null,
          reason: 'browser_not_running',
          launchedTemporarily: false,
        };
      }
      browserInfo = await this.chromePool.ensureSlotBrowser(slotId);
      launchedTemporarily = !browserInfo.reused;
    }

    if (typeof this.chromePool.acquireReadonly === 'function') {
      this.chromePool.acquireReadonly(slotId);
    }

    let page = null;
    let browser = null;
    try {
      const opened = await adapter.openPage({
        slotId,
        cdpPort: browserInfo.cdpPort,
        wsEndpoint: browserInfo.wsEndpoint,
        url: String(chatUrl).trim(),
        taskId,
        readonly: true,
        skipComposerWait: true,
      });
      page = opened && typeof opened === 'object' && 'page' in opened ? opened.page : opened;
      browser = opened && typeof opened === 'object' && 'browser' in opened ? opened.browser : null;

      const snapshot = await this._inspectPage(adapter, page);
      const authCheck = checkPageForAuthOrChallenge(snapshot);
      if (authCheck.paused) {
        this.chromePool.pauseSlot(slotId, authCheck.pauseState, authCheck.reason);
        return {
          probed: false,
          outcome: null,
          approvalKind: null,
          toolName: null,
          reason: 'auth_or_challenge',
          launchedTemporarily,
        };
      }

      const checkRes = await this._inspectAndHandleApprovalOnPage(adapter, page, snapshot, {
        allowAutoApprove: Boolean(allowAutoApprove),
        allowAutoApproveMcp: Boolean(allowAutoApproveMcp),
        allowAutoApproveBlacklist: Boolean(allowAutoApproveBlacklist),
        settleWaitMs: Number(settleWaitMs ?? this.config.approvalProbeSettleWaitMs ?? DEFAULTS.APPROVAL_PROBE_SETTLE_WAIT_MS),
        verifyWaitMs: Number(verifyWaitMs ?? this.config.approvalClickVerifyWaitMs ?? DEFAULTS.APPROVAL_CLICK_VERIFY_WAIT_MS),
        postClickMinDwellMs: Number(postClickMinDwellMs ?? this.config.approvalPostClickMinDwellMs ?? DEFAULTS.APPROVAL_POST_CLICK_MIN_DWELL_MS),
        postClickMaxWaitMs: Number(postClickMaxWaitMs ?? this.config.approvalPostClickMaxWaitMs ?? DEFAULTS.APPROVAL_POST_CLICK_MAX_WAIT_MS),
        postClickGraceMs: Number(postClickGraceMs ?? this.config.approvalPostSettleGraceMs ?? DEFAULTS.APPROVAL_POST_SETTLE_GRACE_MS),
      });

      let idleDecision = null;
      if (checkRes.outcome === APPROVAL_OUTCOMES.CLEAR) {
        if (typeof adapter.inspectCompletionReadiness === 'function') {
          idleDecision = await adapter.inspectCompletionReadiness(page, {
            idleVerifyWaitMs: Number(idleVerifyWaitMs ?? this.config.approvalIdleVerifyWaitMs ?? DEFAULTS.APPROVAL_IDLE_VERIFY_WAIT_MS),
          });
        } else if (snapshot && snapshot.completionReadiness && typeof snapshot.completionReadiness === 'object') {
          const cr = snapshot.completionReadiness;
          const hasPairFields = Object.prototype.hasOwnProperty.call(cr, 'firstSnap') || Object.prototype.hasOwnProperty.call(cr, 'secondSnap');
          idleDecision = classifyIdleWithoutComplete(
            hasPairFields
              ? { firstSnap: cr.firstSnap ?? null, secondSnap: cr.secondSnap ?? null }
              : { firstSnap: cr, secondSnap: cr },
          );
        }
        if (
          idleDecision &&
          (idleDecision.outcome === APPROVAL_OUTCOMES.FINISHED_WITHOUT_COMPLETE ||
            idleDecision.outcome === APPROVAL_OUTCOMES.PLATFORM_TRANSIENT_ERROR ||
            idleDecision.outcome === APPROVAL_OUTCOMES.POLICY_REFUSAL)
        ) {
          return {
            probed: true,
            outcome: idleDecision.outcome,
            approvalKind: null,
            clearReason: null,
            toolName: null,
            clicked: false,
            verifiedBy: null,
            reason: idleDecision.reason || 'page_idle_without_complete',
            launchedTemporarily,
          };
        }
      }

      const resolvedClearReason =
        checkRes.outcome === APPROVAL_OUTCOMES.CLEAR &&
        idleDecision?.clearReason === APPROVAL_CLEAR_REASONS.GENERATING
          ? APPROVAL_CLEAR_REASONS.GENERATING
          : null;
      const resolvedReason =
        checkRes.outcome === APPROVAL_OUTCOMES.CLEAR && idleDecision?.reason
          ? idleDecision.reason
          : checkRes.reason;

      return {
        probed: true,
        outcome: checkRes.outcome,
        approvalKind: checkRes.approvalKind,
        clearReason: resolvedClearReason,
        toolName: checkRes.toolName || null,
        clicked: Boolean(checkRes.clicked),
        verifiedBy: checkRes.verifiedBy || null,
        rpcSettleReason: checkRes.rpcSettleReason ?? null,
        postSettledCount: Number.isInteger(checkRes.postSettledCount) ? checkRes.postSettledCount : 0,
        postClickDwellMs: Number.isFinite(Number(checkRes.postClickDwellMs)) ? checkRes.postClickDwellMs : null,
        reason: resolvedReason,
        launchedTemporarily,
      };
    } catch (err) {
      return {
        probed: false,
        outcome: null,
        approvalKind: null,
        toolName: null,
        reason: err?.code || 'approval_probe_error',
        launchedTemporarily,
      };
    } finally {
      await this._safeClosePage(adapter, page, browser);
      if (typeof this.chromePool.releaseReadonly === 'function') {
        this.chromePool.releaseReadonly(slotId);
      }
      if (launchedTemporarily && closeAfterIfLaunched && typeof this.chromePool.closeSlotBrowser === 'function') {
        await this.chromePool.closeSlotBrowser(slotId).catch(() => {});
      }
    }
  }

  _startPageApprovalWatcher(taskId, entry) {
    const adapter = this._getAdapter();
    if (!adapter || typeof adapter.dismissTaskOnboardingAndApproveTools !== 'function') {
      return;
    }
    this._stopPageApprovalWatcher(entry);
    const intervalMs = Math.max(250, Number(this.config.approvalWatcherIntervalMs) || 2000);
    const timer = setInterval(async () => {
      if (this.activePages.get(taskId) !== entry) {
        this._stopPageApprovalWatcher(entry);
        return;
      }
      if (entry.watcherBusy) return;
      if (entry.page && typeof entry.page.isClosed === 'function' && entry.page.isClosed()) {
        // 死页自动自愈回收：先同步完成停表、摘除 activePages、释槽与通知引擎，最后再异步断开 browser CDP 句柄，彻底杜绝跨 await TOCTOU 误释新任务槽位
        this._stopPageApprovalWatcher(entry);
        if (this.activePages.get(taskId) === entry) {
          this.activePages.delete(taskId);
        }
        if (entry.slotId && typeof this.chromePool?.markSlotIdle === 'function') {
          this.chromePool.markSlotIdle(entry.slotId, taskId);
        }
        this._emitEvent('active_page_closed_externally', {
          task_id: taskId,
          slot_id: entry.slotId,
        }, 'warn');
        try {
          this._onActivePageClosedExternally?.({
            taskId,
            slotId: entry.slotId,
            leaseGeneration: entry.leaseGeneration,
          });
        } catch {
          // 回调异常不得影响后续断连清理
        }
        if (entry.browser && typeof entry.browser.close === 'function') {
          await withCloseTimeout(entry.browser.close(), PAGE_CLOSE_STEP_TIMEOUT_MS);
        }
        return;
      }
      entry.watcherBusy = true;
      try {
        const sandboxSwitchEnabled = Boolean(this.config.autoApproveSandboxRunCommand);
        const mcpSwitchEnabled = Boolean(this.config.autoApproveSuperswarmMcpTool);
        const blacklistSwitchEnabled = Boolean(this.config.autoApproveBlacklistMode);
        const maxPerTask = Number(this.config.maxAutoApprovalsPerTask ?? DEFAULTS.MAX_AUTO_APPROVALS_PER_TASK);
        const localCount = Number(entry.watcherMcpApprovedCount || 0);
        const checkKindAllowed = (kind, switchEnabled) => {
          if (!switchEnabled) return false;
          if (this._mcpAutoApprovalPolicy?.canApproveKind) {
            return Boolean(this._mcpAutoApprovalPolicy.canApproveKind(taskId, kind));
          }
          if (kind === APPROVAL_KINDS.SUPERSWARM_MCP_TOOL && this._mcpAutoApprovalPolicy?.canApprove) {
            return Boolean(this._mcpAutoApprovalPolicy.canApprove(taskId));
          }
          return maxPerTask > 0 && localCount < maxPerTask;
        };
        const allowBlacklistCards = checkKindAllowed(APPROVAL_KINDS.CLOUD_TOOL_ACTION, blacklistSwitchEnabled);
        const allowToolCards = checkKindAllowed(APPROVAL_KINDS.SUPERSWARM_MCP_TOOL, mcpSwitchEnabled || blacklistSwitchEnabled);
        const allowSandboxCards = checkKindAllowed(APPROVAL_KINDS.SANDBOX_RUN_COMMAND, sandboxSwitchEnabled || blacklistSwitchEnabled);
        const actions = await adapter.dismissTaskOnboardingAndApproveTools(entry.page, {
          clickedKeys: entry.clickedApprovalKeys,
          allowOnboarding: true,
          allowToolCards,
          allowSandboxCards,
          allowBlacklistCards,
          retryCooldownMs: Number(this.config.approvalRetryCooldownMs) || 8000,
        });
        if (this.activePages.get(taskId) !== entry) {
          this._stopPageApprovalWatcher(entry);
          return;
        }
        for (const act of actions || []) {
          if (act.kind === 'task_onboarding') {
            this._emitEvent('task_onboarding_accepted', {
              task_id: taskId,
              slot_id: entry.slotId,
              button: act.buttonText,
              resent: Boolean(act.resent),
            });
          } else if (act.kind === 'mcp_tool_permission') {
            entry.watcherMcpApprovedCount = Number(entry.watcherMcpApprovedCount || 0) + 1;
            const autoCount = this._mcpAutoApprovalPolicy?.recordApproved
              ? this._mcpAutoApprovalPolicy.recordApproved(taskId)
              : entry.watcherMcpApprovedCount;
            this._emitEvent('mcp_tool_permission_approved', {
              task_id: taskId,
              slot_id: entry.slotId,
              tool_name: act.toolName,
              button: act.buttonText,
              mode: act.reason,
              auto_approval_count: autoCount,
            });
          } else if (act.kind === 'approval_card') {
            entry.watcherMcpApprovedCount = Number(entry.watcherMcpApprovedCount || 0) + 1;
            const autoCount = this._mcpAutoApprovalPolicy?.recordApproved
              ? this._mcpAutoApprovalPolicy.recordApproved(taskId)
              : entry.watcherMcpApprovedCount;
            this._emitEvent('active_page_approval_auto_approved', {
              task_id: taskId,
              slot_id: entry.slotId,
              approval_kind: act.approvalKind || null,
              button: act.buttonText,
              mode: act.reason,
              auto_approval_count: autoCount,
            });
          }
        }
        if (!entry.chatUrl) {
          const maybeUrl = await this._readPageUrl(adapter, entry.page).catch(() => null);
          if (this.activePages.get(taskId) !== entry) {
            this._stopPageApprovalWatcher(entry);
            return;
          }
          const baseUrl = this.config.geminiBaseUrl || DEFAULTS.GEMINI_BASE_URL;
          if (isSpecificChatUrl(maybeUrl, baseUrl)) {
            entry.chatUrl = maybeUrl;
            try {
              this._onChatUrlObserved?.({
                taskId,
                slotId: entry.slotId,
                chatUrl: maybeUrl,
              });
            } catch {
              // 忽略回写回调异常
            }
          }
        }
        // 等待认领阶段兜底检测：若平台 15 并发拒单晚于发单后 2.5s 才渲染落地，活跃页观察器立即秒检触发速败关页
        if (
          entry.actionKind === ACTION_KINDS.NEW_CHAT &&
          !entry.platformTaskLimitReported &&
          typeof this._onPlatformTaskLimitObserved === 'function' &&
          typeof adapter.inspectPlatformTaskLimit === 'function'
        ) {
          const limitCheck = await adapter.inspectPlatformTaskLimit(entry.page, { waitMs: 0 }).catch(() => null);
          if (this.activePages.get(taskId) !== entry) {
            this._stopPageApprovalWatcher(entry);
            return;
          }
          if (limitCheck?.detected === true) {
            entry.platformTaskLimitReported = true;
            this._stopPageApprovalWatcher(entry);
            try {
              this._onPlatformTaskLimitObserved({
                taskId,
                slotId: entry.slotId,
                leaseGeneration: entry.leaseGeneration,
                messageSeq: entry.messageSeq ?? 0,
                chatUrl: entry.chatUrl || null,
                matchedBy: limitCheck.matchedBy || null,
                titleMatched: Boolean(limitCheck.titleMatched),
                responseLength: Number(limitCheck.responseLength) || 0,
                detectedAtStage: 'active_watcher',
              });
            } catch {
              // 回调异常不得影响观察器清理
            }
          }
        }
      } catch {
        // 观察器巡检异常不影响主执行状态机
      } finally {
        entry.watcherBusy = false;
      }
    }, intervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    entry.watcherTimer = timer;
  }

  _stopPageApprovalWatcher(entry) {
    if (entry && entry.watcherTimer) {
      clearInterval(entry.watcherTimer);
      entry.watcherTimer = null;
    }
    if (entry && entry.clickedApprovalKeys && typeof entry.clickedApprovalKeys.clear === 'function') {
      entry.clickedApprovalKeys.clear();
    }
  }

  /**
   * 关页前最后一次只读抓取活跃页的真实具体会话 URL（/app/<thread>），防止异步路由刚落地即被早关页错过。
   */
  async captureActiveChatUrl(taskId) {
    const entry = this.activePages.get(taskId);
    if (!entry) return null;
    if (entry.chatUrl) return entry.chatUrl;
    const adapter = this._getAdapter();
    const baseUrl = this.config.geminiBaseUrl || DEFAULTS.GEMINI_BASE_URL;
    const rawUrl = await this._readPageUrl(adapter, entry.page).catch(() => null);
    if (isSpecificChatUrl(rawUrl, baseUrl)) {
      entry.chatUrl = rawUrl;
      return rawUrl;
    }
    return null;
  }

  /**
   * 优雅释放单个任务的活跃标签页（单飞防重入 + 身份校验防误删新页 + 严守 !closeConfirmed 永不谎报 false）。
   */
  async releasePage(taskId) {
    const entry = this.activePages.get(taskId);
    if (!entry) {
      return false;
    }
    if (entry._closingPromise) {
      return entry._closingPromise;
    }
    const closing = (async () => {
      this._stopPageApprovalWatcher(entry);
      const adapter = this._getAdapter();
      const closeConfirmed = await this._safeClosePage(adapter, entry.page, entry.browser, {
        keepBrowserOnUnconfirmed: true,
      });

      // 只要 _safeClosePage 未证实关闭（绝不再依赖可能被 browserClosed() 污染的 page.isClosed()），一律保留占用并告警
      if (!closeConfirmed) {
        this._emitEvent('page_release_close_unconfirmed', {
          task_id: taskId,
          slot_id: entry.slotId,
        }, 'warn');
        return false;
      }

      if (this.activePages.get(taskId) === entry) {
        this.activePages.delete(taskId);
      }
      this._emitEvent('page_released', {
        task_id: taskId,
        slot_id: entry.slotId,
      });
      return true;
    })();
    entry._closingPromise = closing;
    try {
      return await closing;
    } finally {
      if (entry._closingPromise === closing) {
        entry._closingPromise = null;
      }
    }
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

  /**
   * 点击发送前门控前置预检：仅在适配器提供 ensureSendButtonReady 或 _locateSendButton 时执行，
   * 不破坏仅 mock fillPrompt/clickSend 的轻量单测适配器；预检失败时于 beforeClickSend 前抛出普通预发送错误。
   */
  async _ensureSendButtonReadyBeforePermit(adapter, page) {
    if (typeof adapter?.ensureSendButtonReady === 'function') {
      await adapter.ensureSendButtonReady(page, { timeoutMs: 3500 });
      return;
    }
    if (typeof adapter?._locateSendButton === 'function') {
      if (typeof adapter._dismissBlockingOverlayBackdrop === 'function') {
        await adapter._dismissBlockingOverlayBackdrop(page).catch(() => {});
      }
      const sendBtn = await adapter._locateSendButton(page, { timeoutMs: 3500 });
      if (!sendBtn) {
        throw new Error('发送前预检失败：未在输入区找到可见的发送按钮（已排除侧边栏、菜单触发器及停止按钮）');
      }
    }
  }
}
