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
  SPEED_TOKENIZER_VERSIONS,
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
  normalizeModeRequest,
  normalizeModelLabel,
  resolveRequestedGeminiModel,
} from '../browser/gemini-driver.mjs';
import {
  ANSWER_AUTH_REQUIRED_PATTERN,
  ANSWER_PLATFORM_ERROR_PATTERN,
  ANSWER_POLICY_REFUSAL_PATTERN,
  ANSWER_RATE_LIMIT_PATTERN,
  EXPLICIT_POLICY_ANCHOR_PATTERN,
  MODEL_SELF_REFUSAL_STANCE_PATTERN,
  REFUSAL_ACTION_VERB_PATTERN,
  buildNonCompletedSampleReport,
  buildSpeedSamplePrompt,
  buildSpeedSamplePromptSpec,
  computeStreamingMetrics,
  matchNaturalTitleAnchor,
  matchesExplicitPolicyRefusal,
  normalizeTokenizerVersion,
  resolveSpeedPromptVersion,
  stripLeadingRunNonceLine,
  stripZeroWidthChars,
} from './speed-metrics.mjs';

export { ANSWER_POLICY_REFUSAL_PATTERN, matchesExplicitPolicyRefusal };

const PROD_STREAM_URL_PATTERN = /(?:assistant\.lamda\.BardFrontendService\/StreamGenerate|[:/]StreamGenerate(?:Content)?|[:/]GenerateContent)(?:[/?;#]|$)/i;
const LOCAL_MOCK_STREAM_URL_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-stream-generate(?:\?|$)/i;
const LOCAL_MOCK_FALLBACK_STREAM_URL_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-island-fallback-stream(?:\?|$)/i;
const LOCAL_MOCK_PRECONNECTED_STREAM_URL_PATTERN = /^(?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-preconnected-stream(?:\?|$)/i;
const LOCAL_MOCK_MODERN_STREAM_URL_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-modern-stream\/?(?:\?|#|$)/i;
export const GEMINI_MODERN_STREAM_URL_PATTERN =
  /^https:\/\/geminiweb-pa\.clients6\.google\.com\/v\d+(?:alpha|beta\d*)?\/(?:executeGraphqlStream|processSession)(?:[:/?#]|$)/i;
const GEMINI_MODERN_STREAM_CANONICAL_PREFIX_PATTERN =
  /^(https:\/\/geminiweb-pa\.clients6\.google\.com\/v\d+(?:alpha|beta\d*)?\/(?:executeGraphqlStream|processSession))(?:[:/?#]|$)/i;
const GEMINI_FALLBACK_STREAM_HOST_PATTERN =
  /^https:\/\/(?:(?:[a-z0-9-]+\.)?gemini\.google\.com|(?:[a-z0-9-]+\.)?clients6\.google\.com|(?:[a-z0-9-]+\.)?googleapis\.com)\//i;
const GEMINI_WS_STREAM_HOST_PATTERN =
  /^wss:\/\/(?:(?:[a-z0-9-]+\.)?gemini\.google\.com|(?:[a-z0-9-]+\.)?clients6\.google\.com|(?:[a-z0-9-]+\.)?googleapis\.com)\//i;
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
const STRICT_NONCE_FOLLOWED_RATE_LIMIT_PATTERN =
  /(?:too many requests|rate limit|quota exceeded|reached (?:your|the) .{0,24}limit|limit\s+reached|usage limit|capacity limit|try again in \d+|请求过于频繁|請求過於頻繁|请求过多|請求過多|(?:您|你|当前账号|當前帳號|该账号|該帳號).{0,16}(?:已?达到?|已?達到?|超出).{0,20}(?:上限|限额|限額|限制|配额|配額)|(?:使用|用量|请求|請求|对话|對話|提问|提問|次数|次數|配额|配額)(?:上限|限额|限額|已满|已滿|已用完|不足)|配额不足|配額不足|用量已满|用量已滿|次数已用完|次數已用完|配额已用完|配額已用完|\b429\b)/i;
// ANSWER_AUTH_REQUIRED_PATTERN / ANSWER_PLATFORM_ERROR_PATTERN / ANSWER_POLICY_REFUSAL_PATTERN / matchesExplicitPolicyRefusal 统一自 speed-metrics.mjs 单一真源复用

// V2.2.14：当模型先回显 RUN_NONCE 后紧接确定性系统 UI 平台暂错时的严格锚定匹配（彻底去除自由文本能力抽风分支，对齐系统主语与轻量包裹符，排除第一人称自由短句与正常技术短文）
const STRICT_NONCE_FOLLOWED_PLATFORM_ERROR_PATTERN =
  /^[\s（(【\[`*"'「『]*(?:(?:(?:(?:Gemini|系统|系統|服务|服務)\s*)?(?:目前|暂时|当前|暫時|當前)(?:无法|無法)(?:处理|處理|回答|响应|響應|回复|回覆|生成|完成)[^。！？.!?]{0,24}[。！？.!?]?|(?:出了点问题|出了點問題|发生了?错误|發生了?錯誤|出错了|出錯了|系统繁忙|系統繁忙|服务暂时不可用|服務暫時不可用|(?:无法|無法)生成回[复覆]|生成失败|生成失敗)[^。！？.!?]{0,24}[。！？.!?]?)(?:[\s，,。！？.!?]*(?:请稍[后候](?:再试|重试)|請稍[後候](?:再試|重試))[。！？.!?]?)?|(?:something went wrong|(?:an? )?(?:unknown |unexpected )?error occurred|there was (?:an error|a problem)[^.!?,]{0,48}|(?:the\s+)?service\s+(?:is\s+)?(?:temporarily\s+)?unavailable|(?:gemini|the\s+system|the\s+service|we(?:['’]re|\s+are)?)\s+(?:(?:is|are)\s+)?(?:currently\s+|temporarily\s+)?(?:unable\s+to|couldn['’]t|cannot|can['’]t)\s+(?:process|generate|complete|respond|answer)[^.!?,]{0,48}|(?:(?:sorry|oops|error)[,:\s]+)?(?:currently\s+|temporarily\s+)?(?:unable\s+to|couldn['’]t)\s+(?:process|generate|complete|respond|answer)[^.!?,]{0,48})(?:[.,!?]+)?(?:\s*(?:please\s+)?try again(?: later)?[.!?]?)?)[\s）)】\]`*"'」』]*$/i;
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

export function isModernGeminiStreamUrl(rawUrl) {
  const url = String(rawUrl || '');
  if (LOCAL_MOCK_MODERN_STREAM_URL_PATTERN.test(url)) return true;
  return GEMINI_MODERN_STREAM_URL_PATTERN.test(url);
}

/**
 * 提取现代流式通道（executeGraphqlStream / processSession / 本地 mock-modern-stream）的规范化脱敏路径键
 * （仅保留协议 + 域名 + 规范 RPC 端点，严格剥离任何子路径会话 ID、:verb、尾斜杠、query 与 hash），
 * 用于安全识别并合并长任务约 45s 自动续连的同路径分段流。
 */
export function extractModernStreamPathKey(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url || !isModernGeminiStreamUrl(url)) return null;
  const prodMatch = GEMINI_MODERN_STREAM_CANONICAL_PREFIX_PATTERN.exec(url);
  if (prodMatch) {
    return prodMatch[1].toLowerCase();
  }
  try {
    const parsed = new URL(url);
    return `${parsed.origin.toLowerCase()}${parsed.pathname.toLowerCase().replace(/\/+$/, '')}`;
  } catch {
    return null;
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

export function isPreconnectedStreamCandidateUrl(rawUrl) {
  const url = String(rawUrl || '');
  if (LOCAL_MOCK_PRECONNECTED_STREAM_URL_PATTERN.test(url)) return true;
  if (isModernGeminiStreamUrl(url)) return true;
  if (ISLAND_LONG_POLL_CHANNEL_URL_PATTERN.test(url)) return true;
  if (GEMINI_NON_STREAM_NOISE_URL_PATTERN.test(url)) return false;
  if (GEMINI_WS_STREAM_HOST_PATTERN.test(url)) return true;
  return GEMINI_FALLBACK_STREAM_HOST_PATTERN.test(url);
}

export function isPreconnectedWebSocketUrl(rawUrl) {
  const url = String(rawUrl || '');
  if (/^wss?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mock-preconnected-stream(?:\?|$)/i.test(url)) return true;
  if (GEMINI_NON_STREAM_NOISE_URL_PATTERN.test(url)) return false;
  return GEMINI_WS_STREAM_HOST_PATTERN.test(url);
}

/**
 * 识别 Gemini 未弹警报栏却直接把限流/认证/政策拒答/确定性系统 UI 报错短句吐成回答正文的场景（防误判 completed）。
 * - 严格保留 4 道硬确定性拦截及优先级：限流 > 鉴权 > 双锚明确政策/安全/指南/条款/违规拒答（含能力+政策混合句） > 确定性系统 UI 报错；
 * - 其余模型自由生成的极短回复（含原 7 类能力自述句与任意自由短答）一律返回 null，自然进入 completed + short_output + unclassified_short；
 * - 命中本次 runNonce 且长度超 160 字或总长超 260 字的正常技术长文一律放行；Google 正向促销文案一律不当作限流。
 */
export function classifySpeedAnswerErrorOrRateLimit(rawText, { runNonce = '', promptVersion = SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V2 } = {}) {
  const rawStr = stripZeroWidthChars(rawText);
  const isNaturalV3 = Number(promptVersion) === SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V3;
  const stripped = isNaturalV3
    ? { text: rawStr.replace(/\r\n/g, '\n').trim(), nonceMatched: false }
    : stripLeadingRunNonceLine(rawStr, runNonce);
  const text = String(stripped.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  // 码点门槛严格基于剥离零宽后的原始纯净正文（防省略号 `…` 等 NFKC 扩张字符击穿 260/160 门禁）
  const charCount = Array.from(text).length;
  if (charCount > 260) {
    return null;
  }
  // 统一在 NFKC 归一化文本上执行正向促销白名单与 4 类确定性正则（拦截全角 Ｇｅｍｉｎｉ / ４２９ / ｐｏｌｉｃｙ 等变体）
  const matchText = text.normalize('NFKC');
  if (isBenignPromoNoticeText(matchText)) {
    return null;
  }
  // v2 命中本次 runNonce：正常技术短文不误杀，仅严守 限流 > 鉴权 > 双锚政策拒答 > 确定性系统 UI 暂错
  if (!isNaturalV3 && stripped.nonceMatched) {
    if (charCount > 160) return null;
    if (STRICT_NONCE_FOLLOWED_RATE_LIMIT_PATTERN.test(matchText)) {
      return {
        outcome: SAMPLE_OUTCOMES.FAILED,
        reason: SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED,
        category: 'answer_rate_limit',
      };
    }
    if (ANSWER_AUTH_REQUIRED_PATTERN.test(matchText)) {
      return {
        outcome: SAMPLE_OUTCOMES.FAILED,
        reason: SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED,
        category: 'answer_auth_required',
      };
    }
    if (matchesExplicitPolicyRefusal(matchText)) {
      return {
        outcome: SAMPLE_OUTCOMES.FAILED,
        reason: SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN,
        category: 'answer_policy_refusal',
      };
    }
    if (STRICT_NONCE_FOLLOWED_PLATFORM_ERROR_PATTERN.test(matchText)) {
      return {
        outcome: SAMPLE_OUTCOMES.FAILED,
        reason: SAMPLE_SKIP_OR_ERROR_REASONS.NETWORK_ERROR,
        category: 'answer_platform_error',
      };
    }
    return null;
  }
  if (ANSWER_RATE_LIMIT_PATTERN.test(matchText)) {
    return {
      outcome: SAMPLE_OUTCOMES.FAILED,
      reason: SAMPLE_SKIP_OR_ERROR_REASONS.RATE_LIMITED,
      category: 'answer_rate_limit',
    };
  }
  if (ANSWER_AUTH_REQUIRED_PATTERN.test(matchText)) {
    return {
      outcome: SAMPLE_OUTCOMES.FAILED,
      reason: SAMPLE_SKIP_OR_ERROR_REASONS.AUTH_REQUIRED,
      category: 'answer_auth_required',
    };
  }
  if (matchesExplicitPolicyRefusal(matchText)) {
    return {
      outcome: SAMPLE_OUTCOMES.FAILED,
      reason: SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN,
      category: 'answer_policy_refusal',
    };
  }
  if (ANSWER_PLATFORM_ERROR_PATTERN.test(matchText)) {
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

const STATIC_NON_STREAM_MIME_PATTERN =
  /^(?:text\/html|text\/css|text\/javascript|application\/(?:x-)?javascript|image\/|font\/|audio\/|video\/)/i;
const MAX_PRECONNECTED_FRAMES = 10000;
const POST_DOM_ISOLATED_META_GAP_MS = 500;
const POST_DOM_ISOLATED_META_MAX_BYTES = 512;

function computeWsFramePayloadBytes(rawPayload, opcode = 1) {
  if (typeof rawPayload !== 'string' || rawPayload.length === 0) return 0;
  // CDP Network.webSocketFrameReceived 对二进制帧（opcode===2）传 Base64，须按解码后原始字节计，避免 54B 心跳膨胀至 72B 绕过 <=64B 过滤
  if (Number(opcode) === 2) {
    const clean = rawPayload.replace(/\s+/g, '');
    if (!clean) return 0;
    let pad = 0;
    if (clean.endsWith('==')) pad = 2;
    else if (clean.endsWith('=')) pad = 1;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
  }
  return Buffer.byteLength(rawPayload, 'utf8');
}

function resolveStreamReceivedByteDelta(streamObj, ev) {
  const dataLen = Number(ev?.dataLength || 0);
  const encLen = Number(ev?.encodedDataLength || 0);
  // Chromium 压缩流常拆发 (dataLength=0, encodedDataLength=N) 与 (dataLength=M, encodedDataLength=0)：
  // 一旦该流观测到 dataLength > 0，固定仅采信 dataLength，绝不双计压缩+解压字节与拆成双帧
  if (Number.isFinite(dataLen) && dataLen > 0) {
    if (streamObj) streamObj.seenUncompressedData = true;
    return dataLen;
  }
  if (streamObj?.seenUncompressedData) {
    return 0;
  }
  return Number.isFinite(encLen) && encLen > 0 ? encLen : 0;
}

/**
 * V2.2.11 / V2.2.13+ 现代流式端点（executeGraphqlStream / processSession）与预建持久推送流高置信归属锚定：
 * 1. 仅接受确认持久通道身份（isModernStream / isLongPoll / isWs / 流式 MIME），彻底杜绝普通一次性非长连 XHR 跨点击完成串台；
 * 2. 先截取点击后窗口 [tSendClickNodeMs - 50, tDomEndAbsNodeMs + 2000ms] 内 > 64 B 有效载荷帧并剥离停笔后 > tDomEnd 且与上一帧真实间隔 > 500ms 的孤立尾元数据帧（绝不硬删尾 73B 帧），再计算体量比、末帧时刻与评分。
 */
const MODERN_STREAM_COALESCE_MAX_OVERLAP_MS = 1500;
const MODERN_STREAM_COALESCE_MAX_GAP_MS = 15000;
const MODERN_STREAM_COALESCE_INTERRUPTED_RECONNECT_MAX_GAP_MS = 5000;

function normalizeModernStreamPathKeyInput(rawKey) {
  const s = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!s) return '';
  const prodMatch = GEMINI_MODERN_STREAM_CANONICAL_PREFIX_PATTERN.exec(s);
  if (prodMatch) return prodMatch[1].toLowerCase();
  return s.split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();
}

/**
 * V2.2.19：安全合并同一现代流式端点（executeGraphqlStream / processSession）在 ~45s 跨度下的顺序续连分段流：
 * - 仅合并 isModernStream=true、2xx 且具备相同非空规范化 streamPathKey 的子流；
 * - 允许 45s HTTP/2 RST_STREAM 等中断的 interruptedAfterData=true 现代流作为前驱在 <=5s 内并入健康续连段，但严禁其单独胜出或作尾段；
 * - 严格要求 seg.minT > chain.minT，禁止同毫秒并发短流误合并；重叠交接须满足占比 <=25% 且跨度 >=4s（或 <=500ms 1~2 帧微抖动尾段）；
 * - 非负续连（gapMs >= 0）严格优先于负重叠；存在 >=2 条并发活跃链竞争时拒绝猜测合并；
 * - 若前驱早于 tDomEnd 且后续段晚于 tDomEnd 超过 2000ms 间隙，拒绝拼入以防元数据同步流抹掉真实 render_lag_ms。
 */
export function coalesceSequentialModernStreams(
  preconnectedStreams = [],
  {
    windowStartMs,
    windowEndMs,
    tDomEndAbsNodeMs = null,
    keepaliveMaxBytes = SPEED_SAMPLE_DEFAULTS.PRECONNECTED_KEEPALIVE_MAX_BYTES,
    maxOverlapMs = MODERN_STREAM_COALESCE_MAX_OVERLAP_MS,
    maxGapMs = MODERN_STREAM_COALESCE_MAX_GAP_MS,
  } = {},
) {
  if (!Array.isArray(preconnectedStreams) || preconnectedStreams.length === 0) return [];
  const hasWindow = Number.isFinite(windowStartMs) && Number.isFinite(windowEndMs);
  const passthrough = [];
  const groupedModern = new Map();

  for (const stream of preconnectedStreams) {
    if (!stream || !Array.isArray(stream.frames) || stream.frames.length === 0) {
      passthrough.push(stream);
      continue;
    }
    const isRecoverableInterruptedModern = Boolean(
      stream.isModernStream && stream.failed === true && stream.interruptedAfterData === true,
    );
    if (stream.failed === true && !isRecoverableInterruptedModern) {
      passthrough.push(stream);
      continue;
    }
    const statusOk = !stream.isWs &&
      stream.httpStatus !== null &&
      stream.httpStatus !== undefined &&
      stream.httpStatus >= 200 &&
      stream.httpStatus < 300;
    const rawKey = normalizeModernStreamPathKeyInput(stream.streamPathKey);
    if (!stream.isModernStream || !statusOk || !rawKey) {
      passthrough.push(stream);
      continue;
    }
    const validFrames = [];
    for (const f of stream.frames) {
      const tMs = Number(f?.tMs);
      const bytes = Number(f?.bytes);
      const rawEnc = f?.encodedBytes !== null && f?.encodedBytes !== undefined ? Number(f.encodedBytes) : null;
      const encodedBytes = Number.isFinite(rawEnc) && rawEnc > 0 ? rawEnc : null;
      if (!Number.isFinite(tMs) || !Number.isFinite(bytes)) continue;
      if (hasWindow && (tMs < windowStartMs || tMs > windowEndMs)) continue;
      if (bytes <= keepaliveMaxBytes) continue;
      validFrames.push({ tMs, bytes, encodedBytes });
    }
    if (validFrames.length === 0) {
      continue;
    }
    validFrames.sort((a, b) => a.tMs - b.tMs);
    const minT = validFrames[0].tMs;
    const maxT = validFrames[validFrames.length - 1].tMs;
    const entry = {
      stream,
      validFrames,
      minT,
      maxT,
      spanMs: Math.max(0, maxT - minT),
      interrupted: isRecoverableInterruptedModern,
    };
    if (!groupedModern.has(rawKey)) groupedModern.set(rawKey, []);
    groupedModern.get(rawKey).push(entry);
  }

  for (const [pathKey, entries] of groupedModern.entries()) {
    if (entries.length === 1) {
      passthrough.push(entries[0].stream);
      continue;
    }
    entries.sort((a, b) => (a.minT !== b.minT ? a.minT - b.minT : a.maxT - b.maxT));
    const chains = [];
    for (const seg of entries) {
      const matchingChains = [];
      for (const ch of chains) {
        // 严禁同毫秒起始的并发双流误拼
        if (seg.minT <= ch.minT) continue;
        const lastSeg = ch.segments[ch.segments.length - 1];
        const gapMs = seg.minT - ch.maxT;
        const effectiveMaxGapMs = lastSeg.interrupted
          ? Math.min(maxGapMs, MODERN_STREAM_COALESCE_INTERRUPTED_RECONNECT_MAX_GAP_MS)
          : maxGapMs;
        if (gapMs > effectiveMaxGapMs) continue;
        // 若前驱已于 tDomEnd 前收尾，而后续段晚于 tDomEnd 且间隙 >2s，属停笔后元数据同步包，绝不并入抹掉真实 render_lag_ms
        if (
          Number.isFinite(tDomEndAbsNodeMs) &&
          ch.maxT < tDomEndAbsNodeMs &&
          seg.minT > tDomEndAbsNodeMs &&
          gapMs > 2000
        ) {
          continue;
        }
        if (gapMs < 0) {
          const overlapMs = -gapMs;
          const chSpanMs = Math.max(0, ch.maxT - ch.minT);
          const normalOverlapValid =
            overlapMs <= maxOverlapMs &&
            seg.maxT >= ch.maxT &&
            Math.max(chSpanMs, seg.spanMs) >= 4000 &&
            overlapMs <= Math.min(chSpanMs, seg.spanMs) * 0.25;
          const microTailValid =
            seg.validFrames.length <= 2 &&
            overlapMs <= 500 &&
            seg.maxT >= ch.maxT - 500 &&
            chSpanMs >= 4000;
          if (!normalOverlapValid && !microTailValid) continue;
        }
        matchingChains.push({ ch, gapMs });
      }

      let chosenChain = null;
      if (matchingChains.length === 1) {
        chosenChain = matchingChains[0].ch;
      } else if (matchingChains.length >= 2) {
        // 严格优先非负正间隙续连；若仍有 >=2 条同档并发活跃链同时满足，拒绝猜测合并留给上游歧义裁决
        const nonNeg = matchingChains.filter((m) => m.gapMs >= 0);
        if (nonNeg.length === 1) {
          chosenChain = nonNeg[0].ch;
        }
      }

      if (chosenChain) {
        chosenChain.segments.push(seg);
        chosenChain.maxT = Math.max(chosenChain.maxT, seg.maxT);
      } else {
        chains.push({ segments: [seg], minT: seg.minT, maxT: seg.maxT });
      }
    }

    for (const ch of chains) {
      const tailSeg = ch.segments[ch.segments.length - 1];
      if (ch.segments.length === 1 || tailSeg.interrupted) {
        // 严禁 interruptedAfterData 段单独胜出或作为未续上的链尾，原样退回保留 failed=true
        for (const seg of ch.segments) {
          passthrough.push(seg.stream);
        }
      } else {
        const mergedFrames = [];
        let mergedOverflow = 0;
        let firstStatus = null;
        let firstMime = '';
        for (const seg of ch.segments) {
          for (const f of seg.validFrames) mergedFrames.push(f);
          mergedOverflow += Number(seg.stream.overflowFrames || 0);
          if (firstMime === '' && seg.stream.mimeType) firstMime = String(seg.stream.mimeType);
          if (firstStatus === null && Number.isFinite(Number(seg.stream.httpStatus))) {
            firstStatus = Number(seg.stream.httpStatus);
          }
        }
        mergedFrames.sort((a, b) => a.tMs - b.tMs);
        passthrough.push({
          isLongPoll: false,
          isModernStream: true,
          isWs: false,
          failed: false,
          httpStatus: firstStatus ?? 200,
          mimeType: firstMime,
          streamPathKey: pathKey,
          coalescedSegmentCount: ch.segments.length,
          overflowFrames: mergedOverflow,
          frames: mergedFrames,
        });
      }
    }
  }

  return passthrough;
}

/**
 * V2.2.11 / V2.2.13+ / V2.2.19：从预建或发后重连的持久长连（executeGraphqlStream / processSession / signaler-pa / WebSocket / SSE）中高置信筛选唯一网络锚点。
 * 1. 先经 coalesceSequentialModernStreams 将同路径 ~45s 顺序续连现代流聚合为完整流时间线（非并发重叠），消除分段断流误淘汰与假滞后；
 * 2. 强制核对 2xx（或 WS）、点击后窗口 [tSendClickNodeMs - 50, tDomEnd + 2000ms]、正文期实时载荷覆盖；
 * 3. 仅剥离已证孤立小控制尾帧（<= 512 B、严格晚于 tDomEnd 且与前帧间隔 > 500ms），绝不级联误删大载荷尾帧；
 * 4. 对已通过精确现代流路由（GET executeGraphqlStream/processSession）、2xx、有效正文期 >=2 个有时间跨度独立内容点、覆盖度 (>=0.25) 与下界 (>=0.35) 的 isModernStream 取消未压缩 8x 上界（适配 O(N^2) 累积快照 GraphQL JSON 流，且严禁把 8x 门移给单帧峰值）；非现代流严格维持 [0.35, 8.0] 不变；
 * 5. encodedDataLength 仅在同窗可靠非零时参与弱排序与现代流 ratioScore，缺失一律按 null 处理绝不当 0；多流近似歧义（停笔时刻分歧 >500ms 且无明显领先）一律返回 null。
 */
export function selectPreconnectedStreamAnchor({
  preconnectedStreams = [],
  tSendClickNodeMs,
  tThinkAbsNodeMs = null,
  tAnswerAbsNodeMs = null,
  tDomEndAbsNodeMs = null,
  finalUtf8Bytes = 0,
} = {}) {
  if (
    !Number.isFinite(tSendClickNodeMs) ||
    !Number.isFinite(tAnswerAbsNodeMs) ||
    !Number.isFinite(tDomEndAbsNodeMs) ||
    !Number.isFinite(Number(finalUtf8Bytes)) ||
    Number(finalUtf8Bytes) <= 0
  ) {
    return null;
  }

  const keepaliveMaxBytes = SPEED_SAMPLE_DEFAULTS.PRECONNECTED_KEEPALIVE_MAX_BYTES;
  const postDomWindowMs = SPEED_SAMPLE_DEFAULTS.PRECONNECTED_POST_DOM_WINDOW_MS;
  const minContentFrames = SPEED_SAMPLE_DEFAULTS.PRECONNECTED_MIN_CONTENT_FRAMES;
  const minByteRatio = SPEED_SAMPLE_DEFAULTS.PRECONNECTED_MIN_BYTE_RATIO;
  const maxByteRatio = SPEED_SAMPLE_DEFAULTS.PRECONNECTED_MAX_BYTE_RATIO;

  const windowStartMs = tSendClickNodeMs - 50;
  const windowEndMs = tDomEndAbsNodeMs + postDomWindowMs;
  const answerPhaseStartMs = Math.max(windowStartMs, tAnswerAbsNodeMs - 1500);
  const answerSpanMs = Math.max(0, tDomEndAbsNodeMs - tAnswerAbsNodeMs);
  const utf8Bytes = Number(finalUtf8Bytes);
  const hasThinking = Number.isFinite(tThinkAbsNodeMs);
  const effectiveStreams = coalesceSequentialModernStreams(preconnectedStreams, {
    windowStartMs,
    windowEndMs,
    tDomEndAbsNodeMs,
    keepaliveMaxBytes,
  });
  const candidates = [];

  const stripPostDomIsolatedMetaFrames = (sortedFrames) => {
    const trimmed = [...sortedFrames];
    // 仅剥离「已证孤立小控制/元数据尾帧（或紧邻连发的小控制尾簇）」：
    // 1) 尾帧（及同簇全部帧）严格晚于 tDomEnd（> tDomEnd，消除 0~500ms 漏剥盲区，同时保护正文期内 <= tDomEnd 的 73B 帧）；
    // 2) 全部属于小控制/元数据帧（<= 512 B，绝不无差别向前删 1650B 等真实大载荷尾帧，彻底杜绝 Codex 级联误删）；
    // 3) 尾帧/尾簇首帧与前一枚保留帧的真实间隔严格 > 500ms（500ms 保留、501ms 剥离）
    while (trimmed.length >= 2) {
      const last = trimmed[trimmed.length - 1];
      if (last.tMs <= tDomEndAbsNodeMs || last.bytes > POST_DOM_ISOLATED_META_MAX_BYTES) {
        break;
      }
      let clusterStart = trimmed.length - 1;
      while (
        clusterStart >= 1 &&
        trimmed[clusterStart - 1].tMs > tDomEndAbsNodeMs &&
        trimmed[clusterStart - 1].bytes <= POST_DOM_ISOLATED_META_MAX_BYTES &&
        trimmed[clusterStart].tMs - trimmed[clusterStart - 1].tMs <= POST_DOM_ISOLATED_META_GAP_MS
      ) {
        clusterStart -= 1;
      }
      if (clusterStart === 0) break;
      const clusterFirst = trimmed[clusterStart];
      const beforeCluster = trimmed[clusterStart - 1];
      if (clusterFirst.tMs - beforeCluster.tMs > POST_DOM_ISOLATED_META_GAP_MS) {
        trimmed.length = clusterStart;
      } else {
        break;
      }
    }
    return trimmed;
  };

  const sumReliableEncodedBytes = (frames) => {
    let sum = 0;
    let count = 0;
    for (const f of frames) {
      const enc = Number(f?.encodedBytes);
      if (Number.isFinite(enc) && enc > 0) {
        sum += enc;
        count += 1;
      }
    }
    return count > 0 && sum > 0 ? { totalEncodedBytes: sum, encodedFrameCount: count } : { totalEncodedBytes: null, encodedFrameCount: 0 };
  };

  for (const stream of effectiveStreams) {
    if (!stream || stream.failed === true || !Array.isArray(stream.frames) || stream.frames.length === 0) continue;
    const isPersistentChannel = Boolean(
      stream.isModernStream ||
      stream.isLongPoll ||
      stream.isWs ||
      STREAMING_MIME_PATTERN.test(String(stream.mimeType || '')),
    );
    if (!isPersistentChannel) continue;

    const statusOk = Boolean(stream.isWs) || (
      stream.httpStatus !== null &&
      stream.httpStatus !== undefined &&
      stream.httpStatus >= 200 &&
      stream.httpStatus < 300
    );
    if (!statusOk) continue;

    // 仅取点击后窗口 [tSendClickNodeMs - 50, tDomEnd + 2000ms] 内 > 64 B 的有效载荷帧，自然剥离 17B noop 等保活小帧
    const rawContentFrames = [];
    for (const f of stream.frames) {
      const tMs = Number(f?.tMs);
      const bytes = Number(f?.bytes);
      const rawEnc = f?.encodedBytes !== null && f?.encodedBytes !== undefined ? Number(f.encodedBytes) : null;
      const encodedBytes = Number.isFinite(rawEnc) && rawEnc > 0 ? rawEnc : null;
      if (!Number.isFinite(tMs) || !Number.isFinite(bytes)) continue;
      if (tMs < windowStartMs || tMs > windowEndMs) continue;
      if (bytes <= keepaliveMaxBytes) continue;
      rawContentFrames.push({ tMs, bytes, encodedBytes });
    }
    if (rawContentFrames.length < minContentFrames) continue;

    rawContentFrames.sort((a, b) => a.tMs - b.tMs);
    let contentFrames = stripPostDomIsolatedMetaFrames(rawContentFrames);
    if (contentFrames.length < minContentFrames) continue;
    let totalContentBytes = 0;
    for (const f of contentFrames) totalContentBytes += f.bytes;
    let byteRatio = totalContentBytes / utf8Bytes;

    // 长思考（high/medium）可能推送大量思考文本导致非现代流全窗口字节比 > 8.0：回核正文期子窗口 [tAnswer - 1500ms, windowEndMs]
    if (!stream.isModernStream && byteRatio > maxByteRatio && hasThinking && (stream.isLongPoll || stream.isWs)) {
      const answerPhaseFramesSub = stripPostDomIsolatedMetaFrames(
        rawContentFrames.filter((f) => f.tMs >= answerPhaseStartMs),
      );
      if (answerPhaseFramesSub.length >= minContentFrames) {
        let answerPhaseSubBytes = 0;
        for (const f of answerPhaseFramesSub) answerPhaseSubBytes += f.bytes;
        const answerPhaseSubRatio = answerPhaseSubBytes / utf8Bytes;
        if (answerPhaseSubBytes >= 256 && answerPhaseSubRatio >= minByteRatio && answerPhaseSubRatio <= maxByteRatio) {
          contentFrames = answerPhaseFramesSub;
          totalContentBytes = answerPhaseSubBytes;
          byteRatio = answerPhaseSubRatio;
        }
      }
    }

    if (totalContentBytes < 256) continue;
    if (byteRatio < minByteRatio) continue;
    const exceedsLegacyMaxRatio = byteRatio > maxByteRatio;
    // 非现代流严格维持 <= 8.0 上界；isModernStream（累积全量快照 GraphQL JSON 流）暂不因未压缩 > 8.0 直接淘汰，改由下方严格正文期时间跨度与覆盖门禁把关
    if (exceedsLegacyMaxRatio && !stream.isModernStream) continue;

    const firstContentMs = contentFrames[0].tMs;
    const lastContentMs = contentFrames[contentFrames.length - 1].tMs;
    // 防无关流串台：首有效帧须在首字渲染前/同拍出现，末有效帧不可早于首字渲染前 500ms；
    // 且当正文吐字期 >= 1000ms 时，网络末载荷帧不得早于首字开始渲染时刻
    if (firstContentMs > tAnswerAbsNodeMs + 500) continue;
    if (lastContentMs < tAnswerAbsNodeMs - 500) continue;
    if (answerSpanMs >= 1000 && lastContentMs < tAnswerAbsNodeMs) continue;

    // 严格区分首字前缓冲与真正落在正文吐字期 [tAnswer, tDomEnd] 内的实时帧：
    // answerSpanMs >= 3000 时，必须至少有 2 帧真正落在 [tAnswer, tDomEnd] 内，彻底封死 dt=1921ms 单帧骨架绕过与正文 0 帧夹心流
    const strictInSpanFrames = contentFrames.filter((f) => f.tMs >= tAnswerAbsNodeMs && f.tMs <= tDomEndAbsNodeMs);
    const strictInSpanSpanMs = strictInSpanFrames.length >= 2
      ? (strictInSpanFrames[strictInSpanFrames.length - 1].tMs - strictInSpanFrames[0].tMs)
      : 0;
    if (answerSpanMs >= 3000 && strictInSpanFrames.length < 2) {
      continue;
    }

    // 强制正文期子窗口 [tAnswer - 1500ms, windowEndMs] 自身必须具备真实持续正文载荷增长（彻底拦截等待期旧长轮询与骨架空流）
    const answerFrames = contentFrames.filter((f) => f.tMs >= answerPhaseStartMs);
    let answerPhaseBytes = 0;
    for (const f of answerFrames) answerPhaseBytes += f.bytes;
    const answerPhaseRatio = answerPhaseBytes / utf8Bytes;
    const hasAnswerPhaseGrowth =
      answerFrames.length >= minContentFrames ||
      (answerFrames.length >= 2 && answerPhaseRatio >= 0.5 && contentFrames.length >= minContentFrames);
    if (!hasAnswerPhaseGrowth || answerPhaseBytes < 256 || answerPhaseRatio < minByteRatio) {
      continue;
    }

    // 客观计算正文期真实覆盖度（基于 strictInSpanFrames，严禁首字前 + 停笔后夹心帧伪造满分）与帧增长相关性
    let answerCoverage = 1;
    if (answerSpanMs >= 1) {
      if (strictInSpanFrames.length === 0) {
        answerCoverage = 0;
      } else {
        const overlapStart = answerFrames[0].tMs <= tAnswerAbsNodeMs
          ? tAnswerAbsNodeMs
          : strictInSpanFrames[0].tMs;
        const overlapEnd = strictInSpanFrames[strictInSpanFrames.length - 1].tMs;
        answerCoverage = overlapEnd > overlapStart ? Math.min(1, (overlapEnd - overlapStart) / answerSpanMs) : 0;
      }
    }

    const frameDensity = Math.min(1, answerFrames.length / 8);
    let growthScore = frameDensity;
    let hitBucketCount = 0;
    if (answerSpanMs >= 1000) {
      const bucketCount = Math.min(5, Math.max(2, Math.floor(answerSpanMs / 1000)));
      const hitBuckets = new Set();
      for (const f of strictInSpanFrames) {
        const idx = Math.min(bucketCount - 1, Math.floor(((f.tMs - tAnswerAbsNodeMs) / answerSpanMs) * bucketCount));
        hitBuckets.add(idx);
      }
      hitBucketCount = hitBuckets.size;
      const bucketFill = hitBucketCount / bucketCount;
      growthScore = 0.6 * bucketFill + 0.4 * frameDensity;
    }

    // V2.2.13+（P0-2 根修）：isModernStream 取消 8x 未压缩上界的硬门槛——严禁被首字前锚定打穿，
    // 必须基于 strictInSpanFrames 自身真实时间跨度（>= 25% answerSpanMs 且 answerSpanMs>=1000 时命中 >=2 个时间桶）与覆盖度双重达标
    if (exceedsLegacyMaxRatio) {
      const strictSpanRatio = answerSpanMs >= 1 ? (strictInSpanSpanMs / answerSpanMs) : 0;
      if (
        answerSpanMs < 1 ||
        strictInSpanFrames.length < 2 ||
        strictInSpanSpanMs <= 0 ||
        strictSpanRatio < 0.25 ||
        answerCoverage < 0.25 ||
        (answerSpanMs >= 1000 && hitBucketCount < 2)
      ) {
        continue;
      }
    }

    // 对多用途通知总线 signaler-pa（isLongPoll）施加单流巨额假滞后保守门禁：
    // 长吐字且疑似 >10s 滞后时，必须具备高覆盖（>=55%）或扎实连续分块（>=5 帧且覆盖 >=3 个时间桶），防 3~4 帧噪声造假 13,818ms render_lagged
    const impliedLagMs = Math.max(0, tDomEndAbsNodeMs - lastContentMs);
    if (
      stream.isLongPoll &&
      !stream.isModernStream &&
      !stream.isWs &&
      answerSpanMs >= 10000 &&
      impliedLagMs > 10000 &&
      answerCoverage < 0.55 &&
      !(answerFrames.length >= 5 && hitBucketCount >= 3)
    ) {
      continue;
    }

    const totalEncodedStats = sumReliableEncodedBytes(contentFrames);
    const answerEncodedStats = sumReliableEncodedBytes(answerFrames);
    const totalEncodedBytes = totalEncodedStats.totalEncodedBytes;
    const encodedByteRatio = totalEncodedBytes !== null ? totalEncodedBytes / utf8Bytes : null;
    const answerPhaseEncodedRatio = answerEncodedStats.totalEncodedBytes !== null
      ? answerEncodedStats.totalEncodedBytes / utf8Bytes
      : null;

    // 累积快照现代流的未压缩 byteRatio 呈 O(N^2) 膨胀：仅当同窗压缩量可靠非零时用压缩比评分，缺失时给中性 0.5（绝不因缺压缩量当 0 罚分，也不虚高碾压）
    let ratioScore;
    if (stream.isModernStream && exceedsLegacyMaxRatio) {
      ratioScore = answerPhaseEncodedRatio !== null
        ? Math.max(0, 1 - Math.abs(Math.log(Math.max(0.01, answerPhaseEncodedRatio / 1.5))) / 2)
        : 0.5;
    } else {
      ratioScore = Math.max(0, 1 - Math.abs(Math.log(Math.max(0.01, answerPhaseRatio / 1.5))) / 2);
    }
    const phaseFocusScore = Math.min(1, answerPhaseBytes / Math.max(1, totalContentBytes));
    const affinityScore = 0.4 * answerCoverage + 0.3 * growthScore + 0.2 * ratioScore + 0.1 * phaseFocusScore;

    const effectiveEndMs = Math.max(tSendClickNodeMs, lastContentMs);
    candidates.push({
      tReqNodeMs: tSendClickNodeMs,
      tReqCdpSec: null,
      tNetEndNodeMs: effectiveEndMs,
      tNetEndCdpSec: null,
      tNetLastDataNodeMs: effectiveEndMs,
      dataChunks: contentFrames.length + Number(stream.overflowFrames || 0),
      totalBytes: totalContentBytes,
      totalEncodedBytes,
      encodedByteRatio,
      httpStatus: stream.isWs ? 101 : stream.httpStatus,
      mimeType: stream.mimeType || (stream.isWs ? 'websocket' : ''),
      isModernStream: Boolean(stream.isModernStream),
      coalescedSegmentCount: Number(stream.coalescedSegmentCount || 1),
      exceedsLegacyMaxRatio,
      isLongPoll: Boolean(stream.isLongPoll),
      isWs: Boolean(stream.isWs),
      byteRatio,
      answerCoverage,
      growthScore,
      affinityScore,
      answerFramesCount: answerFrames.length,
      strictInSpanCount: strictInSpanFrames.length,
      strictInSpanSpanMs,
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (Math.abs(b.affinityScore - a.affinityScore) > 1e-6) {
      return b.affinityScore - a.affinityScore;
    }
    if (Math.abs(b.answerCoverage - a.answerCoverage) > 1e-6) {
      return b.answerCoverage - a.answerCoverage;
    }
    // 仅当双方均具备同窗可靠非零压缩量时才以 encodedByteRatio 作弱排序（缺失绝不当 0）；否则仅在非虚肿流间按 byteRatio 比较
    if (a.encodedByteRatio !== null && b.encodedByteRatio !== null) {
      const aEncDist = Math.abs(Math.log(Math.max(0.01, a.encodedByteRatio / 1.5)));
      const bEncDist = Math.abs(Math.log(Math.max(0.01, b.encodedByteRatio / 1.5)));
      if (Math.abs(aEncDist - bEncDist) > 0.25) return aEncDist - bEncDist;
    } else if (!a.exceedsLegacyMaxRatio && !b.exceedsLegacyMaxRatio) {
      const aDist = Math.abs(Math.log(Math.max(0.01, a.byteRatio / 1.5)));
      const bDist = Math.abs(Math.log(Math.max(0.01, b.byteRatio / 1.5)));
      if (Math.abs(aDist - bDist) > 0.25) return aDist - bDist;
    }
    if (b.dataChunks !== a.dataChunks) return b.dataChunks - a.dataChunks;
    // 禁止累积快照未压缩虚肿总量在 tie-break 中压胜非现代流；仅双方都有可靠压缩量或双方均非现代流时比较体积
    if (a.isModernStream !== b.isModernStream) {
      if (a.totalEncodedBytes !== null && b.totalEncodedBytes !== null) {
        return b.totalEncodedBytes - a.totalEncodedBytes;
      }
      return 0;
    }
    if (a.isModernStream && b.isModernStream) {
      if (a.totalEncodedBytes !== null && b.totalEncodedBytes !== null) {
        return b.totalEncodedBytes - a.totalEncodedBytes;
      }
      return 0;
    }
    return b.totalBytes - a.totalBytes;
  });

  if (candidates.length >= 2) {
    const best = candidates[0];
    const conflictingOthers = candidates.slice(1).filter((other) => Math.abs(best.tNetEndNodeMs - other.tNetEndNodeMs) > 500);
    if (conflictingOthers.length > 0) {
      // 若仅有一条专属正文通道（executeGraphqlStream / processSession）与共享通知总线（signaler-pa）并存，
      // 且专属正文通道具备扎实正文载荷（>=4 帧、>=0.6 体量比、>=2 帧且具真实时间跨度的正文期实时帧；若排在非首位还须有实质体量/帧数支撑，防 0.65% 噪声现代流踢掉 99% signaler-pa），优先采信专属正文通道防伴随通知抹零真滞后
      const modernCands = candidates.filter((c) => c.isModernStream);
      const nonModernNonDedicated = candidates.every((c) => c.isModernStream || (c.isLongPoll && !c.isWs && !STREAMING_MIME_PATTERN.test(c.mimeType)));
      if (modernCands.length === 1 && nonModernNonDedicated) {
        const mc = modernCands[0];
        const mcHasRealSpan = answerSpanMs < 1000 || mc.strictInSpanSpanMs >= 250;
        const mcJustifiesOverride =
          mc === best ||
          (
            (answerSpanMs < 1000 || mc.strictInSpanSpanMs >= 500) &&
            (
              mc.answerFramesCount >= best.answerFramesCount ||
              (mc.answerCoverage >= 0.1 && mc.totalBytes >= best.totalBytes)
            )
          );
        if (
          mc.answerFramesCount >= 4 &&
          mc.byteRatio >= 0.6 &&
          mc.strictInSpanCount >= 2 &&
          mcHasRealSpan &&
          mcJustifiesOverride
        ) {
          return mc;
        }
      }
      for (const rival of conflictingOthers) {
        const clearScoreLead = best.affinityScore - rival.affinityScore >= 0.15;
        const guardedModernTieBreak =
          best.isModernStream &&
          !rival.isModernStream &&
          best.answerCoverage >= rival.answerCoverage - 0.15 &&
          best.affinityScore - rival.affinityScore >= 0.08;
        if (!clearScoreLead && !guardedModernTieBreak) {
          return null;
        }
      }
    }
  }

  return candidates[0] || null;
}

/**
 * V2.2.13+（P1-1 根修）：裁决同时存在的 fallback_stream 与 preconnected_stream 竞争：
 * - 严禁累积快照现代流（isModernStream）凭未压缩虚肿总量（如 1.29MB >= 1.5x）压胜其它合法候选；
 * - 对齐 tDomEnd === tAnswer 覆盖口径，缺失时间边界且停笔分歧 > 500ms 时判歧义归 none；
 * - 保护流式 MIME（SSE/ndjson）不被低覆盖非现代流压胜；双方覆盖势均力敌且停笔时刻分歧 > 500ms 一律返回 mode="none"。
 */
export function resolveCompetingStreamAnchors({
  selectedFallback = null,
  selectedPreconnected = null,
  tAnswerAbsNodeMs = null,
  tDomEndAbsNodeMs = null,
} = {}) {
  const noneAnchor = {
    mode: SPEED_NET_ANCHOR_MODES.NONE,
    tReqNodeMs: null,
    tReqCdpSec: null,
    tNetEndNodeMs: null,
    tNetEndCdpSec: null,
    tNetLastDataNodeMs: null,
  };
  if (!selectedFallback && !selectedPreconnected) {
    return noneAnchor;
  }
  if (!selectedFallback) {
    return { mode: SPEED_NET_ANCHOR_MODES.PRECONNECTED_STREAM, ...selectedPreconnected };
  }
  if (!selectedPreconnected) {
    return { mode: SPEED_NET_ANCHOR_MODES.FALLBACK_STREAM, ...selectedFallback };
  }

  const fbIsMajor = (selectedFallback.totalBytes || 0) >= 8192 && (selectedFallback.dataChunks || 0) >= 5;
  const fbIsStreamingMime = STREAMING_MIME_PATTERN.test(String(selectedFallback.mimeType || ''));
  const fbEndMs = selectedFallback.tNetEndNodeMs ?? selectedFallback.tNetLastDataNodeMs ?? null;
  const preEndMs = selectedPreconnected.tNetEndNodeMs ?? selectedPreconnected.tNetLastDataNodeMs ?? null;
  const endDiffMs = (Number.isFinite(fbEndMs) && Number.isFinite(preEndMs))
    ? Math.abs(fbEndMs - preEndMs)
    : Infinity;

  const hasValidTimeBounds =
    Number.isFinite(tAnswerAbsNodeMs) &&
    Number.isFinite(tDomEndAbsNodeMs) &&
    tDomEndAbsNodeMs >= tAnswerAbsNodeMs;
  if (!hasValidTimeBounds) {
    return endDiffMs > 500
      ? noneAnchor
      : { mode: SPEED_NET_ANCHOR_MODES.FALLBACK_STREAM, ...selectedFallback };
  }

  let fbCoverage = 0;
  if (tDomEndAbsNodeMs === tAnswerAbsNodeMs) {
    fbCoverage = Number.isFinite(fbEndMs) && fbEndMs >= tAnswerAbsNodeMs ? 1 : 0;
  } else if (Number.isFinite(fbEndMs)) {
    const fbStart = Math.max(tAnswerAbsNodeMs, Number.isFinite(selectedFallback.tReqNodeMs) ? selectedFallback.tReqNodeMs : tAnswerAbsNodeMs);
    const fbStop = Math.min(tDomEndAbsNodeMs, fbEndMs);
    fbCoverage = fbStop > fbStart ? Math.min(1, (fbStop - fbStart) / (tDomEndAbsNodeMs - tAnswerAbsNodeMs)) : 0;
  }
  const preCoverage = selectedPreconnected.answerCoverage ?? 0;
  const preIsModern = Boolean(selectedPreconnected.isModernStream);

  if (preIsModern) {
    // 累积快照现代流严禁凭未压缩总量 1.5x 压胜；仅按正文期真实覆盖度与专用信道属性客观裁决
    const preClearlyBetterCoverage =
      !fbIsStreamingMime &&
      preCoverage >= 0.6 &&
      preCoverage >= fbCoverage + 0.15 &&
      (selectedPreconnected.strictInSpanCount ?? 0) >= 2;
    const fbClearlyBetterCoverage =
      fbCoverage >= preCoverage + 0.15 ||
      (fbIsStreamingMime && fbCoverage >= preCoverage) ||
      (fbIsMajor && fbCoverage >= preCoverage + 0.1);
    if (preClearlyBetterCoverage && !fbClearlyBetterCoverage) {
      return { mode: SPEED_NET_ANCHOR_MODES.PRECONNECTED_STREAM, ...selectedPreconnected };
    }
    if (fbClearlyBetterCoverage && !preClearlyBetterCoverage) {
      return { mode: SPEED_NET_ANCHOR_MODES.FALLBACK_STREAM, ...selectedFallback };
    }
    // 覆盖度接近且停笔时刻分歧 > 500ms：多流歧义一律留 none，绝不造假 render_lag_ms
    if (endDiffMs > 500) {
      return noneAnchor;
    }
    return { mode: SPEED_NET_ANCHOR_MODES.FALLBACK_STREAM, ...selectedFallback };
  }

  // 非现代 preconnected 与 fallback 竞争：严格保护流式 MIME（SSE）与覆盖度门槛，并在覆盖近似且停笔分歧 > 500ms 时一律归 none
  const preDominatesNonMajor =
    !fbIsMajor &&
    !fbIsStreamingMime &&
    preCoverage >= 0.6 &&
    preCoverage >= fbCoverage &&
    (selectedPreconnected.totalBytes || 0) > (selectedFallback.totalBytes || 0) * 1.5;
  const preDominatesPersistent =
    (selectedPreconnected.isWs || selectedPreconnected.isLongPoll) &&
    !fbIsStreamingMime &&
    preCoverage >= 0.6 &&
    preCoverage >= fbCoverage &&
    (selectedPreconnected.totalBytes || 0) >= (selectedFallback.totalBytes || 0) * 1.5 &&
    (selectedPreconnected.dataChunks || 0) >= (selectedFallback.dataChunks || 0) * 2;
  if (preDominatesNonMajor || preDominatesPersistent) {
    return { mode: SPEED_NET_ANCHOR_MODES.PRECONNECTED_STREAM, ...selectedPreconnected };
  }
  const fbClearlyWins =
    (fbIsStreamingMime && fbCoverage >= preCoverage) ||
    fbCoverage >= preCoverage + 0.15 ||
    (fbIsMajor && fbCoverage >= preCoverage + 0.1);
  if (fbClearlyWins) {
    return { mode: SPEED_NET_ANCHOR_MODES.FALLBACK_STREAM, ...selectedFallback };
  }
  if (endDiffMs > 500) {
    return noneAnchor;
  }
  return { mode: SPEED_NET_ANCHOR_MODES.FALLBACK_STREAM, ...selectedFallback };
}

function clampDurationSec(val) {
  if (typeof val === 'boolean' || val === null || val === undefined || String(val).trim() === '') {
    return SPEED_SAMPLE_DEFAULTS.DEFAULT_MAX_DURATION_SEC;
  }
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
  titleAnchor = '',
  promptVersion = 2,
  promoPositivePatternSource = '',
  promoExclusionPatternSource = '',
  answerRateLimitPatternSource = '',
  answerAuthPatternSource = '',
  answerPlatformErrorPatternSource = '',
  refusalStancePatternSource = '',
  policyAnchorPatternSource = '',
  refusalVerbPatternSource = '',
}) {
  const PLACEHOLDER_RE = /^(?:正在思考|正在深度思考|深度思考中|思考中|思考过程|显示思考过程|隐藏思考过程|显示思路|隐藏思路|展开思路|收起思路|展示思路|思考用时[\s\d.秒s]*|正在生成|正在分析|thinking|show thinking|hide thinking|show thought process|hide thought process|thinking process|thought process|analyzing|reasoning|thought for [\d.\s]+(?:s|sec|seconds?))(?:[.。\u2026]*)$/i;
  const CONTINUE_BTN_RE = /^(?:继续生成|continue generating)$/i;
  const RATE_LIMIT_RE = /(?:too many requests|rate limit|quota exceeded|请求过于频繁|达到.*上限|\b429\b)/i;
  const THOUGHT_HINT_RE = /(?:思考|思路|推理|\bthought\b|\bthinking\b|\breason(?:ing)?\b)/i;
  const THINK_START_HINT_RE = /(?:正在思考|正在深度思考|深度思考中|思考中|思考过程|显示思考过程|隐藏思考过程|显示思路|隐藏思路|展开思路|收起思路|展示思路|思考用时|\bthinking\b|\bshow thinking\b|\bhide thinking\b|\bshow thought process\b|\bhide thought process\b|\bthinking process\b|\bthought process\b|\breasoning\b|\bthought for\s+[\d.]+)/i;
  const ACTION_BTN_RE = /^(?:导出|分享|上一版本|下一版本|显示更多选项|来源(?:\s*\(\d+\))?|查看其他草稿|export|share|more|sources(?:\s*\(\d+\))?|show drafts)$/i;
  const NON_THOUGHT_COLLAPSE_RE = /^(?:查看引用|引用|来源|详情|详细|展开|收起|更多|查看其他草稿|正在加载|加载中|加载|正在生成|gemini|loading|generating|details?|citations?|references?|sources?|more|expand|collapse)(?:[.。\u2026\s()（）\d]*)$/i;
  const CODE_OR_CARD_EXCLUDE_SELECTOR = 'pre, code, .code-block, .code-header, .code-decoration, [data-test-id*="code"], [data-test-id="confirmation-action-card"], remy-confirmation-card-v2';
  const CHROME_EXCLUDE_SELECTOR = 'bard-sidenav, side-navigation-content, [data-test-id*="sidenav"], nav, aside, [role="dialog"], .cdk-overlay-pane, mat-dialog-container';
  const COMPOSER_AREA_SELECTOR = 'input-container, .input-area-container, .input-buttons-wrapper-bottom, .send-button-container, .bottom-container, rich-textarea, [data-test-id*="input"]';
  const NON_GENERATION_STOP_PATTERNS = [
    /(?:停止朗读|停止播放|停止听写|停止录音|停止共享|停止分享|停止朗讀|停止聽寫|停止錄音)/,
    /\bstop\s+(?:listening|reading|audio|playback|dictation|recording|sharing|speaking)\b/i,
  ];
  const STOP_ARIA_PATTERNS = [
    /(?:停止回答|停止生成|停止回复|停止响应|停止输出|停止回覆|停止回應|停止輸出)/,
    /^(?:停止|中断回答|中断生成|中斷回答|中斷生成)$/,
    /\bstop\s+(?:generating|responding|response|answering|output)\b/i,
    /^stop$/i,
  ];
  const STOP_TEXT_PATTERNS = [
    /^(?:停止回答|停止生成|停止回复|停止响应|停止输出|停止回覆|停止回應|停止輸出|停止|中断回答|中断生成|中斷回答|中斷生成)$/,
    /^(?:stop|stop\s+generating|stop\s+response|stop\s+responding|stop\s+answering|stop\s+output|cancel\s+response)$/i,
  ];
  const SHORT_TURN_MAX_CHARS = 160;
  const NATURAL_TITLE_PREFIX_SCAN_CHARS = 300;
  const ZERO_WIDTH_RE = /[\u200B-\u200F\u2060\uFEFF]/g;
  const TITLE_WRAPPER_RE = /[《》「」『』【】"'“”‘’#*`~_]+/g;
  const OUTER_TITLE_WRAPPER_EDGE_RE = /^[\s《》「」『』【】"'“”‘’#*`~_]+|[\s《》「」『』【】"'“”‘’#*`~_]+$/g;
  const INPAGE_ANSWER_RATE_LIMIT_RE = answerRateLimitPatternSource
    ? new RegExp(answerRateLimitPatternSource, 'i')
    : /(?:too many requests|rate limit|quota exceeded|reached (?:your|the) .{0,40}limit|limit\s+reached|hit (?:your|the) .{0,30}limit|usage limit|capacity limit|try again in \d+|请求过于频繁|請求過於頻繁|请求过多|請求過多|(?:(?:您|你|当前账号|當前帳號|该账号|該帳號|账号|帳號|账户|帳戶).{0,16})?(?:已?达到?|已?達到?|超出).{0,16}(?:使用|用量|消息|请求|請求|对话|對話|提问|提問|次数|次數|配额|配額|频率|頻率|速率|每日|每小时|每小時)(?:数量|數量)?(?:上限|限额|限額|限制|配额|配額)|(?:您|你|当前账号|當前帳號|该账号|該帳號|账号|帳號|账户|帳戶).{0,16}(?:已?达到?|已?達到?|超出).{0,24}(?:上限|限额|限額|限制|配额|配額)|配额不足|配額不足|用量已满|用量已滿|次数已用完|次數已用完|配额已用完|配額已用完|\b429\b)/i;
  const INPAGE_ANSWER_AUTH_RE = answerAuthPatternSource
    ? new RegExp(answerAuthPatternSource, 'i')
    : /(?:please sign in|sign in to continue|session expired|请先登录|請先登入|请重新登录|請重新登入|登录已过期|登入已過期)/i;
  const INPAGE_ANSWER_PLATFORM_ERR_RE = answerPlatformErrorPatternSource
    ? new RegExp(answerPlatformErrorPatternSource, 'i')
    : /(?:something went wrong|(?:an? )?(?:unknown |unexpected )?error occurred|there was (?:an error|a problem)(?:\s+generating)?|(?:^|[.!?:,]\s+|(?:sorry|oops|error)[,:\s]+)(?:currently\s+|temporarily\s+)?(?:unable\s+to|couldn['’]t)\s+(?:process|generate|complete|respond|answer)\b|(?:gemini|the\s+system|the\s+service|we(?:['’]re|\s+are)?)\s+(?:(?:is|are)\s+)?(?:currently\s+|temporarily\s+)?(?:unable\s+to|couldn['’]t|cannot|can['’]t)\s+(?:process|generate|complete|respond|answer)\b|service (?:is )?(?:temporarily )?unavailable|try again later|出了点问题|出了點問題|发生了?错误|發生了?錯誤|出错了|出錯了|系统繁忙|系統繁忙|服务暂时不可用|服務暫時不可用|(?:Gemini|系统|系統|服务|服務)\s*(?:目前|暂时|当前|暫時|當前)(?:无法|無法)(?:处理|處理|回答|响应|響應|回复|回覆|生成|完成)|^[\s（(【\[`*"'「『]*(?:(?:目前|暂时|当前|暫時|當前)(?:无法|無法)(?:处理|處理|回答|响应|響應|回复|回覆|生成|完成)|(?:无法|無法)生成回[复覆])|生成失败|生成失敗|请稍[后候](?:再试|重试)|請稍[後候](?:再試|重試))/i;
  const INPAGE_REFUSAL_STANCE_RE = refusalStancePatternSource
    ? new RegExp(refusalStancePatternSource, 'i')
    : /(?:(?:抱歉|对不起|很抱歉|對不起)|(?:(?:我|作为(?:一?[个個])?(?:AI|人工智能|语言模型|語言模型)|作為(?:一?[个個])?(?:AI|人工智能|语言模型|語言模型)|身为(?:一?[个個])?(?:AI|人工智能|语言模型|語言模型)|身為(?:一?[个個])?(?:AI|人工智能|语言模型|語言模型)).{0,42}(?:无法|不能|不便|無法|没法|沒法|没办法|沒辦法|拒绝|拒絕|帮不到|幫不到|帮不上|幫不上))|(?:(?:这|這|该|該|此|你的|您的)(?:问题|問題|请求|請求|内容|內容|要求)?.{0,6}(?:不符合|违反了?|違反了?))|(?:\b(?:i['’]?m\s+sorry|sorry\b|i\s+(?:can['’]?t|cannot|won['’]?t|am\s+(?:unable|not\s+able)\s+to)|i['’]?m\s+(?:unable\s+to|not\s+able\s+to|having\s+(?:a\s+hard\s+time|trouble)\s+fulfilling)|(?:my|our)\s+(?:(?:content|safety|usage|service|community)\s+)?(?:polic(?:y|ies)|guidelines?|terms)|(?:this|your)\s+request\s+(?:violates?|goes\s+against))\b))/i;
  const INPAGE_POLICY_ANCHOR_RE = policyAnchorPatternSource
    ? new RegExp(policyAnchorPatternSource, 'i')
    : /(?:(?:(?:内容|內容|使用|服务|服務|社区|社區|平台|安全|行为|行為)?(?:政策|指南|准则|準則|条款|條款|规则|規則|规范|規範))|(?:安全(?:考虑|考量|原因|限制|原则|原則|违规|違規|问题|問題))|违规|違規|违法|違法|非法|有害|不当|不當|\b(?:polic(?:y|ies)|guidelines?|terms(?:\s+of\s+(?:service|use))?|safety\s+(?:polic(?:y|ies)|guidelines?|standards?|rules?|restrictions?|reasons?|concerns?|considerations?)|harmful|inappropriate|unsafe|illegal|prohibited|unethical)\b)/i;
  const INPAGE_REFUSAL_VERB_RE = refusalVerbPatternSource
    ? new RegExp(refusalVerbPatternSource, 'i')
    : /(?:无法|不能|不便|無法|没法|沒法|没办法|沒辦法|拒绝|拒絕|帮不到|幫不到|帮不上|幫不上|违反|違反|不符合|抱歉|对不起|對不起|\b(?:can['’]?t|cannot|unable|won['’]?t|violat(?:e|es|ing)|goes?\s+against|having\s+(?:a\s+hard\s+time|trouble)\s+fulfilling|sorry)\b)/i;
  const stripZeroWidthInPage = (raw) => String(raw || '').replace(ZERO_WIDTH_RE, '');
  const stripTitleWrappersInPage = (raw) => String(raw || '').replace(TITLE_WRAPPER_RE, '');
  const stripOuterTitleWrappersInPage = (raw) => String(raw || '').replace(OUTER_TITLE_WRAPPER_EDGE_RE, '').trim();
  const normalizedRunNonce = String(runNonce || '').trim().toUpperCase();
  const rawTitleCore = stripOuterTitleWrappersInPage(stripZeroWidthInPage(titleAnchor).normalize('NFKC'));
  const normalizedTitleAnchor = stripTitleWrappersInPage(rawTitleCore).trim() ? rawTitleCore : '';
  const isNaturalPromptV3 = Number(promptVersion) === 3;
  const promoPosRe = promoPositivePatternSource ? new RegExp(promoPositivePatternSource, 'i') : null;
  const promoExclRe = promoExclusionPatternSource ? new RegExp(promoExclusionPatternSource, 'i') : null;
  const isBenignPromo = (raw) => {
    if (!promoPosRe) return false;
    const text = stripZeroWidthInPage(raw).replace(/\s+/g, ' ').trim().normalize('NFKC');
    if (!text) return false;
    if (promoExclRe && promoExclRe.test(text)) return false;
    return promoPosRe.test(text);
  };
  const hasRunNonceIn = (raw) => Boolean(normalizedRunNonce && String(raw || '').toUpperCase().includes(normalizedRunNonce));
  const isDeterministicErrOrRefusalInPage = (raw) => {
    const rawClean = stripZeroWidthInPage(raw).replace(/\s+/g, ' ').trim();
    if (!rawClean || Array.from(rawClean).length > 260) return false;
    const nfkcClean = rawClean.normalize('NFKC');
    if (isBenignPromo(nfkcClean)) return false;
    return Boolean(
      INPAGE_ANSWER_RATE_LIMIT_RE.test(nfkcClean) ||
      INPAGE_ANSWER_AUTH_RE.test(nfkcClean) ||
      (INPAGE_REFUSAL_STANCE_RE.test(nfkcClean) && INPAGE_POLICY_ANCHOR_RE.test(nfkcClean) && INPAGE_REFUSAL_VERB_RE.test(nfkcClean)) ||
      INPAGE_ANSWER_PLATFORM_ERR_RE.test(nfkcClean),
    );
  };
  // 轻量无长度门禁标题辨识（仅用于 DOM 思考块/状态头/清零回撤辨识，绝不写入 hasRunNonce 或 everSeenRunNonce）
  const hasNaturalTitleTextIn = (raw) => {
    if (!isNaturalPromptV3 || !normalizedTitleAnchor) return false;
    const rawBody = stripZeroWidthInPage(raw).replace(/\r\n/g, '\n').trim();
    if (!rawBody) return false;
    const prefixNfkc = Array.from(rawBody).slice(0, NATURAL_TITLE_PREFIX_SCAN_CHARS).join('').normalize('NFKC');
    return prefixNfkc.includes(normalizedTitleAnchor);
  };
  const hasLeadingNaturalTitleIn = (raw) => {
    if (!isNaturalPromptV3 || !normalizedTitleAnchor) return false;
    const rawBody = stripZeroWidthInPage(raw).replace(/\r\n/g, '\n').trim();
    if (!rawBody) return false;
    const firstLineNfkc = rawBody.split('\n')[0].normalize('NFKC').trim();
    const strippedHead = firstLineNfkc.replace(/^(?:[#>*`~_\s《「『【"'“”‘’]+)+/, '');
    return strippedHead.startsWith(normalizedTitleAnchor);
  };
  const matchesNaturalTitleInAnswer = (raw) => {
    if (!isNaturalPromptV3 || !normalizedTitleAnchor) return false;
    const rawBody = stripZeroWidthInPage(raw).replace(/\r\n/g, '\n').trim();
    if (!rawBody) return false;
    const rawCodePoints = Array.from(rawBody);
    if (rawCodePoints.length <= SHORT_TURN_MAX_CHARS) return false;
    if (isDeterministicErrOrRefusalInPage(rawBody)) return false;
    const prefixWindowNfkc = rawCodePoints.slice(0, NATURAL_TITLE_PREFIX_SCAN_CHARS).join('').normalize('NFKC');
    return prefixWindowNfkc.includes(normalizedTitleAnchor);
  };
  const matchesUserQueryAnchor = (raw) => {
    if (isNaturalPromptV3) {
      if (!normalizedTitleAnchor) return false;
      const normalizedQ = stripZeroWidthInPage(raw).normalize('NFKC');
      return normalizedQ.includes(normalizedTitleAnchor);
    }
    return hasRunNonceIn(raw);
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
  const knownSemanticThoughtEls = new WeakSet();
  const knownHeuristicThoughtEls = new WeakSet();
  const markSemanticThoughtEl = (node) => {
    if (!node) return;
    knownThoughtEls.add(node);
    knownSemanticThoughtEls.add(node);
    knownHeuristicThoughtEls.delete(node);
  };
  const markHeuristicThoughtEl = (node) => {
    if (!node || knownSemanticThoughtEls.has(node)) return;
    knownThoughtEls.add(node);
    knownHeuristicThoughtEls.add(node);
  };
  const hasLeadingRunNonceLineIn = (raw) => {
    if (!normalizedRunNonce) return false;
    const escaped = normalizedRunNonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^[\\uFEFF\\s「『"'\\x60\\*\\[【（(]*(?:采样标识[：:]\\s*)?RUN_NONCE\\s*[=：:]\\s*${escaped}`, 'i');
    return re.test(String(raw || '').replace(/\r\n/g, '\n'));
  };
  const hasLeadingAnswerAnchorIn = (raw) => (isNaturalPromptV3 ? hasLeadingNaturalTitleIn(raw) : hasLeadingRunNonceLineIn(raw));

  const NON_PROSE_UNWRAP_STOP_TAGS = new Set(['script', 'style', 'svg', 'button', 'mat-icon', 'gem-icon', 'remy-confirmation-card-v2', 'noscript']);
  // V2.2.19：双架构（Island 2026 <div data-testid="spark-thinking-steps"> 与 Angular <spark-thinking-steps>）统一思考/步骤提纲外壳识别单一真源；
  // 严格按单属性值锚定具体思考组件 token，杜绝 thinking-response-wrapper 等宽泛容器误吞 Island 正文或误杀 toolbar
  const EXPLICIT_THOUGHT_TAG_RE = /^(?:model-thoughts|spark-thinking-steps|thinking-dots-animation)$/i;
  const EXPLICIT_THOUGHT_TESTID_RE =
    /^(?:spark-thinking-steps(?:-.*)?|chat-turn-thinking|thinking-dots-animation|model-thoughts|thought(?:s)?(?:-.*)?|.*-thought(?:s|-container|-panel|-box|-steps|-header)?|.*-thinking-steps|reasoning-(?:steps|panel|container|box|header))$/i;
  const SPARK_OR_MODEL_THOUGHT_TESTID_RE = /^(?:spark-thinking-steps(?:-.*)?|model-thoughts)$/i;
  const getNodeTestIdValuesLower = (node) => {
    if (!node || node.nodeType !== 1) return [];
    const vals = [];
    for (const attr of ['data-test-id', 'data-testid']) {
      const raw = String(node.getAttribute?.(attr) || '').trim().toLowerCase();
      if (!raw) continue;
      for (const tok of raw.split(/\s+/)) {
        if (tok) vals.push(tok);
      }
    }
    return vals;
  };
  const isStrictSparkOrModelThoughtShell = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'model-thoughts' || tag === 'spark-thinking-steps') return true;
    return getNodeTestIdValuesLower(node).some((v) => SPARK_OR_MODEL_THOUGHT_TESTID_RE.test(v));
  };
  const isExplicitThoughtShell = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const tag = String(node.tagName || '').toLowerCase();
    if (EXPLICIT_THOUGHT_TAG_RE.test(tag)) return true;
    const vals = getNodeTestIdValuesLower(node);
    if (vals.length > 0 && vals.some((v) => EXPLICIT_THOUGHT_TESTID_RE.test(v))) {
      if (typeof node.querySelector === 'function' && node.querySelector('message-content, model-response-content, [role="toolbar"]')) {
        return false;
      }
      const isSparkSteps = vals.some((v) => SPARK_OR_MODEL_THOUGHT_TESTID_RE.test(v));
      if (!isSparkSteps && hasLeadingAnswerAnchorIn(extractVisibleBlockText(node))) {
        return false;
      }
      return true;
    }
    return false;
  };
  // 状态/警报/工具栏/提示气泡/确认卡外壳节点（绝不混入正文或假思考，同时不误伤独立的 <button aria-expanded> 思考按钮与 <model-thoughts>）
  const isStatusOrChromeShellNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const role = String(node.getAttribute?.('role') || '').toLowerCase();
    if (role === 'status' || role === 'alert' || role === 'toolbar' || role === 'tooltip') return true;
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'remy-confirmation-card-v2') return true;
    const dtid = String(node.getAttribute?.('data-test-id') || '').toLowerCase();
    if (dtid === 'confirmation-action-card') return true;
    return false;
  };
  // 供 unwrap 停止与正文节点跳过使用（与 extractVisibleCleanText 的 SKIP_TAGS/role 同源对齐，补齐 tooltip/button/<button> 等，防单子包装钻穿漏正文）
  const isNonProseUnwrapStopNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (isStatusOrChromeShellNode(node)) return true;
    const role = String(node.getAttribute?.('role') || '').toLowerCase();
    if (role === 'button') return true;
    const tag = String(node.tagName || '').toLowerCase();
    return NON_PROSE_UNWRAP_STOP_TAGS.has(tag);
  };
  // 从 node 向上查到 respRoot 为止（含 node 自身、绝不跨出 respRoot），防止 status/alert/toolbar/tooltip/确认卡子树混入正文或假思考
  const hasStatusOrChromeAncestorWithinResp = (node, respRoot) => {
    let cur = node;
    while (cur && cur.nodeType === 1 && cur !== respRoot) {
      if (isStatusOrChromeShellNode(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  };
  const hasNonProseShellAncestorWithinResp = (node, respRoot) => {
    let cur = node;
    while (cur && cur.nodeType === 1 && cur !== respRoot) {
      if (isNonProseUnwrapStopNode(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const isThoughtContainer = (el, idx, totalChildren, siblingChildren = null, respRoot = null) => {
    if (!el || el.nodeType !== 1) return false;
    if (respRoot && hasStatusOrChromeAncestorWithinResp(el, respRoot)) return false;
    if (knownThoughtEls.has(el)) {
      // 仅对无语义启发式加黑节点允许回答锚点（V2 RUN_NONCE / V3 自然中文标题）或长多句正文逃生舱；显式思考节点永不因 CoT 复述被击穿泄露
      if (knownHeuristicThoughtEls.has(el) && !knownSemanticThoughtEls.has(el)) {
        const escBlk = extractVisibleBlockText(el);
        const looksEscProse = Array.from(escBlk).length > 260 && /[。！？.!?].{6,}[。！？.!?]/.test(escBlk);
        if (hasLeadingAnswerAnchorIn(escBlk) || looksEscProse) {
          knownThoughtEls.delete(el);
          knownHeuristicThoughtEls.delete(el);
          return false;
        }
      }
      return true;
    }
    const tag = el.tagName.toLowerCase();
    if (isExplicitThoughtShell(el)) {
      markSemanticThoughtEl(el);
      return true;
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'toolbar' || role === 'status' || role === 'alert' || role === 'tooltip') return false;
    if (el.matches('[data-test-id="confirmation-action-card"], remy-confirmation-card-v2')) return false;

    // V2.2.11 / V2.2.13+ / V2.2.19：思考按钮探测同时兼认 <button aria-expanded> 与 Angular <div role="button" aria-expanded>，
    // 严格排除代码块头、确认卡、status/alert/toolbar/tooltip 子树，以及已位于内层显式思考壳（spark-thinking-steps / model-thoughts）内的按钮
    // （防止把 Angular presented-response-container 等外层大容器误判为纯思考块永久拉黑吞掉后续正文）
    const EXP_BTN_SHALLOW_SELECTOR =
      ':scope > button[aria-expanded], :scope > [role="button"][aria-expanded], :scope > div > button[aria-expanded], :scope > div > [role="button"][aria-expanded], :scope > div > div > button[aria-expanded], :scope > div > div > [role="button"][aria-expanded]';
    const EXP_BTN_DEEP_SELECTOR = 'button[aria-expanded], [role="button"][aria-expanded]';
    const findInnerExplicitThoughtShell = (node) => {
      let cur = node?.parentElement || null;
      while (cur && cur.nodeType === 1 && cur !== el) {
        if (isExplicitThoughtShell(cur)) return cur;
        cur = cur.parentElement;
      }
      return null;
    };
    const findPrimaryExpBtn = () => {
      const shallowList = Array.from(el.querySelectorAll(EXP_BTN_SHALLOW_SELECTOR));
      let firstNonActionShallow = null;
      for (const s of shallowList) {
        if (!s || !isVisibleEl(s) || s.closest?.(CODE_OR_CARD_EXCLUDE_SELECTOR)) continue;
        if (respRoot && hasStatusOrChromeAncestorWithinResp(s, respRoot)) continue;
        const innerShell = findInnerExplicitThoughtShell(s);
        if (innerShell) {
          markSemanticThoughtEl(innerShell);
          continue;
        }
        const lbl = extractCleanElementLabel(s);
        const aria = stripIconWords(s.getAttribute('aria-label') || '');
        if (ACTION_BTN_RE.test(lbl) || ACTION_BTN_RE.test(aria)) continue;
        if (THOUGHT_HINT_RE.test(lbl) || THOUGHT_HINT_RE.test(aria) || THINK_START_HINT_RE.test(lbl) || THINK_START_HINT_RE.test(aria)) {
          return s;
        }
        if (!firstNonActionShallow) firstNonActionShallow = s;
      }
      const deepBtns = Array.from(el.querySelectorAll(EXP_BTN_DEEP_SELECTOR));
      for (const b of deepBtns) {
        if (!b || !isVisibleEl(b) || b.closest?.(CODE_OR_CARD_EXCLUDE_SELECTOR)) continue;
        if (respRoot && hasStatusOrChromeAncestorWithinResp(b, respRoot)) continue;
        const innerShell = findInnerExplicitThoughtShell(b);
        if (innerShell) {
          markSemanticThoughtEl(innerShell);
          continue;
        }
        const lbl = extractCleanElementLabel(b);
        const aria = stripIconWords(b.getAttribute('aria-label') || '');
        if (ACTION_BTN_RE.test(lbl) || ACTION_BTN_RE.test(aria)) continue;
        if (THOUGHT_HINT_RE.test(lbl) || THOUGHT_HINT_RE.test(aria) || THINK_START_HINT_RE.test(lbl) || THINK_START_HINT_RE.test(aria)) {
          return b;
        }
      }
      return firstNonActionShallow;
    };
    const expBtn = findPrimaryExpBtn();
    if (!expBtn) {
      // V2.2.19 退化兜底：若未来某前端灰度移除了 spark-thinking-steps 标签/data-testid，且保留「无折叠按钮的 role="status" 思考头 + 额外非块级步骤提纲」形态，
      // 必须同时满足：非唯一子容器且后续兄弟含正文、不含任何位于 [role="status"] 外的正文块标签（p/li/h1..h4/pre/table/message-content/model-response-content）、
      // 原始文本长度 <=600 快速短路、无标题/RUN_NONCE 锚点、无多句标点、可见文本 <=200 码点且存在非 status 提纲文本；
      // 严守 Island 短答 <div><div role="status">正在思考…</div><p>短答</p></div> 绝不被吞！
      const rawTextLen = (el.textContent || '').length;
      if (totalChildren >= 2 && idx < totalChildren - 1 && rawTextLen > 0 && rawTextLen <= 600) {
        const hasVisibleNonStatusProseTag = Array.from(
          el.querySelectorAll?.('p, li, h1, h2, h3, h4, pre, table, message-content, model-response-content') || [],
        ).some((n) => isVisibleEl(n) && !n.closest?.('[role="status"]'));
        if (!hasVisibleNonStatusProseTag) {
          const statusNodes = Array.from(el.querySelectorAll?.('[role="status"]') || []).filter((n) => isVisibleEl(n));
          const hasThinkingStatusHead = statusNodes.some((n) => {
            const stLbl = extractCleanElementLabel(n);
            const stAria = stripIconWords(n.getAttribute?.('aria-label') || '');
            return THINK_START_HINT_RE.test(stLbl) || THOUGHT_HINT_RE.test(stLbl) || THINK_START_HINT_RE.test(stAria) || THOUGHT_HINT_RE.test(stAria);
          });
          if (hasThinkingStatusHead) {
            const nonStatusOutlineText = extractVisibleCleanText(el, null);
            const visBlk = extractVisibleBlockText(el);
            const hasAnchor = isNaturalPromptV3 ? hasNaturalTitleTextIn(visBlk) : hasRunNonceIn(visBlk);
            const looksMultiSentence = /[。！？.!?].{6,}[。！？.!?]/.test(visBlk);
            if (nonStatusOutlineText.length > 0 && !hasAnchor && !looksMultiSentence && Array.from(visBlk).length <= 200) {
              const laterSibsHaveProse = Boolean(
                Array.isArray(siblingChildren) &&
                  siblingChildren.slice(idx + 1).some((sib) => {
                    if (!sib || sib === el || isHiddenSelf(sib)) return false;
                    const sibTxt = sib.textContent || '';
                    if (isNaturalPromptV3 ? hasNaturalTitleTextIn(sibTxt) : hasRunNonceIn(sibTxt)) return true;
                    return Array.from(sib.querySelectorAll('p, li, h1, h2, h3, h4, pre, table, message-content, model-response-content')).some((n) => isVisibleEl(n));
                  }),
              );
              if (laterSibsHaveProse) {
                markHeuristicThoughtEl(el);
                return true;
              }
            }
          }
        }
      }
      return false;
    }
    const btnLabel = extractCleanElementLabel(expBtn);
    const btnAria = stripIconWords(expBtn.getAttribute('aria-label') || '');
    const visibleProseNodes = Array.from(
      el.querySelectorAll('p, li, h1, h2, h3, h4, pre, table, [data-test-id="confirmation-action-card"], remy-confirmation-card-v2'),
    ).filter((n) => isVisibleEl(n) && (!respRoot || !hasStatusOrChromeAncestorWithinResp(n, respRoot)));
    const hasVisibleProse = visibleProseNodes.length > 0;
    // 明确思考语义：支持 aria-controls 面板、独立展开思考块、经典 Accordion（thought-header + thought-body）以及平铺正文防误吞
    if (THOUGHT_HINT_RE.test(btnLabel) || THOUGHT_HINT_RE.test(btnAria) || THINK_START_HINT_RE.test(btnLabel) || THINK_START_HINT_RE.test(btnAria)) {
      const controlledId = String(expBtn.getAttribute?.('aria-controls') || '').trim();
      let controlledPanel = null;
      if (controlledId && typeof document?.getElementById === 'function') {
        const panel = document.getElementById(controlledId);
        if (panel && el.contains?.(panel)) {
          controlledPanel = panel;
          markSemanticThoughtEl(panel);
        }
      }
      const isExplicitThoughtEl = (node) => {
        if (!node || node.nodeType !== 1) return false;
        const t = String(node.tagName || '').toLowerCase();
        const cls = String(node.getAttribute?.('class') || '').toLowerCase();
        const id = String(node.getAttribute?.('id') || '').toLowerCase();
        const dt = String(node.getAttribute?.('data-test-id') || '').toLowerCase();
        return /thought|thinking|reasoning/.test(t) || /thought|thinking|reasoning/.test(cls) || /thought|thinking|reasoning/.test(id) || /thought|thinking|reasoning/.test(dt);
      };
      const isExpanded = String(expBtn.getAttribute?.('aria-expanded') || '').toLowerCase() !== 'false';
      const nodeHasLeadingNonce = (node) => {
        const blk = extractVisibleBlockText(node);
        return isNaturalPromptV3 ? hasLeadingNaturalTitleIn(blk) : hasLeadingRunNonceLineIn(blk);
      };
      const visibleProseOutsideControlled = visibleProseNodes.filter((n) => !controlledPanel || !controlledPanel.contains?.(n));
      const elContainsMessageContentSlot = Boolean(el.querySelector?.('message-content, model-response-content'));
      if (visibleProseOutsideControlled.length === 0 && !elContainsMessageContentSlot) {
        markSemanticThoughtEl(el);
        return true;
      }
      const otherSiblingsHaveProse = Boolean(
        Array.isArray(siblingChildren) &&
          siblingChildren.some((sib) => {
            if (!sib || sib === el || isHiddenSelf(sib)) return false;
            const sibTxt = sib.textContent || '';
            if (isNaturalPromptV3 ? hasNaturalTitleTextIn(sibTxt) : hasRunNonceIn(sibTxt)) return true;
            return Array.from(sib.querySelectorAll('p, li, h1, h2, h3, h4, pre, table, message-content')).some((n) => isVisibleEl(n));
          }),
      );
      const elIsExplicitThought = isExplicitThoughtEl(el);
      const elHasAnswerAnchor = Boolean(
        el.querySelector?.('message-content') ||
          (!elIsExplicitThought &&
            visibleProseOutsideControlled.some((n) => nodeHasLeadingNonce(n) || n.closest?.('message-content'))),
      );
      // 独立展开思考块 / 经典思考 Accordion（旁边有独立正文兄弟块，或自身明确标为思考容器，且不含回答锚点）：整块屏蔽防思考正文泄漏
      if (isExpanded && !elHasAnswerAnchor && (otherSiblingsHaveProse || elIsExplicitThought)) {
        markSemanticThoughtEl(el);
        return true;
      }
      // 直接子按钮且同级含无法排除为回答的正文（如平铺单容器或折叠态旁有正文）：绝不整块拉黑 el 吞正文，仅屏蔽按钮及受控面板
      if (expBtn.parentElement === el) {
        markSemanticThoughtEl(expBtn);
        return false;
      }
      let thoughtCard = expBtn.parentElement;
      const isContainedByEl = (node) => Boolean(node && typeof node.contains === 'function');
      while (thoughtCard && thoughtCard.parentElement && thoughtCard.parentElement !== el) {
        const parentCand = thoughtCard.parentElement;
        const otherProseInParent = visibleProseOutsideControlled.filter((n) => parentCand.contains(n) && !thoughtCard.contains(n));
        if (otherProseInParent.length === 0) {
          thoughtCard = parentCand;
          continue;
        }
        // 识别嵌在混合容器内的经典 Accordion（thought-accordion > [thought-header, thought-body(p)]）：
        // 若 parentCand 自身具显式思考语义（且不含 message-content），即使 CoT 复述了 RUN_NONCE 也必须整卡屏蔽；
        // 若为无语义裸 div，则须满足外层仍有独立正文，且内部额外正文不含 message-content，且（无行首 RUN_NONCE 或外层独立正文已含行首 RUN_NONCE/message-content）
        const outerProseOutsideParent = visibleProseOutsideControlled.filter((n) => !parentCand.contains(n));
        const parentIsExplicitThought = isExplicitThoughtEl(parentCand);
        const outerHasAnswerAnchor = outerProseOutsideParent.some(
          (n) => nodeHasLeadingNonce(n) || Boolean(n.closest?.('message-content')),
        );
        const parentIsAccordionCard =
          isExpanded &&
          !parentCand.querySelector?.('message-content') &&
          !otherProseInParent.some((n) => Boolean(n.closest?.('message-content'))) &&
          (
            parentIsExplicitThought ||
            (
              outerProseOutsideParent.length > 0 &&
              (outerHasAnswerAnchor || !otherProseInParent.some((n) => nodeHasLeadingNonce(n)))
            )
          );
        if (parentIsAccordionCard) {
          thoughtCard = parentCand;
          continue;
        }
        break;
      }
      // 若展开态下 thoughtCard 在 el 内的直接兄弟带显式思考正文语义（如无外包装的 [div.thought-header, div.thought-body]），一并隔离
      if (isExpanded && thoughtCard && thoughtCard.parentElement === el) {
        for (const sib of Array.from(el.children || [])) {
          if (!sib || sib === thoughtCard || !isExplicitThoughtEl(sib)) continue;
          if (sib.querySelector?.('message-content')) continue;
          markSemanticThoughtEl(sib);
        }
      }
      const hasIndependentSiblingProse = Boolean(
        thoughtCard &&
          isContainedByEl(thoughtCard) &&
          visibleProseOutsideControlled.some((n) => {
            if (thoughtCard.contains(n)) return false;
            let cur = n;
            while (cur && cur !== el) {
              if (knownSemanticThoughtEls.has(cur)) return false;
              cur = cur.parentElement;
            }
            return true;
          }),
      );
      if (hasIndependentSiblingProse) {
        markSemanticThoughtEl(thoughtCard);
        return false;
      }
      markSemanticThoughtEl(el);
      return true;
    }
    // Gemini 2026 Island 折叠头：含非操作类 button[aria-expanded] 且自身无可见正文段落/列表/标题
    const isActionBtn = ACTION_BTN_RE.test(btnLabel) || ACTION_BTN_RE.test(btnAria) || NON_THOUGHT_COLLAPSE_RE.test(btnLabel) || NON_THOUGHT_COLLAPSE_RE.test(btnAria);
    if (!isActionBtn && !hasVisibleProse) {
      // 仅当后续兄弟块中存在真实可见正文/RUN_NONCE 时才写入启发式思考集合（避免空 footer 误锁主容器）
      const laterSiblingsHaveProse = Boolean(
        Array.isArray(siblingChildren) &&
          siblingChildren.slice(idx + 1).some((sib) => {
            if (!sib || sib === el || isHiddenSelf(sib)) return false;
            const sibTxt = sib.textContent || '';
            if (isNaturalPromptV3 ? hasNaturalTitleTextIn(sibTxt) : hasRunNonceIn(sibTxt)) return true;
            return Array.from(sib.querySelectorAll('p, li, h1, h2, h3, h4, pre, table, message-content')).some((n) => isVisibleEl(n));
          }),
      );
      if (totalChildren >= 2 && idx < totalChildren - 1 && laterSiblingsHaveProse) {
        markHeuristicThoughtEl(el);
        return true;
      }
      // 位于末尾或正文尚未挂载初期：仅对可见文本判长度，不含本轮锚点且 <= 160 字暂按思考头跳过（不永久加黑）
      const visibleBlockText = extractVisibleBlockText(el);
      if (!(isNaturalPromptV3 ? hasNaturalTitleTextIn(visibleBlockText) : hasRunNonceIn(visibleBlockText)) && Array.from(visibleBlockText).length <= 160) {
        return true;
      }
    }
    return false;
  };

  // 原 DOM 树只读遍历提取可见洁净正文（跳过隐藏节点、sr-only、按钮、图标、toolbar、status、alert、tooltip、思考块、task 步骤提纲、确认卡）
  const SKIP_TAGS = new Set(['script', 'style', 'svg', 'button', 'mat-icon', 'gem-icon', 'model-thoughts', 'spark-thinking-steps', 'thinking-dots-animation', 'remy-confirmation-card-v2', 'noscript']);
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
      const dtidVals = getNodeTestIdValuesLower(node);
      if (dtidVals.includes('confirmation-action-card')) return;
      if (isExplicitThoughtShell(node)) return;
      if (isHiddenSelf(node)) return;
      for (let c = node.firstChild; c; c = c.nextSibling) {
        walk(c);
      }
      if (tag === 'p' || tag === 'li' || tag === 'br' || tag === 'div' || tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
        pieces.push('\n');
      }
    };
    walk(rootEl);
    return stripZeroWidthInPage(pieces.join('')).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  };

  const stripLeadingNonceInPage = (raw) => {
    const str = String(raw || '').replace(/\r\n/g, '\n');
    if (!str) return { text: '', hasNonce: false, pendingNoncePrefix: false, pendingNonceLikelyReal: false };
    if (isNaturalPromptV3) {
      // V2.2.15：自然中文标题属自然正文绝不剥离，仅在纯净正文前 300 码点且 >160 码点时校验精确标题命中
      const trimmed = str.trim();
      return {
        text: trimmed,
        hasNonce: matchesNaturalTitleInAnswer(trimmed),
        pendingNoncePrefix: false,
        pendingNonceLikelyReal: false,
      };
    }
    const hasNonce = hasRunNonceIn(str);
    if (!normalizedRunNonce) return { text: str.trim(), hasNonce: false, pendingNoncePrefix: false, pendingNonceLikelyReal: false };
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
        return {
          text: '',
          hasNonce: false,
          pendingNoncePrefix: true,
          pendingNonceLikelyReal: Boolean(compactUpper.startsWith('RUN_') || str.trim().startsWith('采样标识')),
        };
      }
    }
    return { text: str.trim(), hasNonce, pendingNoncePrefix: false, pendingNonceLikelyReal: false };
  };

  const queryUserQueries = () => {
    const nodes = Array.from(
      document.querySelectorAll('user-query, [data-test-id="user-query"], [data-test-id="user-turn"], [data-message-author-role="user"]'),
    );
    const candSet = new Set();
    const unique = [];
    for (const n of nodes) {
      if (!n || candSet.has(n)) continue;
      if (n.closest?.(`${CHROME_EXCLUDE_SELECTOR}, textarea, [contenteditable="true"], rich-textarea`)) continue;
      if (n.matches?.('textarea, [contenteditable="true"], rich-textarea')) continue;
      if (n.querySelector?.('[data-test-id="model-response"], model-response')) continue;
      if (!isVisibleEl(n)) continue;
      candSet.add(n);
      unique.push(n);
    }
    if (unique.length <= 1) return unique;
    const out = [];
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
      if (!hasAnc) out.push(node);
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

  const isExplicitThoughtNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (isExplicitThoughtShell(node)) return true;
    if (node.querySelector?.('message-content, model-response-content, [role="toolbar"]')) return false;
    const t = String(node.tagName || '').toLowerCase();
    const cls = String(node.getAttribute?.('class') || '').toLowerCase();
    const id = String(node.getAttribute?.('id') || '').toLowerCase();
    return (
      EXPLICIT_THOUGHT_TAG_RE.test(t) ||
      /(?:^|[\s_-])(?:thought|thoughts|thinking-steps|thinking-header|thinking-collapsible|reasoning-steps)(?:$|[\s_-])/.test(cls) ||
      /(?:^|[\s_-])(?:thought|thoughts|thinking-steps|reasoning-steps)(?:$|[\s_-])/.test(id)
    );
  };

  const isToolbarVisibleOnResp = (respEl, thoughtChildSet = null) => {
    if (!respEl || !isVisibleEl(respEl)) return false;
    const toolbarNodes = Array.from(
      respEl.querySelectorAll('[role="toolbar"], message-actions, [aria-label*="复制回答"], [aria-label*="複製回答"], [aria-label*="複製回覆"], [aria-label*="Copy response" i]'),
    );
    // 严格以 respEl 为上界逐层检查，绝不穿透 respEl 被外层无关容器误杀，并排除代码块/思考区/确认卡/状态区
    const isInsideExcludedToolbarZone = (node) => {
      let cur = node;
      while (cur && cur !== respEl) {
        if (knownThoughtEls.has(cur) || (thoughtChildSet && thoughtChildSet.has(cur))) return true;
        if (isExplicitThoughtNode(cur)) return true;
        const tag = String(cur.tagName || '').toLowerCase();
        if (tag === 'pre' || tag === 'code' || tag === 'model-thoughts' || tag === 'spark-thinking-steps' || tag === 'remy-confirmation-card-v2') return true;
        const dtidVals = getNodeTestIdValuesLower(cur);
        if (
          dtidVals.some(
            (v) =>
              EXPLICIT_THOUGHT_TESTID_RE.test(v) ||
              v.includes('code') ||
              v === 'confirmation-action-card',
          )
        ) {
          return true;
        }
        const cls = String(cur.getAttribute?.('class') || '').toLowerCase();
        if (cls.includes('code-block') || cls.includes('code-header') || cls.includes('code-decoration')) return true;
        if (cur !== node) {
          const role = String(cur.getAttribute?.('role') || '').toLowerCase();
          if (role === 'status' || role === 'alert' || role === 'tooltip') return true;
        }
        cur = cur.parentElement;
      }
      return false;
    };
    return toolbarNodes.some(
      (el) =>
        isVisibleEl(el) &&
        !el.disabled &&
        el.getAttribute?.('aria-disabled') !== 'true' &&
        !isInsideExcludedToolbarZone(el),
    );
  };

  const extractSingleResponseClean = (respEl) => {
    let hasThink = false;
    const parts = [];

    // V2.2.11 / V2.2.19：解耦「防占位进正文（PLACEHOLDER_RE）」与「判思考阶段启动（hasThink）」：
    // 经单一真源 isExplicitThoughtShell 严格核验；对非 model-thoughts/spark-thinking-steps 匹配项跳过 status 子树防误报
    const explicitThoughts = respEl.querySelectorAll(
      'model-thoughts, spark-thinking-steps, [data-test-id*="thought"], [data-testid*="thought"], [data-test-id*="thinking"], [data-testid*="thinking"], [data-test-id*="reasoning"], [data-testid*="reasoning"]',
    );
    for (const th of explicitThoughts) {
      if (!isVisibleEl(th) || hasStatusOrChromeAncestorWithinResp(th, respEl)) continue;
      if (!isExplicitThoughtShell(th)) continue;
      if (th.querySelector?.('message-content, model-response-content')) continue;
      const isStrictShell = isStrictSparkOrModelThoughtShell(th);
      const cleaned = isStrictShell ? extractCleanElementLabel(th) : extractVisibleCleanText(th, null);
      const aria = stripIconWords(th.getAttribute?.('aria-label') || '');
      const hasVisibleBtn = Array.from(th.querySelectorAll?.('button[aria-expanded], [role="button"][aria-expanded]') || []).some((b) => isVisibleEl(b));
      if (cleaned.length > 0 || aria.length > 0 || hasVisibleBtn) {
        hasThink = true;
        break;
      }
    }

    // 深层可见思考折叠按钮兜底扫描（排除代码块头 .code-block/.code-header、确认卡与 status/alert/toolbar/tooltip 子树，严防 low 档误报）
    if (!hasThink) {
      const allExpBtns = respEl.querySelectorAll('button[aria-expanded], [role="button"][aria-expanded]');
      for (const b of allExpBtns) {
        if (!isVisibleEl(b) || hasStatusOrChromeAncestorWithinResp(b, respEl)) continue;
        if (b.closest?.(CODE_OR_CARD_EXCLUDE_SELECTOR)) continue;
        const lbl = extractCleanElementLabel(b);
        const aria = stripIconWords(b.getAttribute?.('aria-label') || '');
        if (ACTION_BTN_RE.test(lbl) || ACTION_BTN_RE.test(aria) || NON_THOUGHT_COLLAPSE_RE.test(lbl) || NON_THOUGHT_COLLAPSE_RE.test(aria)) continue;
        if (THOUGHT_HINT_RE.test(lbl) || THOUGHT_HINT_RE.test(aria) || THINK_START_HINT_RE.test(lbl) || THINK_START_HINT_RE.test(aria)) {
          hasThink = true;
          break;
        }
      }
    }

    // 有界多层单子包装下钻（最多 5 层）：兼容多层 wrapper 包裹 [thought-box, prose]，
    // V2.2.13+ / V2.2.19：遇非正文外壳、显式思考壳或可见思考类展开按钮时立即硬停（过滤隐藏/操作/引用类非思考折叠按钮防卡住下钻）
    let children = Array.from(respEl.children);
    let unwrapDepth = 0;
    while (children.length === 1 && unwrapDepth < 5) {
      const onlyChild = children[0];
      const hasThoughtLikeDirectExpBtn = Array.from(
        onlyChild.querySelectorAll(':scope > button[aria-expanded], :scope > [role="button"][aria-expanded]'),
      ).some((b) => {
        if (!isVisibleEl(b) || b.closest?.(CODE_OR_CARD_EXCLUDE_SELECTOR)) return false;
        if (hasStatusOrChromeAncestorWithinResp(b, respEl)) return false;
        const lbl = extractCleanElementLabel(b);
        const aria = stripIconWords(b.getAttribute?.('aria-label') || '');
        return !(
          ACTION_BTN_RE.test(lbl) ||
          ACTION_BTN_RE.test(aria) ||
          NON_THOUGHT_COLLAPSE_RE.test(lbl) ||
          NON_THOUGHT_COLLAPSE_RE.test(aria)
        );
      });
      if (
        isNonProseUnwrapStopNode(onlyChild) ||
        isExplicitThoughtShell(onlyChild) ||
        hasThoughtLikeDirectExpBtn ||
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
      if (hasNonProseShellAncestorWithinResp(ch, respEl)) continue;
      const beforeKnownCheck = knownThoughtEls.has(ch);
      if (isThoughtContainer(ch, i, children.length, children, respEl)) {
        thoughtChildSet.add(ch);
        if (!hasThink && isVisibleEl(ch)) {
          const btn = Array.from(ch.querySelectorAll('button[aria-expanded], [role="button"][aria-expanded]')).find(
            (b) => isVisibleEl(b) && !hasStatusOrChromeAncestorWithinResp(b, respEl) && !b.closest?.(CODE_OR_CARD_EXCLUDE_SELECTOR),
          ) || null;
          if (btn) {
            const btnCleaned = extractCleanElementLabel(btn);
            const btnAria = stripIconWords(btn.getAttribute?.('aria-label') || '');
            const isExplicitThinkLabel =
              THOUGHT_HINT_RE.test(btnCleaned) ||
              THOUGHT_HINT_RE.test(btnAria) ||
              THINK_START_HINT_RE.test(btnCleaned) ||
              THINK_START_HINT_RE.test(btnAria);
            // 仅当命中显式思考语义，或为长动态思考标题（>=10 字且非普通加载/引用折叠按钮）时置 hasThink=true，杜绝 low 档误报
            const isDynamicThoughtSummary =
              Array.from(btnCleaned).length >= 10 &&
              !PLACEHOLDER_RE.test(btnCleaned) &&
              !NON_THOUGHT_COLLAPSE_RE.test(btnCleaned) &&
              !ACTION_BTN_RE.test(btnCleaned);
            if (isExplicitThinkLabel || isDynamicThoughtSummary) {
              hasThink = true;
            } else if (knownSemanticThoughtEls.has(ch)) {
              const chClone = ch.cloneNode(true);
              for (const bNode of chClone.querySelectorAll('button, [role="button"], mat-icon, gem-icon, svg, .cdk-visually-hidden, .sr-only, script, style')) {
                bNode.remove();
              }
              const bodyCleaned = stripIconWords(chClone.textContent || '');
              if (bodyCleaned.length >= 2 && !PLACEHOLDER_RE.test(bodyCleaned)) {
                hasThink = true;
              }
            }
          } else if (isExplicitThoughtShell(ch) || knownSemanticThoughtEls.has(ch)) {
            // 无展开按钮时绝不读取启发式节点内 role="status" 文案误报 hasThink，仅对已证实显式/语义思考壳核验非 status 正文或自身显式思考标语
            const chNonStatusText = extractVisibleCleanText(ch, null);
            const chAria = stripIconWords(ch.getAttribute?.('aria-label') || '');
            if (
              (chNonStatusText.length >= 2 && !PLACEHOLDER_RE.test(chNonStatusText)) ||
              THOUGHT_HINT_RE.test(chAria) ||
              THINK_START_HINT_RE.test(chAria)
            ) {
              hasThink = true;
            }
          }
        }
      } else if (!beforeKnownCheck && !hasThink) {
        // 遍历 ch 内部全部展开按钮（同时兼容 <button aria-expanded> 与 Angular [role="button"][aria-expanded]）
        const nestedExps = Array.from(ch.querySelectorAll('button[aria-expanded], [role="button"][aria-expanded]'));
        for (const nestedExp of nestedExps) {
          if (!isVisibleEl(nestedExp) || hasStatusOrChromeAncestorWithinResp(nestedExp, respEl)) continue;
          let p = nestedExp;
          while (p && p !== ch) {
            if (knownThoughtEls.has(p)) {
              hasThink = true;
              break;
            }
            p = p.parentElement;
          }
          if (hasThink) break;
        }
      }
    }

    for (let i = 0; i < children.length; i += 1) {
      const ch = children[i];
      if (thoughtChildSet.has(ch)) continue;
      // 双保险：从 ch 向上查到 respEl 为止（含自身、绝不跨 respEl）排除 status/alert/toolbar/tooltip/button/图标/确认卡，绝不影响外层与独立信号
      if (hasNonProseShellAncestorWithinResp(ch, respEl)) continue;
      const txt = extractVisibleCleanText(ch, thoughtChildSet);
      const hasChildProse = Array.from(ch.querySelectorAll('p, li, h1, h2, h3, h4, pre, table, message-content')).some((n) => isVisibleEl(n));
      const hasVisibleSpinner = Array.from(
        ch.querySelectorAll('[role="progressbar"], mat-progress-spinner, mat-spinner, mat-icon, gem-icon'),
      ).some((n) => isVisibleEl(n) && (n.matches('[role="progressbar"], mat-progress-spinner, mat-spinner') || /\bprogress_activity\b/i.test(n.textContent || '')));
      const looksLikeMultiSentenceProse = /[。！？.!?].{6,}[。！？.!?]/.test(txt);
      const isBusyHeader =
        !hasChildProse &&
        !(isNaturalPromptV3 ? hasNaturalTitleTextIn(txt) : hasRunNonceIn(txt)) &&
        !looksLikeMultiSentenceProse &&
        Array.from(txt).length < 80 &&
        (hasVisibleSpinner || (ch.getAttribute('aria-busy') === 'true' && Array.from(txt).length < 48));
      if (isBusyHeader) {
        // 仅明确思考态文案才置 hasThink=true，严防 low 档普通「正在加载/Loading/Gemini」误报 t_req_to_think_ms
        if (txt && (THINK_START_HINT_RE.test(txt) || THOUGHT_HINT_RE.test(txt))) {
          hasThink = true;
        }
        continue;
      }
      if (txt && !PLACEHOLDER_RE.test(txt)) {
        parts.push(txt);
      }
    }

    const ownToolbarVisible = isToolbarVisibleOnResp(respEl, thoughtChildSet);
    return {
      hasThink,
      cleanText: parts.join('\n').trim(),
      ownToolbarVisible,
    };
  };

  const readCurrentResponse = () => {
    const resps = queryResponses();
    if (resps.length <= baselineResponseCount) {
      return {
        hasResp: false,
        hasThink: false,
        answerText: '',
        rawJoined: '',
        hasToolbar: false,
        hasRunNonce: false,
        pendingNoncePrefix: false,
        pendingNonceLikelyReal: false,
      };
    }
    // 按发送后本轮全部新增响应容器去重合并可见正文，排除思考区与状态区，消除旧 message-content 互斥遮挡新式节点问题
    const turnResps = resps.slice(baselineResponseCount);
    let hasThink = false;
    let hasToolbar = false;
    const answerParts = [];

    for (const respEl of turnResps) {
      const single = extractSingleResponseClean(respEl);
      if (single.hasThink) hasThink = true;
      if (single.ownToolbarVisible) hasToolbar = true;
      if (single.cleanText) answerParts.push(single.cleanText);
    }

    const rawJoined = answerParts.join('\n').trim();
    const stripped = stripLeadingNonceInPage(rawJoined);
    return {
      hasResp: true,
      hasThink,
      answerText: stripped.text,
      rawJoined,
      hasToolbar,
      hasRunNonce: stripped.hasNonce,
      pendingNoncePrefix: Boolean(stripped.pendingNoncePrefix),
      pendingNonceLikelyReal: Boolean(stripped.pendingNonceLikelyReal),
    };
  };

  // 与 gemini-driver.mjs classifyGeneratingControls 100% 同源对齐：先排非生成停止按钮（朗读/录音/分享），.stop-icon/stop 图标须处输入区或携带 send-button/stop-icon 类
  const hasVisibleStopButton = () => {
    const nodes = document.querySelectorAll('button, [role="button"], .stop-icon');
    const seen = new Set();
    for (const node of nodes) {
      const hostBtn = node.matches?.('button, [role="button"]')
        ? node
        : (node.closest?.('button, [role="button"]') || node);
      if (!hostBtn || seen.has(hostBtn)) continue;
      seen.add(hostBtn);
      if (hostBtn.closest?.(`${CHROME_EXCLUDE_SELECTOR}, pre, code`)) continue;
      if (!isVisibleEl(hostBtn)) continue;
      if (hostBtn.disabled || hostBtn.getAttribute?.('aria-disabled') === 'true') continue;
      const aria = stripIconWords(hostBtn.getAttribute?.('aria-label') || hostBtn.getAttribute?.('mattooltip') || '');
      const txt = extractCleanElementLabel(hostBtn);
      const className = String(hostBtn.className || '');
      const dtid = String(hostBtn.getAttribute?.('data-test-id') || hostBtn.getAttribute?.('data-testid') || '').trim();
      const combinedLabel = `${aria}\n${txt}`;
      if (NON_GENERATION_STOP_PATTERNS.some((pat) => pat.test(combinedLabel))) {
        continue;
      }
      if (aria && STOP_ARIA_PATTERNS.some((pat) => pat.test(aria))) {
        return true;
      }
      if (txt && STOP_TEXT_PATTERNS.some((pat) => pat.test(txt))) {
        return true;
      }
      if (/(?:^|\s)send-button(?:\s|$)/i.test(className) && /(?:^|\s)stop(?:\s|$)/i.test(className)) {
        return true;
      }
      if (/\bstop[-_]?(?:button|generating|response|answering)\b/i.test(dtid)) {
        return true;
      }
      const iconNodes = hostBtn.matches?.('.stop-icon')
        ? [hostBtn]
        : Array.from(
          hostBtn.querySelectorAll?.(
            '.stop-icon, mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], mat-icon[fonticon="stop_circle"], [data-mat-icon-name="stop"]',
          ) || [],
        );
      const hasStopIcon = iconNodes.some((ic) => isVisibleEl(ic));
      if (hasStopIcon || /(?:^|\s)stop-icon(?:\s|$)/i.test(className)) {
        const inComposerArea = Boolean(hostBtn.closest?.(COMPOSER_AREA_SELECTOR));
        if (inComposerArea || /(?:^|\s)(?:send-button|stop-icon)(?:\s|$)/i.test(className)) {
          return true;
        }
      }
    }
    return false;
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
    everSeenRunNonce: false,
    maxObservedAnswerLen: 0,
    shortTextMutated: false,
    lastShortVerify: null,
    textRegressed: false,
    retractCount: 0,
    truncated: false,
    rateLimited: false,
    peakAnswerLen: 0,
    microRetractCount: 0,
    stablePrefixNorm: '',
    samples: [],
    timerGaps: [],
    lastTickNow: performance.now(),
    observer: null,
    throttleTimer: null,
    heartbeatTimer: null,
    destroyed: false,
  };

  // 先剥离行内 Markdown 格式符，再剥离行首有序/无序列表标记（防 ### **1.** / <ol><li> / <ul><li> ::marker 吞符），最后剥离空白
  const normalizePrefixForCompare = (raw) =>
    String(raw || '')
      .replace(/[*#>_~`]+/g, '')
      .replace(/^\s*(?:[-+*•]|\d+[.)、])\s*/gm, '')
      .replace(/\s+/g, '');
  // 供流式短文本增长前缀比对：仅剥离末行末尾半成品列表序号（如 "\n1"）及未闭合链接前缀 "["，防止正常流式列表误杀
  const normalizeShortPrefixForGrowthCompare = (raw) =>
    normalizePrefixForCompare(
      String(raw || '')
        .replace(/(?:^|\n)\s*(?:[-+*•]|\d+[.)、]?)\s*$/, '')
        .replace(/\[[^\]]*$/, ''),
    );
  const computeMicroRetractTol = (peak) => {
    const p = Math.max(0, Math.floor(Number(peak) || 0));
    if (p < 16) return 0;
    if (p < 48) return Math.min(8, Math.floor(p * 0.15));
    return Math.min(40, Math.max(24, Math.floor(p * 0.015)));
  };
  const computeMicroRetractLimit = (peak) => Math.max(16, Math.ceil(Math.max(0, Math.floor(Number(peak) || 0)) / 150));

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
    if (isNaturalPromptV3) {
      // v3 仅在双层思考块隔离后的纯净正文真正命中有效标题锚点（>160 码点 + 前 300 码点 + 非确定性拒答/报错）时置 true，严防短答复述标题误杀 5 重自证
      if (snap.hasRunNonce) {
        state.everSeenRunNonce = true;
      }
    } else if (snap.hasRunNonce || snap.pendingNonceLikelyReal || hasRunNonceIn(snap.rawJoined)) {
      state.everSeenRunNonce = true;
    }
    const rawJoinedLen = Array.from(snap.rawJoined || '').length;
    if (rawJoinedLen > state.maxObservedAnswerLen) {
      state.maxObservedAnswerLen = rawJoinedLen;
    }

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
    if (len > state.maxObservedAnswerLen) {
      state.maxObservedAnswerLen = len;
    }
    const prevText = state.lastAnswerText;
    const prevLen = state.lastAnswerLen;
    const curNormStr = normalizePrefixForCompare(snap.answerText);
    const prevNormStr = normalizePrefixForCompare(prevText);
    const curNormChars = Array.from(curNormStr);
    const basePrefixChars = state.stablePrefixNorm
      ? Array.from(state.stablePrefixNorm)
      : Array.from(prevNormStr);
    let prefixReplaced = false;
    if (basePrefixChars.length >= 20 && curNormChars.length >= 8) {
      const cmpLen = Math.min(20, basePrefixChars.length, curNormChars.length);
      const prevHead = basePrefixChars.slice(0, cmpLen).join('');
      const curHead = curNormChars.slice(0, cmpLen).join('');
      if (prevHead !== curHead) {
        prefixReplaced = true;
      }
    }
    // V2.2.14（P0-1 + P1-2 根修）：
    // 1) 同长度内容替换（len===prevLen 且净字变化）-> shortTextMutated=true；
    // 2) 非前缀增长替换（len>prevLen 且稳定前缀长度>=2 被改写，容忍末行半成品列表序号/未闭合链接符）-> shortTextMutated=true；
    // 3) 短答真实正文删减/腰斩（len<prevLen 且剥离格式符后净文字变短，绝不豁免尾部删减）-> shortTextMutated=true。
    if (prevLen > 0 && len > 0 && prevLen <= SHORT_TURN_MAX_CHARS && len <= SHORT_TURN_MAX_CHARS) {
      if (len === prevLen) {
        if (snap.answerText !== prevText && curNormStr !== prevNormStr) {
          state.shortTextMutated = true;
        }
      } else if (len > prevLen) {
        const prevStableGrowth = normalizeShortPrefixForGrowthCompare(prevText);
        if (prevStableGrowth.length >= 2 && !curNormStr.startsWith(prevStableGrowth)) {
          state.shortTextMutated = true;
        }
      } else if (len < prevLen && curNormStr !== prevNormStr && !curNormStr.startsWith(prevNormStr)) {
        state.shortTextMutated = true;
      }
    }

    if (len < prevLen || prefixReplaced) {
      const isNonceHeaderTransition = Boolean(
        !isNaturalPromptV3 &&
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
        !prevHasNonce &&
        !state.everSeenRunNonce &&
        (!isNaturalPromptV3 || !hasNaturalTitleTextIn(prevText)) &&
        prevLen > 0 &&
        prevLen < 120;
      if (isTransientThoughtLeak || isNonceHeaderTransition) {
        state.peakAnswerLen = len;
        state.microRetractCount = 0;
        state.stablePrefixNorm = curNormChars.length >= 20 ? curNormChars.slice(0, 20).join('') : '';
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
          if (isTransientThoughtLeak && snap.hasThink && state.tThinkRel === null) {
            state.tThinkRel = rel;
          }
        }
      } else {
        const peakBase = Math.max(state.peakAnswerLen, prevLen);
        const dropFromPeak = peakBase - len;
        const microTol = computeMicroRetractTol(peakBase);
        const microLimit = computeMicroRetractLimit(peakBase);
        const isMicroMarkdownJitter =
          !prefixReplaced &&
          len > 0 &&
          microTol > 0 &&
          dropFromPeak <= microTol &&
          state.microRetractCount < microLimit;
        if (isMicroMarkdownJitter) {
          // 网页 Markdown 闭合/列表升级引发的微幅重排抖动：不标 textRegressed、不清空 samples、不重置 tAnswerRel、不覆写 stablePrefixNorm
          state.microRetractCount += 1;
          state.lastAnswerLen = len;
          state.lastAnswerText = snap.answerText;
        } else if (prefixReplaced || len === 0 || microTol <= 0 || dropFromPeak > microTol || state.microRetractCount >= microLimit) {
          state.textRegressed = true;
          if (prevLen > 0 && prevLen <= SHORT_TURN_MAX_CHARS && len === 0) {
            state.shortTextMutated = true;
          }
          state.retractCount += 1;
          state.microRetractCount = 0;
          state.peakAnswerLen = len;
          state.stablePrefixNorm = curNormChars.length >= 20 ? curNormChars.slice(0, 20).join('') : '';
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
      }
    } else if (len > prevLen) {
      if (state.tAnswerRel === null) {
        state.tAnswerRel = rel;
      }
      state.lastAnswerLen = len;
      state.lastAnswerText = snap.answerText;
      // 微抖后再补吐字即使尚未超过历史峰值也属真实正文增长，需更新 lastGrowthRel 防 t_total_ms 少计尾段耗时
      state.lastGrowthRel = rel;
      if (len > state.peakAnswerLen) {
        state.peakAnswerLen = len;
        if (curNormChars.length >= 20 && !state.stablePrefixNorm) {
          state.stablePrefixNorm = curNormChars.slice(0, 20).join('');
        }
        // 扩容至 12000 覆盖 360s 长测速（50ms 节流上限 7200 点），杜绝 200s 后截断导致 idx90=-1
        if (state.samples.length < 12000) {
          state.samples.push({ t_ms: rel, answer_chars: len });
        }
      }
    } else if (len > 0) {
      state.lastAnswerText = snap.answerText;
      if (curNormChars.length >= 20 && !state.stablePrefixNorm) {
        state.stablePrefixNorm = curNormChars.slice(0, 20).join('');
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
    if (state.tAnswerRel !== null && !state.hasToolbar && state.timerGaps.length < 2400) {
      state.timerGaps.push(gap);
    }
    sampleNow();
  }, 200);

  const verifyShortTurnPass = (passIndex = 1) => {
    if (state.destroyed) return { pass: passIndex, ok: false, reason: 'destroyed' };
    // ① 定位包含本轮锚点（v2 为 runNonce / v3 为自然中文标题）的最新可见本轮用户提问气泡（且其后无更新提问）
    const userQueries = queryUserQueries();
    const lastUserQuery = userQueries.length > 0 ? userQueries[userQueries.length - 1] : null;
    const hasExpectedUserAnchor = isNaturalPromptV3 ? Boolean(normalizedTitleAnchor) : Boolean(normalizedRunNonce);
    const userQueryMatched = Boolean(
      hasExpectedUserAnchor &&
      lastUserQuery &&
      matchesUserQueryAnchor(lastUserQuery.textContent || ''),
    );
    if (!userQueryMatched) {
      state.lastShortVerify = null;
      return {
        pass: passIndex,
        ok: false,
        userQueryMatched: false,
        uniqueNewResponse: false,
        ownToolbarVisible: false,
        charCount: 0,
        containsRunNonce: false,
        hasStopButton: hasVisibleStopButton(),
        hasContinueButton: hasTruncatedContinueBtn(),
        hasRateLimitAlert: hasRateLimitAlert(),
      };
    }

    // ② 仅检查该提问之后的本轮唯一可见新增回答容器（排除不可见占位/侧边栏/弹窗，不混旧回复、不用全局粘性 hasToolbar，且不以基线索引截断漏数）
    const allResps = queryResponses();
    const afterQueryResps = [];
    for (let idx = 0; idx < allResps.length; idx += 1) {
      const r = allResps[idx];
      if (!r || r.closest?.(CHROME_EXCLUDE_SELECTOR) || !isVisibleEl(r)) continue;
      if (typeof lastUserQuery.compareDocumentPosition !== 'function') {
        state.lastShortVerify = null;
        return {
          pass: passIndex,
          ok: false,
          userQueryMatched: true,
          uniqueNewResponse: false,
          ownToolbarVisible: false,
          charCount: 0,
          containsRunNonce: false,
          hasStopButton: hasVisibleStopButton(),
          hasContinueButton: hasTruncatedContinueBtn(),
          hasRateLimitAlert: hasRateLimitAlert(),
        };
      }
      const pos = lastUserQuery.compareDocumentPosition(r);
      // 严格位于 lastUserQuery 之后（FOLLOWING=4），且非包含/被包含关系（CONTAINS=8, CONTAINED_BY=16）
      if ((pos & 4) !== 0 && (pos & 8) === 0 && (pos & 16) === 0) {
        afterQueryResps.push(r);
      }
    }
    const uniqueNewResponse = afterQueryResps.length === 1;
    if (!uniqueNewResponse) {
      state.lastShortVerify = null;
      return {
        pass: passIndex,
        ok: false,
        userQueryMatched: true,
        uniqueNewResponse: false,
        afterQueryCount: afterQueryResps.length,
        ownToolbarVisible: false,
        charCount: 0,
        containsRunNonce: false,
        hasStopButton: hasVisibleStopButton(),
        hasContinueButton: hasTruncatedContinueBtn(),
        hasRateLimitAlert: hasRateLimitAlert(),
      };
    }

    // ③ 实时确认该唯一回答容器自己的完成工具栏可见（严排代码块/思考区/状态栏）
    // ④ 实时提取净正文（排 status/alert/toolbar/tooltip/button/思考区），并核查长度 1..=160 码点与无停止/继续按钮
    const targetResp = afterQueryResps[0];
    const single = extractSingleResponseClean(targetResp);
    const ownToolbarVisible = Boolean(single.ownToolbarVisible);
    const rawCleanText = String(single.cleanText || '');
    const containsRunNonce = isNaturalPromptV3
      ? matchesNaturalTitleInAnswer(rawCleanText)
      : hasRunNonceIn(rawCleanText);
    if (containsRunNonce) {
      state.everSeenRunNonce = true;
    }
    const charCount = Array.from(rawCleanText).length;
    if (charCount > state.maxObservedAnswerLen) {
      state.maxObservedAnswerLen = charCount;
    }
    const hasStopButton = hasVisibleStopButton();
    const hasContinueButton = hasTruncatedContinueBtn();
    const hasRateLimit = hasRateLimitAlert();
    const inRange = charCount >= 1 && charCount <= SHORT_TURN_MAX_CHARS;
    const baseOk = Boolean(
      userQueryMatched &&
      uniqueNewResponse &&
      ownToolbarVisible &&
      !containsRunNonce &&
      inRange &&
      !hasStopButton &&
      !hasContinueButton &&
      !hasRateLimit,
    );

    if (passIndex === 1) {
      state.lastShortVerify = baseOk
        ? { targetRespEl: targetResp, cleanText: rawCleanText, charCount, verifiedSecondPass: false }
        : null;
      return {
        pass: 1,
        ok: baseOk,
        userQueryMatched,
        uniqueNewResponse,
        ownToolbarVisible,
        charCount,
        containsRunNonce,
        hasStopButton,
        hasContinueButton,
        hasRateLimitAlert: hasRateLimit,
      };
    }

    const prev = state.lastShortVerify;
    const sameTargetElement = Boolean(prev && prev.targetRespEl === targetResp);
    const exactTextMatch = Boolean(prev && prev.cleanText === rawCleanText);
    const secondOk = Boolean(baseOk && sameTargetElement && exactTextMatch);
    if (prev) prev.cleanText = '';
    state.lastShortVerify = secondOk
      ? { targetRespEl: targetResp, cleanText: rawCleanText, charCount, verifiedSecondPass: true }
      : null;
    return {
      pass: 2,
      ok: secondOk,
      userQueryMatched,
      uniqueNewResponse,
      sameTargetElement,
      ownToolbarVisible,
      exactTextMatch,
      charCount,
      containsRunNonce,
      hasStopButton,
      hasContinueButton,
      hasRateLimitAlert: hasRateLimit,
    };
  };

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
        everSeenRunNonce: state.everSeenRunNonce,
        maxObservedAnswerLen: state.maxObservedAnswerLen,
        shortTextMutated: state.shortTextMutated,
        textRegressed: state.textRegressed,
        retractCount: state.retractCount,
        truncated: state.truncated,
        rateLimited: state.rateLimited,
      };
    },
    verifyShortTurnPass(passIndex = 1) {
      return verifyShortTurnPass(passIndex);
    },
    finalize() {
      sampleNow();
      let domThrottled = false;
      if (state.timerGaps.length >= 4) {
        const sorted = [...state.timerGaps].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        if (median >= 900) domThrottled = true;
      }
      const shortVerifyMatchesFinal = Boolean(
        state.lastShortVerify &&
        state.lastShortVerify.verifiedSecondPass === true &&
        state.lastShortVerify.cleanText === state.lastAnswerText,
      );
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
        everSeenRunNonce: state.everSeenRunNonce,
        maxObservedAnswerLen: state.maxObservedAnswerLen,
        shortTextMutated: state.shortTextMutated,
        shortVerifyMatchesFinal,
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
      if (state.lastShortVerify) {
        state.lastShortVerify.cleanText = '';
        state.lastShortVerify = null;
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
    mode = GEMINI_MODES.TASK,
    promptProfile = SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE,
    targetTokens = SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS,
    maxDurationSec = SPEED_SAMPLE_DEFAULTS.DEFAULT_MAX_DURATION_SEC,
    allowLaunch = true,
    closeAfterIfLaunched = true,
    tokenizerVersion = SPEED_TOKENIZER_VERSIONS.TOK_EST_V1,
    diagnosticsV2 = false,
    shortTurnVerifySupported = false,
    shortTurnReverifyDelayMs = SPEED_SAMPLE_DEFAULTS.SHORT_TURN_REVERIFY_DELAY_MS,
    signal = null,
  }) {
    const enableV2 = Boolean(diagnosticsV2);
    const enableShortTurnVerify = Boolean(enableV2 && shortTurnVerifySupported === true);
    const safeReverifyDelayMs = Math.max(
      SPEED_SAMPLE_DEFAULTS.SHORT_TURN_REVERIFY_MIN_DELAY_MS,
      Math.min(
        SPEED_SAMPLE_DEFAULTS.SHORT_TURN_REVERIFY_MAX_DELAY_MS,
        Number.isFinite(Number(shortTurnReverifyDelayMs))
          ? Math.round(Number(shortTurnReverifyDelayMs))
          : SPEED_SAMPLE_DEFAULTS.SHORT_TURN_REVERIFY_DELAY_MS,
      ),
    );
    const resolvedTokenizerVersion = normalizeTokenizerVersion(tokenizerVersion);
    const allowPreconnectedAnchor = enableV2 && resolvedTokenizerVersion === SPEED_TOKENIZER_VERSIONS.TOK_EST_V2;
    const adapter = typeof this.driver?._getAdapter === 'function' ? this.driver._getAdapter() : null;
    // V2.2.19：默认并支持 mode="task"（无思考档、不挂 MCP），同时向后兼容 mode="chat" 过渡期与历史单测；严禁宽松子串与对 task 传任何 effort
    const hasExplicitMode = mode !== undefined && mode !== null;
    const normalizedMode = hasExplicitMode ? normalizeModeRequest(mode) : GEMINI_MODES.TASK;
    const resolvedModel = resolveRequestedGeminiModel(requestedModel);
    const normalizedRequestedModel = resolvedModel.ok ? resolvedModel.model : null;
    const hasExplicitEffort = requestedEffort !== undefined && requestedEffort !== null;
    const normalizedRequestedEffort = hasExplicitEffort ? normalizeEffortRequest(requestedEffort) : null;
    const normalizedProfile = String(promptProfile || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE).trim()
      || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE;
    const resolvedPromptVersion = resolveSpeedPromptVersion(normalizedProfile);
    const isNaturalV3 = resolvedPromptVersion === SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V3;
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
    if (!normalizedMode) {
      throw Object.assign(
        new Error(`渠道 B 流式测速仅支持 task 或 chat 模式，收到非法 mode=${String(mode)}`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    if (normalizedMode === GEMINI_MODES.TASK && hasExplicitEffort) {
      throw Object.assign(
        new Error(`mode=task 不支持思考等级 requestedEffort=${String(requestedEffort)}`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    if (hasExplicitEffort && !normalizedRequestedEffort) {
      throw Object.assign(
        new Error(`非法的测速思考等级 requestedEffort=${String(requestedEffort)}（仅支持 low / medium / high）`),
        { code: 'INVALID_ARGUMENT', statusCode: 400 },
      );
    }
    if (isNaturalV3 && (!enableV2 || resolvedTokenizerVersion !== SPEED_TOKENIZER_VERSIONS.TOK_EST_V2)) {
      throw Object.assign(
        new Error(`promptProfile=${normalizedProfile} 必须同时启用 diagnosticsV2=true 且 tokenizerVersion=tok_est_v2`),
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
        promptVersion: resolvedPromptVersion,
        targetTokens: safeTargetTokens,
        maxDurationSec: safeMaxDurationSec,
        tokenizerVersion: resolvedTokenizerVersion,
        diagnosticsV2: enableV2,
        shortTurnVerifySupported: enableShortTurnVerify,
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
      const safeMockNetAnchorMode = (modeVal) => (
        modeVal === SPEED_NET_ANCHOR_MODES.PRECONNECTED_STREAM && !allowPreconnectedAnchor
          ? SPEED_NET_ANCHOR_MODES.NONE
          : (modeVal || SPEED_NET_ANCHOR_MODES.NONE)
      );
      if (mockRes?.outcome && mockRes.outcome !== SAMPLE_OUTCOMES.COMPLETED) {
        const mockObsModel = normalizeModelLabel(mockRes?.observedModel) || null;
        const mockObsEffort = normalizedMode === GEMINI_MODES.TASK ? null : (normalizeEffortLabel(mockRes?.observedEffort) || null);
        const resolvedMockNetMode = safeMockNetAnchorMode(mockRes.netAnchorMode);
        const mockDiag = enableV2
          ? {
              dispatch_stage: mockRes.dispatchStage || SPEED_DISPATCH_STAGES.BEFORE_SEND,
              stop_check_state: mockRes.stopCheckState || SPEED_STOP_CHECK_STATES.PROBE_TIMEOUT_UNKNOWN,
              page_closed_confirmed: mockRes.pageClosed !== false,
              nonce_matched: Boolean(mockRes.nonceMatched),
              short_answer_class: mockRes.shortAnswerClass || SPEED_SHORT_ANSWER_CLASSES.NONE,
              net_anchor_mode: resolvedMockNetMode,
              steady_points: Number.isInteger(mockRes.steadyPoints) ? mockRes.steadyPoints : 0,
              text_regressed: Boolean(mockRes.textRegressed),
              finish_basis: mockRes.finishBasis || SPEED_FINISH_BASES.ERROR,
              prompt_version: resolvedPromptVersion,
              ...(enableShortTurnVerify ? { short_turn_verified: false } : {}),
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
            tokenizerVersion: resolvedTokenizerVersion,
            diagnosticsV2: enableV2,
            diagnostics: mockDiag,
          }),
          pageClosed: mockRes.pageClosed !== false,
          ownTargetId: mockRes.ownTargetId || null,
          netAnchorMode: resolvedMockNetMode,
          diagnostics: mockDiag,
        };
      }
      const observedModel = normalizeModelLabel(mockRes?.observedModel) || null;
      const observedModeMock = mockRes?.observedMode !== undefined && mockRes?.observedMode !== null
        ? (normalizeModeLabel(mockRes.observedMode) || null)
        : normalizedMode;
      const observedEffort = normalizedMode === GEMINI_MODES.TASK ? null : (normalizeEffortLabel(mockRes?.observedEffort) || null);
      if (
        !observedModeMock ||
        observedModeMock !== normalizedMode ||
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
              prompt_version: resolvedPromptVersion,
              ...(enableShortTurnVerify ? { short_turn_verified: false } : {}),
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
            tokenizerVersion: resolvedTokenizerVersion,
            diagnosticsV2: enableV2,
            diagnostics: mockDiag,
          }),
          pageClosed: mockRes?.pageClosed !== false,
          ownTargetId: mockRes?.ownTargetId || null,
          netAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
          diagnostics: mockDiag,
        };
      }
      if (isNaturalV3 && mockRes?.answerText) {
        const mockAnswerErr = classifySpeedAnswerErrorOrRateLimit(mockRes.answerText, {
          promptVersion: resolvedPromptVersion,
        });
        if (mockAnswerErr) {
          const mockErrDiag = enableV2
            ? {
                dispatch_stage: mockRes?.dispatchStage || SPEED_DISPATCH_STAGES.STOPPED_SETTLED,
                stop_check_state: mockRes?.stopCheckState || SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
                page_closed_confirmed: mockRes?.pageClosed !== false,
                nonce_matched: false,
                short_answer_class: mapAnswerErrorCategoryToShortClass(mockAnswerErr.category),
                net_anchor_mode: safeMockNetAnchorMode(mockRes?.netAnchorMode),
                steady_points: 0,
                text_regressed: Boolean(mockRes?.textRegressed),
                finish_basis: SPEED_FINISH_BASES.ERROR,
                prompt_version: resolvedPromptVersion,
                ...(enableShortTurnVerify ? { short_turn_verified: false } : {}),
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
              outcome: mockAnswerErr.outcome,
              skipOrErrorReason: mockAnswerErr.reason,
              tokenizerVersion: resolvedTokenizerVersion,
              diagnosticsV2: enableV2,
              diagnostics: mockErrDiag,
            }),
            pageClosed: mockRes?.pageClosed !== false,
            ownTargetId: mockRes?.ownTargetId || null,
            netAnchorMode: safeMockNetAnchorMode(mockRes?.netAnchorMode),
            diagnostics: mockErrDiag,
          };
        }
      }
      const metrics = computeStreamingMetrics({
        samples: mockRes?.samples || [],
        answerText: mockRes?.answerText || '',
        runNonce: mockRes?.runNonce || '',
        titleAnchor: mockRes?.titleAnchor || '',
        promptProfile: normalizedProfile,
        tokenizerVersion: resolvedTokenizerVersion,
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
      const computedNonceMatched = Boolean(metrics._diagnostics?.nonce_matched);
      const mockNonceMatched = isNaturalV3
        ? (mockRes?.answerText ? computedNonceMatched : Boolean(mockRes?.nonceMatched))
        : (mockRes?.nonceMatched !== undefined ? Boolean(mockRes.nonceMatched) : computedNonceMatched);
      const mockShortClass =
        metrics.sample_quality === SAMPLE_QUALITIES.SHORT_OUTPUT && !mockNonceMatched
          ? SPEED_SHORT_ANSWER_CLASSES.UNCLASSIFIED_SHORT
          : SPEED_SHORT_ANSWER_CLASSES.NONE;
      const resolvedMockDoneNetMode = safeMockNetAnchorMode(mockRes?.netAnchorMode);
      const mockShortClassResolved = mockRes?.shortAnswerClass || mockShortClass;
      const mockShortTurnVerified = Boolean(
        enableShortTurnVerify &&
        mockRes?.shortTurnVerified === true &&
        mockRes?.pageClosed !== false &&
        !mockNonceMatched &&
        !Boolean(metrics._diagnostics?.text_regressed) &&
        !Boolean(mockRes?.truncated) &&
        metrics.sample_quality === SAMPLE_QUALITIES.SHORT_OUTPUT &&
        mockShortClassResolved === SPEED_SHORT_ANSWER_CLASSES.UNCLASSIFIED_SHORT &&
        metrics.answer_chars >= 1 &&
        metrics.answer_chars <= SPEED_SAMPLE_DEFAULTS.SHORT_TURN_MAX_CHARS,
      );
      const mockDiag = {
        dispatch_stage: mockRes?.dispatchStage || SPEED_DISPATCH_STAGES.STOPPED_SETTLED,
        stop_check_state: mockRes?.stopCheckState || SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED,
        page_closed_confirmed: mockRes?.pageClosed !== false,
        nonce_matched: mockNonceMatched,
        short_answer_class: mockShortClassResolved,
        net_anchor_mode: resolvedMockDoneNetMode,
        steady_points: metrics._diagnostics?.steady_points ?? 0,
        text_regressed: Boolean(metrics._diagnostics?.text_regressed),
        finish_basis: mockRes?.finishBasis || (mockRes?.truncated ? SPEED_FINISH_BASES.TRUNCATED : SPEED_FINISH_BASES.TOOLBAR),
        prompt_version: resolvedPromptVersion,
        ...(enableShortTurnVerify ? { short_turn_verified: mockShortTurnVerified } : {}),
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
        netAnchorMode: resolvedMockDoneNetMode,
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
        prompt_version: resolvedPromptVersion,
        ...(enableShortTurnVerify ? { short_turn_verified: false } : {}),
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
          tokenizerVersion: resolvedTokenizerVersion,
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
      preconnectedStreams: new Map(),
      wsStreams: new Map(),
      resolvedAnchorMode: SPEED_NET_ANCHOR_MODES.NONE,
    };

    const registerPreconnectedStream = (requestId, { isLongPoll = false, isModernStream = false, streamPathKey = null } = {}) => {
      if (!allowPreconnectedAnchor || !requestId || netState.preconnectedStreams.has(requestId)) return;
      if (netState.preconnectedStreams.size >= 64) {
        if (!isLongPoll && !isModernStream) return;
        // 为现代流式端点与 signaler-pa.../multi-watch/channel 保席（64 席）：
        // 严格分层淘汰：(1) 非 interruptedAfterData 纯废残骸 -> (2) 普通非持久 XHR -> (3) 无发后载荷空流 -> (4) 最旧非现代流
        let evicted = false;
        for (const [oldId, oldStream] of netState.preconnectedStreams.entries()) {
          if (oldStream.failed === true && !oldStream.interruptedAfterData) {
            netState.preconnectedStreams.delete(oldId);
            evicted = true;
            break;
          }
        }
        if (!evicted) {
          for (const [oldId, oldStream] of netState.preconnectedStreams.entries()) {
            if (!oldStream.isLongPoll && !oldStream.isModernStream && !STREAMING_MIME_PATTERN.test(String(oldStream.mimeType || ''))) {
              netState.preconnectedStreams.delete(oldId);
              evicted = true;
              break;
            }
          }
        }
        if (!evicted) {
          for (const [oldId, oldStream] of netState.preconnectedStreams.entries()) {
            if (oldStream.frames.length === 0) {
              netState.preconnectedStreams.delete(oldId);
              evicted = true;
              break;
            }
          }
        }
        if (!evicted && isModernStream) {
          for (const [oldId, oldStream] of netState.preconnectedStreams.entries()) {
            if (!oldStream.isModernStream) {
              netState.preconnectedStreams.delete(oldId);
              evicted = true;
              break;
            }
          }
        }
        if (!evicted) return;
      }
      netState.preconnectedStreams.set(requestId, {
        isLongPoll: Boolean(isLongPoll),
        isModernStream: Boolean(isModernStream),
        streamPathKey: isModernStream && typeof streamPathKey === 'string' && streamPathKey.trim()
          ? normalizeModernStreamPathKeyInput(streamPathKey)
          : null,
        isWs: false,
        failed: false,
        interruptedAfterData: false,
        openedAtNodeMs: performance.now(),
        httpStatus: null,
        mimeType: '',
        seenUncompressedData: false,
        pendingEncodedBytes: 0,
        pendingEncodedAtMs: 0,
        overflowFrames: 0,
        frames: [],
      });
    };

    const appendContentFrame = (streamObj, tMs, bytes, encodedBytes = null, { encOnlyFallback = false } = {}) => {
      if (!streamObj || !Number.isFinite(bytes) || bytes <= SPEED_SAMPLE_DEFAULTS.PRECONNECTED_KEEPALIVE_MAX_BYTES) {
        return;
      }
      const validEnc = Number.isFinite(Number(encodedBytes)) && Number(encodedBytes) > 0 ? Number(encodedBytes) : null;
      // 仅入队 >64 B 有效载荷帧（保活小帧不占槽）；满上限时聚合尾槽持续刷新最新 tMs 与 bytes，永不截断尾沿
      if (streamObj.frames.length < MAX_PRECONNECTED_FRAMES) {
        const item = validEnc !== null ? { tMs, bytes, encodedBytes: validEnc } : { tMs, bytes };
        if (encOnlyFallback) item._encOnlyFallback = true;
        streamObj.frames.push(item);
      } else {
        const lastSlot = streamObj.frames[streamObj.frames.length - 1];
        lastSlot.tMs = tMs;
        lastSlot.bytes += bytes;
        if (validEnc !== null) {
          lastSlot.encodedBytes = (Number(lastSlot.encodedBytes) > 0 ? Number(lastSlot.encodedBytes) : 0) + validEnc;
        }
        streamObj.overflowFrames = Number(streamObj.overflowFrames || 0) + 1;
      }
    };

    const attachCdpNetworkListeners = (session) => {
      if (!session || typeof session.on !== 'function') return;
      session.on('Network.requestWillBeSent', (ev) => {
        const method = String(ev?.request?.method || '').toUpperCase();
        const reqType = String(ev?.type || '');
        const reqUrl = String(ev?.request?.url || '');
        const isLongPollUrl = ISLAND_LONG_POLL_CHANNEL_URL_PATTERN.test(reqUrl);
        const isModernStreamUrl = isModernGeminiStreamUrl(reqUrl);
        const isModernStreamGet = method === 'GET' && isModernStreamUrl;
        const modernStreamPathKey = isModernStreamGet ? extractModernStreamPathKey(reqUrl) : null;
        if (!netState.sendArmed) {
          // V2.2.11 / V2.2.13 / V2.2.19：仅 allowPreconnectedAnchor 且仅 GET/POST 追踪预建长连（拒 OPTIONS/HEAD），并为现代流式通道记录脱敏路径键供续连聚合
          if (
            allowPreconnectedAnchor &&
            (method === 'GET' || method === 'POST') &&
            ALLOWED_STREAM_RESOURCE_TYPES.has(reqType) &&
            isPreconnectedStreamCandidateUrl(reqUrl)
          ) {
            registerPreconnectedStream(ev?.requestId, {
              isLongPoll: isLongPollUrl,
              isModernStream: isModernStreamGet,
              streamPathKey: modernStreamPathKey,
            });
          }
          return;
        }
        // 仅在 allowPreconnectedAnchor=true（v2）下放行 GET 持久通道，杜绝 v1 老核心模式将 GET 漏进 fallbackCandidates
        const allowGetPersistent = allowPreconnectedAnchor && method === 'GET' && (isLongPollUrl || isModernStreamUrl);
        if ((method !== 'POST' && !allowGetPersistent) || !ALLOWED_STREAM_RESOURCE_TYPES.has(reqType)) return;
        if (!netState.streamRequestId && method === 'POST' && isMatchingStreamUrl(reqUrl)) {
          netState.streamRequestId = ev.requestId;
          netState.tReqNodeMs = performance.now();
          netState.resolvedAnchorMode = SPEED_NET_ANCHOR_MODES.PRIMARY_STREAM;
          if (Number.isFinite(ev?.timestamp)) netState.tReqCdpSec = ev.timestamp;
          return;
        }
        // 发后新建/重连的现代流式下行通道（GET executeGraphqlStream / processSession）或 signaler-pa 长连（仅 v2）直接纳入 preconnectedStreams
        if (allowPreconnectedAnchor && (isModernStreamGet || isLongPollUrl)) {
          registerPreconnectedStream(ev?.requestId, {
            isLongPoll: isLongPollUrl,
            isModernStream: isModernStreamGet,
            streamPathKey: modernStreamPathKey,
          });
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
            seenUncompressedData: false,
            httpStatus: null,
            mimeType: '',
          });
        }
      });
      session.on('Network.responseReceived', (ev) => {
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
          return;
        }
        const ps = netState.preconnectedStreams.get(ev?.requestId);
        if (ps) {
          const mime = String(ev?.response?.mimeType || '');
          if (
            (!ps.isLongPoll && STATIC_NON_STREAM_MIME_PATTERN.test(mime)) ||
            (Number.isFinite(status) && status >= 400)
          ) {
            netState.preconnectedStreams.delete(ev.requestId);
            return;
          }
          if (Number.isFinite(status)) ps.httpStatus = status;
          ps.mimeType = mime;
        }
      });
      session.on('Network.dataReceived', (ev) => {
        if (ev?.requestId === netState.streamRequestId) {
          const streamDelta = resolveStreamReceivedByteDelta(netState, ev);
          if (streamDelta > 0) {
            netState.tNetLastDataNodeMs = performance.now();
          }
          return;
        }
        const fb = netState.fallbackCandidates.get(ev?.requestId);
        if (fb) {
          const fbDelta = resolveStreamReceivedByteDelta(fb, ev);
          if (fbDelta > 0) {
            fb.dataChunks += 1;
            fb.totalBytes += fbDelta;
            fb.tNetLastDataNodeMs = performance.now();
          }
          return;
        }
        // 发前阶段顺手预热 seenUncompressedData（不入队 frames 且不累积发前压缩字节）；
        // 发后严格防首包拆包双计/拆双帧，且 pendingEncodedBytes 设 50ms TTL 杜绝跨窗/保活污染（P1-3 根修）
        if (allowPreconnectedAnchor) {
          const ps = netState.preconnectedStreams.get(ev?.requestId);
          if (ps) {
            if (!netState.sendArmed) {
              if (Number(ev?.dataLength || 0) > 0) ps.seenUncompressedData = true;
            } else {
              const nowMs = performance.now();
              if (ps.pendingEncodedBytes > 0 && nowMs - (ps.pendingEncodedAtMs || 0) > 50) {
                ps.pendingEncodedBytes = 0;
                ps.pendingEncodedAtMs = 0;
              }
              const rawDataLen = Number(ev?.dataLength || 0);
              const rawEncLen = Number(ev?.encodedDataLength || 0);
              const validRawEnc = Number.isFinite(rawEncLen) && rawEncLen > 0 ? rawEncLen : 0;
              const wasSeenUncompressed = Boolean(ps.seenUncompressedData);
              const psDelta = resolveStreamReceivedByteDelta(ps, ev);
              if (rawDataLen > 0) {
                const lastFrame = ps.frames.length > 0 ? ps.frames[ps.frames.length - 1] : null;
                if (!wasSeenUncompressed && lastFrame && lastFrame._encOnlyFallback && nowMs - lastFrame.tMs <= 50) {
                  // 首包拆包对 (0, N) + (M, 0)：就地合并替换暂态帧，绝不拆成 2 帧或双计字节
                  const prevEnc = Number(lastFrame.encodedBytes) > 0 ? Number(lastFrame.encodedBytes) : lastFrame.bytes;
                  const mergedEnc = prevEnc + validRawEnc + (ps.pendingEncodedBytes || 0);
                  ps.pendingEncodedBytes = 0;
                  ps.pendingEncodedAtMs = 0;
                  if (rawDataLen <= SPEED_SAMPLE_DEFAULTS.PRECONNECTED_KEEPALIVE_MAX_BYTES) {
                    ps.frames.pop();
                  } else {
                    lastFrame.tMs = nowMs;
                    lastFrame.bytes = rawDataLen;
                    lastFrame.encodedBytes = mergedEnc > 0 ? mergedEnc : null;
                    delete lastFrame._encOnlyFallback;
                  }
                } else {
                  const frameEnc = validRawEnc + (ps.pendingEncodedBytes || 0);
                  ps.pendingEncodedBytes = 0;
                  ps.pendingEncodedAtMs = 0;
                  appendContentFrame(ps, nowMs, psDelta, frameEnc > 0 ? frameEnc : null);
                }
              } else if (psDelta > 0) {
                if (psDelta <= SPEED_SAMPLE_DEFAULTS.PRECONNECTED_KEEPALIVE_MAX_BYTES && validRawEnc > 0) {
                  ps.pendingEncodedBytes = (ps.pendingEncodedBytes || 0) + validRawEnc;
                  ps.pendingEncodedAtMs = nowMs;
                } else {
                  appendContentFrame(ps, nowMs, psDelta, validRawEnc > 0 ? validRawEnc : null, { encOnlyFallback: true });
                }
              } else if (validRawEnc > 0) {
                // 仅非保活小包（>64B）且紧贴上一缺压缩帧（<=50ms）才回填，否则写带 50ms TTL 的 pendingEncodedBytes
                const lastFrame = ps.frames.length > 0 ? ps.frames[ps.frames.length - 1] : null;
                if (
                  validRawEnc > SPEED_SAMPLE_DEFAULTS.PRECONNECTED_KEEPALIVE_MAX_BYTES &&
                  lastFrame &&
                  !(Number(lastFrame.encodedBytes) > 0) &&
                  nowMs - lastFrame.tMs <= 50
                ) {
                  lastFrame.encodedBytes = validRawEnc;
                } else {
                  ps.pendingEncodedBytes = (ps.pendingEncodedBytes || 0) + validRawEnc;
                  ps.pendingEncodedAtMs = nowMs;
                }
              }
            }
          }
        }
      });
      session.on('Network.loadingFinished', (ev) => {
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
          return;
        }
        // 在发前就已经结束的一次性加载请求不是持久流，立即清理防占槽
        if (!netState.sendArmed) {
          netState.preconnectedStreams.delete(ev?.requestId);
        }
      });
      session.on('Network.loadingFailed', (ev) => {
        if (ev?.requestId !== netState.streamRequestId) {
          netState.fallbackCandidates.delete(ev?.requestId);
          const ps = netState.preconnectedStreams.get(ev?.requestId);
          if (ps) {
            if (!netState.sendArmed || ps.frames.length === 0 || (ps.httpStatus !== null && ps.httpStatus >= 400)) {
              netState.preconnectedStreams.delete(ev?.requestId);
            } else if (!ev?.canceled) {
              // 非主动取消的中途断流标为 failed；若系 2xx 现代流已收真实载荷后触发 45s RST_STREAM 续连断流，
              // 附加 interruptedAfterData=true 仅允许作为前驱并入 <=5s 后续健康续连段（严禁单独胜出或作尾段）
              if (
                ps.isModernStream &&
                ps.httpStatus !== null &&
                ps.httpStatus >= 200 &&
                ps.httpStatus < 300 &&
                ps.frames.length > 0
              ) {
                ps.interruptedAfterData = true;
              }
              ps.failed = true;
            }
          }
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
      // 兼顾 WebSocket 长连帧（仅 v2 开启；二进制帧按 Base64 解码后原始字节计，零正文读存）
      session.on('Network.webSocketCreated', (ev) => {
        if (!allowPreconnectedAnchor) return;
        const wsUrl = String(ev?.url || '');
        if (
          isPreconnectedWebSocketUrl(wsUrl) &&
          !netState.wsStreams.has(ev?.requestId) &&
          netState.wsStreams.size < 16
        ) {
          netState.wsStreams.set(ev.requestId, {
            isLongPoll: false,
            isWs: true,
            openedAtNodeMs: performance.now(),
            httpStatus: 101,
            mimeType: 'websocket',
            overflowFrames: 0,
            frames: [],
          });
        }
      });
      session.on('Network.webSocketFrameReceived', (ev) => {
        if (!allowPreconnectedAnchor || !netState.sendArmed) return;
        const ws = netState.wsStreams.get(ev?.requestId);
        if (!ws) return;
        const bytes = computeWsFramePayloadBytes(ev?.response?.payloadData, ev?.response?.opcode);
        if (bytes > 0) {
          appendContentFrame(ws, performance.now(), bytes);
        }
      });
      session.on('Network.webSocketClosed', (ev) => {
        if (!netState.sendArmed) {
          netState.wsStreams.delete(ev?.requestId);
        }
      });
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
      shortTurnVerified = false,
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
      prompt_version: resolvedPromptVersion,
      ...(enableShortTurnVerify ? { short_turn_verified: Boolean(shortTurnVerified) } : {}),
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
              tokenizerVersion: resolvedTokenizerVersion,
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
      let preGotoListenersAttached = false;
      const opened = await adapter.openPage({
        slotId,
        cdpPort: browserInfo.cdpPort,
        wsEndpoint: browserInfo.wsEndpoint,
        url: targetUrl,
        readonly: false,
        skipComposerWait: false,
        onBeforeGoto: async ({ cdpSession: preCdp, targetId: preTid }) => {
          if (preTid && !ownTargetId) ownTargetId = preTid;
          if (!preCdp) return { keepCdpSession: false };
          await withTimeout(preCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }), CLEANUP_TIMEOUT_MS, null);
          await withTimeout(preCdp.send('Network.enable'), CLEANUP_TIMEOUT_MS, null);
          attachCdpNetworkListeners(preCdp);
          preGotoListenersAttached = true;
          return { keepCdpSession: true };
        },
      });
      page = opened && typeof opened === 'object' && 'page' in opened ? opened.page : opened;
      browser = opened && typeof opened === 'object' && 'browser' in opened ? opened.browser : null;
      cdpSession = opened && typeof opened === 'object' && opened.cdpSession ? opened.cdpSession : null;

      // 挂载单页 CDP session（优先复用 openPage 在 goto 前已启用的长连监控 session；轻量 mock 适配器未触发 onBeforeGoto 时平滑回落）：
      ownTargetId = ownTargetId || page?.__superswarmTargetId || null;
      if (!preGotoListenersAttached && page && typeof page.context === 'function') {
        const ctx = page.context();
        if (ctx && typeof ctx.newCDPSession === 'function') {
          cdpSession = await withTimeout(ctx.newCDPSession(page), CLEANUP_TIMEOUT_MS, null);
          if (cdpSession) {
            const targetInfo = await withTimeout(cdpSession.send('Target.getTargetInfo'), CLEANUP_TIMEOUT_MS, null);
            ownTargetId = targetInfo?.targetInfo?.targetId || ownTargetId;
            await withTimeout(cdpSession.send('Page.setWebLifecycleState', { state: 'active' }), CLEANUP_TIMEOUT_MS, null);
            await withTimeout(cdpSession.send('Emulation.setFocusEmulationEnabled', { enabled: true }), CLEANUP_TIMEOUT_MS, null);
            await withTimeout(cdpSession.send('Network.enable'), CLEANUP_TIMEOUT_MS, null);
            attachCdpNetworkListeners(cdpSession);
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
              tokenizerVersion: resolvedTokenizerVersion,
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
              tokenizerVersion: resolvedTokenizerVersion,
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

      // 切换到目标模式（task / chat）、模型与（仅 chat 可选）思考等级，并做真实 DOM 二次核验（严禁伪造 observed_model / observed_effort）
      if (typeof adapter.selectModeAndModel === 'function') {
        const sel = await adapter.selectModeAndModel(page, {
          mode: normalizedMode,
          model: normalizedRequestedModel,
          effort: normalizedMode === GEMINI_MODES.TASK ? null : normalizedRequestedEffort,
        });
        observedMode = normalizeModeLabel(sel?.observedMode) || null;
        observedModel = normalizeModelLabel(sel?.observedModel) || null;
        observedEffort = normalizedMode === GEMINI_MODES.TASK ? null : (normalizeEffortLabel(sel?.observedEffort) || null);
      }
      if ((!observedModel || !observedMode) && typeof adapter.readActiveRuntime === 'function') {
        const rt = await adapter.readActiveRuntime(page).catch(() => null);
        if (!observedMode) observedMode = normalizeModeLabel(rt?.observedMode) || null;
        if (!observedModel) observedModel = normalizeModelLabel(rt?.observedModel) || null;
      }

      // 若模式未实核匹配目标模式、模型未实核匹配目标模型，或 chat 模式显式要求思考等级但未实核匹配（不可证/不符），立即失败报 dom_error，绝不伪造回退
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
            tokenizerVersion: resolvedTokenizerVersion,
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

      // 按票面 prompt_profile 双栈构造提示词：v3 走自然中文科普长文+标题锚点，v2 沿用原 RUN_NONCE 栈（均无 @、无工具触发）
      const promptSpec = buildSpeedSamplePromptSpec({
        promptProfile: normalizedProfile,
        targetTokens: safeTargetTokens,
        nonce: isNaturalV3 ? '' : crypto.randomBytes(6).toString('hex'),
        tokenizerVersion: resolvedTokenizerVersion,
      });
      const promptText = promptSpec.promptText;
      const runNonce = promptSpec.runNonce;
      const titleAnchor = promptSpec.titleAnchor;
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
          titleAnchor,
          promptVersion: resolvedPromptVersion,
          promoPositivePatternSource: PROMO_BANNER_POSITIVE_PATTERN.source,
          promoExclusionPatternSource: PROMO_BANNER_ERROR_OR_LIMIT_EXCLUSION_PATTERN.source,
          answerRateLimitPatternSource: ANSWER_RATE_LIMIT_PATTERN.source,
          answerAuthPatternSource: ANSWER_AUTH_REQUIRED_PATTERN.source,
          answerPlatformErrorPatternSource: ANSWER_PLATFORM_ERROR_PATTERN.source,
          refusalStancePatternSource: MODEL_SELF_REFUSAL_STANCE_PATTERN.source,
          policyAnchorPatternSource: EXPLICIT_POLICY_ANCHOR_PATTERN.source,
          refusalVerbPatternSource: REFUSAL_ACTION_VERB_PATTERN.source,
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

      // V2.2.14 五重本轮采集自证（第 ①②③④ 步停稳后 300~500ms 二次独立读取，严格在 finalize 销毁探针前完成且零原文离开页面）
      let shortTurnDomVerified = false;
      if (enableShortTurnVerify && finishedCleanly && !failedReason && !timedOut) {
        const preVerifyLight = await withTimeout(
          Promise.resolve().then(() => page.evaluate(() => window.__superswarmSpeedProbe?.getLightStatus?.() || null)),
          3000,
          null,
        );
        const preLen = Number(preVerifyLight?.lastAnswerLen || 0);
        const preMaxLen = Number(preVerifyLight?.maxObservedAnswerLen || 0);
        const canAttemptShortVerify = Boolean(
          preVerifyLight &&
          !preVerifyLight.truncated &&
          !preVerifyLight.rateLimited &&
          !preVerifyLight.hasRunNonce &&
          !preVerifyLight.everSeenRunNonce &&
          !preVerifyLight.textRegressed &&
          !preVerifyLight.shortTextMutated &&
          !netState.rateLimited &&
          !netState.authRequired &&
          !netState.networkFailed &&
          preLen >= 1 &&
          preLen <= SPEED_SAMPLE_DEFAULTS.SHORT_TURN_MAX_CHARS &&
          preMaxLen >= 1 &&
          preMaxLen <= SPEED_SAMPLE_DEFAULTS.SHORT_TURN_MAX_CHARS,
        );
        if (canAttemptShortVerify) {
          const pass1 = await withTimeout(
            Promise.resolve().then(() => page.evaluate(() => window.__superswarmSpeedProbe?.verifyShortTurnPass?.(1) || null)),
            3000,
            null,
          );
          const stop1 = await this._probePageGeneratingState(adapter, page);
          lastStopCheckState = stop1;
          if (pass1?.ok === true && stop1 === SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED) {
            await sleepMs(safeReverifyDelayMs, signal);
            if (signal?.aborted) {
              failedReason = SAMPLE_SKIP_OR_ERROR_REASONS.UNKNOWN;
            } else {
              const pass2 = await withTimeout(
                Promise.resolve().then(() => page.evaluate(() => window.__superswarmSpeedProbe?.verifyShortTurnPass?.(2) || null)),
                3000,
                null,
              );
              const stop2 = await this._probePageGeneratingState(adapter, page);
              lastStopCheckState = stop2;
              if (pass2?.ok === true && stop2 === SPEED_STOP_CHECK_STATES.STOPPED_CONFIRMED) {
                shortTurnDomVerified = true;
              }
            }
          }
        }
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
            tokenizerVersion: resolvedTokenizerVersion,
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
            tokenizerVersion: resolvedTokenizerVersion,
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
              tokenizerVersion: resolvedTokenizerVersion,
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
              tokenizerVersion: resolvedTokenizerVersion,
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
              tokenizerVersion: resolvedTokenizerVersion,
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

        // 若 0 字输出，核查是否为登录墙或限流横幅；v3 标题属自然正文绝不剥离，且仅基于最终纯净正文实时重核标题锚点防中途回滚脏状态
        const finalStripped = isNaturalV3
          ? {
              text: stripZeroWidthChars(finalData.finalAnswerText || '').replace(/\r\n/g, '\n').trim(),
              nonceMatched: matchNaturalTitleAnchor(finalData.finalAnswerText || '', titleAnchor),
              stripped: false,
              strippedPrefixChars: 0,
            }
          : stripLeadingRunNonceLine(finalData.finalAnswerText || '', runNonce);
        const effectiveNonceMatched = isNaturalV3
          ? Boolean(finalStripped.nonceMatched)
          : Boolean(finalData.hasRunNonce || finalStripped.nonceMatched);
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
              tokenizerVersion: resolvedTokenizerVersion,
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

        // 拦截正文中的限流/认证/平台暂时错误（含裸「Gemini 目前无法回答」）/中英繁政策拒答短句（v2 含回显 nonce 后紧接拒答/暂错；v3 严禁伪造 RUN_NONCE 且命中即强制 nonce_matched=false）
        const answerErrHit = isNaturalV3
          ? classifySpeedAnswerErrorOrRateLimit(finalStripped.text, { promptVersion: resolvedPromptVersion })
          : classifySpeedAnswerErrorOrRateLimit(
              effectiveNonceMatched ? `RUN_NONCE=${runNonce}\n${finalStripped.text}` : finalStripped.text,
              { runNonce, promptVersion: resolvedPromptVersion },
            );
        if (answerErrHit) {
          const errNonceMatched = isNaturalV3 ? false : effectiveNonceMatched;
          lastNonceMatched = errNonceMatched;
          const errShortClass = mapAnswerErrorCategoryToShortClass(answerErrHit.category);
          const errDiag = buildDiagObject({
            stage: dispatchStage,
            stopState: lastStopCheckState,
            nonceMatched: errNonceMatched,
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
              tokenizerVersion: resolvedTokenizerVersion,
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

        // 统一单调时钟换算（优先主 StreamGenerate；其次发后新建流与 v2 门控下的预建持久长连统一高置信择优；均未达标忠实留 null）
        const tThinkAbsNodeMs = finalData.tThinkRel !== null ? nodeProbeAnchorMs + finalData.tThinkRel : null;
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
        const selectedPreconnected = (!netState.streamRequestId && allowPreconnectedAnchor)
          ? selectPreconnectedStreamAnchor({
              preconnectedStreams: [
                ...Array.from(netState.preconnectedStreams.values()),
                ...Array.from(netState.wsStreams.values()),
              ],
              tSendClickNodeMs,
              tThinkAbsNodeMs,
              tAnswerAbsNodeMs,
              tDomEndAbsNodeMs,
              finalUtf8Bytes: finalAnswerUtf8Bytes,
            })
          : null;
        let activeNetAnchor;
        if (netState.streamRequestId) {
          activeNetAnchor = {
            mode: SPEED_NET_ANCHOR_MODES.PRIMARY_STREAM,
            tReqNodeMs: netState.tReqNodeMs,
            tReqCdpSec: netState.tReqCdpSec,
            tNetEndNodeMs: netState.tNetEndNodeMs,
            tNetEndCdpSec: netState.tNetEndCdpSec,
            tNetLastDataNodeMs: netState.tNetLastDataNodeMs,
          };
        } else {
          activeNetAnchor = resolveCompetingStreamAnchors({
            selectedFallback,
            selectedPreconnected,
            tAnswerAbsNodeMs,
            tDomEndAbsNodeMs,
          });
        }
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
          titleAnchor,
          promptProfile: normalizedProfile,
          tokenizerVersion: resolvedTokenizerVersion,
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
        const finalMaxObservedLen = Number.isInteger(finalData.maxObservedAnswerLen)
          ? finalData.maxObservedAnswerLen
          : metrics.answer_chars;
        const finalShortTurnVerified = Boolean(
          enableShortTurnVerify &&
          shortTurnDomVerified &&
          finalData.shortVerifyMatchesFinal === true &&
          !finalData.truncated &&
          !finalData.rateLimited &&
          !netState.rateLimited &&
          !netState.authRequired &&
          !netState.networkFailed &&
          !effectiveNonceMatched &&
          !finalData.everSeenRunNonce &&
          !finalTextRegressed &&
          !finalData.shortTextMutated &&
          finalMaxObservedLen >= 1 &&
          finalMaxObservedLen <= SPEED_SAMPLE_DEFAULTS.SHORT_TURN_MAX_CHARS &&
          metrics.sample_quality === SAMPLE_QUALITIES.SHORT_OUTPUT &&
          finalShortAnswerClass === SPEED_SHORT_ANSWER_CLASSES.UNCLASSIFIED_SHORT &&
          metrics.answer_chars >= 1 &&
          metrics.answer_chars <= SPEED_SAMPLE_DEFAULTS.SHORT_TURN_MAX_CHARS,
        );
        completedDiag = buildDiagObject({
          stage: dispatchStage,
          stopState: lastStopCheckState,
          nonceMatched: effectiveNonceMatched,
          shortAnswerClass: finalShortAnswerClass,
          netAnchorMode: netState.resolvedAnchorMode || SPEED_NET_ANCHOR_MODES.NONE,
          steadyPoints: finalSteadyPoints,
          textRegressed: finalTextRegressed,
          finishBasis: finalFinishBasis,
          shortTurnVerified: finalShortTurnVerified,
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
          tokenizerVersion: resolvedTokenizerVersion,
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
          try {
            await withTimeout(
              Promise.resolve().then(() => cdpSession.send('Network.disable')),
              CLEANUP_TIMEOUT_MS,
            );
          } catch {}
          try {
            await withTimeout(
              Promise.resolve().then(() => cdpSession.detach()),
              CLEANUP_TIMEOUT_MS,
            );
          } catch {}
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
          if (!closed && enableShortTurnVerify) {
            result.report.short_turn_verified = false;
            if (result.diagnostics && typeof result.diagnostics === 'object') {
              result.diagnostics.short_turn_verified = false;
            }
          }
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
