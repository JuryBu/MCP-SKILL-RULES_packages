/**
 * SuperSwarm V2.2 流式纯文本测速采样：纯函数指标计算、tok_est_v1 估算、质量分类与高熵提示词构造。
 * 严格零外部依赖、零磁盘写入、零原文留存。
 */

import crypto from 'node:crypto';
import {
  SAMPLE_OUTCOMES,
  SAMPLE_QUALITIES,
  SPEED_SAMPLE_DEFAULTS,
} from '../constants.mjs';

export const TOKENIZER_VERSION = SPEED_SAMPLE_DEFAULTS.TOKENIZER_VERSION;

const HIGH_ENTROPY_TOPICS = Object.freeze([
  '高海拔液冷数据中心的两相沸腾微通道压降控制',
  '港机自动化轨道吊在强阵风下的双摆防摇前馈策略',
  '近地低轨遥感星座星间激光链路的捕获跟踪指向误差预算',
  '超导磁悬浮列车在隧道气动微压波冲击下的主动阻尼整定',
  '多源异构地下水渗流场在含裂隙岩体中的有限体积离散稳定性',
  '极紫外光刻掩模坯料多层膜应力翘曲的在线补偿工艺',
  '大型海上漂浮式风机在波浪耦合工况下的系泊张力疲劳分析',
  '超临界二氧化碳布雷顿循环压缩机近临界点喘振边界抑制',
  '工业级固态锂金属电池枝晶成核的界面化学力学耦合演化',
  '多舱室冷链集装箱相变蓄冷板在断电工况下的热桥衰减建模',
  '高密度柔性印刷电路板微盲孔脉冲电镀的传质均匀性优化',
  '深海遥控作业机器人脐带缆涡激振动抑制与浮力块布设',
  '宽禁带碳化硅逆变器高频开关寄生电感引发的共模EMI治理',
  '城市地下综合管廊光纤分布式声学传感的误报滤波算法',
  '航空发动机单晶涡轮叶片气膜冷却孔激光制孔重铸层控制',
  '高精度原子力显微镜轻敲模式悬臂梁非线性频移校正方法',
  '区域配电网高比例分布式光伏接入下的无功电压协调自治',
  '超长距离海底直流电缆故障行波双端测距的色散补偿框架',
]);

/**
 * 判断 Unicode 码点是否属于 tok_est_v1 规定的 CJK 区间。
 */
export function isCjkCodePoint(cp) {
  return (
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  );
}

/**
 * V2.2 三端严格对齐的 tok_est_v1 估算：
 * 遍历 Unicode 码点：
 * - chars_cjk: U+3000..=U+303F / U+3400..=U+4DBF / U+4E00..=U+9FFF / U+F900..=U+FAFF / U+FF00..=U+FFEF
 * - chars_ascii: <= 0x7F
 * - chars_other: 其余
 * est_tokens = 空串 0，非空 max(1, ceil(chars_cjk * 0.70 + chars_ascii / 4.0 + chars_other * 1.0))
 */
export function estimateTokensV1(text) {
  const str = typeof text === 'string' ? text : '';
  let charsCjk = 0;
  let charsAscii = 0;
  let charsOther = 0;

  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) {
      charsAscii += 1;
    } else if (isCjkCodePoint(cp)) {
      charsCjk += 1;
    } else {
      charsOther += 1;
    }
  }

  const answerChars = charsCjk + charsAscii + charsOther;
  const utf8Bytes = Buffer.byteLength(str, 'utf8');
  const estTokens = answerChars === 0
    ? 0
    : Math.max(1, Math.ceil(charsCjk * 0.70 + charsAscii / 4.0 + charsOther * 1.0));

  return {
    answer_chars: answerChars,
    chars_cjk: charsCjk,
    chars_ascii: charsAscii,
    chars_other: charsOther,
    utf8_bytes: utf8Bytes,
    tokenizer_version: TOKENIZER_VERSION,
    est_tokens: estTokens,
  };
}

/**
 * 计算去空白后的字符级 n-gram（默认 4-gram）重复率，用于识别复读/低熵输出。
 * 返回 [0, 1] 浮点（保留 6 位小数）。
 */
export function computeDupNgramRatio(text, n = SPEED_SAMPLE_DEFAULTS.DUP_NGRAM_N) {
  const safeN = Number.isInteger(n) && n >= 1 ? n : SPEED_SAMPLE_DEFAULTS.DUP_NGRAM_N;
  const str = typeof text === 'string' ? text.replace(/\s+/g, '') : '';
  const chars = Array.from(str);
  if (chars.length < safeN) {
    return 0;
  }
  const total = chars.length - safeN + 1;
  const seen = new Set();
  for (let i = 0; i < total; i += 1) {
    seen.add(chars.slice(i, i + safeN).join(''));
  }
  const dup = total - seen.size;
  return Number((dup / total).toFixed(6));
}

/**
 * 对一组 (x, y) 采样点做简单一元最小二乘线性回归，返回斜率与决定系数 R^2。
 */
export function computeOlsRegression(points) {
  if (!Array.isArray(points) || points.length < 2) {
    return { slope: null, intercept: null, r2: null };
  }
  const valid = points.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (valid.length < 2) {
    return { slope: null, intercept: null, r2: null };
  }
  const n = valid.length;
  let sumX = 0;
  let sumY = 0;
  for (const p of valid) {
    sumX += p.x;
    sumY += p.y;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let ssXX = 0;
  let ssXY = 0;
  let ssYY = 0;
  for (const p of valid) {
    const dx = p.x - meanX;
    const dy = p.y - meanY;
    ssXX += dx * dx;
    ssXY += dx * dy;
    ssYY += dy * dy;
  }

  if (ssXX <= 0) {
    return { slope: null, intercept: null, r2: null };
  }

  const slope = ssXY / ssXX;
  const intercept = meanY - slope * meanX;
  if (ssYY <= 0) {
    return { slope, intercept, r2: 0 };
  }

  let ssRes = 0;
  for (const p of valid) {
    const pred = intercept + slope * p.x;
    const err = p.y - pred;
    ssRes += err * err;
  }
  const rawR2 = 1 - ssRes / ssYY;
  const r2 = Number(Math.max(0, Math.min(1, rawR2)).toFixed(6));
  return { slope, intercept, r2 };
}

/**
 * 从回答正文首行安全剥离 V2 采样标识行（RUN_NONCE=<hex>），确保首行 ASCII 标记不计入正文长度与 token 估算。
 * - 若传入 runNonce，先在原始文本检测是否命中本次唯一随机盐（nonceMatched），仅剥离位于首行/开头位置的标记行；
 * - 若未传入 runNonce，仅剥离独立首行的标准 `RUN_NONCE=<6..32 hex>` 标记行，不影响普通纯正文调用。
 */
export function stripLeadingRunNonceLine(rawText, runNonce = '') {
  const str = typeof rawText === 'string' ? rawText.replace(/\r\n/g, '\n') : '';
  const trimmedFull = str.trim();
  const fullChars = Array.from(trimmedFull).length;
  const normalizedNonce = String(runNonce || '').trim();
  if (!trimmedFull) {
    return { text: '', nonceMatched: false, stripped: false, strippedPrefixChars: 0 };
  }
  const escapedNonce = normalizedNonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nonceMatched = Boolean(
    normalizedNonce && str.toUpperCase().includes(normalizedNonce.toUpperCase()),
  );
  const openWrap = `[\\uFEFF\\s「『"'\\x60\\*\\[【（(]*`;
  const closeWrap = `[」』"'\\x60\\*\\]】）)\\t ,，。:：;；-]*`;

  const finishStripped = (nextText, matched) => {
    const cleaned = String(nextText || '').trim();
    const cleanedChars = Array.from(cleaned).length;
    return {
      text: cleaned,
      nonceMatched: matched,
      stripped: true,
      strippedPrefixChars: Math.max(0, fullChars - cleanedChars),
    };
  };

  if (normalizedNonce) {
    // 独立首行（兼容中文引号/Markdown 加粗/反引号/括号与采样标识前缀）
    const standaloneLineRe = new RegExp(
      `^${openWrap}(?:采样标识[：:]\\s*)?(?:RUN_NONCE\\s*[=：:]\\s*)${escapedNonce}${closeWrap}\\n+`,
      'i',
    );
    if (standaloneLineRe.test(str)) {
      return finishStripped(str.replace(standaloneLineRe, ''), nonceMatched);
    }
    const onlyLineRe = new RegExp(
      `^${openWrap}(?:采样标识[：:]\\s*)?(?:RUN_NONCE\\s*[=：:]\\s*)${escapedNonce}${closeWrap}$`,
      'i',
    );
    if (onlyLineRe.test(str)) {
      return finishStripped('', nonceMatched);
    }
    const inlinePrefixRe = new RegExp(
      `^${openWrap}(?:采样标识[：:]\\s*)?(?:RUN_NONCE\\s*[=：:]\\s*)${escapedNonce}(?:[」』"'\\x60\\*\\]】）)]*\\s*(?:[\\t ]+|[：:，,。]\\s*)|[」』"'\\x60\\*\\]】）)]+(?=[\\u4e00-\\u9fff])|(?=[\\u4e00-\\u9fff]))`,
      'i',
    );
    if (inlinePrefixRe.test(str)) {
      return finishStripped(str.replace(inlinePrefixRe, ''), nonceMatched);
    }
    return { text: trimmedFull, nonceMatched, stripped: false, strippedPrefixChars: 0 };
  }

  const genericLineRe = new RegExp(
    `^${openWrap}(?:采样标识[：:]\\s*)?RUN_NONCE\\s*[=：:]\\s*[a-f0-9]{6,32}${closeWrap}(?:\\n+|$)`,
    'i',
  );
  if (genericLineRe.test(str)) {
    return finishStripped(str.replace(genericLineRe, ''), true);
  }
  return { text: trimmedFull, nonceMatched: false, stripped: false, strippedPrefixChars: 0 };
}

/**
 * 归一化单调递增采样序列，提取有效正文增长事件与 10%～90% 匀速段指标。
 */
export function computeStreamingMetrics({
  samples = [],
  answerText = '',
  runNonce = '',
  tReqMs = 0,
  tThinkMs = null,
  tAnswerMs = null,
  tDomEndMs = null,
  tNetEndMs = null,
  targetTokens = SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS,
  truncated = false,
  domThrottled = false,
  textRegressed = false,
  legacyCoreCompat = false,
} = {}) {
  const stripped = stripLeadingRunNonceLine(answerText, runNonce);
  const cleanAnswerText = stripped.text;
  const tokenStats = estimateTokensV1(cleanAnswerText);
  const dupNgramRatio = computeDupNgramRatio(cleanAnswerText, SPEED_SAMPLE_DEFAULTS.DUP_NGRAM_N);

  // 先过滤并按时间排序、同时间戳取最大字数去重，再执行单调非递减钳制（并钳制至最终净正文长度，绝不凭历史峰值虚高）
  const rawSorted = [];
  for (const raw of Array.isArray(samples) ? samples : []) {
    const tMs = Number(raw?.t_ms);
    const chars = Number(raw?.answer_chars);
    if (!Number.isFinite(tMs) || !Number.isFinite(chars) || chars < 0) continue;
    rawSorted.push({ t_ms: tMs, answer_chars: Math.floor(chars) });
  }
  rawSorted.sort((a, b) => (a.t_ms !== b.t_ms ? a.t_ms - b.t_ms : a.answer_chars - b.answer_chars));

  const deduped = [];
  for (const pt of rawSorted) {
    if (deduped.length > 0 && deduped[deduped.length - 1].t_ms === pt.t_ms) {
      deduped[deduped.length - 1].answer_chars = Math.max(deduped[deduped.length - 1].answer_chars, pt.answer_chars);
    } else {
      deduped.push(pt);
    }
  }

  // 检测样本序列自身是否存在未消除回缩（若调用方传入未剥离首行 RUN_NONCE 的原始长度序列，则扣除前缀偏移防左偏）
  let detectedRegression = Boolean(textRegressed);
  let peakRawChars = 0;
  for (const pt of deduped) {
    if (pt.answer_chars < peakRawChars) {
      detectedRegression = true;
    } else {
      peakRawChars = pt.answer_chars;
    }
  }
  const normalizedRawTotalChars = Array.from(String(answerText ?? '').replace(/\r\n/g, '\n').trim()).length;
  const samplesIncludeNoncePrefix = Boolean(
    stripped.stripped &&
    stripped.strippedPrefixChars > 0 &&
    peakRawChars > tokenStats.answer_chars &&
    peakRawChars <= normalizedRawTotalChars,
  );
  if (peakRawChars > tokenStats.answer_chars && tokenStats.answer_chars > 0 && !samplesIncludeNoncePrefix) {
    detectedRegression = true;
  }

  const finalChars = tokenStats.answer_chars;
  const normalized = [];
  let maxCharsSeen = 0;
  for (const pt of deduped) {
    const adjustedChars = samplesIncludeNoncePrefix
      ? Math.max(0, pt.answer_chars - stripped.strippedPrefixChars)
      : pt.answer_chars;
    const boundedChars = finalChars > 0 ? Math.min(adjustedChars, finalChars) : 0;
    const clampedChars = Math.max(maxCharsSeen, boundedChars);
    maxCharsSeen = clampedChars;
    normalized.push({ t_ms: pt.t_ms, answer_chars: clampedChars });
  }

  // 统计有效正向增长块
  let firstChunkChars = null;
  let chunkCount = 0;
  let maxDelta = 0;
  let prevChars = 0;
  const growthPoints = [];
  for (const pt of normalized) {
    if (pt.answer_chars > prevChars) {
      const delta = pt.answer_chars - prevChars;
      if (firstChunkChars === null) {
        firstChunkChars = pt.answer_chars;
      }
      chunkCount += 1;
      if (delta > maxDelta) {
        maxDelta = delta;
      }
      growthPoints.push(pt);
      prevChars = pt.answer_chars;
    }
  }
  if (firstChunkChars === null) {
    if (finalChars > 0) {
      // 有真实正文但 samples 为空或全落于被剥离的 nonce 前缀内：兜底单块，严守 wire.rs first_chunk_chars <= answer_chars 非空约束
      firstChunkChars = finalChars;
      chunkCount = 1;
      maxDelta = finalChars;
    } else {
      firstChunkChars = 0;
    }
  }

  const maxChunkJumpRatio = finalChars > 0
    ? Number((maxDelta / finalChars).toFixed(6))
    : 0;

  // 若未显式传入 tAnswerMs，则取首个正向增长点时间
  const resolvedTAnswerMs = Number.isFinite(tAnswerMs)
    ? tAnswerMs
    : (growthPoints.length > 0 ? growthPoints[0].t_ms : null);
  const resolvedTDomEndMs = Number.isFinite(tDomEndMs)
    ? tDomEndMs
    : (growthPoints.length > 0 ? growthPoints[growthPoints.length - 1].t_ms : null);

  let tReqToThinkMs = Number.isFinite(tThinkMs)
    ? Math.max(0, Math.round(tThinkMs - tReqMs))
    : null;
  const tReqToAnswerMs = Number.isFinite(resolvedTAnswerMs)
    ? Math.max(0, Math.round(resolvedTAnswerMs - tReqMs))
    : null;
  let tTotalMs = Number.isFinite(resolvedTDomEndMs)
    ? Math.max(0, Math.round(resolvedTDomEndMs - tReqMs))
    : null;
  const renderLagMs = (Number.isFinite(tNetEndMs) && Number.isFinite(resolvedTDomEndMs))
    ? Math.max(0, Math.round(resolvedTDomEndMs - tNetEndMs))
    : null;

  // 10%～90% 匀速段计算（统计段内真实增长点数 steadyPoints，含两端；未达 >=6 点或 >=1000ms 时严禁判 ok）
  let t1090Ms = null;
  let olsR2 = null;
  let steadyCps = null;
  let steadyEstTps = null;
  let steadyPoints = 0;

  if (finalChars > 0 && growthPoints.length >= 2) {
    const mark10 = finalChars * 0.10;
    const mark90 = finalChars * 0.90;
    const idx10 = growthPoints.findIndex((p) => p.answer_chars >= mark10);
    const idx90 = growthPoints.findIndex((p) => p.answer_chars >= mark90);
    if (idx10 >= 0 && idx90 > idx10) {
      const seg = growthPoints.slice(idx10, idx90 + 1);
      steadyPoints = seg.length;
      const p10 = growthPoints[idx10];
      const p90 = growthPoints[idx90];
      const spanMs = p90.t_ms - p10.t_ms;
      const roundedSpanMs = Math.round(spanMs);
      if (spanMs >= 1 && roundedSpanMs >= 1) {
        t1090Ms = roundedSpanMs;
        const regPoints = seg.map((p) => ({
          x: (p.t_ms - p10.t_ms) / 1000,
          y: p.answer_chars,
        }));
        const reg = computeOlsRegression(regPoints);
        olsR2 = reg.r2;
        const deltaChars = p90.answer_chars - p10.answer_chars;
        const spanSec = spanMs / 1000;
        const endpointCps = deltaChars / spanSec;
        const cps = (seg.length >= 3 && reg.slope !== null && Number.isFinite(reg.slope) && reg.slope > 0)
          ? reg.slope
          : endpointCps;
        if (Number.isFinite(cps) && cps > 0) {
          steadyCps = Number(cps.toFixed(3));
          const tokPerChar = tokenStats.answer_chars > 0
            ? tokenStats.est_tokens / tokenStats.answer_chars
            : 0;
          if (tokPerChar > 0) {
            steadyEstTps = Number((cps * tokPerChar).toFixed(3));
          }
        }
      }
    } else if (idx10 >= 0 && idx90 === idx10) {
      steadyPoints = 1;
    }
  } else if (finalChars > 0 && growthPoints.length === 1) {
    if (growthPoints[0].answer_chars >= finalChars * 0.10) {
      steadyPoints = 1;
    }
  }

  // 严格守卫 wire.rs:233-235 时间单调不变量（t_req_to_think <= t_req_to_answer <= t_total 且 t_10_90 <= t_total）
  if (tReqToThinkMs !== null && tReqToAnswerMs !== null && tReqToThinkMs > tReqToAnswerMs) {
    tReqToThinkMs = null;
  }
  if (tTotalMs !== null && tReqToAnswerMs !== null && tTotalMs < tReqToAnswerMs) {
    tTotalMs = tReqToAnswerMs;
  }
  if (tTotalMs !== null && t1090Ms !== null && tTotalMs < t1090Ms) {
    tTotalMs = t1090Ms;
  }

  // 仅采信页内 200ms 心跳实测的后台节流信号，避免把后端自然慢块吐字误判为 DOM 节流
  const inferredDomThrottled = Boolean(domThrottled);
  const hasRegressionMetrics = Boolean(
    t1090Ms !== null && olsR2 !== null && steadyCps !== null && steadyEstTps !== null,
  );

  const sampleQuality = classifySampleQuality({
    outcome: SAMPLE_OUTCOMES.COMPLETED,
    estTokens: tokenStats.est_tokens,
    targetTokens,
    truncated: Boolean(truncated),
    dupNgramRatio,
    domThrottled: inferredDomThrottled,
    renderLagMs,
    olsR2,
    maxChunkJumpRatio,
    chunkCount,
    t1090Ms,
    steadyPoints,
    textRegressed: detectedRegression,
    hasRegressionMetrics,
    legacyCoreCompat: Boolean(legacyCoreCompat),
  });

  const result = {
    sample_quality: sampleQuality,
    t_req_to_think_ms: tReqToThinkMs,
    t_req_to_answer_ms: tReqToAnswerMs,
    t_10_90_ms: t1090Ms,
    t_total_ms: tTotalMs,
    render_lag_ms: renderLagMs,
    first_chunk_chars: firstChunkChars,
    chunk_count: chunkCount,
    max_chunk_jump_ratio: maxChunkJumpRatio,
    ols_r2: olsR2,
    answer_chars: tokenStats.answer_chars,
    chars_cjk: tokenStats.chars_cjk,
    chars_ascii: tokenStats.chars_ascii,
    utf8_bytes: tokenStats.utf8_bytes,
    tokenizer_version: tokenStats.tokenizer_version,
    est_tokens: tokenStats.est_tokens,
    steady_cps: steadyCps,
    steady_est_tps: steadyEstTps,
    dup_ngram_ratio: dupNgramRatio,
  };
  // 非枚举附加诊断信息：既完整保留旧版 19 键对象展开兼容，又供 V2.2.10 diagnostics_v2 精确读取
  Object.defineProperty(result, '_diagnostics', {
    value: Object.freeze({
      steady_points: steadyPoints,
      text_regressed: detectedRegression,
      nonce_matched: stripped.nonceMatched,
      nonce_stripped: stripped.stripped,
    }),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return result;
}

/**
 * 严格按板 #60 与 V2.2.10 双端终锤契约对采样结果归类 sample_quality：
 * 明确截断（truncated）优先于短答（short_output）→ low_entropy → dom_throttled → render_lagged
 * → bursty（含 steady_points < 6、t_10_90_ms < 1000、text_regressed === true 或原有 R^2/跳变/块数未达标）→ ok。
 */
export function classifySampleQuality({
  outcome = SAMPLE_OUTCOMES.COMPLETED,
  estTokens = 0,
  targetTokens = SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS,
  truncated = false,
  dupNgramRatio = 0,
  domThrottled = false,
  renderLagMs = null,
  olsR2 = null,
  maxChunkJumpRatio = 0,
  chunkCount = 0,
  t1090Ms = null,
  steadyPoints = null,
  textRegressed = false,
  hasRegressionMetrics = true,
  legacyCoreCompat = false,
} = {}) {
  if (outcome === SAMPLE_OUTCOMES.SKIPPED) return SAMPLE_QUALITIES.SKIPPED;
  if (outcome === SAMPLE_OUTCOMES.FAILED || outcome === SAMPLE_OUTCOMES.TIMEOUT) {
    return SAMPLE_QUALITIES.FAILED;
  }

  const safeTarget = Number.isFinite(Number(targetTokens)) && Number(targetTokens) > 0
    ? Number(targetTokens)
    : SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS;
  const minTokensForShort = Math.max(
    SPEED_SAMPLE_DEFAULTS.MIN_SHORT_OUTPUT_TOKENS,
    Math.floor(safeTarget * SPEED_SAMPLE_DEFAULTS.SHORT_OUTPUT_MIN_RATIO),
  );
  const isShort = !Number.isFinite(Number(estTokens)) || Number(estTokens) < minTokensForShort;

  // 兼容老核心 wire.rs:181-183：缺 10-90% 回归字段时老核心仅豁免 short_output / bursty，避免发 400
  if (legacyCoreCompat && !hasRegressionMetrics) {
    return isShort ? SAMPLE_QUALITIES.SHORT_OUTPUT : SAMPLE_QUALITIES.BURSTY;
  }

  if (truncated) {
    return SAMPLE_QUALITIES.TRUNCATED;
  }
  if (isShort) {
    return SAMPLE_QUALITIES.SHORT_OUTPUT;
  }
  if (Number.isFinite(Number(dupNgramRatio)) && Number(dupNgramRatio) > SPEED_SAMPLE_DEFAULTS.LOW_ENTROPY_DUP_NGRAM_MAX) {
    return SAMPLE_QUALITIES.LOW_ENTROPY;
  }
  if (domThrottled) {
    return SAMPLE_QUALITIES.DOM_THROTTLED;
  }
  if (renderLagMs !== null && Number.isFinite(Number(renderLagMs)) && Number(renderLagMs) > SPEED_SAMPLE_DEFAULTS.RENDER_LAG_THRESHOLD_MS) {
    return SAMPLE_QUALITIES.RENDER_LAGGED;
  }
  const hasInsufficientSteadyPoints =
    steadyPoints !== null &&
    steadyPoints !== undefined &&
    (!Number.isFinite(Number(steadyPoints)) || Number(steadyPoints) < SPEED_SAMPLE_DEFAULTS.STEADY_SEGMENT_MIN_POINTS);
  if (
    Boolean(textRegressed) ||
    hasInsufficientSteadyPoints ||
    olsR2 === null ||
    !Number.isFinite(Number(olsR2)) ||
    Number(olsR2) < SPEED_SAMPLE_DEFAULTS.BURSTY_MIN_R2 ||
    !Number.isFinite(Number(maxChunkJumpRatio)) ||
    Number(maxChunkJumpRatio) > SPEED_SAMPLE_DEFAULTS.BURSTY_MAX_JUMP_RATIO ||
    !Number.isFinite(Number(chunkCount)) ||
    Number(chunkCount) < SPEED_SAMPLE_DEFAULTS.BURSTY_MIN_CHUNKS ||
    t1090Ms === null ||
    !Number.isFinite(Number(t1090Ms)) ||
    Number(t1090Ms) < SPEED_SAMPLE_DEFAULTS.STEADY_SEGMENT_MIN_SPAN_MS
  ) {
    return SAMPLE_QUALITIES.BURSTY;
  }
  return SAMPLE_QUALITIES.OK;
}

/**
 * 构造无工具高熵纯文本长输出采样提示词（prompt_version = 2）：
 * - 明确区分首行 ASCII 标记例外（不计入正文篇幅）与第二行起纯中文自然段落要求，消除题干冲突；
 * - 兼容目标范围 600..7000 tokens，带动态随机盐 RUN_NONCE 与动态洗牌跨学科技术场景；
 * - 严禁代码块、Markdown 表格、公式块、省略号及 @ 符号（零 MCP 触发、降重排）。
 */
export function buildSpeedSamplePrompt({
  promptProfile = SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE,
  targetTokens = SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS,
  nonce = null,
} = {}) {
  const numericTarget = Number(targetTokens);
  const rawTarget = (
    targetTokens !== null &&
    targetTokens !== undefined &&
    String(targetTokens).trim() !== '' &&
    Number.isFinite(numericTarget) &&
    numericTarget > 0
  )
    ? Math.round(numericTarget)
    : SPEED_SAMPLE_DEFAULTS.DEFAULT_TARGET_TOKENS;
  const safeTarget = Math.max(
    SPEED_SAMPLE_DEFAULTS.MIN_TARGET_TOKENS,
    Math.min(SPEED_SAMPLE_DEFAULTS.MAX_TARGET_TOKENS, rawTarget),
  );
  const targetZhChars = Math.max(860, Math.round(safeTarget / 0.70));
  const cleanedNonce = String(nonce || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const runNonce = cleanedNonce || crypto.randomBytes(6).toString('hex');

  // Fisher-Yates 洗牌挑选互异工程主题
  const pool = [...HIGH_ENTROPY_TOPICS];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  const sectionCount = Math.max(4, Math.min(12, Math.round(targetZhChars / 480)));
  const selected = pool.slice(0, sectionCount);
  const perSectionChars = Math.max(200, Math.round(targetZhChars / selected.length));

  const topicLines = selected.map((topic, idx) => `${idx + 1}. ${topic}`).join('\n');
  const safeProfile = String(promptProfile || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE).replace(/@/g, '');

  return [
    `首行标记要求（唯一 ASCII 例外，不计入下文正文篇幅）：请在回答第 1 行原样单独输出纯文本标记 RUN_NONCE=${runNonce}（不要加任何引号、反引号或加粗符号）后立刻换行，勿附加说明。`,
    `从第 2 行起（档位 ${safeProfile}），请用严谨流畅的中文自然段落，依次撰写下面 ${selected.length} 个完全独立工程专题的机理剖析、失效边界与现场整定要点。`,
    `写作硬要求：`,
    `1. 每个专题写足约 ${perSectionChars} 个汉字（正文总篇幅约 ${targetZhChars} 字，不含首行标记），内容须具体充实、互不重复，严禁使用省略号、严禁写「以此类推」「略」或提前草率收尾；`,
    `2. 除第 1 行原样输出的 RUN_NONCE 标记例外外，第 2 行起正文仅使用纯中文自然段落与数字序号，严禁输出代码块、Markdown 表格、LaTeX 公式或任何其他英文与特殊符号；`,
    `3. 不要联网搜索，不要调用任何外部工具或插件，直接一次性连续输出完整正文即可。`,
    `专题列表：`,
    topicLines,
  ].join('\n');
}

/**
 * 构造符合 V2.2 / V2.2.4 / V2.2.10 脱敏契约的非完成上报载荷（skipped / timeout / failed）。
 * - 旧版模式（diagnosticsV2 !== true）：严格保持 31 键，非 completed 时 observed_model / observed_effort 必为 null；
 * - V2.2.10 模式（diagnosticsV2 === true）：允许保留已实核 observed_model / observed_effort，并扁平附带可选 10 诊断键（严禁原文/URL/标记明文）。
 */
export function buildNonCompletedSampleReport({
  sessionGen,
  probeId,
  slotId,
  requestedModel,
  requestedEffort = null,
  observedModel = null,
  observedEffort = null,
  mode,
  promptProfile,
  outcome,
  skipOrErrorReason,
  observedAt = Date.now(),
  diagnosticsV2 = false,
  diagnostics = null,
}) {
  const sampleQuality = outcome === SAMPLE_OUTCOMES.SKIPPED
    ? SAMPLE_QUALITIES.SKIPPED
    : SAMPLE_QUALITIES.FAILED;

  const base = {
    session_gen: Number(sessionGen),
    probe_id: String(probeId),
    slot_id: String(slotId),
    requested_model: String(requestedModel),
    observed_model: diagnosticsV2 ? (observedModel ?? null) : null,
    requested_effort: requestedEffort ?? null,
    observed_effort: diagnosticsV2 ? (observedEffort ?? null) : null,
    mode: String(mode || 'chat'),
    prompt_profile: String(promptProfile || SPEED_SAMPLE_DEFAULTS.DEFAULT_PROMPT_PROFILE),
    outcome,
    sample_quality: sampleQuality,
    skip_or_error_reason: skipOrErrorReason ?? 'unknown',
    t_req_to_think_ms: null,
    t_req_to_answer_ms: null,
    t_10_90_ms: null,
    t_total_ms: null,
    render_lag_ms: null,
    first_chunk_chars: null,
    chunk_count: null,
    max_chunk_jump_ratio: null,
    ols_r2: null,
    answer_chars: null,
    chars_cjk: null,
    chars_ascii: null,
    utf8_bytes: null,
    tokenizer_version: TOKENIZER_VERSION,
    est_tokens: null,
    steady_cps: null,
    steady_est_tps: null,
    dup_ngram_ratio: null,
    observed_at: Number(observedAt),
  };

  if (diagnosticsV2 && diagnostics && typeof diagnostics === 'object') {
    const allowedV2Keys = [
      'dispatch_stage',
      'stop_check_state',
      'page_closed_confirmed',
      'nonce_matched',
      'short_answer_class',
      'net_anchor_mode',
      'steady_points',
      'text_regressed',
      'finish_basis',
      'prompt_version',
    ];
    for (const k of allowedV2Keys) {
      if (k in diagnostics && diagnostics[k] !== undefined) {
        base[k] = diagnostics[k];
      }
    }
  }

  return base;
}
