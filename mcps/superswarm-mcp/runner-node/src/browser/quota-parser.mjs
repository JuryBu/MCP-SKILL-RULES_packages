/**
 * Gemini 官方用量页（https://gemini.google.com/usage?hl=zh / ?hl=en）纯数值解析与强脱敏净化模块。
 * 严格遵循零自由文本、零昵称邮箱的 6 字段纯数值契约：
 * {
 *   plan_tier: "ultra" | "pro" | "free" | "unknown",
 *   current_used_pct: 0..100 | null,
 *   current_reset_at_ms: epoch_ms | null,
 *   weekly_used_pct: 0..100 | null,
 *   weekly_reset_at_ms: epoch_ms | null,
 *   observed_at: epoch_ms
 * }
 */

export const ALLOWED_PLAN_TIERS = Object.freeze(new Set(['ultra', 'pro', 'free', 'unknown']));

export const QUOTA_OBSERVATION_KEYS = Object.freeze([
  'plan_tier',
  'current_used_pct',
  'current_reset_at_ms',
  'weekly_used_pct',
  'weekly_reset_at_ms',
  'observed_at',
]);

const QUOTA_OBSERVATION_KEY_SET = new Set(QUOTA_OBSERVATION_KEYS);

const ENGLISH_MONTH_MAP = Object.freeze({
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
});

function isValidLocalCalendarDate(year, monthIndex, day) {
  const probe = new Date(year, monthIndex, day, 12, 0, 0, 0);
  return (
    probe.getFullYear() === year &&
    probe.getMonth() === monthIndex &&
    probe.getDate() === day
  );
}

function applyChineseDayPeriod(hour, period) {
  const h = Number(hour);
  if (!Number.isInteger(h) || h < 0 || h > 24) return null;
  if (!period) {
    return h === 24 ? 0 : h;
  }
  if (period === '上午' || period === '凌晨') {
    if (h === 12) return 0;
    return h >= 0 && h <= 12 ? h : null;
  }
  if (period === '中午') {
    if (h >= 11 && h <= 12) return h;
    if (h >= 1 && h <= 2) return h + 12;
    return h <= 23 ? h : null;
  }
  if (period === '下午' || period === '晚上') {
    if (h >= 1 && h <= 11) return h + 12;
    return h >= 12 && h <= 23 ? h : null;
  }
  return h <= 23 ? h : null;
}

function applyEnglishMeridiem(hour, meridiem) {
  const h = Number(hour);
  if (!Number.isInteger(h) || h < 0 || h > 23) return null;
  if (!meridiem) return h;
  const upper = String(meridiem).trim().toUpperCase();
  if (h < 1 || h > 12) return null;
  if (upper === 'AM') {
    return h === 12 ? 0 : h;
  }
  if (upper === 'PM') {
    return h === 12 ? 12 : h + 12;
  }
  return null;
}

/**
 * 在已知月/日/时/分且缺少年份时，按本机时区解析到最近未来的有效日期（自动处理跨年与闰日）。
 */
function resolveMonthDayToFutureEpochMs({ monthIndex, day, hour, minute, explicitYear = null, nowMs }) {
  if (
    !Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11 ||
    !Number.isInteger(day) || day < 1 || day > 31 ||
    !Number.isInteger(hour) || hour < 0 || hour > 23 ||
    !Number.isInteger(minute) || minute < 0 || minute > 59
  ) {
    return null;
  }

  const now = new Date(nowMs);
  if (explicitYear !== null && explicitYear !== undefined) {
    const y = Number(explicitYear);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) return null;
    if (!isValidLocalCalendarDate(y, monthIndex, day)) return null;
    const ts = new Date(y, monthIndex, day, hour, minute, 0, 0).getTime();
    return Number.isFinite(ts) ? ts : null;
  }

  // 允许 6 小时回溯容错（例如刚过重置时刻但页面尚未刷新），更早的日期顺延至跨年的下一年
  const pastToleranceMs = 6 * 3600 * 1000;
  const baseYear = now.getFullYear();
  for (let offset = 0; offset <= 4; offset += 1) {
    const candYear = baseYear + offset;
    if (!isValidLocalCalendarDate(candYear, monthIndex, day)) {
      continue;
    }
    const ts = new Date(candYear, monthIndex, day, hour, minute, 0, 0).getTime();
    if (ts >= nowMs - pastToleranceMs) {
      return ts;
    }
  }
  return null;
}

/**
 * 仅给出时:分（或相对日「今天/明天/tomorrow」）时，按本机时区换算为 UTC epoch ms（自动处理跨日）。
 */
function resolveTimeOfDayToFutureEpochMs({ hour, minute, dayOffset = null, nowMs }) {
  if (
    !Number.isInteger(hour) || hour < 0 || hour > 23 ||
    !Number.isInteger(minute) || minute < 0 || minute > 59
  ) {
    return null;
  }
  const now = new Date(nowMs);
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();

  if (dayOffset !== null && dayOffset !== undefined) {
    const ts = new Date(y, m, d + Number(dayOffset), hour, minute, 0, 0).getTime();
    return Number.isFinite(ts) ? ts : null;
  }

  const todayTs = new Date(y, m, d, hour, minute, 0, 0).getTime();
  // 允许 2 分钟时钟抖动，若明显早于当前时刻（如 23:50 看到 04:46）则自动滚动至次日
  if (todayTs <= nowMs - 2 * 60 * 1000) {
    return new Date(y, m, d + 1, hour, minute, 0, 0).getTime();
  }
  return todayTs;
}

/**
 * 将 Gemini 用量页中的重置时间文案按本机时区换算为精确 UTC epoch 毫秒。
 * 支持实测中英文格式：
 * - 中文仅时间：「重置时间：19:46」「重置时间：上午9:46」
 * - 中文相对日：「重置时间：明天 09:46」「重置时间：今日 19:46」
 * - 中文月日/年月日：「重置时间：12月23日9:46」「重置时间：2027年1月2日 9:46」
 * - 英文仅时间：「Resets at 7:46 PM」「Resets at 19:46」
 * - 英文相对日：「Resets tomorrow at 7:46 PM」
 * - 英文月日/年月日：「Resets Dec 23 at 9:46 AM」「Resets Jan 2, 2027 at 9:46 AM」「Resets Dec 23, 9:46 AM」
 */
export function parseResetTimeToEpochMs(sectionText, nowMs = Date.now()) {
  const text = String(sectionText ?? '');
  if (!text.trim()) return null;

  const lineMatch = text.match(/(?:重置时间[：:]|Resets(?:\s+at)?\b)\s*([^\r\n]+)/i);
  const expr = (lineMatch ? lineMatch[1] : text).replace(/\u00a0/g, ' ').trim();
  if (!expr) return null;

  // 1. 中文带年月日或月日（例：12月23日9:46、2027年1月2日 上午9:46）
  const zhDateMatch = expr.match(
    /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(上午|下午|凌晨|中午|晚上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/,
  );
  if (zhDateMatch) {
    const explicitYear = zhDateMatch[1] ? Number.parseInt(zhDateMatch[1], 10) : null;
    const monthIndex = Number.parseInt(zhDateMatch[2], 10) - 1;
    const day = Number.parseInt(zhDateMatch[3], 10);
    const hour = applyChineseDayPeriod(Number.parseInt(zhDateMatch[5], 10), zhDateMatch[4]);
    const minute = Number.parseInt(zhDateMatch[6], 10);
    if (hour === null) return null;
    return resolveMonthDayToFutureEpochMs({ monthIndex, day, hour, minute, explicitYear, nowMs });
  }

  // 2. 中文相对日 + 时间（例：明天 9:46、后天 19:46）
  const zhRelMatch = expr.match(
    /(今天|今日|明天|明日|后天)\s*(上午|下午|凌晨|中午|晚上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/,
  );
  if (zhRelMatch) {
    const relWord = zhRelMatch[1];
    const dayOffset = relWord === '后天' ? 2 : (relWord === '明天' || relWord === '明日' ? 1 : 0);
    const hour = applyChineseDayPeriod(Number.parseInt(zhRelMatch[3], 10), zhRelMatch[2]);
    const minute = Number.parseInt(zhRelMatch[4], 10);
    if (hour === null) return null;
    return resolveTimeOfDayToFutureEpochMs({ hour, minute, dayOffset, nowMs });
  }

  // 3. 英文月日 + 时间（例：Dec 23 at 9:46 AM、Jan 2, 2027, 9:46 AM）
  const enDateMatch = expr.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:(?:,)?\s*(\d{4}))?(?:\s*(?:,|at)?\s*(\d{1,2})\s*:\s*(\d{2})\s*(AM|PM)?)?/i,
  );
  if (enDateMatch && enDateMatch[4] !== undefined && enDateMatch[5] !== undefined) {
    const monthKey = enDateMatch[1].toLowerCase();
    const monthIndex = ENGLISH_MONTH_MAP[monthKey];
    const day = Number.parseInt(enDateMatch[2], 10);
    const explicitYear = enDateMatch[3] ? Number.parseInt(enDateMatch[3], 10) : null;
    const hour = applyEnglishMeridiem(Number.parseInt(enDateMatch[4], 10), enDateMatch[6]);
    const minute = Number.parseInt(enDateMatch[5], 10);
    if (monthIndex === undefined || hour === null) return null;
    return resolveMonthDayToFutureEpochMs({ monthIndex, day, hour, minute, explicitYear, nowMs });
  }

  // 4. 英文相对日 / 仅时间（例：7:46 PM、tomorrow at 7:46 PM、19:46）
  const enTimeMatch = expr.match(
    /(?:(today|tomorrow)\s*)?(?:at\s+)?(\d{1,2})\s*:\s*(\d{2})\s*(AM|PM)\b/i,
  );
  if (enTimeMatch) {
    const rel = enTimeMatch[1] ? enTimeMatch[1].toLowerCase() : null;
    const dayOffset = rel === 'tomorrow' ? 1 : (rel === 'today' ? 0 : null);
    const hour = applyEnglishMeridiem(Number.parseInt(enTimeMatch[2], 10), enTimeMatch[4]);
    const minute = Number.parseInt(enTimeMatch[3], 10);
    if (hour === null) return null;
    return resolveTimeOfDayToFutureEpochMs({ hour, minute, dayOffset, nowMs });
  }

  // 5. 中文或 24 小时制仅时间（例：19:46、上午9:46）
  const plainTimeMatch = expr.match(/(上午|下午|凌晨|中午|晚上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (plainTimeMatch) {
    const hour = applyChineseDayPeriod(Number.parseInt(plainTimeMatch[2], 10), plainTimeMatch[1]);
    const minute = Number.parseInt(plainTimeMatch[3], 10);
    if (hour === null) return null;
    return resolveTimeOfDayToFutureEpochMs({ hour, minute, dayOffset: null, nowMs });
  }

  return null;
}

/**
 * 从单个用量段落（当前用量 / 每周限额）提取已用百分比（与文案顺序无关）。
 */
export function extractUsedPct(sectionText) {
  const text = String(sectionText ?? '');
  if (!text.trim()) return null;

  const patterns = [
    /已使用\s*(\d{1,3})\s*%/,
    /(\d{1,3})\s*%\s*used/i,
    /(\d{1,3})\s*%/,
  ];
  for (const pat of patterns) {
    const m = text.match(pat);
    if (m) {
      const val = Number.parseInt(m[1], 10);
      if (Number.isInteger(val) && val >= 0 && val <= 100) {
        return val;
      }
    }
  }
  return null;
}

/**
 * 从用量页头部与独立徽章节点中提取规范计划档位枚举。
 */
export function extractPlanTier(headerText, tierHints = []) {
  const candidates = [];
  if (Array.isArray(tierHints)) {
    for (const h of tierHints) {
      if (typeof h === 'string' && h.trim()) candidates.push(h.trim());
    }
  }
  if (typeof headerText === 'string' && headerText.trim()) {
    candidates.push(headerText.trim());
  }

  for (const text of candidates) {
    if (/\b(?:google\s+ai\s+|ai\s+)?ultra\b/i.test(text)) return 'ultra';
    if (/\b(?:google\s+ai\s+|ai\s+)?(?:pro|advanced)\b/i.test(text)) return 'pro';
    if (/\bfree\b|免费/i.test(text)) return 'free';
  }
  return 'unknown';
}

/**
 * 强净化并校验 quota_observation 对象：
 * - 强制白名单仅保留 6 个纯数值/枚举键，绝不透传任何自由文本、昵称或邮箱；
 * - 校验失败返回 null。
 */
export function sanitizeQuotaObservation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const tier = typeof raw.plan_tier === 'string' ? raw.plan_tier.trim().toLowerCase() : 'unknown';
  const planTier = ALLOWED_PLAN_TIERS.has(tier) ? tier : 'unknown';

  const normPct = (val) => {
    if (val === null || val === undefined) return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0 || n > 100) return null;
    return Math.round(n);
  };

  const normEpoch = (val) => {
    if (val === null || val === undefined) return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.trunc(n);
  };

  const observedAt = normEpoch(raw.observed_at);
  if (observedAt === null) {
    return null;
  }

  return {
    plan_tier: planTier,
    current_used_pct: normPct(raw.current_used_pct),
    current_reset_at_ms: normEpoch(raw.current_reset_at_ms),
    weekly_used_pct: normPct(raw.weekly_used_pct),
    weekly_reset_at_ms: normEpoch(raw.weekly_reset_at_ms),
    observed_at: observedAt,
  };
}

/**
 * 出站隐私守卫校验：确保待上报给远程网关的 quota_observation 严格符合 6 键纯数值/白名单枚举契约，
 * 拦截任何误塞入的自由文本、昵称、邮箱、URL 或非白名单键。
 */
export function assertQuotaObservationContract(obj, fieldPath = '$.quota_observation') {
  if (obj === null || obj === undefined) return;
  if (typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`隐私与契约拦截：${fieldPath} 必须为对象`);
  }
  for (const key of Object.keys(obj)) {
    if (!QUOTA_OBSERVATION_KEY_SET.has(key)) {
      throw new Error(`隐私与契约拦截：${fieldPath} 含未授权字段 ${key}（禁止外传自由文本或扩展字段）`);
    }
  }
  if (typeof obj.plan_tier !== 'string' || !ALLOWED_PLAN_TIERS.has(obj.plan_tier)) {
    throw new Error(`隐私与契约拦截：${fieldPath}.plan_tier 非白名单枚举`);
  }
  for (const pctKey of ['current_used_pct', 'weekly_used_pct']) {
    const v = obj[pctKey];
    if (v !== null && v !== undefined) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) {
        throw new Error(`隐私与契约拦截：${fieldPath}.${pctKey} 必须为 0..100 整数或 null`);
      }
    }
  }
  for (const tsKey of ['current_reset_at_ms', 'weekly_reset_at_ms']) {
    const v = obj[tsKey];
    if (v !== null && v !== undefined) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
        throw new Error(`隐私与契约拦截：${fieldPath}.${tsKey} 必须为正整数毫秒时间戳或 null`);
      }
    }
  }
  if (typeof obj.observed_at !== 'number' || !Number.isInteger(obj.observed_at) || obj.observed_at <= 0) {
    throw new Error(`隐私与契约拦截：${fieldPath}.observed_at 必须为正整数毫秒时间戳`);
  }
}

/**
 * 解析 Gemini 用量页正文（优先来自 [data-usage-island-root]），返回严格 6 字段纯数值对象；
 * 若页面尚未水合或未匹配到任何有效用量指标，返回 null。
 */
export function parseGeminiUsagePageText(rawText, { nowMs = Date.now(), tierHints = [] } = {}) {
  const normalized = String(rawText ?? '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) return null;

  const curMatch = normalized.match(/(?:当前用量|Current\s+usage)/i);
  const weekMatch = normalized.match(/(?:每周限额|Weekly\s+limit)/i);
  if (!curMatch && !weekMatch) {
    return null;
  }

  const curIdx = curMatch ? curMatch.index : -1;
  const weekIdx = weekMatch ? weekMatch.index : -1;

  const firstSectionIdx = curIdx >= 0 && weekIdx >= 0
    ? Math.min(curIdx, weekIdx)
    : Math.max(curIdx, weekIdx);
  const headerText = normalized.slice(0, Math.max(0, firstSectionIdx));

  let currentSection = '';
  let weeklySection = '';
  if (curIdx >= 0 && weekIdx >= 0) {
    if (curIdx < weekIdx) {
      currentSection = normalized.slice(curIdx, weekIdx);
      weeklySection = normalized.slice(weekIdx);
    } else {
      weeklySection = normalized.slice(weekIdx, curIdx);
      currentSection = normalized.slice(curIdx);
    }
  } else if (curIdx >= 0) {
    currentSection = normalized.slice(curIdx);
  } else if (weekIdx >= 0) {
    weeklySection = normalized.slice(weekIdx);
  }

  const currentUsedPct = extractUsedPct(currentSection);
  const currentResetAtMs = parseResetTimeToEpochMs(currentSection, nowMs);
  const weeklyUsedPct = extractUsedPct(weeklySection);
  const weeklyResetAtMs = parseResetTimeToEpochMs(weeklySection, nowMs);

  // 至少命中一项真实数值指标才视为有效采样，防止骨架屏空壳误写入
  if (
    currentUsedPct === null &&
    currentResetAtMs === null &&
    weeklyUsedPct === null &&
    weeklyResetAtMs === null
  ) {
    return null;
  }

  return sanitizeQuotaObservation({
    plan_tier: extractPlanTier(headerText, tierHints),
    current_used_pct: currentUsedPct,
    current_reset_at_ms: currentResetAtMs,
    weekly_used_pct: weeklyUsedPct,
    weekly_reset_at_ms: weeklyResetAtMs,
    observed_at: Math.trunc(nowMs),
  });
}
