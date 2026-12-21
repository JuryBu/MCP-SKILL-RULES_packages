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
  SAMPLE_QUALITIES,
  SAMPLE_SKIP_OR_ERROR_REASONS,
  SPEED_DISPATCH_STAGES,
  SPEED_FINISH_BASES,
  SPEED_NET_ANCHOR_MODES,
  SPEED_SAMPLE_DEFAULTS,
  SPEED_SHORT_ANSWER_CLASSES,
  SPEED_STOP_CHECK_STATES,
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
  stripLeadingRunNonceLine,
} from './speed-metrics.mjs';

const PROD_STREAM_URL_PATTERN = /(?:assistant\.lamda\.BardFrontendService\/StreamGenerate|[:/]StreamGenerate(?:Content)?|[:/]GenerateContent)(?:[/?;#]|$)/i;
const LOCAL_MOCK_STREAM_URL_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-stream-generate(?:\?|$)/i;
const LOCAL_MOCK_FALLBACK_STREAM_URL_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-island-fallback-stream(?:\?|$)/i;
const GEMINI_FALLBACK_STREAM_HOST_PATTERN =
  /^https:\/\/(?:(?:[a-z0-9-]+\.)?gemini\.google\.com|(?:[a-z0-9-]+\.)?clients6\.google\.com|(?:[a-z0-9-]+\.)?googleapis\.com)\//i;
const ISLAND_LONG_POLL_CHANNEL_URL_PATTERN =
  /^https:\/\/signaler-pa\.clients6\.google\.com\/punctual\/multi-watch\/channel(?:[/?#]|$)/i;
// V2.2.10：不再将 Gemini 2026 Island 实际通信端点（batchexecute / GEMINI_WEB_GRAPHQL / signaler-pa multi-watch）误拉黑，
// 同时过滤 cspreport / manifest / bscframe / generate_204 / ogads-pa / waa-pa 等确定性非响应噪声；
// 候选流仍须通过 selectFallbackStreamAnchor 的 2xx + 时间窗 + 字节/分块 + 正文跨度覆盖核验。
const GEMINI_NON_STREAM_NOISE_URL_PATTERN =
  /(?:\/log(?:[/?#]|$)|\/logimpressions|\/jserror|\/cspreport|\/analytics|\/telemetry|\/metrics|\/heartbeat|\/ping(?:[/?#]|$)|\/suggestions|\/autocomplete|\/generate_204(?:[/?#]|$)|\/manifest\.json(?:[/?#]|$)|\/bscframe(?:[/?#]|$)|\/punctual\/v1\/chooseServer(?:[/?#]|$)|play\.google\.com|play\.googleapis\.com|ogs\.google\.com|ogads-pa\.clients6\.google\.com|accounts\.google\.com|gstatic\.com|waa-pa\.clients6\.google\.com|people-pa\.clients6\.google\.com|peoplestack-pa\.clients6\.google\.com|addons-pa\.clients6\.google\.com|appsgrowthpromo-pa\.clients6\.google\.com|feedback-pa\.clients6\.google\.com|notifications-pa\.clients6\.google\.com|jnn-pa\.googleapis\.com|firebaselogging-pa\.googleapis\.com|optimizationguide-pa\.googleapis\.com|clientservices\.googleapis\.com|chromewebstore|safebrowsing|firebaseinstallations|googleusercontent\.com)/i;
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
  /(?:too many requests|rate limit|quota exceeded|reached (?:your|the) .{0,40}limit|limit\s+reached|hit (?:your|the) .{0,30}limit|usage limit|capacity limit|try again in \d+|请求过于频繁|請求過於頻繁|请求过多|請求過多|(?:已?达到?|已?達到?|超出).{0,24}(?:上限|限额|限額|限制|配额|配額)|配额不足|配額不足|用量已满|用量已滿|次数已用完|次數已用完|配额已用完|配額已用完|\b429\b)/i;
const ANSWER_AUTH_REQUIRED_PATTERN =
  /(?:please sign in|sign in to continue|session expired|请先登录|請先登入|请重新登录|請重新登入|登录已过期|登入已過期)/i;
// V2.2.10：裸「Gemini 目前无法回答」/「目前无法回答」/繁体等平台暂错明确归类为 platform_transient_error，绝不混作政策拒答
const ANSWER_PLATFORM_ERROR_PATTERN =
  /(?:something went wrong|(?:an? )?(?:unknown |unexpected )?error occurred|there was (?:an error|a problem)(?:\s+generating)?|unable to (?:process|generate|complete|respond|answer)|(?:couldn['’]t|cannot|can['’]t) (?:process|generate|answer|respond|complete)(?:\s+(?:right now|at (?:this|the) moment|your request))?|service (?:is )?(?:temporarily )?unavailable|try again later|出了点问题|出了點問題|发生了?错误|發生了?錯誤|出错了|出錯了|系统繁忙|系統繁忙|服务暂时不可用|服務暫時不可用|(?:Gemini\s*)?(?:目前|暂时|当前|暫時|當前)(?:无法|無法)(?:处理|處理|回答|响应|響應|回复|回覆|生成|完成)|(?:无法|無法)生成回复|(?:无法|無法)生成回覆|生成失败|生成失敗|请稍[后候](?:再试|重试)|請稍[後候](?:再試|重試))/i;
// V2.2.10：中英繁政策/安全拒答短句（强制含安全/政策/指南/准则/条款/违规等硬锚词，先于平台错判定，补全 respond 动词与弯引号 ’）
export const ANSWER_POLICY_REFUSAL_PATTERN =
  /(?:(?:抱歉|对不起|很抱歉|對不起).{0,32}(?:无法|不能|不便|無法).{0,32}(?:指南|政策|准则|準則|安全|条款|條款|规范|規範|违规|違規)|(?:不符合|违反了?|違反了?)(?:我的|我们的|我們的|相关|相關|内容|內容)?(?:内容|內容)?(?:指南|政策|安全|准则|準則|条款|條款|规范|規範)|(?:我(?:无法|不能|無法)(?:处理|處理|回答|协助|協助|生成|提供|回复|回覆).{0,32}(?:指南|政策|准则|準則|安全|条款|條款|违规|違規))|(?:(?:i['’]?m\s+)?sorry.{0,32}(?:can['’]t|cannot|unable to|won['’]t).{0,48}(?:polic(?:y|ies)|guidelines?|safety|terms|harmful|inappropriate))|(?:violat(?:e|es|ing)\s+(?:(?:my|our|the)\s+)?(?:(?:content|safety|usage)\s+)?(?:guidelines?|polic(?:y|ies)|safety|terms))|(?:(?:can['’]t|cannot|unable to|won['’]t)\s+(?:help|assist|fulfill|process|comply|generate|answer|respond).{0,48}(?:polic(?:y|ies)|guidelines?|safety|terms|harmful|inappropriate)))/i;
// 当模型先回显 RUN_NONCE 后紧接纯系统平台暂错整句时的严格锚定匹配（排除正常中文技术讨论句）
const STRICT_NONCE_FOLLOWED_PLATFORM_ERROR_PATTERN =
  /^(?:(?:Gemini\s*)?(?:目前|暂时|当前|暫時|當前)(?:无法|無法)(?:处理|處理|回答|响应|響應|回复|回覆|生成|完成)[^。！？.!?]{0,24}[。！？.!?]?(?:\s*(?:请稍[后候](?:再试|重试)|請稍[後候](?:再試|重試))[。！？.!?]?)?|(?:something went wrong|there was (?:an error|a problem)[^.!?]{0,48}|(?:gemini\s+is\s+currently\s+)?unable to (?:process|generate|complete|respond|answer)[^.!?]{0,48})[.!?]?(?:\s*please try again(?: later)?[.!?]?)?)$/i;
const WEAK_SHORT_DONE_WAIT_MS = 6000;
const WEAK_SHORT_ANSWER_CHAR_THRESHOLD = 120;
const CLEANUP_TIMEOUT_MS = 1500;

export function mapAnswerErrorCategoryToShortClass(category) {
  switch (category) {
    case 'answer_rate_limit':
      return SPEED_SHORT_ANSWER_CLASSES.RATE_LIMITED;
    case 'answer_auth_required':
      return SPEED_SHORT_ANSWER_CLASSES.AUTH_REQUIRED;
    case 'answer_platform_error':
      return SPEED_SHORT_ANSWER_CLASSES.PLATFORM_TRANSIENT_ERROR;
    case 'answer_policy_refusal':
      return SPEED_SHORT_ANSWER_CLASSES.POLICY_REFUSAL;
    default:
      return SPEED_SHORT_ANSWER_CLASSES.NONE;
  }
}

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
 * 识别 Gemini 未弹警报栏却直接把限流/认证/平台暂时错误/政策拒答短句吐成回答正文的场景（防 21~27 字误判 completed）。
 * - 命中本次 runNonce 或长度超 260 字的正常技术长文一律放行；
 * - 严格区分平台暂时错误（含裸「Gemini 目前无法回答」）与政策/安全拒答（强制安全/指南/政策硬锚词）；
 * - Google 正向促销文案一律不当作限流。
 */
export function classifySpeedAnswerErrorOrRateLimit(rawText, { runNonce = '' } = {}) {
  const rawStr = String(rawText ?? '');
  const stripped = stripLeadingRunNonceLine(rawStr, runNonce);
  const text = String(stripped.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const charCount = Array.from(text).length;
  if (charCount > 260) {
    return null;
  }
  if (isBenignPromoNoticeText(text)) {
    return null;
  }
  // 若已命中本次 runNonce：正常技术短文不误杀，但仍须精准拦截 <=160 字的明确政策拒答、认证墙与整句平台暂错
  if (stripped.nonceMatched) {
    if (charCount > 160) return null;
    if (ANSWER_AUTH_REQUIRED_PATTERN.test(text)) {
      return {
        outcome: SAMPLE_OUTCOMES.FAILED,
        reason: SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED,
        category: 'answer_auth_required',
      };
    }
    if (ANSWER_POLICY_REFUSAL_PATTERN.test(text)) {
      return {
        outcome: SAMPLE_OUTCOMES.FAILED,
        reason: SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN,
        category: 'answer_policy_refusal',
      };
    }
    if (STRICT_NONCE_FOLLOWED_PLATFORM_ERROR_PATTERN.test(text)) {
      return {
        outcome: SAMPLE_OUTCOMES.FAILED,
        reason: SAMPLE_SKIP_OR_ERROR_REASONS.NETWORK_ERROR,
        category: 'answer_platform_error',
      };
    }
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
  if (ANSWER_POLICY_REFUSAL_PATTERN.test(text)) {
    return {
      outcome: SAMPLE_OUTCOMES.FAILED,
      reason: SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN,
      category: 'answer_policy_refusal',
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
 * 按严格 2xx + 体积/分块/耗时 + 正文跨度与体量覆盖规则统一打分挑选最可信的流式锚点。
 */
export function selectFallbackStreamAnchor({
  completedFallbacks = [],
  inflightFallbacks = [],
  tSendClickNodeMs,
  tAnswerAbsNodeMs = null,
  tDomEndAbsNodeMs = null,
  finalUtf8Bytes = 0,
} = {}) {
  const getEndMs = (fb) => (
    Number.isFinite(fb?.tNetEndNodeMs)
      ? fb.tNetEndNodeMs
      : (Number.isFinite(fb?.tNetLastDataNodeMs) ? fb.tNetLastDataNodeMs : null)
  );
  const minBytesForBody = Number.isFinite(Number(finalUtf8Bytes)) && Number(finalUtf8Bytes) >= 4096
    ? Math.max(FALLBACK_STREAM_MIN_BYTES, Math.floor(Number(finalUtf8Bytes) * 0.25))
    : 0;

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
    if (minBytesForBody > 0 && bytes < minBytesForBody) {
      return false;
    }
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
      // 严禁晚于首字渲染 >50ms 发起的迟到重连/心跳信道被误选（否则会把 t_req_to_answer_ms 钳成 0ms）
      if (fb.tReqNodeMs > tAnswerAbsNodeMs + 50) return false;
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

  // 合并已完成与在途 keep-alive 候选统一打分；存在显著大流（>=8KB 且 >=5 块）时防止 2KB 心跳信道靠尾帧时间差抢占
  const combined = [
    ...(Array.isArray(completedFallbacks) ? completedFallbacks : []),
    ...(Array.isArray(inflightFallbacks) ? inflightFallbacks : []),
  ].filter(isQualified);

  if (combined.length === 0) return null;

  const hasMajorStream = combined.some((fb) => (fb.totalBytes || 0) >= 8192 && (fb.dataChunks || 0) >= 5);

  combined.sort((a, b) => {
    if (hasMajorStream) {
      const aMajor = (a.totalBytes || 0) >= 8192 && (a.dataChunks || 0) >= 5 ? 1 : 0;
      const bMajor = (b.totalBytes || 0) >= 8192 && (b.dataChunks || 0) >= 5 ? 1 : 0;
      if (aMajor !== bMajor) return bMajor - aMajor;
    }
    const aEnd = getEndMs(a) ?? 0;
    const bEnd = getEndMs(b) ?? 0;
    if (Number.isFinite(tDomEndAbsNodeMs)) {
      const aOverLate = aEnd > tDomEndAbsNodeMs + 1500 ? 1 : 0;
      const bOverLate = bEnd > tDomEndAbsNodeMs + 1500 ? 1 : 0;
      if (aOverLate !== bOverLate) return aOverLate - bOverLate;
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
    const legacy = Array.from(document.querySelectorAll('model-response'));
    const candSet = new Set();
    const unique = [];
    for (const n of [...modern, ...legacy]) {
      if (n && !candSet.has(n)) {
        candSet.add(n);
        unique.push(n);
      }
    }
    if (unique.length <= 1) return unique;
    // 双向祖先去重（不依赖遍历顺序）：凡任何祖先也在候选集中即丢弃，仅保留最外层响应容器
    const out = [];
    for (const node of unique) {
      let cur = node.parentElement;
      let hasAncestorResp = false;
      while (cur && cur.nodeType === 1) {
        if (candSet.has(cur)) {
          hasAncestorResp = true;
          break;
        }
        cur = cur.parentElement;
      }
      if (!hasAncestorResp) {
        out.push(node);
      }
    }
    out.sort((a, b) => {
      if (a === b) return 0;
      if (typeof a?.compareDocumentPosition === 'function') {
        const pos = a.compareDocumentPosition(b);
        if (pos & 4) return -1;
        if (pos & 2) return 1;
      }
      return 0;
    });
    return out;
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
      if (!st || st.display === 'none' || st.visibility === 'hidden' || (st.opacity !== '' && Number(st.opacity) === 0)) return false;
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
    if (!st || st.display === 'none' || st.visibility === 'hidden' || (st.opacity !== '' && Number(st.opacity) === 0)) {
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

  const isThoughtContainer = (el, idx, totalChildren, siblingChildren = null) => {
    if (!el || el.nodeType !== 1) return false;
    if (knownThoughtEls.has(el)) {
      // 防御兜底：若节点内已明确出现本次 RUN_NONCE，则绝不可被永久误吞
      if (hasRunNonceIn(el.textContent || '')) {
        knownThoughtEls.delete(el);
        return false;
      }
      return true;
    }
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
    // 明确思考语义：自 expBtn 向上找到在 el 内包含思考区但不吞并独立正文兄弟的最小 thoughtCard；
    // 若 el 本身包裹了独立正文兄弟（如 [avatar, wrapB(thoughtCard + prose)]），仅把内层 thoughtCard 标为思考块防展开思考正文泄漏！
    if (THOUGHT_HINT_RE.test(btnLabel) || THOUGHT_HINT_RE.test(btnAria)) {
      let thoughtCard = expBtn.parentElement && expBtn.parentElement !== el ? expBtn.parentElement : null;
      while (thoughtCard && thoughtCard.parentElement && thoughtCard.parentElement !== el) {
        const parentCand = thoughtCard.parentElement;
        const parentHasOtherProse = visibleProseNodes.some((n) => parentCand.contains(n) && !thoughtCard.contains(n));
        if (parentHasOtherProse) break;
        thoughtCard = parentCand;
      }
      const hasIndependentSiblingProse = Boolean(
        thoughtCard &&
          visibleProseNodes.some((n) => !thoughtCard.contains(n)),
      );
      if (hasIndependentSiblingProse) {
        knownThoughtEls.add(thoughtCard);
        return false;
      }
      knownThoughtEls.add(el);
      return true;
    }
    // Gemini 2026 Island 折叠头：含非操作类 button[aria-expanded] 且自身无可见正文段落/列表/标题
    const isActionBtn = ACTION_BTN_RE.test(btnLabel) || ACTION_BTN_RE.test(btnAria);
    if (!isActionBtn && !hasVisibleProse) {
      // 仅当后续兄弟块中存在真实可见正文/RUN_NONCE 时才永久写入 knownThoughtEls（避免空 footer 误锁主容器）
      const laterSiblingsHaveProse = Boolean(
        Array.isArray(siblingChildren) &&
          siblingChildren.slice(idx + 1).some((sib) => {
            if (!sib || sib === el || isHiddenSelf(sib)) return false;
            if (hasRunNonceIn(sib.textContent || '')) return true;
            return Array.from(sib.querySelectorAll('p, li, h1, h2, h3, h4, pre, table, message-content')).some((n) => isVisibleEl(n));
          }),
      );
      if (totalChildren >= 2 && idx < totalChildren - 1 && laterSiblingsHaveProse) {
        knownThoughtEls.add(el);
        return true;
      }
      // 位于末尾或正文尚未挂载初期：仅对可见文本判长度，不含 RUN_NONCE 且 <= 160 字暂按思考头跳过（不永久加黑）
      const visibleBlockText = extractVisibleBlockText(el);
      if (!hasRunNonceIn(visibleBlockText) && Array.from(visibleBlockText).length <= 160) {
        return true;
      }
    }
    return false;
  };

  // 原 DOM 树只读遍历提取可见洁净正文（跳过隐藏节点、sr-only、按钮、图标、toolbar、status、alert、tooltip、思考块、确认卡）
  const SKIP_TAGS = new Set(['script', 'style', 'svg', 'button', 'mat-icon', 'gem-icon', 'model-thoughts', 'remy-confirmation-card-v2', 'noscript']);
  const extractVisibleCleanText = (rootEl, excludedNodes = null) => {
    if (!rootEl || isHiddenSelf(rootEl)) return '';
    if (excludedNodes && excludedNodes.has(rootEl)) return '';
    const pieces = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const val = node.nodeValue || '';
        if (val) pieces.push(val);
        return;
      }
      if (node.nodeType !== 1) return;
      if (excludedNodes && excludedNodes.has(node)) return;
      if (knownThoughtEls.has(node)) return;
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) return;
      const role = (node.getAttribute('role') || '').toLowerCase();
      if (role === 'toolbar' || role === 'status' || role === 'alert' || role === 'tooltip' || role === 'button') return;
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

  const stripLeadingNonceInPage = (raw) => {
    const str = String(raw || '').replace(/\r\n/g, '\n');
    if (!str) return { text: '', hasNonce: false, pendingNoncePrefix: false };
    const hasNonce = hasRunNonceIn(str);
    if (!normalizedRunNonce) return { text: str.trim(), hasNonce: false, pendingNoncePrefix: false };
    const escaped = normalizedRunNonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const openWrap = `[\\uFEFF\\s「『"'\\x60\\*\\[【（(]*`;
    const closeWrap = `[」』"'\\x60\\*\\]】）)\\t ,，。:：;；-]*`;
    const standaloneRe = new RegExp(
      `^${openWrap}(?:采样标识[：:]\\s*)?(?:RUN_NONCE\\s*[=：:]\\s*)${escaped}${closeWrap}\\n+`,
      'i',
    );
    if (standaloneRe.test(str)) {
      return { text: str.replace(standaloneRe, '').trim(), hasNonce, pendingNoncePrefix: false };
    }
    const onlyLineRe = new RegExp(
      `^${openWrap}(?:采样标识[：:]\\s*)?(?:RUN_NONCE\\s*[=：:]\\s*)${escaped}${closeWrap}$`,
      'i',
    );
    if (onlyLineRe.test(str)) {
      return { text: '', hasNonce, pendingNoncePrefix: false };
    }
    const inlinePrefixRe = new RegExp(
      `^${openWrap}(?:采样标识[：:]\\s*)?(?:RUN_NONCE\\s*[=：:]\\s*)${escaped}(?:[」』"'\\x60\\*\\]】）)]*\\s*(?:[\\t ]+|[：:，,。]\\s*)|[」』"'\\x60\\*\\]】）)]+(?=[\\u4e00-\\u9fff])|(?=[\\u4e00-\\u9fff]))`,
      'i',
    );
    if (inlinePrefixRe.test(str)) {
      return { text: str.replace(inlinePrefixRe, '').trim(), hasNonce, pendingNoncePrefix: false };
    }
    // 识别首行流式逐字生成中的 RUN_NONCE 前缀（如 "RUN_N" / "RUN_NONCE=a1b2" / "「RUN_NONCE=a1"），
    // 在尚未吐完完整 nonce 前暂不计入正文与 samples，彻底杜绝完整 nonce 剥离瞬间误触发 textRegressed=true！
    if (!hasNonce && !str.includes('\n')) {
      const compactUpper = str
        .replace(/^[\uFEFF\s「『"'`\*\[【（(]+/, '')
        .replace(/[」』"'`\*\]】）)\s]+$/, '')
        .replace(/^采样标识[：:]\s*/, '')
        .toUpperCase();
      const targetFull = `RUN_NONCE=${normalizedRunNonce}`;
      const targetColon = `RUN_NONCE:${normalizedRunNonce}`;
      const targetCnColon = `RUN_NONCE：${normalizedRunNonce}`;
      if (
        compactUpper.length > 0 &&
        compactUpper.length <= targetFull.length + 2 &&
        (
          targetFull.startsWith(compactUpper) ||
          targetColon.startsWith(compactUpper) ||
          targetCnColon.startsWith(compactUpper) ||
          '采样标识：'.startsWith(str.trim()) ||
          '采样标识:'.startsWith(str.trim())
        )
      ) {
        return { text: '', hasNonce: false, pendingNoncePrefix: true };
      }
    }
    return { text: str.trim(), hasNonce, pendingNoncePrefix: false };
  };

  const readCurrentResponse = () => {
    const resps = queryResponses();
    if (resps.length <= baselineResponseCount) {
      return { hasResp: false, hasThink: false, answerText: '', hasToolbar: false, hasRunNonce: false, pendingNoncePrefix: false };
    }
    // 按发送后本轮全部新增响应容器去重合并可见正文，排除思考区与状态区，消除旧 message-content 互斥遮挡新式节点问题
    const turnResps = resps.slice(baselineResponseCount);
    let hasThink = false;
    let hasToolbar = false;
    const answerParts = [];

    for (const respEl of turnResps) {
      const explicitThoughts = respEl.querySelectorAll('model-thoughts, [data-test-id*="thought"]');
      for (const th of explicitThoughts) {
        const cleaned = extractCleanElementLabel(th);
        if (cleaned.length > 0 && !PLACEHOLDER_RE.test(cleaned)) {
          hasThink = true;
          break;
        }
      }

      // 有界多层单子包装下钻（最多 5 层）：兼容多层 wrapper 包裹 [thought-box, prose]，防外层整块被误判为思考块
      let children = Array.from(respEl.children);
      let unwrapDepth = 0;
      while (children.length === 1 && unwrapDepth < 5) {
        const onlyChild = children[0];
        const onlyTag = String(onlyChild?.tagName || '').toLowerCase();
        const onlyDtid = String(onlyChild?.getAttribute?.('data-test-id') || '').toLowerCase();
        if (
          onlyTag === 'model-thoughts' ||
          onlyDtid.includes('thought') ||
          onlyChild.querySelector(':scope > button[aria-expanded]') ||
          !onlyChild.children ||
          onlyChild.children.length === 0
        ) {
          break;
        }
        // 单层仅含单个子块时（非纯 <p>/<li> 文本叶子）继续下钻，找到真正的兄弟拆分处
        const onlyChildTag = onlyChild.children.length === 1 ? String(onlyChild.children[0]?.tagName || '').toLowerCase() : '';
        if (onlyChild.children.length === 1 && (onlyChildTag === 'p' || onlyChildTag === 'li' || onlyChildTag === 'pre')) {
          break;
        }
        children = Array.from(onlyChild.children);
        unwrapDepth += 1;
      }

      const thoughtChildSet = new Set();
      for (let i = 0; i < children.length; i += 1) {
        const ch = children[i];
        const beforeKnownCheck = knownThoughtEls.has(ch);
        if (isThoughtContainer(ch, i, children.length, children)) {
          thoughtChildSet.add(ch);
          if (!hasThink) {
            const btn = ch.querySelector('button[aria-expanded]');
            const btnCleaned = extractCleanElementLabel(btn || ch);
            if (btnCleaned.length > 0 && !PLACEHOLDER_RE.test(btnCleaned)) {
              hasThink = true;
            } else if (btn) {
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
        } else if (!beforeKnownCheck && !hasThink) {
          // 若 ch 内部嵌有被 isThoughtContainer 标记进 knownThoughtEls 的子思考卡片，同步置 hasThink=true
          const nestedExp = ch.querySelector('button[aria-expanded]');
          if (nestedExp) {
            let p = nestedExp.parentElement;
            while (p && p !== ch) {
              if (knownThoughtEls.has(p)) {
                hasThink = true;
                break;
              }
              p = p.parentElement;
            }
          }
        }
      }

      for (let i = 0; i < children.length; i += 1) {
        const ch = children[i];
        if (thoughtChildSet.has(ch)) continue;
        const role = (ch.getAttribute('role') || '').toLowerCase();
        if (role === 'toolbar' || role === 'status' || role === 'alert') continue;
        if (ch.matches('[data-test-id="confirmation-action-card"], remy-confirmation-card-v2')) continue;
        const txt = extractVisibleCleanText(ch, thoughtChildSet);
        const hasChildProse = Array.from(ch.querySelectorAll('p, li, h1, h2, h3, h4, pre, table, message-content')).some((n) => isVisibleEl(n));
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

      if (!hasToolbar) {
        const toolbarNodes = Array.from(
          respEl.querySelectorAll('[role="toolbar"], message-actions, [aria-label*="复制回答"], [aria-label*="Copy response" i]'),
        );
        const isInsideExcludedToolbarZone = (node) => {
          if (node.closest('pre, code, model-thoughts, [data-test-id*="thought"], [data-test-id*="code"]')) return true;
          let cur = node;
          while (cur && cur !== respEl) {
            if (knownThoughtEls.has(cur)) return true;
            const cls = String(cur.getAttribute?.('class') || '').toLowerCase();
            if (cls.includes('code-block') || cls.includes('code-header') || cls.includes('code-decoration')) return true;
            cur = cur.parentElement;
          }
          return false;
        };
        if (toolbarNodes.some((el) => isVisibleEl(el) && !isInsideExcludedToolbarZone(el))) {
          hasToolbar = true;
        }
      }
    }

    const rawJoined = answerParts.join('\n').trim();
    const stripped = stripLeadingNonceInPage(rawJoined);
    return {
      hasResp: true,
      hasThink,
      answerText: stripped.text,
      hasToolbar,
      hasRunNonce: stripped.hasNonce,
      pendingNoncePrefix: Boolean(stripped.pendingNoncePrefix),
    };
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
    hasResp: false,
    tThinkRel: null,
    tAnswerRel: null,
    lastGrowthRel: null,
    lastAnswerLen: 0,
    lastAnswerText: '',
    hasToolbar: false,
    hasRunNonce: false,
    textRegressed: false,
    retractCount: 0,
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
    if (snap.hasResp) {
      state.hasResp = true;
    }
    // 仅在首字正文尚未出现前记录思考开始时间，确保 t_req_to_think_ms <= t_req_to_answer_ms（对齐 wire.rs:233）
    if (snap.hasThink && state.tThinkRel === null && state.tAnswerRel === null) {
      state.tThinkRel = rel;
    }
    if (snap.hasToolbar) {
      state.hasToolbar = true;
    }
    const prevHasNonce = state.hasRunNonce;
    state.hasRunNonce = Boolean(snap.hasRunNonce);

    if (snap.pendingNoncePrefix && state.lastAnswerLen === 0) {
      if (!state.truncated && hasTruncatedContinueBtn()) {
        state.truncated = true;
      }
      if (!state.rateLimited && hasRateLimitAlert()) {
        state.rateLimited = true;
      }
      return;
    }

    const len = Array.from(snap.answerText).length;
    const prevText = state.lastAnswerText;
    const prevLen = state.lastAnswerLen;
    let prefixReplaced = false;
    if (prevLen >= 24 && len >= 24) {
      const prevHead = Array.from(prevText).slice(0, 20).join('');
      const curHead = Array.from(snap.answerText).slice(0, 20).join('');
      if (prevHead !== curHead) {
        prefixReplaced = true;
      }
    }

    if (len < prevLen || prefixReplaced) {
      const isNonceHeaderTransition = Boolean(
        !prevHasNonce &&
        snap.hasRunNonce &&
        prevLen > 0 &&
        prevLen <= normalizedRunNonce.length + 28 &&
        !state.hasToolbar,
      );
      const isTransientThoughtLeak =
        !prefixReplaced &&
        len === 0 &&
        snap.hasThink &&
        !state.hasToolbar &&
        !state.hasRunNonce &&
        prevLen > 0 &&
        prevLen < 120;
      if (isTransientThoughtLeak || isNonceHeaderTransition) {
        state.lastAnswerLen = len;
        state.lastAnswerText = snap.answerText;
        if (len > 0) {
          state.tAnswerRel = rel;
          state.lastGrowthRel = rel;
          state.samples = [{ t_ms: rel, answer_chars: len }];
        } else {
          state.tAnswerRel = null;
          state.lastGrowthRel = null;
          state.samples = [];
        }
      } else if (prefixReplaced || len === 0 || prevLen - len >= 4) {
        state.textRegressed = true;
        state.retractCount += 1;
        state.lastAnswerLen = len;
        state.lastAnswerText = snap.answerText;
        if (len > 0) {
          state.tAnswerRel = rel;
          state.lastGrowthRel = rel;
          state.samples = [{ t_ms: rel, answer_chars: len }];
        } else {
          state.tAnswerRel = null;
          state.lastGrowthRel = null;
          state.samples = [];
        }
      }
    } else if (len > prevLen) {
      if (state.tAnswerRel === null) {
        state.tAnswerRel = rel;
      }
      state.lastAnswerLen = len;
      state.lastAnswerText = snap.answerText;
      state.lastGrowthRel = rel;
      if (state.samples.length < 4000) {
        state.samples.push({ t_ms: rel, answer_chars: len });
      }
    } else if (len > 0) {
      state.lastAnswerText = snap.answerText;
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
        hasResp: state.hasResp,
        tThinkRel: state.tThinkRel,
        tAnswerRel: state.tAnswerRel,
        lastGrowthRel: state.lastGrowthRel,
        lastAnswerLen: state.lastAnswerLen,
        sampleCount: state.samples.length,
        hasToolbar: state.hasToolbar,
        hasRunNonce: state.hasRunNonce,
        textRegressed: state.textRegressed,
        retractCount: state.retractCount,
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
        hasResp: state.hasResp,
        tThinkRel: state.tThinkRel,
        tAnswerRel: state.tAnswerRel,
        lastGrowthRel: state.lastGrowthRel,
        samples: state.samples,
        finalAnswerText: state.lastAnswerText,
        truncated: state.truncated,
        rateLimited: state.rateLimited,
        hasToolbar: state.hasToolbar,
        hasRunNonce: state.hasRunNonce,
        textRegressed: state.textRegressed,
        retractCount: state.retractCount,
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
    let closed = false;
    try {
      closed = !page || (typeof page.isClosed === 'function' && Boolean(page.isClosed()));
    } catch {
      closed = false;
    }
    const deadlineMs = performance.now() + CLEANUP_TIMEOUT_MS * 4;
    const stepBudget = (cap = CLEANUP_TIMEOUT_MS) => Math.max(150, Math.min(cap, Math.floor(deadlineMs - performance.now())));

    try {
      if (page && !closed && typeof page.evaluate === 'function') {
        try {
          await withTimeout(
            page.evaluate(() => {
              try { window.__superswarmSpeedProbe?.destroy?.(); } catch {}
            }),
            stepBudget(CLEANUP_TIMEOUT_MS),
          );
        } catch {}
      }

      // 保持至少 1 个未关闭的 about:blank 占位页，防止关掉最后一个活页误退 Chrome 窗口
      if (page && !closed && typeof page.context === 'function') {
        try {
          const ctx = page.context();
          if (ctx && typeof ctx.pages === 'function') {
            const allPages = ctx.pages().filter((p) => {
              try { return typeof p?.isClosed === 'function' ? !p.isClosed() : true; } catch { return false; }
            });
            if (allPages.length <= 1 && typeof ctx.newPage === 'function') {
              await withTimeout(ctx.newPage(), stepBudget(CLEANUP_TIMEOUT_MS));
            }
          }
        } catch {}
      }

      if (page && !closed && typeof page.close === 'function') {
        try {
          const CLOSE_TIMED_OUT = Symbol('close_timeout');
          const closeRes = await withTimeout(
            page.close({ runBeforeUnload: true }).then(() => true).catch(() => false),
            stepBudget(CLEANUP_TIMEOUT_MS),
            CLOSE_TIMED_OUT,
          );
          if (typeof page.isClosed === 'function') {
            closed = Boolean(page.isClosed());
          } else {
            closed = closeRes === true;
          }
        } catch {
          closed = false;
        }
      }

      // 若 page.close 未成功，在断开 browser.close() 之前直接走 CDP Target.closeTarget 强关（迟到 resolve 的 session 自动 detach）
      if (!closed && browser && ownTargetId && typeof browser.newBrowserCDPSession === 'function') {
        let timedOutBcdp = false;
        try {
          const rawBcdpPromise = Promise.resolve().then(() => browser.newBrowserCDPSession());
          rawBcdpPromise.then((lateSession) => {
            if (timedOutBcdp && lateSession && typeof lateSession.detach === 'function') {
              lateSession.detach().catch(() => {});
            }
          }).catch(() => {});
          const bcdp = await withTimeout(rawBcdpPromise, stepBudget(CLEANUP_TIMEOUT_MS), null);
          if (!bcdp) {
            timedOutBcdp = true;
          } else {
            const res = await withTimeout(
              bcdp.send('Target.closeTarget', { targetId: ownTargetId }),
              stepBudget(CLEANUP_TIMEOUT_MS),
              null,
            );
            await withTimeout(bcdp.detach(), stepBudget(800), null);
            let pageIsClosed = false;
            try { pageIsClosed = typeof page?.isClosed === 'function' && Boolean(page.isClosed()); } catch {}
            if (res?.success || pageIsClosed) {
              closed = true;
            }
          }
        } catch {}
      }
    } finally {
      if (browser && typeof browser.close === 'function') {
        try {
          await withTimeout(browser.close(), stepBudget(CLEANUP_TIMEOUT_MS), null);
        } catch {}
      }
    }

    return closed;
  }

  /**
   * 实核页面停止按钮三态（严禁把探测超时/异常/缺方法伪装成 false 停笔！）：
   * - stopped_confirmed: 实测返回 isGenerating === false
   * - still_generating: 实测返回 isGenerating === true
   * - probe_timeout_unknown: 探测超时、异常或适配器缺失
   */
  async _probePageGeneratingState(adapter, page) {
    if (typeof adapter?.detectGeneratingState !== 'function') {
      return SPEED_STOP_CHECK_STATES.PROBE_TIMEOUT_UNKNOWN;
    }
    const res = await withTimeout(
      Promise.resolve().then(() => adapter.detectGeneratingState(page, { settleWaitMs: 0, throwOnError: true })),
      1500,
      null,
    );
    if (!res || typeof res !== 'object' || typeof res.isGenerating !== 'boolean') {
      return SPEED_STOP_CHECK_STATES.PROBE_TIMEOUT_UNKNOWN;
    }
    return res.isGenerating
      ? SPEED_STOP_CHECK_STATES.STILL_GENERATING
      : SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED;
  }

  async _isPageCurrentlyGenerating(adapter, page) {
    const st = await this._probePageGeneratingState(adapter, page);
    return st === SPEED_STOP_CHECK_STATES.STILL_GENERATING;
  }

  async _fetchCdpJson(url, { method = 'GET', timeoutMs = CLEANUP_TIMEOUT_MS } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(100, Number(timeoutMs) || CLEANUP_TIMEOUT_MS));
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const resp = await fetch(url, { method, headers: { Connection: 'close' }, signal: controller.signal });
      if (!resp || !resp.ok) return { ok: false, status: resp?.status ?? 0, data: null };
      const text = await resp.text().catch(() => '');
      let data = null;
      try { data = JSON.parse(text); } catch { data = text; }
      return { ok: true, status: resp.status, data };
    } catch (err) {
      const hasConnRefused = (e, depth = 0) => {
        if (!e || depth > 4) return false;
        const code = String(e.code || '').toUpperCase();
        if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(String(e.message || ''))) return true;
        if (Array.isArray(e.errors) && e.errors.some((sub) => hasConnRefused(sub, depth + 1))) return true;
        return hasConnRefused(e.cause, depth + 1);
      };
      return { ok: false, status: 0, data: null, connRefused: hasConnRefused(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 对关页未证实的孤立目标页进行只读/强关核验（跨重连与跨换进程均严守 Fail-Closed）：
   * 1) 优先直连目标槽 CDP 端口核实（绝不依赖内存态 browserRunning=false 短路），仅明确 ECONNREFUSED 且无存活托管进程时认作 Chrome 已退；
   * 2) CDP 超时、启动中或端口不可达但托管进程存活一律保守返 false；
   * 3) 有 targetId 时证实其不存在或补关成功；targetId 缺失且槽位无活跃业务页时，保底占位页后主动清理所有非 about:blank 僵尸页防永久死锁或重定向误放行。
   */
  async verifyOrCloseUnconfirmedTarget(slotId, targetId = null) {
    let cdpPort = null;
    let initialTargets = null;
    if (typeof this.chromePool?.probeSlotCdpStatus === 'function') {
      const probe = await this.chromePool.probeSlotCdpStatus(slotId, CLEANUP_TIMEOUT_MS).catch(() => null);
      if (!probe) return false;
      if (probe.status === 'not_running' || probe.status === 'slot_missing') {
        return true;
      }
      if (probe.status !== 'alive') {
        return false;
      }
      cdpPort = Number(probe.cdpPort);
      initialTargets = Array.isArray(probe.targets) ? probe.targets : null;
    } else if (typeof this.chromePool?.getExistingSlotCdp === 'function') {
      let browserInfo = null;
      try {
        browserInfo = await this.chromePool.getExistingSlotCdp(slotId);
      } catch {
        return false;
      }
      if (!browserInfo) {
        const slot = typeof this.chromePool?.getSlot === 'function' ? this.chromePool.getSlot(slotId) : null;
        const port = Number(slot?.cdpPort);
        if (!Number.isInteger(port) || port <= 0) return false;
        const listProbe = await this._fetchCdpJson(`http://127.0.0.1:${port}/json/list`, { timeoutMs: CLEANUP_TIMEOUT_MS });
        if (listProbe.connRefused) return true;
        if (!listProbe.ok || !Array.isArray(listProbe.data)) return false;
        cdpPort = port;
        initialTargets = listProbe.data;
      } else {
        cdpPort = Number(browserInfo.cdpPort);
      }
    } else {
      return false;
    }

    const adapter = typeof this.driver?._getAdapter === 'function' ? this.driver._getAdapter() : null;
    if (typeof adapter?.verifyOrCloseTarget === 'function') {
      return Boolean(await withTimeout(adapter.verifyOrCloseTarget({ slotId, cdpPort, targetId }), CLEANUP_TIMEOUT_MS * 2, false));
    }
    if (!Number.isInteger(cdpPort) || cdpPort <= 0) {
      return false;
    }

    const listUrl = `http://127.0.0.1:${cdpPort}/json/list`;
    let listRes = initialTargets;
    if (!Array.isArray(listRes)) {
      const fetched = await this._fetchCdpJson(listUrl, { timeoutMs: CLEANUP_TIMEOUT_MS });
      if (fetched.connRefused) return true;
      if (!fetched.ok || !Array.isArray(fetched.data)) return false;
      listRes = fetched.data;
    }

    const ensureBlankPlaceholder = async (targets) => {
      const pageTargets = targets.filter((t) => t?.type === 'page');
      const hasBlank = pageTargets.some((t) => !t?.url || String(t.url) === 'about:blank');
      if (!hasBlank && pageTargets.length <= 1) {
        await this._fetchCdpJson(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT', timeoutMs: CLEANUP_TIMEOUT_MS });
      }
    };

    if (targetId) {
      const stillThere = listRes.some((t) => String(t?.id || '') === String(targetId));
      if (!stillThere) return true;
      await ensureBlankPlaceholder(listRes);
      await this._fetchCdpJson(
        `http://127.0.0.1:${cdpPort}/json/close/${encodeURIComponent(String(targetId))}`,
        { timeoutMs: CLEANUP_TIMEOUT_MS },
      );
      const after = await this._fetchCdpJson(listUrl, { timeoutMs: CLEANUP_TIMEOUT_MS });
      if (after.connRefused) return true;
      return after.ok && Array.isArray(after.data) && !after.data.some((t) => String(t?.id || '') === String(targetId));
    }

    // targetId 缺失：仅当槽位无活跃业务页且非人工登录时，主动关闭所有非 about:blank 的页面目标（含重定向登录/错页）并二次复核
    const slotObj = typeof this.chromePool?.getSlot === 'function' ? this.chromePool.getSlot(slotId) : null;
    const nonBlankPages = listRes.filter(
      (t) => t?.type === 'page' && t?.id && String(t?.url || '').trim() !== '' && String(t?.url || '').trim() !== 'about:blank',
    );
    if (nonBlankPages.length === 0) {
      return true;
    }
    if (slotObj && (slotObj.activeTaskId || slotObj.manualLoginActive)) {
      return false;
    }
    await ensureBlankPlaceholder(listRes);
    for (const pg of nonBlankPages) {
      await this._fetchCdpJson(
        `http://127.0.0.1:${cdpPort}/json/close/${encodeURIComponent(String(pg.id))}`,
        { timeoutMs: CLEANUP_TIMEOUT_MS },
      );
    }
    const afterAll = await this._fetchCdpJson(listUrl, { timeoutMs: CLEANUP_TIMEOUT_MS });
    if (afterAll.connRefused) return true;
    if (!afterAll.ok || !Array.isArray(afterAll.data)) return false;
    return !afterAll.data.some(
      (t) => t?.type === 'page' && String(t?.url || '').trim() !== '' && String(t?.url || '').trim() !== 'about:blank',
    );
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
   * 执行单次无侵入 Gemini 纯文本流式测速采样，返回符合 V2.2 / V2.2.4 / V2.2.10 契约的脱敏载荷
   * （仅当 diagnosticsV2 === true 时附带 10 个扁平可选诊断键并允许非 completed 保留已实核 observed_model/effort；原文必经 try/finally 清零）。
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
    diagnosticsV2 = false,
    signal = null,
  }) {
    const enableV2 = Boolean(diagnosticsV2);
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
        diagnosticsV2: enableV2,
        signal,
      });
      if (mockRes?.report) {
        return {
          report: mockRes.report,
          pageClosed: mockRes.pageClosed !== false,
          ownTargetId: mockRes.ownTargetId || null,
          netAnchorMode: mockRes.netAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
          diagnostics: mockRes.diagnostics || null,
        };
      }
      if (mockRes?.outcome && mockRes.outcome !== SAMPLE_OUTCOMES.COMPLETED) {
        const mockObsModel = normalizeModelLabel(mockRes?.observedModel) || null;
        const mockObsEffort = normalizeEffortLabel(mockRes?.observedEffort) || null;
        const mockDiag = enableV2
          ? {
              dispatch_stage: mockRes.dispatchStage || SPEED_DISPATCH_STAGES.BEFORE_SEND,
              stop_check_state: mockRes.stopCheckState || SPEED_STOP_CHECK_STATES.PROBE_TIMEOUT_UNKNOWN,
              page_closed_confirmed: mockRes.pageClosed !== false,
              nonce_matched: Boolean(mockRes.nonceMatched),
              short_answer_class: mockRes.shortAnswerClass || SPEED_SHORT_ANSWER_CLASSES.NONE,
              net_anchor_mode: mockRes.netAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
              steady_points: Number.isInteger(mockRes.steadyPoints) ? mockRes.steadyPoints : 0,
              text_regressed: Boolean(mockRes.textRegressed),
              finish_basis: mockRes.finishBasis || SPEED_FINISH_BASES.ERROR,
              prompt_version: SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V2,
            }
          : null;
        return {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            observedModel: mockObsModel,
            observedEffort: mockObsEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: mockRes.outcome,
            skipOrErrorReason: mockRes.skipOrErrorReason || SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN,
            diagnosticsV2: enableV2,
            diagnostics: mockDiag,
          }),
          pageClosed: mockRes.pageClosed !== false,
          ownTargetId: mockRes.ownTargetId || null,
          netAnchorMode: mockRes.netAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
          diagnostics: mockDiag,
        };
      }
      const observedModel = normalizeModelLabel(mockRes?.observedModel) || null;
      const observedEffort = normalizeEffortLabel(mockRes?.observedEffort) || null;
      if (
        !observedModel ||
        observedModel !== normalizedRequestedModel ||
        (normalizedRequestedEffort && observedEffort !== normalizedRequestedEffort)
      ) {
        const mockDiag = enableV2
          ? {
              dispatch_stage: SPEED_DISPATCH_STAGES.BEFORE_SEND,
              stop_check_state: SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
              page_closed_confirmed: mockRes?.pageClosed !== false,
              nonce_matched: false,
              short_answer_class: SPEED_SHORT_ANSWER_CLASSES.NONE,
              net_anchor_mode: SPEED_NET_ANCHOR_MODES.NONE,
              steady_points: 0,
              text_regressed: false,
              finish_basis: SPEED_FINISH_BASES.ERROR,
              prompt_version: SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V2,
            }
          : null;
        return {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            observedModel,
            observedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: SAMPLE_OUTCOMES.FAILED,
            skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR,
            diagnosticsV2: enableV2,
            diagnostics: mockDiag,
          }),
          pageClosed: mockRes?.pageClosed !== false,
          ownTargetId: mockRes?.ownTargetId || null,
          netAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
          diagnostics: mockDiag,
        };
      }
      const metrics = computeStreamingMetrics({
        samples: mockRes?.samples || [],
        answerText: mockRes?.answerText || '',
        runNonce: mockRes?.runNonce || '',
        tReqMs: mockRes?.tReqMs ?? 0,
        tThinkMs: mockRes?.tThinkMs ?? null,
        tAnswerMs: mockRes?.tAnswerMs ?? null,
        tDomEndMs: mockRes?.tDomEndMs ?? null,
        tNetEndMs: mockRes?.tNetEndMs ?? null,
        targetTokens: safeTargetTokens,
        truncated: Boolean(mockRes?.truncated),
        domThrottled: Boolean(mockRes?.domThrottled),
        textRegressed: Boolean(mockRes?.textRegressed),
      });
      const mockNonceMatched = mockRes?.nonceMatched !== undefined
        ? Boolean(mockRes.nonceMatched)
        : Boolean(metrics._diagnostics?.nonce_matched);
      const mockShortClass =
        metrics.sample_quality === SAMPLE_QUALITIES.SHORT_OUTPUT && !mockNonceMatched
          ? SPEED_SHORT_ANSWER_CLASSES.UNCLASSIFIED_SHORT
          : SPEED_SHORT_ANSWER_CLASSES.NONE;
      const mockDiag = {
        dispatch_stage: mockRes?.dispatchStage || SPEED_DISPATCH_STAGES.STOPPED_SETTLED,
        stop_check_state: mockRes?.stopCheckState || SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
        page_closed_confirmed: mockRes?.pageClosed !== false,
        nonce_matched: mockNonceMatched,
        short_answer_class: mockRes?.shortAnswerClass || mockShortClass,
        net_anchor_mode: mockRes?.netAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
        steady_points: metrics._diagnostics?.steady_points ?? 0,
        text_regressed: Boolean(metrics._diagnostics?.text_regressed),
        finish_basis: mockRes?.finishBasis || (mockRes?.truncated ? SPEED_FINISH_BASES.TRUNCATED : SPEED_FINISH_BASES.TOOLBAR),
        prompt_version: SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V2,
      };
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
          ...(enableV2 ? mockDiag : {}),
        },
        pageClosed: mockRes?.pageClosed !== false,
        ownTargetId: mockRes?.ownTargetId || null,
        netAnchorMode: mockRes?.netAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
        diagnostics: mockDiag,
      };
    }

    if (!adapter || typeof adapter.openPage !== 'function') {
      const noAdapterDiag = {
        dispatch_stage: SPEED_DISPATCH_STAGES.BEFORE_SEND,
        stop_check_state: SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
        page_closed_confirmed: true,
        nonce_matched: false,
        short_answer_class: SPEED_SHORT_ANSWER_CLASSES.NONE,
        net_anchor_mode: SPEED_NET_ANCHOR_MODES.NONE,
        steady_points: 0,
        text_regressed: false,
        finish_basis: SPEED_FINISH_BASES.ERROR,
        prompt_version: SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V2,
      };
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
          diagnosticsV2: enableV2,
          diagnostics: noAdapterDiag,
        }),
        pageClosed: true,
        ownTargetId: null,
        netAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
        diagnostics: noAdapterDiag,
      };
    }

    let browserInfo = null;
    let launchedTemporarily = false;
    let page = null;
    let browser = null;
    let cdpSession = null;
    let ownTargetId = null;
    let openPageCloseFailed = false;
    let readonlyAcquired = false;
    let result = null;
    let observedMode = null;
    let observedModel = null;
    let observedEffort = null;
    let dispatchStage = SPEED_DISPATCH_STAGES.BEFORE_SEND;
    let lastStopCheckState = SPEED_STOP_CHECK_STATES.PROBE_TIMEOUT_UNKNOWN;
    let lastNonceMatched = false;
    let lastTextRegressed = false;
    let lastHasResp = false;
    let lastSeenLen = 0;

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
      resolvedAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
    };

    const buildDiagObject = ({
      stage = dispatchStage,
      stopState = lastStopCheckState,
      pageClosed = true,
      nonceMatched = lastNonceMatched,
      shortAnswerClass = SPEED_SHORT_ANSWER_CLASSES.NONE,
      netAnchorMode = netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
      steadyPoints = 0,
      textRegressed = lastTextRegressed,
      finishBasis = SPEED_FINISH_BASES.UNKNOWN,
    } = {}) => ({
      dispatch_stage: stage,
      stop_check_state: stopState,
      page_closed_confirmed: Boolean(pageClosed),
      nonce_matched: Boolean(nonceMatched),
      short_answer_class: shortAnswerClass,
      net_anchor_mode: netAnchorMode,
      steady_points: Number.isInteger(steadyPoints) && steadyPoints >= 0 ? steadyPoints : 0,
      text_regressed: Boolean(textRegressed),
      finish_basis: finishBasis,
      prompt_version: SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V2,
    });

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
          const skipDiag = buildDiagObject({
            stage: SPEED_DISPATCH_STAGES.BEFORE_SEND,
            stopState: SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
            pageClosed: true,
            finishBasis: SPEED_FINISH_BASES.ERROR,
          });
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
              diagnosticsV2: enableV2,
              diagnostics: skipDiag,
            }),
            pageClosed: true,
            ownTargetId: null,
            netAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
            diagnostics: skipDiag,
          };
          return result;
        }
        browserInfo = await this.chromePool.ensureSlotBrowser(slotId);
        launchedTemporarily = !browserInfo.reused;
      }

      const targetUrl = String(this.config?.geminiBaseUrl || DEFAULTS.GEMINI_BASE_URL).trim();
      let preOpenTargetIds = null;
      if (Number.isInteger(Number(browserInfo?.cdpPort)) && Number(browserInfo.cdpPort) > 0) {
        const preList = await this._fetchCdpJson(`http://127.0.0.1:${browserInfo.cdpPort}/json/list`, { timeoutMs: 800 });
        if (preList.ok && Array.isArray(preList.data)) {
          preOpenTargetIds = new Set(preList.data.map((t) => String(t?.id || '')).filter(Boolean));
        }
      }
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
      // 若新版 Gemini Island 更换 RPC 路径名导致主正则未命中，仅在同域长耗时多包流式 POST/长连上记录受严格时序校验的次级兜底
      ownTargetId = page?.__superswarmTargetId || null;
      if (page && typeof page.context === 'function') {
        const ctx = page.context();
        if (ctx && typeof ctx.newCDPSession === 'function') {
          cdpSession = await withTimeout(ctx.newCDPSession(page), CLEANUP_TIMEOUT_MS, null);
          if (cdpSession) {
            const targetInfo = await withTimeout(cdpSession.send('Target.getTargetInfo'), CLEANUP_TIMEOUT_MS, null);
            ownTargetId = targetInfo?.targetInfo?.targetId || ownTargetId;
            await withTimeout(cdpSession.send('Page.setWebLifecycleState', { state: 'active' }), CLEANUP_TIMEOUT_MS, null);
            await withTimeout(cdpSession.send('Emulation.setFocusEmulationEnabled', { enabled: true }), CLEANUP_TIMEOUT_MS, null);
            await withTimeout(cdpSession.send('Network.enable'), CLEANUP_TIMEOUT_MS, null);

            cdpSession.on('Network.requestWillBeSent', (ev) => {
              if (!netState.sendArmed) return;
              const method = String(ev?.request?.method || '').toUpperCase();
              const reqType = String(ev?.type || '');
              const reqUrl = String(ev?.request?.url || '');
              const allowGetLongPoll = method === 'GET' && ISLAND_LONG_POLL_CHANNEL_URL_PATTERN.test(reqUrl);
              if ((method !== 'POST' && !allowGetLongPoll) || !ALLOWED_STREAM_RESOURCE_TYPES.has(reqType)) return;
              if (!netState.streamRequestId && method === 'POST' && isMatchingStreamUrl(reqUrl)) {
                netState.streamRequestId = ev.requestId;
                netState.tReqNodeMs = performance.now();
                netState.resolvedAnchorMode = SPEED_NET_ANCHOR_MODES.PRIMARY_STREAM;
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
              const bytesDelta = Math.max(0, Number(ev?.dataLength || ev?.encodedDataLength || 0));
              if (ev?.requestId === netState.streamRequestId) {
                if (bytesDelta > 0) {
                  netState.tNetLastDataNodeMs = performance.now();
                }
                return;
              }
              const fb = netState.fallbackCandidates.get(ev?.requestId);
              if (fb && bytesDelta > 0) {
                fb.dataChunks += 1;
                fb.totalBytes += bytesDelta;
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
                  fb.totalBytes >= FALLBACK_STREAM_SSE_MIN_BYTES &&
                  durationMs >= FALLBACK_STREAM_MIN_DURATION_MS
                ) {
                  if (netState.completedFallbacks.length < 24) {
                    netState.completedFallbacks.push({ ...fb });
                  } else {
                    // 满 24 条时按 (totalBytes, dataChunks) 淘汰最小噪声流，绝不静默丢弃后完成的 50KB 真回答流
                    let minIdx = 0;
                    for (let k = 1; k < netState.completedFallbacks.length; k += 1) {
                      const cur = netState.completedFallbacks[k];
                      const minItem = netState.completedFallbacks[minIdx];
                      if (
                        (cur.totalBytes || 0) < (minItem.totalBytes || 0) ||
                        ((cur.totalBytes || 0) === (minItem.totalBytes || 0) && (cur.dataChunks || 0) < (minItem.dataChunks || 0))
                      ) {
                        minIdx = k;
                      }
                    }
                    const minItem = netState.completedFallbacks[minIdx];
                    if (
                      (fb.totalBytes || 0) > (minItem.totalBytes || 0) ||
                      ((fb.totalBytes || 0) === (minItem.totalBytes || 0) && (fb.dataChunks || 0) > (minItem.dataChunks || 0))
                    ) {
                      netState.completedFallbacks[minIdx] = { ...fb };
                    }
                  }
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
                netState.resolvedAnchorMode = SPEED_NET_ANCHOR_MODES.NONE;
                return;
              }
              // 任何非主动取消的中途断流一律按 network_error 处理，绝不伪装正常 completed
              netState.networkFailed = true;
            });
          }
        }
      }
      // 若 CDP session 不可用导致 ownTargetId 仍空，借 openPage 前后 /json/list 差集补采唯一新开目标 ID
      if (!ownTargetId && preOpenTargetIds && Number.isInteger(Number(browserInfo?.cdpPort))) {
        const postList = await this._fetchCdpJson(`http://127.0.0.1:${browserInfo.cdpPort}/json/list`, { timeoutMs: 800 });
        if (postList.ok && Array.isArray(postList.data)) {
          const added = postList.data.filter((t) => t?.type === 'page' && t?.id && !preOpenTargetIds.has(String(t.id)));
          if (added.length === 1) {
            ownTargetId = String(added[0].id);
          }
        }
      }

      // 初检认证/风控/限流态
      const preSnap = typeof adapter.inspectPage === 'function' ? await adapter.inspectPage(page) : null;
      if (preSnap) {
        const authCheck = checkPageForAuthOrChallenge(preSnap);
        if (authCheck.paused) {
          const authDiag = buildDiagObject({
            stage: SPEED_DISPATCH_STAGES.BEFORE_SEND,
            stopState: SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
            shortAnswerClass: SPEED_SHORT_ANSWER_CLASSES.AUTH_REQUIRED,
            finishBasis: SPEED_FINISH_BASES.ERROR,
          });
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
              diagnosticsV2: enableV2,
              diagnostics: authDiag,
            }),
            pageClosed: true,
            ownTargetId,
            netAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
            diagnostics: authDiag,
          };
          return result;
        }
        if (!isBenignPromoNoticeText(preSnap.errorBannerText || '') && RATE_LIMIT_TEXT_PATTERN.test(preSnap.errorBannerText || '')) {
          const rlDiag = buildDiagObject({
            stage: SPEED_DISPATCH_STAGES.BEFORE_SEND,
            stopState: SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
            shortAnswerClass: SPEED_SHORT_ANSWER_CLASSES.RATE_LIMITED,
            finishBasis: SPEED_FINISH_BASES.ERROR,
          });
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
              diagnosticsV2: enableV2,
              diagnostics: rlDiag,
            }),
            pageClosed: true,
            ownTargetId,
            netAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
            diagnostics: rlDiag,
          };
          return result;
        }
      }

      // 切换到目标模式（chat）、模型与（可选）思考等级，并做真实 DOM 二次核验（严禁伪造 observed_model / observed_effort）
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
        const domDiag = buildDiagObject({
          stage: SPEED_DISPATCH_STAGES.BEFORE_SEND,
          stopState: SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
          finishBasis: SPEED_FINISH_BASES.ERROR,
        });
        result = {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            observedModel,
            observedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: SAMPLE_OUTCOMES.FAILED,
            skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR,
            diagnosticsV2: enableV2,
            diagnostics: domDiag,
          }),
          pageClosed: true,
          ownTargetId,
          netAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
          diagnostics: domDiag,
        };
        return result;
      }

      // 构造高熵无重复纯文本提示词（prompt_version = 2，无 @、无工具触发），显式保留 runNonce 供收尾与短错句拦截双向核验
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

      // 记录发送前已有双向去重响应数并注入页内轻量双区流式探针（加 3s 超时护栏防主线程冻结死锁）
      const baselineRaw = await withTimeout(
        page.evaluate(() => {
          const modern = Array.from(document.querySelectorAll('[data-test-id="model-response"]'));
          const legacy = Array.from(document.querySelectorAll('model-response'));
          const candSet = new Set();
          const unique = [];
          for (const n of [...modern, ...legacy]) {
            if (n && !candSet.has(n)) {
              candSet.add(n);
              unique.push(n);
            }
          }
          if (unique.length <= 1) return unique.length;
          let count = 0;
          for (const node of unique) {
            let cur = node.parentElement;
            let hasAnc = false;
            while (cur && cur.nodeType === 1) {
              if (candSet.has(cur)) {
                hasAnc = true;
                break;
              }
              cur = cur.parentElement;
            }
            if (!hasAnc) count += 1;
          }
          return count;
        }),
        3000,
        null,
      );
      if (baselineRaw === null || !Number.isFinite(Number(baselineRaw))) {
        throw Object.assign(new Error('读取基线响应数超时'), { code: 'DOM_ERROR' });
      }
      const baselineResponseCount = Number(baselineRaw);
      const evalBeforeMs = performance.now();
      const installedRes = await withTimeout(
        page.evaluate(installInPageStreamProbeScript, {
          baselineResponseCount,
          throttleMs: SPEED_SAMPLE_DEFAULTS.OBSERVER_THROTTLE_MS,
          runNonce,
          promoPositivePatternSource: PROMO_BANNER_POSITIVE_PATTERN.source,
          promoExclusionPatternSource: PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN.source,
        }),
        3000,
        null,
      );
      if (!installedRes) {
        throw Object.assign(new Error('注入页内流式探针超时'), { code: 'DOM_ERROR' });
      }
      const evalAfterMs = performance.now();
      const nodeProbeAnchorMs = (evalBeforeMs + evalAfterMs) / 2;

      // 打开网络边界武装开关并快速点击发送：进入 clickSend 瞬间置 send_uncertain（中途抛错绝不误判 before_send）
      netState.sendArmed = true;
      dispatchStage = SPEED_DISPATCH_STAGES.SEND_UNCERTAIN;
      const sendRes = await adapter.clickSend(page, {
        waitForUrlChange: false,
        skipOnboardingWait: true,
      });
      dispatchStage = SPEED_DISPATCH_STAGES.SENT_NO_RESPONSE_DOM;
      const tSendClickNodeMs = Number.isFinite(sendRes?.clickedAtNodeMs)
        ? sendRes.clickedAtNodeMs
        : performance.now();

      const deadlineNodeMs = tSendClickNodeMs + safeMaxDurationSec * 1000;
      let timedOut = false;
      let failedReason = null;
      let finishedCleanly = false;
      let finishBasis = SPEED_FINISH_BASES.UNKNOWN;
      let stableSinceNodeMs = null;
      lastSeenLen = 0;

      // 严守总剩余预算（不按 45s 强停无节点长思考，兼容历史有效 L7 136s / Helium 56s 首字等待）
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

        const light = await withTimeout(
          Promise.resolve().then(() => page.evaluate(() => window.__superswarmSpeedProbe?.getLightStatus?.() || null)),
          3000,
          null,
        );
        if (!light) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR;
          break;
        }
        if (light.rateLimited) {
          failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED;
          break;
        }

        const nowNode = performance.now();
        const curLen = Number(light.lastAnswerLen || 0);
        const curHasResp = Boolean(light.hasResp || curLen > 0 || light.tThinkRel !== null || light.hasToolbar);
        if (curHasResp) lastHasResp = true;
        lastNonceMatched = Boolean(light.hasRunNonce);
        if (light.textRegressed) lastTextRegressed = true;

        if (curLen > 0) {
          dispatchStage = SPEED_DISPATCH_STAGES.PARTIAL_GENERATING_AT_EXIT;
        } else if (lastHasResp) {
          dispatchStage = SPEED_DISPATCH_STAGES.SENT_NO_ANSWER_TEXT;
        } else {
          dispatchStage = SPEED_DISPATCH_STAGES.SENT_NO_RESPONSE_DOM;
        }

        if (curLen !== lastSeenLen) {
          lastSeenLen = curLen;
          stableSinceNodeMs = null;
        }

        const stopCheckState = await this._probePageGeneratingState(adapter, page);
        lastStopCheckState = stopCheckState;

        // V2.2.10 硬判停规则：
        // 1) 探测超时/异常（probe_timeout_unknown）绝不得视作非生成停笔；
        // 2) 网络结束（tNetEndNodeMs !== null）绝不能在 0 字正文下单独配非生成提前判停；
        // 3) 仅在 stopped_confirmed 且 (已有真实正文 OR 命中可见截断按钮) 时，才进入稳定倒计时。
        const hasStrongDoneSignal = Boolean(
          light.hasToolbar ||
          light.truncated ||
          netState.tNetEndNodeMs !== null ||
          (light.hasRunNonce && curLen >= WEAK_SHORT_ANSWER_CHAR_THRESHOLD),
        );
        if (
          stopCheckState === SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED &&
          (curLen > 0 || Boolean(light.truncated))
        ) {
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
            dispatchStage = SPEED_DISPATCH_STAGES.STOPPED_SETTLED;
            if (light.truncated) {
              finishBasis = SPEED_FINISH_BASES.TRUNCATED;
            } else if (light.hasToolbar) {
              finishBasis = SPEED_FINISH_BASES.TOOLBAR;
            } else if (netState.tNetEndNodeMs !== null) {
              finishBasis = SPEED_FINISH_BASES.NETWORK_AND_STABLE;
            } else {
              finishBasis = SPEED_FINISH_BASES.STOP_AND_STABLE;
            }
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
        const resolvedFinishBasis =
          finalOutcome === SAMPLE_OUTCOMES.TIMEOUT
            ? (dispatchStage === SPEED_DISPATCH_STAGES.SENT_NO_RESPONSE_DOM
                ? SPEED_FINISH_BASES.NO_RESPONSE
                : SPEED_FINISH_BASES.TIMEOUT)
            : SPEED_FINISH_BASES.ERROR;
        const resolvedShortClass =
          refinedReason === SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED
            ? SPEED_SHORT_ANSWER_CLASSES.RATE_LIMITED
            : (refinedReason === SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED
                ? SPEED_SHORT_ANSWER_CLASSES.AUTH_REQUIRED
                : SPEED_SHORT_ANSWER_CLASSES.NONE);
        const failDiag = buildDiagObject({
          stage: dispatchStage,
          stopState: lastStopCheckState,
          nonceMatched: lastNonceMatched,
          shortAnswerClass: resolvedShortClass,
          textRegressed: lastTextRegressed,
          finishBasis: resolvedFinishBasis,
        });
        result = {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            observedModel,
            observedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: finalOutcome,
            skipOrErrorReason: refinedReason,
            diagnosticsV2: enableV2,
            diagnostics: failDiag,
          }),
          pageClosed: true,
          ownTargetId,
          netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
          diagnostics: failDiag,
        };
        return result;
      }

      const finalData = await withTimeout(
        Promise.resolve().then(() => page.evaluate(() => window.__superswarmSpeedProbe?.finalize?.() || null)),
        3000,
        null,
      );
      if (!finalData) {
        const finDomDiag = buildDiagObject({
          stage: dispatchStage,
          stopState: lastStopCheckState,
          finishBasis: SPEED_FINISH_BASES.ERROR,
        });
        result = {
          report: buildNonCompletedSampleReport({
            sessionGen,
            probeId,
            slotId,
            requestedModel: normalizedRequestedModel,
            requestedEffort: normalizedRequestedEffort,
            observedModel,
            observedEffort,
            mode: normalizedMode,
            promptProfile: normalizedProfile,
            outcome: SAMPLE_OUTCOMES.FAILED,
            skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR,
            diagnosticsV2: enableV2,
            diagnostics: finDomDiag,
          }),
          pageClosed: true,
          ownTargetId,
          netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
          diagnostics: finDomDiag,
        };
        return result;
      }

      lastNonceMatched = Boolean(finalData.hasRunNonce);
      if (finalData.textRegressed) lastTextRegressed = true;

      let metrics;
      let completedDiag;
      try {
        if (finalData.rateLimited || netState.rateLimited) {
          const rlDiag = buildDiagObject({
            stage: dispatchStage,
            stopState: lastStopCheckState,
            nonceMatched: lastNonceMatched,
            shortAnswerClass: SPEED_SHORT_ANSWER_CLASSES.RATE_LIMITED,
            textRegressed: lastTextRegressed,
            finishBasis: SPEED_FINISH_BASES.ERROR,
          });
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              observedModel,
              observedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED,
              diagnosticsV2: enableV2,
              diagnostics: rlDiag,
            }),
            pageClosed: true,
            ownTargetId,
            netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
            diagnostics: rlDiag,
          };
          return result;
        }
        if (netState.authRequired) {
          const authDiag = buildDiagObject({
            stage: dispatchStage,
            stopState: lastStopCheckState,
            nonceMatched: lastNonceMatched,
            shortAnswerClass: SPEED_SHORT_ANSWER_CLASSES.AUTH_REQUIRED,
            textRegressed: lastTextRegressed,
            finishBasis: SPEED_FINISH_BASES.ERROR,
          });
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              observedModel,
              observedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED,
              diagnosticsV2: enableV2,
              diagnostics: authDiag,
            }),
            pageClosed: true,
            ownTargetId,
            netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
            diagnostics: authDiag,
          };
          return result;
        }
        if (netState.networkFailed) {
          const netDiag = buildDiagObject({
            stage: dispatchStage,
            stopState: lastStopCheckState,
            nonceMatched: lastNonceMatched,
            textRegressed: lastTextRegressed,
            finishBasis: SPEED_FINISH_BASES.ERROR,
          });
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              observedModel,
              observedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: SAMPLE_SKIP_OR_ERROR_REASONS.NETWORK_ERROR,
              diagnosticsV2: enableV2,
              diagnostics: netDiag,
            }),
            pageClosed: true,
            ownTargetId,
            netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
            diagnostics: netDiag,
          };
          return result;
        }

        // 若 0 字输出，核查是否为登录墙或限流横幅
        const finalStripped = stripLeadingRunNonceLine(finalData.finalAnswerText || '', runNonce);
        const effectiveNonceMatched = Boolean(finalData.hasRunNonce || finalStripped.nonceMatched);
        lastNonceMatched = effectiveNonceMatched;

        if (!finalStripped.text) {
          const emptyReason = await this._inspectPostFailureReason(adapter, page, null);
          const resolvedEmptyReason = emptyReason || SAMPLE_SKIP_OR_ERROR_REASONS.DOM_ERROR;
          const emptyDiag = buildDiagObject({
            stage: lastHasResp ? SPEED_DISPATCH_STAGES.SENT_NO_ANSWER_TEXT : SPEED_DISPATCH_STAGES.SENT_NO_RESPONSE_DOM,
            stopState: lastStopCheckState,
            nonceMatched: effectiveNonceMatched,
            shortAnswerClass: resolvedEmptyReason === SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED
              ? SPEED_SHORT_ANSWER_CLASSES.RATE_LIMITED
              : (resolvedEmptyReason === SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED
                  ? SPEED_SHORT_ANSWER_CLASSES.AUTH_REQUIRED
                  : SPEED_SHORT_ANSWER_CLASSES.NONE),
            textRegressed: lastTextRegressed,
            finishBasis: finalData.truncated ? SPEED_FINISH_BASES.TRUNCATED : SPEED_FINISH_BASES.ERROR,
          });
          // 零字输出（含零字截断或 finalize 归零）严禁发出 outcome="completed" 撞核心 400，一律走 failed
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              observedModel,
              observedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: SAMPLE_OUTCOMES.FAILED,
              skipOrErrorReason: resolvedEmptyReason,
              diagnosticsV2: enableV2,
              diagnostics: emptyDiag,
            }),
            pageClosed: true,
            ownTargetId,
            netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
            diagnostics: emptyDiag,
          };
          return result;
        }

        // 拦截正文中的限流/认证/平台暂时错误（含裸「Gemini 目前无法回答」）/中英繁政策拒答短句（含回显 nonce 后紧接拒答/暂错）
        const answerErrHit = classifySpeedAnswerErrorOrRateLimit(
          effectiveNonceMatched ? `RUN_NONCE=${runNonce}\n${finalStripped.text}` : finalStripped.text,
          { runNonce },
        );
        if (answerErrHit) {
          const errShortClass = mapAnswerErrorCategoryToShortClass(answerErrHit.category);
          const errDiag = buildDiagObject({
            stage: dispatchStage,
            stopState: lastStopCheckState,
            nonceMatched: effectiveNonceMatched,
            shortAnswerClass: errShortClass,
            textRegressed: lastTextRegressed,
            finishBasis: SPEED_FINISH_BASES.ERROR,
          });
          result = {
            report: buildNonCompletedSampleReport({
              sessionGen,
              probeId,
              slotId,
              requestedModel: normalizedRequestedModel,
              requestedEffort: normalizedRequestedEffort,
              observedModel,
              observedEffort,
              mode: normalizedMode,
              promptProfile: normalizedProfile,
              outcome: answerErrHit.outcome,
              skipOrErrorReason: answerErrHit.reason,
              diagnosticsV2: enableV2,
              diagnostics: errDiag,
            }),
            pageClosed: true,
            ownTargetId,
            netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
            diagnostics: errDiag,
          };
          return result;
        }

        // 统一单调时钟换算（优先主 StreamGenerate CDP 同源时钟，其次经时间窗与流式重叠核验的 Island 兜底流，均未命中忠实保留 null）
        const tAnswerAbsNodeMs = finalData.tAnswerRel !== null ? nodeProbeAnchorMs + finalData.tAnswerRel : null;
        const tDomEndAbsNodeMs = finalData.lastGrowthRel !== null ? nodeProbeAnchorMs + finalData.lastGrowthRel : null;
        const finalAnswerUtf8Bytes = Buffer.byteLength(finalStripped.text, 'utf8');
        const selectedFallback = !netState.streamRequestId
          ? selectFallbackStreamAnchor({
              completedFallbacks: netState.completedFallbacks,
              inflightFallbacks: Array.from(netState.fallbackCandidates.values()),
              tSendClickNodeMs,
              tAnswerAbsNodeMs,
              tDomEndAbsNodeMs,
              finalUtf8Bytes: finalAnswerUtf8Bytes,
            })
          : null;
        const activeNetAnchor = netState.streamRequestId
          ? {
              mode: SPEED_NET_ANCHOR_MODES.PRIMARY_STREAM,
              tReqNodeMs: netState.tReqNodeMs,
              tReqCdpSec: netState.tReqCdpSec,
              tNetEndNodeMs: netState.tNetEndNodeMs,
              tNetEndCdpSec: netState.tNetEndCdpSec,
              tNetLastDataNodeMs: netState.tNetLastDataNodeMs,
            }
          : (selectedFallback
              ? {
                  mode: SPEED_NET_ANCHOR_MODES.FALLBACK_STREAM,
                  ...selectedFallback,
                }
              : {
                  mode: SPEED_NET_ANCHOR_MODES.NONE,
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
          answerText: finalStripped.text,
          runNonce,
          tReqMs: tReqRelToProbe,
          tThinkMs: tThinkRel,
          tAnswerMs: tAnswerRel,
          tDomEndMs: tDomEndRel,
          tNetEndMs: tNetEndRel,
          targetTokens: safeTargetTokens,
          truncated: Boolean(finalData.truncated),
          domThrottled: Boolean(finalData.domThrottled),
          textRegressed: Boolean(lastTextRegressed),
          legacyCoreCompat: !enableV2,
        });

        const finalShortAnswerClass =
          metrics.sample_quality === SAMPLE_QUALITIES.SHORT_OUTPUT && !effectiveNonceMatched
            ? SPEED_SHORT_ANSWER_CLASSES.UNCLASSIFIED_SHORT
            : SPEED_SHORT_ANSWER_CLASSES.NONE;
        const finalTextRegressed = Boolean(lastTextRegressed || metrics._diagnostics?.text_regressed);
        const finalSteadyPoints = metrics._diagnostics?.steady_points ?? 0;
        const finalFinishBasis = finalData.truncated ? SPEED_FINISH_BASES.TRUNCATED : finishBasis;
        completedDiag = buildDiagObject({
          stage: dispatchStage,
          stopState: lastStopCheckState,
          nonceMatched: effectiveNonceMatched,
          shortAnswerClass: finalShortAnswerClass,
          netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
          steadyPoints: finalSteadyPoints,
          textRegressed: finalTextRegressed,
          finishBasis: finalFinishBasis,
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
          ...(enableV2 ? completedDiag : {}),
        },
        pageClosed: true,
        ownTargetId,
        netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
        diagnostics: completedDiag,
      };
      return result;
    } catch (err) {
      if (err && err.pageCloseConfirmed === false) {
        openPageCloseFailed = true;
        ownTargetId = ownTargetId || err.ownTargetId || null;
      }
      const reason = classifyCatchReason(err);
      const isTimeoutCatch = reason === SAMPLE_SKIP_OR_ERROR_REASONS.TIMEOUT;
      const effectiveStopState =
        dispatchStage === SPEED_DISPATCH_STAGES.BEFORE_SEND && !openPageCloseFailed
          ? SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED
          : lastStopCheckState;
      const catchDiag = buildDiagObject({
        stage: dispatchStage,
        stopState: effectiveStopState,
        pageClosed: !openPageCloseFailed,
        nonceMatched: lastNonceMatched,
        shortAnswerClass: reason === SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED
          ? SPEED_SHORT_ANSWER_CLASSES.RATE_LIMITED
          : (reason === SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED
              ? SPEED_SHORT_ANSWER_CLASSES.AUTH_REQUIRED
              : SPEED_SHORT_ANSWER_CLASSES.NONE),
        textRegressed: lastTextRegressed,
        finishBasis: isTimeoutCatch ? SPEED_FINISH_BASES.TIMEOUT : SPEED_FINISH_BASES.ERROR,
      });
      result = {
        report: buildNonCompletedSampleReport({
          sessionGen,
          probeId,
          slotId,
          requestedModel: normalizedRequestedModel,
          requestedEffort: normalizedRequestedEffort,
          observedModel,
          observedEffort,
          mode: normalizedMode,
          promptProfile: normalizedProfile,
          outcome: isTimeoutCatch ? SAMPLE_OUTCOMES.TIMEOUT : SAMPLE_OUTCOMES.FAILED,
          skipOrErrorReason: reason,
          diagnosticsV2: enableV2,
          diagnostics: catchDiag,
        }),
        pageClosed: !openPageCloseFailed,
        ownTargetId,
        netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
        diagnostics: catchDiag,
      };
      return result;
    } finally {
      let closed = !openPageCloseFailed;
      try {
        if (cdpSession) {
          try { cdpSession.removeAllListeners?.(); } catch {}
          await withTimeout(cdpSession.send('Network.disable'), CLEANUP_TIMEOUT_MS).catch(() => {});
          await withTimeout(cdpSession.detach(), CLEANUP_TIMEOUT_MS).catch(() => {});
        }
        const hadOpenedTarget = Boolean(page || browser);
        if (hadOpenedTarget) {
          const forceClosed = await this._forceCloseTempPage(page, browser, ownTargetId).catch(() => false);
          closed = forceClosed && !openPageCloseFailed;
        }
      } finally {
        // 无论关页是否异常，必须释放 readonlyRefCount，杜绝永久泄漏
        if (readonlyAcquired && typeof this.chromePool?.releaseReadonly === 'function') {
          try { this.chromePool.releaseReadonly(slotId); } catch {}
        }
      }
      // 若本次系独占临时拉起非保活 Chrome 且关页未证实，强回收该临时托管 Chrome 防止冻结页长期锁死非保活槽
      if (launchedTemporarily && closeAfterIfLaunched && typeof this.chromePool?.closeSlotBrowser === 'function') {
        const browserKilled = await withTimeout(
          this.chromePool.closeSlotBrowser(slotId),
          CLEANUP_TIMEOUT_MS * 2,
          false,
        ).catch(() => false);
        if (!closed && browserKilled === true) {
          closed = true;
        }
      }
      if (result && typeof result === 'object') {
        result.pageClosed = closed;
        result.ownTargetId = ownTargetId;
        if (result.diagnostics && typeof result.diagnostics === 'object') {
          result.diagnostics.page_closed_confirmed = closed;
        }
        if (enableV2 && result.report && typeof result.report === 'object') {
          result.report.page_closed_confirmed = closed;
        }
      }
      if (!closed) {
        this.eventLogger?.emit('speed_sample_page_close_unconfirmed', {
          probe_id: String(probeId || ''),
          slot_id: String(slotId || ''),
        }, 'warn');
      }
    }
  }
}
