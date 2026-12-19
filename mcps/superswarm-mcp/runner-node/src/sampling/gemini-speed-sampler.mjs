/**
 * SuperSwarm V2.2 Gemini 网页端无侵入双锚流式测速采样器（渠道 B）。
 * - 零逆向解析 Google 私有响应正文，仅借单页 CDP Network.enable 抓 StreamGenerate POST 网络时间边界；
 * - 兼容 Gemini 2026 新版 declared-route-island-page（section[data-test-id="model-response"]）与旧版 model-response DOM；
 * - 调用 Page.setWebLifecycleState('active') + Emulation.setFocusEmulationEnabled(true) 解除后台标签 1Hz 节流；
 * - 严守模式/模型 DOM 实核不伪造、原文 try/finally 内存清零不落盘、全清理步骤超时保护、Target.closeTarget 优先于 browser.close() 与 0 残留。
 */

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  DEFAULTS,
  GEMINI_MODELS,
  GEMINI_MODES,
  SAMPLE_OUTCOMES,
  SAMPLE_SKIP_OR_ERROR_REASONS,
  SPEED_SAMPLE_DEFAULTS,
} from '../constants.mjs';
import {
  ModelUnavailableError,
  PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN,
  PROMO_BANNER_POSITIVE_PATTERN,
  checkPageForAuthOrChallenge,
  isBenignPromoNoticeText,
  normalizeEffortLabel,
  normalizeEffortRequest,
  normalizeModeLabel,
  normalizeModelLabel,
  resolveRequestedGeminiModel,
} from '../browser/gemini-driver.mjs';
import {
  buildNonCompletedSampleReport,
  buildSpeedSamplePrompt,
  computeStreamingMetrics,
} from './speed-metrics.mjs';

const PROD_STREAM_URL_PATTERN = /(?:assistant\.lamda\.BardFrontendService\/StreamGenerate|[:/]StreamGenerate(?:Content)?|[:/]GenerateContent)(?:[/?;#]|$)/i;
const LOCAL_MOCK_STREAM_URL_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-stream-generate(?:\?|$)/i;
const LOCAL_MOCK_FALLBACK_STREAM_URL_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-island-fallback-stream(?:\?|$)/i;
const GEMINI_FALLBACK_STREAM_HOST_PATTERN =
  /^https:\/\/(?:(?:[a-z0-9-]+\.)?gemini\.google\.com|(?:[a-z0-9-]+\.)?clients6\.google\.com|(?:[a-z0-9-]+\.)?googleapis\.com)\//i;
const GEMINI_NON_STREAM_NOISE_URL_PATTERN =
  /(?:\/batchexecute(?:[/?#]|$)|\/log(?:[/?#]|$)|\/logimpressions|\/jserror|\/cspreport|\/analytics|\/telemetry|\/metrics|\/heartbeat|\/ping(?:[/?#]|$)|\/suggestions|\/autocomplete|play\.google\.com|play\.googleapis\.com|ogs\.google\.com|accounts\.google\.com|gstatic\.com|waa-pa\.clients6\.google\.com|people-pa\.clients6\.google\.com|peoplestack-pa\.clients6\.google\.com|addons-pa\.clients6\.google\.com|signaler-pa\.clients6\.google\.com|appsgrowthpromo-pa\.clients6\.google\.com|feedback-pa\.clients6\.google\.com|notifications-pa\.clients6\.google\.com|jnn-pa\.googleapis\.com|firebaselogging-pa\.googleapis\.com|optimizationguide-pa\.googleapis\.com|clientservices\.googleapis\.com|chromewebstore|safebrowsing|firebaseinstallations|googleusercontent\.com)/i;
const ALLOWED_STREAM_RESOURCE_TYPES = new Set(['', 'Fetch', 'XHR', 'EventSource', 'Other']);
const FALLBACK_STREAM_MIN_CHUNKS = 3;
const FALLBACK_STREAM_SSE_MIN_CHUNKS = 1;
const FALLBACK_STREAM_MIN_DURATION_MS = 600;
const FALLBACK_STREAM_MIN_BYTES = 2048;
const FALLBACK_STREAM_SSE_MIN_BYTES = 1024;
const FALLBACK_STREAM_COALESCED_MIN_BYTES = 4096;
const FALLBACK_STREAM_COALESCED_MIN_DURATION_MS = 1500;
const STREAMING_MIME_PATTERN =
  /(?:text\/event-stream|application\/x-ndjson|application\/stream\+json|application\/grpc-web)/i;
const RATE_LIMIT_TEXT_PATTERN = /(?:too many requests|rate limit|quota exceeded|try again later|请求过于频繁|请求过多|(?:已?达到?|超出).{0,24}(?:上限|限额|限制|配额)|暂时无法处理|\b429\b)/i;
const ANSWER_RATE_LIMIT_PATTERN =
  /(?:too many requests|rate limit|quota exceeded|reached (?:your|the) .{0,40}limit|limit\s+reached|hit (?:your|the) .{0,30}limit|usage limit|capacity limit|try again in \d+|请求过于频繁|请求过多|(?:已?达到?|超出).{0,24}(?:上限|限额|限制|配额)|配额不足|用量已满|次数已用完|配额已用完|\b429\b)/i;
const ANSWER_AUTH_REQUIRED_PATTERN =
  /(?:please sign in|sign in to continue|session expired|请先登录|请重新登录|登录已过期)/i;
const ANSWER_PLATFORM_ERROR_PATTERN =
  /(?:something went wrong|(?:an? )?(?:unknown |unexpected )?error occurred|there was an error|unable to (?:process|generate|complete|respond)|(?:couldn't|cannot|can't) (?:process|generate|answer|respond|complete)|service (?:is )?(?:temporarily )?unavailable|try again later|出了点问题|发生了?错误|出错了|系统繁忙|服务暂时不可用|暂时无法(?:处理|回答|响应|生成|完成)|无法生成回复|生成失败|请稍[后候](?:再试|重试))/i;
const WEAK_SHORT_DONE_WAIT_MS = 6000;
const WEAK_SHORT_ANSWER_CHAR_THRESHOLD = 120;
const CLEANUP_TIMEOUT_MS = 1500;

export function isMatchingStreamUrl(rawUrl) {
  const url = String(rawUrl || '');
  if (LOCAL_MOCK_STREAM_URL_PATTERN.test(url)) return true;
  if (!GEMINI_FALLBACK_STREAM_HOST_PATTERN.test(url)) return false;
  if (GEMINI_NON_STREAM_NOISE_URL_PATTERN.test(url)) return false;
  return PROD_STREAM_URL_PATTERN.test(url);
}

export function isFallbackStreamCandidateUrl(rawUrl) {
  const url = String(rawUrl || '');
  if (LOCAL_MOCK_FALLBACK_STREAM_URL_PATTERN.test(url)) return true;
  if (!GEMINI_FALLBACK_STREAM_HOST_PATTERN.test(url)) return false;
  if (GEMINI_NON_STREAM_NOISE_URL_PATTERN.test(url)) return false;
  return true;
}

/**
 * 识别 Gemini 未弹警报栏却直接把限流/报错短句吐成回答正文的场景（防 24~27 字误判 completed）。
 * - 命中本次 runNonce 或长度超 260 字的正常技术长文一律放行；
 * - Google 正向促销文案一律不当作限流。
 */
export function classifySpeedAnswerErrorOrRateLimit(rawText, { runNonce = '' } = {}) {
  const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const normalizedNonce = String(runNonce || '').trim();
  if (normalizedNonce && text.toUpperCase().includes(normalizedNonce.toUpperCase())) {
    return null;
  }
  const charCount = Array.from(text).length;
  if (charCount > 260) {
    return null;
  }
  if (isBenignPromoNoticeText(text)) {
    return null;
  }
  if (ANSWER_RATE_LIMIT_PATTERN.test(text)) {
    return {
      outcome: SAMPLE_OUTCOMES.FAILED,
      reason: SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED,
      category: 'answer_rate_limit',
    };
  }
  if (ANSWER_AUTH_REQUIRED_PATTERN.test(text)) {
    return {
      outcome: SAMPLE_OUTCOMES.FAILED,
      reason: SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED,
      category: 'answer_auth_required',
    };
  }
  if (ANSWER_PLATFORM_ERROR_PATTERN.test(text)) {
    return {
      outcome: SAMPLE_OUTCOMES.FAILED,
      reason: SAMPLE_SKIP_OR_ERROR_REASONS.NETWORK_ERROR,
      category: 'answer_platform_error',
    };
  }
  return null;
}

/**
 * 在主 StreamGenerate URL 未命中时，从已完成与在途（HTTP/2 keep-alive 尚未发 loadingFinished）候选流中
 * 按严格 2xx + 体积/分块/耗时 + 正文跨度覆盖重叠规则统一打分挑选最可信的流式 POST 锚点。
 */
export function selectFallbackStreamAnchor({
  completedFallbacks = [],
  inflightFallbacks = [],
  tSendClickNodeMs,
  tAnswerAbsNodeMs = null,
  tDomEndAbsNodeMs = null,
} = {}) {
  const getEndMs = (fb) => (
    Number.isFinite(fb?.tNetEndNodeMs)
      ? fb.tNetEndNodeMs
      : (Number.isFinite(fb?.tNetLastDataNodeMs) ? fb.tNetLastDataNodeMs : null)
  );

  const isQualified = (fb) => {
    if (!fb || !Number.isFinite(fb.tReqNodeMs)) return false;
    if (fb.httpStatus === null || fb.httpStatus === undefined || fb.httpStatus < 200 || fb.httpStatus >= 300) {
      return false;
    }
    const endMs = getEndMs(fb);
    if (endMs === null) return false;
    const durationMs = endMs - fb.tReqNodeMs;
    if (durationMs < FALLBACK_STREAM_MIN_DURATION_MS) return false;

    const isStreamingMime = STREAMING_MIME_PATTERN.test(String(fb.mimeType || ''));
    const chunks = Number(fb.dataChunks || 0);
    const bytes = Number(fb.totalBytes || 0);
    const meetsPayload =
      (isStreamingMime && ((chunks >= FALLBACK_STREAM_SSE_MIN_CHUNKS && bytes >= FALLBACK_STREAM_SSE_MIN_BYTES) || bytes >= FALLBACK_STREAM_MIN_BYTES)) ||
      (chunks >= FALLBACK_STREAM_MIN_CHUNKS && bytes >= FALLBACK_STREAM_MIN_BYTES) ||
      (bytes >= FALLBACK_STREAM_COALESCED_MIN_BYTES && durationMs >= FALLBACK_STREAM_COALESCED_MIN_DURATION_MS);
    if (!meetsPayload) return false;

    if (Number.isFinite(tSendClickNodeMs)) {
      if (fb.tReqNodeMs < tSendClickNodeMs - 200 || fb.tReqNodeMs > tSendClickNodeMs + 6000) {
        return false;
      }
    }
    if (Number.isFinite(tAnswerAbsNodeMs)) {
      if (fb.tReqNodeMs > tAnswerAbsNodeMs + 500) return false;
      if (endMs < tAnswerAbsNodeMs - 500) return false;
    }
    if (Number.isFinite(tDomEndAbsNodeMs)) {
      if (endMs > tDomEndAbsNodeMs + 10000) return false;
      // 正文跨度 >= 3s 时，要求网络流至少覆盖一半以上正文吐字期，彻底杜绝首字刚出就结束的短一元 RPC 造假巨额 render_lag_ms
      if (Number.isFinite(tAnswerAbsNodeMs)) {
        const answerSpanMs = tDomEndAbsNodeMs - tAnswerAbsNodeMs;
        if (answerSpanMs >= 3000 && endMs < tAnswerAbsNodeMs + answerSpanMs * 0.5) {
          return false;
        }
      }
    }
    return true;
  };

  // 合并已完成与在途 keep-alive 候选统一打分，不再让 1KB 短已完成包碾压 50KB 长流
  const combined = [
    ...(Array.isArray(completedFallbacks) ? completedFallbacks : []),
    ...(Array.isArray(inflightFallbacks) ? inflightFallbacks : []),
  ].filter(isQualified);

  if (combined.length === 0) return null;

  combined.sort((a, b) => {
    const aEnd = getEndMs(a) ?? 0;
    const bEnd = getEndMs(b) ?? 0;
    if (Number.isFinite(tDomEndAbsNodeMs)) {
      const aBucket = Math.floor(Math.abs(tDomEndAbsNodeMs - aEnd) / 1500);
      const bBucket = Math.floor(Math.abs(tDomEndAbsNodeMs - bEnd) / 1500);
      if (aBucket !== bBucket) return aBucket - bBucket;
    }
    const bytesDiff = (b.totalBytes || 0) - (a.totalBytes || 0);
    if (bytesDiff !== 0) return bytesDiff;
    const chunkDiff = (b.dataChunks || 0) - (a.dataChunks || 0);
    if (chunkDiff !== 0) return chunkDiff;
    const aStream = STREAMING_MIME_PATTERN.test(String(a.mimeType || '')) ? 1 : 0;
    const bStream = STREAMING_MIME_PATTERN.test(String(b.mimeType || '')) ? 1 : 0;
    return bStream - aStream;
  });

  return combined[0] || null;
}

function clampDurationSec(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return SPEED_SAMPLE_DEFAULTS.DEFAULT_MAX_DURATION_SEC;
  return Math.max(
    SPEED_SAMPLE_DEFAULTS.MIN_MAX_DURATION_SEC,
    Math.min(SPEED_SAMPLE_DEFAULTS.MAX_MAX_DURATION_SEC, Math.round(num)),
  );
}

function withTimeout(promise, timeoutMs = CLEANUP_TIMEOUT_MS, fallbackValue = null) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve(promise).catch(() => fallbackValue),
    timeoutPromise,
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function sleepMs(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function classifyCatchReason(err) {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || '').toLowerCase();
  if (code.includes('rate_limit') || /\b429\b/.test(msg) || msg.includes('rate limit')) {
    return SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED;
  }
  if (code.includes('auth') || code.includes('reauth') || code.includes('challenge')) {
    return SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED;
  }
  if (code.includes('timeout') || msg.includes('timeout')) {
    return SAMPLE_SKIP_OR_ERROR_REASONS.TIMEOUT;
  }
  if (
    code.includes('network') ||
    msg.includes('err_connection') ||
    msg.includes('err_timed_out') ||
    msg.includes('err_network') ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up') ||
    msg.includes('net::err_')
  ) {
    return SAMPLE_SKIP_OR_ERROR_REASONS.NETWORK_ERROR;
  }
  if (code.includes('dom') || msg.includes('selector') || msg.includes('composer') || msg.includes('发送按钮')) {
    return SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR;
  }
  return SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN;
}

/**
 * 注入到临时采样页内的纯只读双区（思考头 + 净化正文）轻量流式观测安装脚本。
 * - 同时兼容新版 section[data-test-id="model-response"]（StyleX Island）与旧版 <model-response>；
 * - 思考头检测排除静态占位（含 Unicode 省略号 … 与图标字形）、不硬编码 idx===0、不因展开含 <p> 退回当正文；
 * - 正文提取遍历原 DOM 跳过不可见/隐藏/sr-only/按钮/toolbar/status/svg/思考区，支持 leading+trailing 节流防首字 50ms 虚高；
 * - 截断按钮「继续生成」排除弹窗，裸 429 严格边界匹配 \b429\b，hasToolbar 校验可见性。
 */
export function installInPageStreamProbeScript({
  baselineResponseCount,
  throttleMs,
  runNonce = '',
  promoPositivePatternSource = '',
  promoExclusionPatternSource = '',
}) {
  const PLACEHOLDER_RE = /^(?:正在思考|正在深度思考|深度思考中|思考中|思考过程|显示思考过程|隐藏思考过程|显示思路|隐藏思路|展开思路|收起思路|展示思路|思考用时[\s\d.秒s]*|正在生成|正在分析|thinking|show thinking|hide thinking|show thought process|hide thought process|thinking process|thought process|analyzing|reasoning|thought for [\d.\s]+(?:s|sec|seconds?))(?:[.。\u2026]*)$/i;
  const CONTINUE_BTN_RE = /^(?:继续生成|continue generating)$/i;
  const RATE_LIMIT_RE = /(?:too many requests|rate limit|quota exceeded|请求过于频繁|达到.*上限|\b429\b)/i;
  const THOUGHT_HINT_RE = /(?:思考|思路|推理|thought|thinking|reason)/i;
  const ACTION_BTN_RE = /^(?:导出|分享|上一版本|下一版本|显示更多选项|来源(?:\s*\(\d+\))?|查看其他草稿|export|share|more|sources(?:\s*\(\d+\))?|show drafts)$/i;
  const normalizedRunNonce = String(runNonce || '').trim().toUpperCase();
  const hasRunNonceIn = (raw) => Boolean(normalizedRunNonce && String(raw || '').toUpperCase().includes(normalizedRunNonce));
  const promoPosRe = promoPositivePatternSource ? new RegExp(promoPositivePatternSource, 'i') : null;
  const promoExclRe = promoExclusionPatternSource ? new RegExp(promoExclusionPatternSource, 'i') : null;
  const isBenignPromo = (raw) => {
    if (!promoPosRe) return false;
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!text) return false;
    if (promoExclRe && promoExclRe.test(text)) return false;
    return promoPosRe.test(text);
  };

  const queryResponses = () => {
    const modern = Array.from(document.querySelectorAll('[data-test-id="model-response"]'));
    if (modern.length > 0) return modern;
    return Array.from(document.querySelectorAll('model-response'));
  };

  const isVisibleEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (
        cur.hasAttribute('hidden') ||
        cur.getAttribute('aria-hidden') === 'true' ||
        cur.classList?.contains('cdk-visually-hidden') ||
        cur.classList?.contains('sr-only')
      ) {
        return false;
      }
      const st = window.getComputedStyle(cur);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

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
    if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
      return true;
    }
    return false;
  };

  const stripIconWords = (raw) =>
    String(raw || '')
      .replace(/\b(?:keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|more_horiz|content_copy|thumb_up|thumb_down|spark|auto_awesome|progress_activity|chevron_right|chevron_left)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

  const extractCleanElementLabel = (el) => {
    if (!el) return '';
    const clone = el.cloneNode(true);
    for (const junk of clone.querySelectorAll('mat-icon, gem-icon, svg, [aria-hidden="true"], .cdk-visually-hidden, .sr-only, script, style')) {
      junk.remove();
    }
    return stripIconWords(clone.textContent || '');
  };

  const extractVisibleBlockText = (el) => {
    if (!el || isHiddenSelf(el)) return '';
    const pieces = [];
    const walkVis = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const val = node.nodeValue || '';
        if (val) pieces.push(val);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'mat-icon' || tag === 'gem-icon' || tag === 'noscript') return;
      if (isHiddenSelf(node)) return;
      for (let c = node.firstChild; c; c = c.nextSibling) {
        walkVis(c);
      }
    };
    walkVis(el);
    return stripIconWords(pieces.join(' '));
  };

  const knownThoughtEls = new WeakSet();

  const isThoughtContainer = (el, idx, totalChildren) => {
    if (!el || el.nodeType !== 1) return false;
    if (knownThoughtEls.has(el)) return true;
    const tag = el.tagName.toLowerCase();
    if (tag === 'model-thoughts') {
      knownThoughtEls.add(el);
      return true;
    }
    const dtid = (el.getAttribute('data-test-id') || '').toLowerCase();
    if (dtid.includes('thought')) {
      knownThoughtEls.add(el);
      return true;
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'toolbar' || role === 'status') return false;
    if (el.matches('[data-test-id="confirmation-action-card"], remy-confirmation-card-v2')) return false;

    const expBtn = el.querySelector(':scope > button[aria-expanded], :scope > div > button[aria-expanded], :scope > div > div > button[aria-expanded]');
    if (!expBtn) return false;
    const btnLabel = extractCleanElementLabel(expBtn);
    const btnAria = stripIconWords(expBtn.getAttribute('aria-label') || '');
    const visibleProseNodes = Array.from(
      el.querySelectorAll('p, li, h1, h2, h3, h4, pre, table, [data-test-id="confirmation-action-card"], remy-confirmation-card-v2'),
    ).filter((n) => isVisibleEl(n));
    const hasVisibleProse = visibleProseNodes.length > 0;
    // 明确思考语义：确认 el 不是外层混合包裹了独立正文兄弟块的 wrapper 后永久记忆（展开态内部含 <p>/<li> 仍判思考块，绝不翻脸混入正文）
    if (THOUGHT_HINT_RE.test(btnLabel) || THOUGHT_HINT_RE.test(btnAria)) {
      const btnSectionRoot = expBtn.parentElement && expBtn.parentElement !== el ? expBtn.parentElement : null;
      const hasIndependentSiblingProse = Boolean(
        btnSectionRoot &&
          el.children &&
          el.children.length >= 2 &&
          visibleProseNodes.some((n) => !btnSectionRoot.contains(n)),
      );
      if (!hasIndependentSiblingProse) {
        knownThoughtEls.add(el);
        return true;
      }
      return false;
    }
    // Gemini 2026 Island 折叠头：含非操作类 button[aria-expanded] 且自身无可见正文段落/列表/标题
    const isActionBtn = ACTION_BTN_RE.test(btnLabel) || ACTION_BTN_RE.test(btnAria);
    if (!isActionBtn && !hasVisibleProse) {
      // 存在多个子块且位于正文块之前：永久记忆为思考块（防展开思考时翻脸混入正文）
      if (totalChildren >= 2 && idx < totalChildren - 1) {
        knownThoughtEls.add(el);
        return true;
      }
      // 位于末尾（含 totalChildren === 1 及 [avatarDiv, thoughtBlock] 思考初期正文尚未挂载场景）：
      // 仅对可见文本判长度（排除 [hidden]/display:none 隐藏的折叠长思考正文），不含 RUN_NONCE 且 <= 160 字判为思考头
      const visibleBlockText = extractVisibleBlockText(el);
      if (!hasRunNonceIn(visibleBlockText) && Array.from(visibleBlockText).length <= 160) {
        return true;
      }
    }
    return false;
  };

  // 原 DOM 树只读遍历提取可见洁净正文（跳过隐藏节点、sr-only、按钮、图标、toolbar、status、tooltip、思考块、确认卡）
  const SKIP_TAGS = new Set(['script', 'style', 'svg', 'button', 'mat-icon', 'gem-icon', 'model-thoughts', 'remy-confirmation-card-v2', 'noscript']);
  const extractVisibleCleanText = (rootEl) => {
    if (!rootEl || isHiddenSelf(rootEl)) return '';
    const pieces = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const val = node.nodeValue || '';
        if (val) pieces.push(val);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) return;
      const role = (node.getAttribute('role') || '').toLowerCase();
      if (role === 'toolbar' || role === 'status' || role === 'tooltip' || role === 'button') return;
      const dtid = (node.getAttribute('data-test-id') || '').toLowerCase();
      if (dtid.includes('thought') || dtid === 'confirmation-action-card') return;
      if (isHiddenSelf(node)) return;
      for (let c = node.firstChild; c; c = c.nextSibling) {
        walk(c);
      }
      if (tag === 'p' || tag === 'li' || tag === 'br' || tag === 'div' || tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
        pieces.push('\n');
      }
    };
    walk(rootEl);
    return pieces.join('').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  };

  const readCurrentResponse = () => {
    const resps = queryResponses();
    if (resps.length <= baselineResponseCount) {
      return { hasResp: false, hasThink: false, answerText: '', hasToolbar: false };
    }
    const latest = resps[resps.length - 1];
    let hasThink = false;

    // 1. 独立扫描思考区（兼顾旧版 model-thoughts 与新版折叠思考块，即使存在 message-content 也不跳过）
    const explicitThoughts = latest.querySelectorAll('model-thoughts, [data-test-id*="thought"]');
    for (const th of explicitThoughts) {
      const cleaned = extractCleanElementLabel(th);
      if (cleaned.length > 0 && !PLACEHOLDER_RE.test(cleaned)) {
        hasThink = true;
        break;
      }
    }

    // 若 model-response 外层仅包了 1 个通用 wrapper 且内部含多个子块（如 [div.thought, div.prose]），自动下钻一层防整块误判
    let children = Array.from(latest.children);
    if (children.length === 1) {
      const onlyChild = children[0];
      const onlyTag = String(onlyChild?.tagName || '').toLowerCase();
      const onlyDtid = String(onlyChild?.getAttribute?.('data-test-id') || '').toLowerCase();
      if (
        onlyTag !== 'model-thoughts' &&
        !onlyDtid.includes('thought') &&
        onlyChild.children &&
        onlyChild.children.length >= 2 &&
        !onlyChild.querySelector(':scope > button[aria-expanded]')
      ) {
        children = Array.from(onlyChild.children);
      }
    }
    const thoughtChildSet = new Set();
    for (let i = 0; i < children.length; i += 1) {
      const ch = children[i];
      if (isThoughtContainer(ch, i, children.length)) {
        thoughtChildSet.add(ch);
        if (!hasThink) {
          const btn = ch.querySelector('button[aria-expanded]');
          const btnCleaned = extractCleanElementLabel(btn || ch);
          if (btnCleaned.length > 0 && !PLACEHOLDER_RE.test(btnCleaned)) {
            hasThink = true;
          } else if (btn) {
            // Gemini 2026 Island 常见静态按钮标题「显示思路 / Show thinking」下折叠正文已落地真实思考内容（可能带 aria-hidden="true"）：
            // 克隆移除所有按钮/图标/脚手架，保留折叠正文容器本身文本，仅在出现 >=2 字的非占位真实思考正文时才记 hasThink
            const chClone = ch.cloneNode(true);
            for (const bNode of chClone.querySelectorAll('button, [role="button"], mat-icon, gem-icon, svg, .cdk-visually-hidden, .sr-only, script, style')) {
              bNode.remove();
            }
            const bodyCleaned = stripIconWords(chClone.textContent || '');
            if (bodyCleaned.length >= 2 && !PLACEHOLDER_RE.test(bodyCleaned)) {
              hasThink = true;
            }
          }
        }
      }
    }

    // 2. 提取排除思考区后的洁净正文
    const answerParts = [];
    const legacyMsgContents = Array.from(latest.querySelectorAll('message-content')).filter(
      (el) => !el.closest('model-thoughts, [data-test-id*="thought"]') && !Array.from(thoughtChildSet).some((t) => t.contains(el)),
    );
    if (legacyMsgContents.length > 0) {
      for (const mc of legacyMsgContents) {
        const txt = extractVisibleCleanText(mc);
        if (txt && !PLACEHOLDER_RE.test(txt)) {
          answerParts.push(txt);
        }
      }
    } else {
      for (let i = 0; i < children.length; i += 1) {
        const ch = children[i];
        if (thoughtChildSet.has(ch)) continue;
        const role = (ch.getAttribute('role') || '').toLowerCase();
        if (role === 'toolbar' || role === 'status') continue;
        if (ch.matches('[data-test-id="confirmation-action-card"], remy-confirmation-card-v2')) continue;
        const txt = extractVisibleCleanText(ch);
        // 跳过仅含可见加载指示器（spinner / progressbar / 可见 progress_activity 图标）且无可见正文段落、无多句标点、无 RUN_NONCE 的短状态标题块
        const hasChildProse = Array.from(ch.querySelectorAll('p, li, h1, h2, h3, h4, pre, table')).some((n) => isVisibleEl(n));
        const hasVisibleSpinner = Array.from(
          ch.querySelectorAll('[role="progressbar"], mat-progress-spinner, mat-spinner, mat-icon, gem-icon'),
        ).some((n) => isVisibleEl(n) && (n.matches('[role="progressbar"], mat-progress-spinner, mat-spinner') || /\bprogress_activity\b/i.test(n.textContent || '')));
        const looksLikeMultiSentenceProse = /[。！？.!?].{6,}[。！？.!?]/.test(txt);
        const isBusyHeader =
          !hasChildProse &&
          !hasRunNonceIn(txt) &&
          !looksLikeMultiSentenceProse &&
          Array.from(txt).length < 80 &&
          (hasVisibleSpinner || (ch.getAttribute('aria-busy') === 'true' && Array.from(txt).length < 48));
        if (isBusyHeader) {
          if (txt && !PLACEHOLDER_RE.test(txt)) {
            hasThink = true;
          }
          continue;
        }
        if (txt && !PLACEHOLDER_RE.test(txt)) {
          answerParts.push(txt);
        }
      }
    }

    const answerText = answerParts.join('\n').trim();
    const toolbarNodes = Array.from(
      latest.querySelectorAll('[role="toolbar"], message-actions, [aria-label*="复制回答"], [aria-label*="Copy response" i], [aria-label="Copy" i]'),
    );
    const hasToolbar = toolbarNodes.some(
      (el) => isVisibleEl(el) && !el.closest('pre, code, model-thoughts, [data-test-id*="thought"]'),
    );
    const hasRunNonce = hasRunNonceIn(answerText);
    return { hasResp: true, hasThink, answerText, hasToolbar, hasRunNonce };
  };

  const hasTruncatedContinueBtn = () => {
    const btns = document.querySelectorAll('button, [role="button"]');
    for (const b of btns) {
      if (b.closest('bard-sidenav, side-navigation-content, nav, aside, [role="dialog"], .cdk-overlay-pane, mat-dialog-container')) continue;
      if (!isVisibleEl(b)) continue;
      const txt = extractCleanElementLabel(b);
      const lbl = stripIconWords(b.getAttribute('aria-label') || '');
      if (CONTINUE_BTN_RE.test(txt) || CONTINUE_BTN_RE.test(lbl)) {
        return true;
      }
    }
    return false;
  };

  const hasRateLimitAlert = () => {
    const alerts = document.querySelectorAll('[role="alert"], .error-banner, [data-test-id*="error"]');
    for (const a of alerts) {
      if (!isVisibleEl(a)) continue;
      const alertText = a.textContent || '';
      if (isBenignPromo(alertText)) continue;
      if (RATE_LIMIT_RE.test(alertText)) return true;
    }
    return false;
  };

  const state = {
    anchorNow: performance.now(),
    lastSampleAt: 0,
    tThinkRel: null,
    tAnswerRel: null,
    lastGrowthRel: null,
    lastAnswerLen: 0,
    lastAnswerText: '',
    hasToolbar: false,
    hasRunNonce: false,
    truncated: false,
    rateLimited: false,
    samples: [],
    timerGaps: [],
    lastTickNow: performance.now(),
    observer: null,
    throttleTimer: null,
    heartbeatTimer: null,
    destroyed: false,
  };

  const sampleNow = () => {
    if (state.destroyed) return;
    const now = performance.now();
    state.lastSampleAt = now;
    const rel = now - state.anchorNow;
    const snap = readCurrentResponse();
    if (snap.hasThink && state.tThinkRel === null) {
      state.tThinkRel = rel;
    }
    if (snap.hasToolbar) {
      state.hasToolbar = true;
    }
    if (snap.hasRunNonce) {
      state.hasRunNonce = true;
    }
    const len = Array.from(snap.answerText).length;
    if (len === 0) {
      // 单帧思考头短暂漏入后被识别归入思考区时，自动回滚误录污点，防止永久毒化 TTFT 与最终正文
      if (snap.hasThink && !state.hasToolbar && !state.hasRunNonce && state.lastAnswerLen > 0 && state.lastAnswerLen < 120) {
        state.tAnswerRel = null;
        state.lastGrowthRel = null;
        state.lastAnswerLen = 0;
        state.lastAnswerText = '';
        state.samples = [];
      }
    } else {
      // 始终同步最新可见洁净正文，避免瞬时渲染抖动锁死最终正文
      state.lastAnswerText = snap.answerText;
    }
    if (len > state.lastAnswerLen) {
      if (state.tAnswerRel === null) {
        state.tAnswerRel = rel;
      }
      state.lastAnswerLen = len;
      state.lastGrowthRel = rel;
      if (state.samples.length < 4000) {
        state.samples.push({ t_ms: rel, answer_chars: len });
      }
    }
    if (!state.truncated && hasTruncatedContinueBtn()) {
      state.truncated = true;
    }
    if (!state.rateLimited && hasRateLimitAlert()) {
      state.rateLimited = true;
    }
  };

  // Leading + Trailing 节流：首个字符变更立刻采集（零 50ms 尾沿偏移），高频变更按 throttleMs 节流并尾部补采
  const scheduleSample = () => {
    if (state.destroyed) return;
    const elapsed = performance.now() - state.lastSampleAt;
    if (elapsed >= throttleMs) {
      if (state.throttleTimer !== null) {
        clearTimeout(state.throttleTimer);
        state.throttleTimer = null;
      }
      sampleNow();
      return;
    }
    if (state.throttleTimer === null) {
      state.throttleTimer = window.setTimeout(() => {
        state.throttleTimer = null;
        sampleNow();
      }, Math.max(5, throttleMs - elapsed));
    }
  };

  state.observer = new MutationObserver(() => {
    scheduleSample();
  });
  state.observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  // 200ms 轻心跳同时探测后台标签 1Hz 节流（仅在流式吐字中且工具栏未可见时记录真实定时器间隔）
  state.heartbeatTimer = window.setInterval(() => {
    const now = performance.now();
    const gap = now - state.lastTickNow;
    state.lastTickNow = now;
    if (state.tAnswerRel !== null && !state.hasToolbar && state.timerGaps.length < 600) {
      state.timerGaps.push(gap);
    }
    sampleNow();
  }, 200);

  window.__superswarmSpeedProbe = {
    getLightStatus() {
      sampleNow();
      return {
        tThinkRel: state.tThinkRel,
        tAnswerRel: state.tAnswerRel,
        lastGrowthRel: state.lastGrowthRel,
        lastAnswerLen: state.lastAnswerLen,
        sampleCount: state.samples.length,
        hasToolbar: state.hasToolbar,
        hasRunNonce: state.hasRunNonce,
        truncated: state.truncated,
        rateLimited: state.rateLimited,
      };
    },
    finalize() {
      sampleNow();
      let domThrottled = false;
      if (state.timerGaps.length >= 4) {
        const sorted = [...state.timerGaps].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        if (median >= 900) domThrottled = true;
      }
      const res = {
        tThinkRel: state.tThinkRel,
        tAnswerRel: state.tAnswerRel,
        lastGrowthRel: state.lastGrowthRel,
        samples: state.samples,
        finalAnswerText: state.lastAnswerText,
        truncated: state.truncated,
        rateLimited: state.rateLimited,
        hasToolbar: state.hasToolbar,
        hasRunNonce: state.hasRunNonce,
        domThrottled,
      };
      this.destroy();
      return res;
    },
    destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      try { state.observer?.disconnect(); } catch {}
      if (state.throttleTimer !== null) {
        clearTimeout(state.throttleTimer);
        state.throttleTimer = null;
      }
      if (state.heartbeatTimer !== null) {
        clearInterval(state.heartbeatTimer);
        state.heartbeatTimer = null;
      }
      state.lastAnswerText = '';
      state.samples = [];
      try { delete window.__superswarmSpeedProbe; } catch {}
    },
  };

  return { installed: true, anchorNow: state.anchorNow };
}

export class GeminiSpeedSampler {
  constructor({ config, chromePool, driver, eventLogger = null }) {
    this.config = config;
    this.chromePool = chromePool;
    this.driver = driver;
    this.eventLogger = eventLogger;
  }

  /**
   * 彻底关闭本次临时采样页（所有步骤均带硬超时防挂死）：
   * 1) 销毁页内探针；
   * 2) 确保保底留 1 个 about:blank 占位页后关闭临时页；
   * 3) 若 page.isClosed() 仍为 false，**先于 browser.close()** 通过 Target.closeTarget 强关该页；
   * 4) 最后再断开 browser CDP 客户端，严防先断连导致兜底失效或僵尸 Tab 残留。
   */
  async _forceCloseTempPage(page, browser, ownTargetId = null) {
    if (!page && !browser) return true;
    let closed = !page || (typeof page.isClosed === 'function' && Boolean(page.isClosed()));

    try {
      if (page && !closed && typeof page.evaluate === 'function') {
        await withTimeout(
          page.evaluate(() => {
            try { window.__superswarmSpeedProbe?.destroy?.(); } catch {}
          }),
          CLEANUP_TIMEOUT_MS,
        );
      }

      // 保持至少 1 个 about:blank 占位页，防止关掉最后一个标签时误退 Chrome 窗口
      if (page && !closed && typeof page.context === 'function') {
        const ctx = page.context();
        if (ctx && typeof ctx.pages === 'function') {
          const allPages = ctx.pages();
          if (allPages.length <= 1 && typeof ctx.newPage === 'function') {
            await withTimeout(ctx.newPage(), CLEANUP_TIMEOUT_MS);
          }
        }
      }

      if (page && !closed && typeof page.close === 'function') {
        await withTimeout(page.close({ runBeforeUnload: true }), CLEANUP_TIMEOUT_MS);
        closed = typeof page.isClosed === 'function' ? page.isClosed() : true;
      }

      // 若 page.close 未成功，在断开 browser.close() 之前直接走 CDP Target.closeTarget 强关
      if (!closed && browser && ownTargetId && typeof browser.newBrowserCDPSession === 'function') {
        const bcdp = await withTimeout(browser.newBrowserCDPSession(), CLEANUP_TIMEOUT_MS);
        if (bcdp) {
          const res = await withTimeout(bcdp.send('Target.closeTarget', { targetId: ownTargetId }), CLEANUP_TIMEOUT_MS);
          await withTimeout(bcdp.detach(), CLEANUP_TIMEOUT_MS);
          if (res?.success || (typeof page?.isClosed === 'function' && page.isClosed())) {
            closed = true;
          }
        }
      }
    } finally {
      if (browser && typeof browser.close === 'function') {
        await withTimeout(browser.close(), CLEANUP_TIMEOUT_MS);
      }
    }

    return closed;
  }

  /**
   * 实核页面是否处于生成中（复用 PlaywrightPageAdapter.detectGeneratingState，绝不调用不存在的方法）。
   */
  async _isPageCurrentlyGenerating(adapter, page) {
    if (typeof adapter?.detectGeneratingState === 'function') {
      const res = await withTimeout(adapter.detectGeneratingState(page, { settleWaitMs: 0 }), 1500, null);
      return Boolean(res?.isGenerating);
    }
    if (typeof this.driver?._checkPageGenerating === 'function') {
      const res = await withTimeout(this.driver._checkPageGenerating(adapter, page, null, { settleWaitMs: 0 }), 1500, null);
      return Boolean(res?.isGenerating);
    }
    return false;
  }

  /**
   * 异常/超时退出前短超时复核页面是否跳转登录墙或弹出限流横幅。
   */
  async _inspectPostFailureReason(adapter, page, fallbackReason) {
    if (fallbackReason === SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED) {
      return fallbackReason;
    }
    if (typeof adapter?.inspectPage !== 'function' || !page || (typeof page.isClosed === 'function' && page.isClosed())) {
      return fallbackReason;
    }
    const snap = await withTimeout(adapter.inspectPage(page), 1500, null);
    if (!snap) return fallbackReason;
    const authCheck = checkPageForAuthOrChallenge(snap);
    if (authCheck.paused) {
      return SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED;
    }
    if (!isBenignPromoNoticeText(snap.errorBannerText || '') && RATE_LIMIT_TEXT_PATTERN.test(snap.errorBannerText || '')) {
      return SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED;
    }
    return fallbackReason;
  }

  /**
   * 执行单次无侵入 Gemini 纯文本流式测速采样，返回符合 V2.2 / V2.2.4 契约的脱敏载荷（含可选 requested_effort / observed_effort，原文在函数返回前必经 try/finally 清零）。
   */
  async runSpeedSample({
    sessionGen = 0,
    probeId,
    slotId,
    requestedModel,
    requestedEffort = null,
    mode = GEMINI_MODES.CHAT,
    promptProfile = SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE,
    targetTokens = SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS,
    maxDurationSec = SPEED_SAMPLE_DEFAULTS.DEFAULT_MAX_DURATION_SEC,
    allowLaunch = true,
    closeAfterIfLaunched = true,
    signal = null,
  }) {
    const adapter = typeof this.driver?._getAdapter === 'function' ? this.driver._getAdapter() : null;
    // 渠道 B 纯文本测速仅允许 chat 模式，严禁切入 task 模式误触发云端工具或代理操作
    const rawMode = normalizeModeLabel(mode) || String(mode || '').trim().toLowerCase();
    const normalizedMode = GEMINI_MODES.CHAT;
    const resolvedModel = resolveRequestedGeminiModel(requestedModel);
    const normalizedRequestedModel = resolvedModel.ok ? resolvedModel.model : null;
    const hasExplicitEffort = requestedEffort !== undefined && requestedEffort !== null && String(requestedEffort).trim() !== '';
    const normalizedRequestedEffort = hasExplicitEffort ? normalizeEffortRequest(requestedEffort) : null;
    const normalizedProfile = String(promptProfile || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE).trim();
    const safeMaxDurationSec = clampDurationSec(maxDurationSec);
    const safeTargetTokens = Number.isFinite(Number(targetTokens)) && Number(targetTokens) > 0
      ? Math.round(Number(targetTokens))
      : SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS;

    if (!resolvedModel.ok) {
      throw new ModelUnavailableError(resolvedModel.message, {
        expectedModel: String(requestedModel ?? ''),
        deprecated: Boolean(resolvedModel.deprecated),
      });
    }
    if (rawMode && rawMode !== GEMINI_MODES.CHAT) {
      throw Object.assign(
        new Error(`渠道 B 流式测速仅支持 chat 模式，收到非法 mode=${String(mode)}`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    if (hasExplicitEffort && !normalizedRequestedEffort) {
      throw Object.assign(
        new Error(`非法的测速思考等级 requestedEffort=${String(requestedEffort)}（仅支持 low / medium / high）`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }

    // 单元测试注入快速通道：若 adapter 直接提供 runSpeedSamplePage，则走受控模拟
    if (adapter && typeof adapter.runSpeedSamplePage === 'function') {
      const mockRes = await adapter.runSpeedSamplePage({
        sessionGen,
        probeId,
        slotId,
        requestedModel: normalizedRequestedModel,
        requestedEffort: normalizedRequestedEffort,
        mode: normalizedMode,
        promptProfile: normalizedProfile,
        targetTokens: safeTargetTokens,
        maxDurationSec: safeMaxDurationSec,
        signal,
      });
      if (mockRes?.report) {
        return {
          report: mockRes.report,
          pageClosed: mockRes.pageClosed !== false,
          netAnchorMode: mockRes.netAnchorMode || 'none',
        };
      }
      if (mockRes?.outcome && mockRes.outcome !== SAMPLE_OUTCOMES.COMPLETED) {
        return {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: mockRes.outcome,
            skipOrErrorReason: mockRes.skipOrErrorReason || SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN,
          }),
          pageClosed: mockRes.pageClosed !== false,
          netAnchorMode: mockRes.netAnchorMode || 'none',
        };
      }
      const observedModel = normalizeModelLabel(mockRes?.observedModel) || null;
      const observedEffort = normalizeEffortLabel(mockRes?.observedEffort) || null;
      if (
        !observedModel ||
        observedModel !== normalizedRequestedModel ||
        (normalizedRequestedEffort && observedEffort !== normalizedRequestedEffort)
      ) {
        return {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: SAMPLE_OUTCOMES.FAILED,
            skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR,
          }),
          pageClosed: mockRes?.pageClosed !== false,
        };
      }
      const metrics = computeStreamingMetrics({
        samples: mockRes?.samples || [],
        answerText: mockRes?.answerText || '',
        tReqMs: mockRes?.tReqMs ?? 0,
        tThinkMs: mockRes?.tThinkMs ?? null,
        tAnswerMs: mockRes?.tAnswerMs ?? null,
        tDomEndMs: mockRes?.tDomEndMs ?? null,
        tNetEndMs: mockRes?.tNetEndMs ?? null,
        targetTokens: safeTargetTokens,
        truncated: Boolean(mockRes?.truncated),
        domThrottled: Boolean(mockRes?.domThrottled),
      });
      return {
        report: {
          session_gen: Number(sessionGen),
          probe_id: String(probeId),
          slot_id: String(slotId),
          requested_model: normalizedRequestedModel,
          observed_model: observedModel,
          requested_effort: normalizedRequestedEffort,
          observed_effort: observedEffort,
          mode: normalizedMode,
          prompt_profile: normalizedProfile,
          outcome: SAMPLE_OUTCOMES.COMPLETED,
          ...metrics,
          skip_or_error_reason: null,
          observed_at: Date.now(),
        },
        pageClosed: mockRes?.pageClosed !== false,
      };
    }

    if (!adapter || typeof adapter.openPage !== 'function') {
      return {
        report: buildNonCompletedSampleReport({
          sessionGen,
          probeId,
          slotId,
          requestedModel: normalizedRequestedModel,
          requestedEffort: normalizedRequestedEffort,
          mode: normalizedMode,
          promptProfile: normalizedProfile,
          outcome: SAMPLE_OUTCOMES.FAILED,
          skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR,
        }),
        pageClosed: true,
        netAnchorMode: 'none',
      };
    }

    let browserInfo = null;
    let launchedTemporarily = false;
    let page = null;
    let browser = null;
    let cdpSession = null;
    let ownTargetId = null;
    let readonlyAcquired = false;
    let result = null;
    // 提升至 try 外部声明，确保任意前置/运行期异常进入 catch 块时永不触发 ReferenceError
    const netState = {
      sendArmed: false,
      streamRequestId: null,
      tReqNodeMs: null,
      tReqCdpSec: null,
      tNetLastDataNodeMs: null,
      tNetEndNodeMs: null,
      tNetEndCdpSec: null,
      httpStatus: null,
      rateLimited: false,
      authRequired: false,
      networkFailed: false,
      fallbackCandidates: new Map(),
      completedFallbacks: [],
      resolvedAnchorMode: 'none',
    };

    try {
      // 在首个 await 之前同步抢占 readonlyRefCount 保护锁，既彻底消除与 reapIdleBrowsers 的同拍竞态，又确保非法 slotId 异常统一落入 catch 返回非完成报告
      if (typeof this.chromePool?.acquireReadonly === 'function') {
        this.chromePool.acquireReadonly(slotId);
        readonlyAcquired = true;
      }

      if (typeof this.chromePool?.getExistingSlotCdp === 'function') {
        browserInfo = await this.chromePool.getExistingSlotCdp(slotId).catch(() => null);
      }
      if (!browserInfo) {
        if (!allowLaunch) {
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.SKIPPED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.SLOT_NOT_READY,
            }),
            pageClosed: true,
            netAnchorMode: 'none',
          };
          return result;
        }
        browserInfo = await this.chromePool.ensureSlotBrowser(slotId);
        launchedTemporarily = !browserInfo.reused;
      }

      const targetUrl = String(this.config?.geminiBaseUrl || DEFAULTS.GEMINI_BASE_URL).trim();
      const opened = await adapter.openPage({
        slotId,
        cdpPort: browserInfo.cdpPort,
        wsEndpoint: browserInfo.wsEndpoint,
        url: targetUrl,
        readonly: false,
        skipComposerWait: false,
      });
      page = opened && typeof opened === 'object' && 'page' in opened ? opened.page : opened;
      browser = opened && typeof opened === 'object' && 'browser' in opened ? opened.browser : null;

      // 挂载单页 CDP session：解除后台标签 1Hz 节流 + 仅监听 POST StreamGenerate 纯网络边界（绝不读响应体）；
      // 若新版 Gemini Island 更换 RPC 路径名导致主正则未命中，仅在同域长耗时多包流式 POST 上记录受严格时序校验的次级兜底
      ownTargetId = page?.__superswarmTargetId || null;
      if (page && typeof page.context === 'function') {
        const ctx = page.context();
        if (ctx && typeof ctx.newCDPSession === 'function') {
          cdpSession = await ctx.newCDPSession(page).catch(() => null);
          if (cdpSession) {
            const targetInfo = await cdpSession.send('Target.getTargetInfo').catch(() => null);
            ownTargetId = targetInfo?.targetInfo?.targetId || ownTargetId;
            await cdpSession.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
            await cdpSession.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
            await cdpSession.send('Network.enable').catch(() => {});

            cdpSession.on('Network.requestWillBeSent', (ev) => {
              if (!netState.sendArmed) return;
              const method = String(ev?.request?.method || '').toUpperCase();
              const reqType = String(ev?.type || '');
              const reqUrl = String(ev?.request?.url || '');
              if (method !== 'POST' || !ALLOWED_STREAM_RESOURCE_TYPES.has(reqType)) return;
              if (!netState.streamRequestId && isMatchingStreamUrl(reqUrl)) {
                netState.streamRequestId = ev.requestId;
                netState.tReqNodeMs = performance.now();
                if (Number.isFinite(ev?.timestamp)) netState.tReqCdpSec = ev.timestamp;
                return;
              }
              if (
                !netState.streamRequestId &&
                !netState.fallbackCandidates.has(ev.requestId) &&
                isFallbackStreamCandidateUrl(reqUrl) &&
                netState.fallbackCandidates.size < 48
              ) {
                netState.fallbackCandidates.set(ev.requestId, {
                  tReqNodeMs: performance.now(),
                  tReqCdpSec: Number.isFinite(ev?.timestamp) ? ev.timestamp : null,
                  tNetLastDataNodeMs: null,
                  tNetEndNodeMs: null,
                  tNetEndCdpSec: null,
                  dataChunks: 0,
                  totalBytes: 0,
                  httpStatus: null,
                  mimeType: '',
                });
              }
            });
            cdpSession.on('Network.responseReceived', (ev) => {
              const status = Number(ev?.response?.status);
              if (ev?.requestId === netState.streamRequestId) {
                if (Number.isFinite(status)) {
                  netState.httpStatus = status;
                  if (status === 429) {
                    netState.rateLimited = true;
                  } else if (status === 401 || status === 403) {
                    netState.authRequired = true;
                  } else if (status >= 400) {
                    netState.networkFailed = true;
                  }
                }
                return;
              }
              const fb = netState.fallbackCandidates.get(ev?.requestId);
              if (fb) {
                if (Number.isFinite(status)) fb.httpStatus = status;
                fb.mimeType = String(ev?.response?.mimeType || '');
              }
            });
            cdpSession.on('Network.dataReceived', (ev) => {
              if (ev?.requestId === netState.streamRequestId) {
                netState.tNetLastDataNodeMs = performance.now();
                return;
              }
              const fb = netState.fallbackCandidates.get(ev?.requestId);
              if (fb) {
                fb.dataChunks += 1;
                fb.totalBytes += Math.max(0, Number(ev?.dataLength || ev?.encodedDataLength || 0));
                fb.tNetLastDataNodeMs = performance.now();
              }
            });
            cdpSession.on('Network.loadingFinished', (ev) => {
              if (ev?.requestId === netState.streamRequestId) {
                netState.tNetEndNodeMs = performance.now();
                if (Number.isFinite(ev?.timestamp)) netState.tNetEndCdpSec = ev.timestamp;
                return;
              }
              const fb = netState.fallbackCandidates.get(ev?.requestId);
              if (fb) {
                fb.tNetEndNodeMs = performance.now();
                if (Number.isFinite(ev?.timestamp)) fb.tNetEndCdpSec = ev.timestamp;
                fb.totalBytes = Math.max(fb.totalBytes, Number(ev?.encodedDataLength || 0));
                const durationMs = fb.tNetEndNodeMs - fb.tReqNodeMs;
                if (
                  fb.httpStatus !== null &&
                  fb.httpStatus >= 200 &&
                  fb.httpStatus < 300 &&
                  fb.totalBytes >= 512 &&
                  durationMs >= 300 &&
                  netState.completedFallbacks.length < 24
                ) {
                  netState.completedFallbacks.push({ ...fb });
                }
                netState.fallbackCandidates.delete(ev.requestId);
              }
            });
            cdpSession.on('Network.loadingFailed', (ev) => {
              if (ev?.requestId !== netState.streamRequestId) {
                netState.fallbackCandidates.delete(ev?.requestId);
                return;
              }
              if (ev?.canceled && !netState.tNetLastDataNodeMs) {
                netState.streamRequestId = null;
                netState.tReqNodeMs = null;
                netState.tReqCdpSec = null;
                return;
              }
              // 任何非主动取消的中途断流一律按 network_error 处理，绝不伪装正常 completed
              netState.networkFailed = true;
            });
          }
        }
      }

      // 初检认证/风控/限流态
      const preSnap = typeof adapter.inspectPage === 'function' ? await adapter.inspectPage(page) : null;
      if (preSnap) {
        const authCheck = checkPageForAuthOrChallenge(preSnap);
        if (authCheck.paused) {
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED,
            }),
            pageClosed: true,
          };
          return result;
        }
        if (!isBenignPromoNoticeText(preSnap.errorBannerText || '') && RATE_LIMIT_TEXT_PATTERN.test(preSnap.errorBannerText || '')) {
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED,
            }),
            pageClosed: true,
          };
          return result;
        }
      }

      // 切换到目标模式（chat）、模型与（可选）思考等级，并做真实 DOM 二次核验（严禁伪造 observed_model / observed_effort）
      let observedMode = null;
      let observedModel = null;
      let observedEffort = null;
      if (typeof adapter.selectModeAndModel === 'function') {
        const sel = await adapter.selectModeAndModel(page, {
          mode: normalizedMode,
          model: normalizedRequestedModel,
          effort: normalizedRequestedEffort,
        });
        observedMode = normalizeModeLabel(sel?.observedMode) || null;
        observedModel = normalizeModelLabel(sel?.observedModel) || null;
        observedEffort = normalizeEffortLabel(sel?.observedEffort) || null;
      }
      if ((!observedModel || !observedMode) && typeof adapter.readActiveRuntime === 'function') {
        const rt = await adapter.readActiveRuntime(page).catch(() => null);
        if (!observedMode) observedMode = normalizeModeLabel(rt?.observedMode) || null;
        if (!observedModel) observedModel = normalizeModelLabel(rt?.observedModel) || null;
      }

      // 若模式未实核为 chat、模型未实核匹配目标模型，或显式要求了思考等级但未实核匹配（不可证/不符），立即失败报 dom_error，绝不伪造回退
      if (
        !observedMode ||
        observedMode !== normalizedMode ||
        !observedModel ||
        observedModel !== normalizedRequestedModel ||
        (normalizedRequestedEffort && observedEffort !== normalizedRequestedEffort)
      ) {
        result = {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: SAMPLE_OUTCOMES.FAILED,
            skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR,
          }),
          pageClosed: true,
        };
        return result;
      }

      // 构造高熵无重复纯文本提示词（无 @、无工具触发），显式保留 runNonce 供收尾与短错句拦截双向核验
      const runNonce = crypto.randomBytes(6).toString('hex');
      const promptText = buildSpeedSamplePrompt({
        promptProfile: normalizedProfile,
        targetTokens: safeTargetTokens,
        nonce: runNonce,
      });
      if (typeof adapter.fillPrompt !== 'function' || typeof adapter.clickSend !== 'function') {
        throw Object.assign(new Error('页面适配器缺少 fillPrompt 或 clickSend'), { code: 'DOM_ERROR' });
      }
      await adapter.fillPrompt(page, promptText);

      // 记录发送前已有回答数并注入页内轻量双区流式探针（取 IPC 前后中点减小跨进程基准偏移）
      const baselineResponseCount = await page.evaluate(() => {
        const modern = document.querySelectorAll('[data-test-id="model-response"]').length;
        if (modern > 0) return modern;
        return document.querySelectorAll('model-response').length;
      });
      const evalBeforeMs = performance.now();
      await page.evaluate(installInPageStreamProbeScript, {
        baselineResponseCount,
        throttleMs: SPEED_SAMPLE_DEFAULTS.OBSERVER_THROTTLE_MS,
        runNonce,
        promoPositivePatternSource: PROMO_BANNER_POSITIVE_PATTERN.source,
        promoExclusionPatternSource: PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN.source,
      });
      const evalAfterMs = performance.now();
      const nodeProbeAnchorMs = (evalBeforeMs + evalAfterMs) / 2;

      // 打开网络边界武装开关并快速点击发送（跳过 8.6s 新会话 URL 死等与任务引导卡等待）
      netState.sendArmed = true;
      const sendRes = await adapter.clickSend(page, {
        waitForUrlChange: false,
        skipOnboardingWait: true,
      });
      const tSendClickNodeMs = Number.isFinite(sendRes?.clickedAtNodeMs)
        ? sendRes.clickedAtNodeMs
        : performance.now();

      const deadlineNodeMs = tSendClickNodeMs + safeMaxDurationSec * 1000;
      let timedOut = false;
      let failedReason = null;
      let finishedCleanly = false;
      let stableSinceNodeMs = null;
      let lastSeenLen = 0;

      while (performance.now() < deadlineNodeMs) {
        if (signal?.aborted) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN;
          break;
        }
        await sleepMs(SPEED_SAMPLE_DEFAULTS.POLL_INTERVAL_MS, signal);
        if (signal?.aborted) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN;
          break;
        }

        if (netState.rateLimited) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED;
          break;
        }
        if (netState.authRequired) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED;
          break;
        }
        if (netState.networkFailed) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.NETWORK_ERROR;
          break;
        }

        const light = await page.evaluate(() => window.__superswarmSpeedProbe?.getLightStatus?.() || null).catch(() => null);
        if (!light) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR;
          break;
        }
        if (light.rateLimited) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED;
          break;
        }

        const nowNode = performance.now();
        if (light.lastAnswerLen > lastSeenLen) {
          lastSeenLen = light.lastAnswerLen;
          stableSinceNodeMs = null;
        }

        const generating = await this._isPageCurrentlyGenerating(adapter, page);

        // 完成判据：Stop 已消失 + (已有正文输出 OR 网络流已结束 OR 命中截断按钮)；
        // 若缺少强收尾信号（无工具栏、未截断、无主网络流收尾、且未命中 RUN_NONCE 的短正文），拉长静默等待至 6s 防思考闪停提前截断
        const hasStrongDoneSignal = Boolean(
          light.hasToolbar ||
          light.truncated ||
          netState.tNetEndNodeMs !== null ||
          (light.hasRunNonce && light.lastAnswerLen >= WEAK_SHORT_ANSWER_CHAR_THRESHOLD),
        );
        if (!generating && (light.lastAnswerLen > 0 || netState.tNetEndNodeMs !== null || light.truncated)) {
          if (stableSinceNodeMs === null) {
            stableSinceNodeMs = nowNode;
          }
          const stableElapsed = nowNode - stableSinceNodeMs;
          const waitTarget = light.truncated
            ? 600
            : (hasStrongDoneSignal
                ? SPEED_SAMPLE_DEFAULTS.STABLE_DONE_WAIT_MS
                : WEAK_SHORT_DONE_WAIT_MS);
          if (stableElapsed >= waitTarget) {
            finishedCleanly = true;
            break;
          }
        } else {
          stableSinceNodeMs = null;
        }
      }

      if (!finishedCleanly && !failedReason) {
        timedOut = true;
      }

      // 异常/超时退出前短超时复核登录墙与限流横幅，防止登录跳转错报 dom_error 或限流错报 timeout
      if (failedReason || timedOut) {
        const refinedReason = await this._inspectPostFailureReason(
          adapter,
          page,
          timedOut ? SAMPLE_SKIP_OR_ERROR_REASONS.TIMEOUT : failedReason,
        );
        const finalOutcome = (timedOut && refinedReason === SAMPLE_SKIP_OR_ERROR_REASONS.TIMEOUT)
          ? SAMPLE_OUTCOMES.TIMEOUT
          : SAMPLE_OUTCOMES.FAILED;
        result = {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: finalOutcome,
            skipOrErrorReason: refinedReason,
          }),
          pageClosed: true,
        };
        return result;
      }

      const finalData = await page.evaluate(() => window.__superswarmSpeedProbe?.finalize?.() || null);
      if (!finalData) {
        result = {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: SAMPLE_OUTCOMES.FAILED,
            skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR,
          }),
          pageClosed: true,
        };
        return result;
      }

      let metrics;
      try {
        if (finalData.rateLimited || netState.rateLimited) {
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED,
            }),
            pageClosed: true,
          };
          return result;
        }
        if (netState.authRequired) {
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED,
            }),
            pageClosed: true,
          };
          return result;
        }
        if (netState.networkFailed) {
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.NETWORK_ERROR,
            }),
            pageClosed: true,
          };
          return result;
        }

        // 若 0 字输出，核查是否为登录墙或限流横幅
        if (!finalData.finalAnswerText) {
          const emptyReason = await this._inspectPostFailureReason(adapter, page, null);
          if (emptyReason) {
            result = {
              report: buildNonCompletedSampleReport({
                sessionGen,
                probeId,
                slotId,
                requestedModel: normalizedRequestedModel,
                requestedEffort: normalizedRequestedEffort,
                mode: normalizedMode,
                promptProfile: normalizedProfile,
                outcome: SAMPLE_OUTCOMES.FAILED,
                skipOrErrorReason: emptyReason,
              }),
              pageClosed: true,
            };
            return result;
          }
        }

        // 拦截正文中的限流/认证/平台报错短句（防 24~27 字错误答复伪装 completed 污染测速历史）
        const answerErrHit = classifySpeedAnswerErrorOrRateLimit(finalData.finalAnswerText, { runNonce });
        if (answerErrHit) {
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: answerErrHit.outcome,
              skipOrErrorReason: answerErrHit.reason,
            }),
            pageClosed: true,
          };
          return result;
        }

        // 统一单调时钟换算（优先主 StreamGenerate CDP 同源时钟，其次经时间窗与流式重叠核验的兜底流式 POST，均未命中忠实保留 null）
        const tAnswerAbsNodeMs = finalData.tAnswerRel !== null ? nodeProbeAnchorMs + finalData.tAnswerRel : null;
        const tDomEndAbsNodeMs = finalData.lastGrowthRel !== null ? nodeProbeAnchorMs + finalData.lastGrowthRel : null;
        const selectedFallback = !netState.streamRequestId
          ? selectFallbackStreamAnchor({
              completedFallbacks: netState.completedFallbacks,
              inflightFallbacks: Array.from(netState.fallbackCandidates.values()),
              tSendClickNodeMs,
              tAnswerAbsNodeMs,
              tDomEndAbsNodeMs,
            })
          : null;
        const activeNetAnchor = netState.streamRequestId
          ? {
              mode: 'primary_stream',
              tReqNodeMs: netState.tReqNodeMs,
              tReqCdpSec: netState.tReqCdpSec,
              tNetEndNodeMs: netState.tNetEndNodeMs,
              tNetEndCdpSec: netState.tNetEndCdpSec,
              tNetLastDataNodeMs: netState.tNetLastDataNodeMs,
            }
          : (selectedFallback
              ? {
                  mode: 'fallback_stream',
                  ...selectedFallback,
                }
              : {
                  mode: 'none',
                  tReqNodeMs: null,
                  tReqCdpSec: null,
                  tNetEndNodeMs: null,
                  tNetEndCdpSec: null,
                  tNetLastDataNodeMs: null,
                });
        const tReqNode = activeNetAnchor.tReqNodeMs ?? tSendClickNodeMs;
        const tReqRelToProbe = tReqNode - nodeProbeAnchorMs;
        const tThinkRel = finalData.tThinkRel !== null ? finalData.tThinkRel : null;
        const tAnswerRel = finalData.tAnswerRel !== null ? finalData.tAnswerRel : null;
        const tDomEndRel = finalData.lastGrowthRel !== null ? finalData.lastGrowthRel : null;
        let tNetEndRel = null;
        if (activeNetAnchor.tReqCdpSec !== null && activeNetAnchor.tNetEndCdpSec !== null && activeNetAnchor.tNetEndCdpSec >= activeNetAnchor.tReqCdpSec) {
          tNetEndRel = tReqRelToProbe + (activeNetAnchor.tNetEndCdpSec - activeNetAnchor.tReqCdpSec) * 1000;
        } else {
          const tNetEndNode = activeNetAnchor.tNetEndNodeMs ?? activeNetAnchor.tNetLastDataNodeMs ?? null;
          if (tNetEndNode !== null) {
            tNetEndRel = tNetEndNode - nodeProbeAnchorMs;
          }
        }
        netState.resolvedAnchorMode = activeNetAnchor.mode;

        metrics = computeStreamingMetrics({
          samples: finalData.samples,
          answerText: finalData.finalAnswerText,
          tReqMs: tReqRelToProbe,
          tThinkMs: tThinkRel,
          tAnswerMs: tAnswerRel,
          tDomEndMs: tDomEndRel,
          tNetEndMs: tNetEndRel,
          targetTokens: safeTargetTokens,
          truncated: Boolean(finalData.truncated),
          domThrottled: Boolean(finalData.domThrottled),
        });
      } finally {
        // 无论指标计算是否异常，原文必在内存即刻清空，绝不留存或泄露
        finalData.finalAnswerText = '';
      }

      result = {
        report: {
          session_gen: Number(sessionGen),
          probe_id: String(probeId),
          slot_id: String(slotId),
          requested_model: normalizedRequestedModel,
          observed_model: observedModel,
          requested_effort: normalizedRequestedEffort,
          observed_effort: observedEffort,
          mode: normalizedMode,
          prompt_profile: normalizedProfile,
          outcome: SAMPLE_OUTCOMES.COMPLETED,
          sample_quality: metrics.sample_quality,
          skip_or_error_reason: null,
          t_req_to_think_ms: metrics.t_req_to_think_ms,
          t_req_to_answer_ms: metrics.t_req_to_answer_ms,
          t_10_90_ms: metrics.t_10_90_ms,
          t_total_ms: metrics.t_total_ms,
          render_lag_ms: metrics.render_lag_ms,
          first_chunk_chars: metrics.first_chunk_chars,
          chunk_count: metrics.chunk_count,
          max_chunk_jump_ratio: metrics.max_chunk_jump_ratio,
          ols_r2: metrics.ols_r2,
          answer_chars: metrics.answer_chars,
          chars_cjk: metrics.chars_cjk,
          chars_ascii: metrics.chars_ascii,
          utf8_bytes: metrics.utf8_bytes,
          tokenizer_version: metrics.tokenizer_version,
          est_tokens: metrics.est_tokens,
          steady_cps: metrics.steady_cps,
          steady_est_tps: metrics.steady_est_tps,
          dup_ngram_ratio: metrics.dup_ngram_ratio,
          observed_at: Date.now(),
        },
        pageClosed: true,
        netAnchorMode: netState.resolvedAnchorMode || 'none',
      };
      return result;
    } catch (err) {
      const reason = classifyCatchReason(err);
      result = {
        report: buildNonCompletedSampleReport({
          sessionGen,
          probeId,
          slotId,
          requestedModel: normalizedRequestedModel,
          requestedEffort: normalizedRequestedEffort,
          mode: normalizedMode,
          promptProfile: normalizedProfile,
          outcome: reason === SAMPLE_SKIP_OR_ERROR_REASONS.TIMEOUT
            ? SAMPLE_OUTCOMES.TIMEOUT
            : SAMPLE_OUTCOMES.FAILED,
          skipOrErrorReason: reason,
        }),
        pageClosed: true,
        netAnchorMode: netState.resolvedAnchorMode || 'none',
      };
      return result;
    } finally {
      if (cdpSession) {
        try { cdpSession.removeAllListeners?.(); } catch {}
        await withTimeout(cdpSession.send('Network.disable'), CLEANUP_TIMEOUT_MS);
        await withTimeout(cdpSession.detach(), CLEANUP_TIMEOUT_MS);
      }
      const closed = await this._forceCloseTempPage(page, browser, ownTargetId);
      if (result && typeof result === 'object') {
        result.pageClosed = closed;
      }
      if (!closed) {
        this.eventLogger?.emit('speed_sample_page_close_unconfirmed', {
          probe_id: String(probeId || ''),
          slot_id: String(slotId || ''),
        }, 'warn');
      }
      if (readonlyAcquired && typeof this.chromePool?.releaseReadonly === 'function') {
        this.chromePool.releaseReadonly(slotId);
      }
      if (launchedTemporarily && closeAfterIfLaunched && typeof this.chromePool?.closeSlotBrowser === 'function') {
        await withTimeout(this.chromePool.closeSlotBrowser(slotId), CLEANUP_TIMEOUT_MS * 2);
      }
    }
  }
}
