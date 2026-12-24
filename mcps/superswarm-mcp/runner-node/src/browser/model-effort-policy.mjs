/**
 * SuperSwarm MCP Runner（V2.2.4）Gemini 模式、模型与对话思考等级纯策略模块。
 * 核心职责：
 * 1. 正式目录切换为 ["helium", "neon", "carbon"]，仅双向兼容 4_neon -> neon、4_carbon -> carbon；
 * 2. 4_hydrogen / hydrogen 明确判定为已下线（MODEL_UNAVAILABLE），严禁静默偷换为 helium；
 * 3. 提供双槽（Island 2026 & 老 Angular）一致的模型 data-test-id 锚点，严防误点「自动」项；
 * 4. 仅在 mode === "chat" 时支持思考等级（low / medium / high）解析、二次核验与白名单 observed_runtime 构造，
 *    task 模式严格禁止携带 effort。
 */

import {
  DEPRECATED_GEMINI_MODELS,
  ERROR_CODES,
  GEMINI_AUTO_MODEL_OPTION_MODE_ID,
  GEMINI_AUTO_MODEL_OPTION_TEST_ID,
  GEMINI_CHAT_EFFORTS,
  GEMINI_MODEL_OPTION_MODE_IDS,
  GEMINI_MODEL_OPTION_TEST_IDS,
  GEMINI_MODELS,
  GEMINI_MODES,
  LEGACY_GEMINI_MODEL_ALIASES,
} from '../constants.mjs';

export const MATERIAL_ICON_LIGATURE_PATTERN =
  /(?:keyboard[\s_-]*arrow[\s_-]*(?:down|up|left|right)|arrow[\s_-]*drop[\s_-]*(?:down|up)|arrow[\s_-]*(?:right|left)|expand[\s_-]*(?:more|less)|chevron[\s_-]*(?:right|left)|unfold[\s_-]*more|check[\s_-]*(?:circle|small))/gi;

// 中文元素译名严格边界：兼容标点/引号/空格/换行分隔，严防「氦气」「低碳」「氖灯」「氢键」等普通中文词误撞
const ZH_BOUNDARY_PREFIX = '(?:^|[\\s:：·•/()（）「」“”"\'\\[\\]【】,，—-])';
const ZH_BOUNDARY_SUFFIX = '(?:$|[\\s:：·•/()（）「」“”"\'\\[\\]【】,，—-])';
const ZH_HELIUM_PATTERN = new RegExp(`${ZH_BOUNDARY_PREFIX}氦${ZH_BOUNDARY_SUFFIX}`);
const ZH_NEON_PATTERN = new RegExp(`${ZH_BOUNDARY_PREFIX}氖${ZH_BOUNDARY_SUFFIX}`);
const ZH_CARBON_PATTERN = new RegExp(`${ZH_BOUNDARY_PREFIX}碳${ZH_BOUNDARY_SUFFIX}`);
const ZH_HYDROGEN_PATTERN = new RegExp(`${ZH_BOUNDARY_PREFIX}(?:氢|氫)${ZH_BOUNDARY_SUFFIX}`);

export const VALID_GEMINI_MODELS = Object.freeze(new Set(Object.values(GEMINI_MODELS)));
export const VALID_GEMINI_MODES = Object.freeze(new Set(Object.values(GEMINI_MODES)));
export const VALID_GEMINI_CHAT_EFFORTS = Object.freeze(new Set(Object.values(GEMINI_CHAT_EFFORTS)));
const DEPRECATED_GEMINI_MODEL_SET = Object.freeze(new Set(DEPRECATED_GEMINI_MODELS.map((s) => String(s).toLowerCase())));

/**
 * 模式、模型或对话思考等级 DOM 二次核验不匹配时抛出的受控错误。
 */
export class DomVerificationError extends Error {
  constructor(message, details = {}) {
    super(message || '模式、模型或思考等级 DOM 二次核验失败');
    this.name = 'DomVerificationError';
    this.code = ERROR_CODES.DOM_VERIFICATION_FAILED;
    this.observedMode = details.observedMode ?? null;
    this.observedModel = details.observedModel ?? null;
    this.observedEffort = details.observedEffort ?? null;
    this.expectedMode = details.expectedMode ?? null;
    this.expectedModel = details.expectedModel ?? null;
    this.expectedEffort = details.expectedEffort ?? null;
    if (details.retryable !== undefined) {
      this.retryable = Boolean(details.retryable);
    }
    this.details = details;
  }
}

/**
 * 请求已下线或不在目录内的 Gemini 模型（例如 4_hydrogen / hydrogen）时抛出的不可重试受控错误。
 */
export class ModelUnavailableError extends Error {
  constructor(message, details = {}) {
    super(message || '请求的 Gemini 模型不可用');
    this.name = 'ModelUnavailableError';
    this.code = ERROR_CODES.MODEL_UNAVAILABLE;
    this.retryable = false;
    this.details = details;
  }
}

/**
 * 判断输入是否指向已下线的 4_hydrogen / hydrogen 模型（绝不静默映射到 helium）。
 */
export function isDeprecatedGeminiModel(raw) {
  if (raw === null || raw === undefined) return false;
  const stripped = String(raw).replace(MATERIAL_ICON_LIGATURE_PATTERN, ' ');
  const cleaned = stripped.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!cleaned) return false;
  const hasHydrogen = /\bhydrogen\b/.test(cleaned) || ZH_HYDROGEN_PATTERN.test(cleaned);
  const hasActiveModel =
    /\b(?:helium|neon|carbon)\b/.test(cleaned) ||
    ZH_HELIUM_PATTERN.test(cleaned) ||
    ZH_NEON_PATTERN.test(cleaned) ||
    ZH_CARBON_PATTERN.test(cleaned);
  return hasHydrogen && !hasActiveModel;
}

/**
 * 严格校验协议入参中的模式枚举（仅接受字符串 'task' / 'chat'，忽略前后空白与大小写，拒绝模糊子串如 'bogus_task'、空串、数组或非字符串）。
 */
export function normalizeModeRequest(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === GEMINI_MODES.TASK) return GEMINI_MODES.TASK;
  if (cleaned === GEMINI_MODES.CHAT) return GEMINI_MODES.CHAT;
  return null;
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
 * 将网页中英文模型标签或兼容旧名标准化为 V2.2.4 正式模型枚举（helium / neon / carbon）。
 * - 先剥离 Material Icon 粘连字形词（如 Carbonkeyboard_arrow_down、check_small）；
 * - 双向兼容 4_carbon / 4 Carbon -> carbon、4_neon / 4 Neon -> neon；
 * - 4_hydrogen / hydrogen 返回 null（严禁静默映射为 helium）；
 * - 「自动 / Auto」或同时包含多个模型名的文本返回 null。
 */
export function normalizeModelLabel(raw) {
  if (raw === null || raw === undefined) return null;
  const stripped = String(raw).replace(MATERIAL_ICON_LIGATURE_PATTERN, ' ');
  const cleaned = stripped.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!cleaned) return null;

  if (/\bhydrogen\b/.test(cleaned) || ZH_HYDROGEN_PATTERN.test(cleaned)) {
    return null;
  }

  const hasHelium = /\bhelium\b/.test(cleaned) || ZH_HELIUM_PATTERN.test(cleaned);
  const hasNeon = /\bneon\b/.test(cleaned) || ZH_NEON_PATTERN.test(cleaned);
  const hasCarbon = /\bcarbon\b/.test(cleaned) || ZH_CARBON_PATTERN.test(cleaned);
  const matchedCount = Number(hasHelium) + Number(hasNeon) + Number(hasCarbon);
  if (matchedCount !== 1) {
    return null;
  }

  if (hasHelium) return GEMINI_MODELS.HELIUM;
  if (hasNeon) return GEMINI_MODELS.NEON;
  if (hasCarbon) return GEMINI_MODELS.CARBON;
  return null;
}

/**
 * 严格解析网关/CLI/本地桥传入的请求模型名：
 * - 正式名：helium / neon / carbon；
 * - 历史兼容：仅接受 4_neon -> neon、4_carbon -> carbon；
 * - 已下线 4_hydrogen / hydrogen：明确返回 MODEL_UNAVAILABLE 并提示改用 helium，绝不静默偷换；
 * - 其他任意字符串：拒绝。
 */
export function resolveRequestedGeminiModel(raw) {
  if (raw === null || raw === undefined) {
    return {
      ok: false,
      model: null,
      deprecated: false,
      code: ERROR_CODES.MODEL_UNAVAILABLE,
      message: '缺少目标 Gemini 模型名（支持 helium / neon / carbon）',
    };
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    return {
      ok: false,
      model: null,
      deprecated: false,
      code: ERROR_CODES.MODEL_UNAVAILABLE,
      message: '目标 Gemini 模型名为空（支持 helium / neon / carbon）',
    };
  }
  const lowered = trimmed.toLowerCase();
  const normalizedSpace = lowered.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (DEPRECATED_GEMINI_MODEL_SET.has(lowered) || normalizedSpace === '4 hydrogen' || normalizedSpace === 'hydrogen') {
    return {
      ok: false,
      model: null,
      deprecated: true,
      code: ERROR_CODES.MODEL_UNAVAILABLE,
      message: '模型 4_hydrogen 已下线，请改用 helium（严禁静默替换）',
    };
  }
  if (VALID_GEMINI_MODELS.has(lowered)) {
    return { ok: true, model: lowered, deprecated: false, legacyAlias: false };
  }
  if (Object.prototype.hasOwnProperty.call(LEGACY_GEMINI_MODEL_ALIASES, lowered)) {
    return {
      ok: true,
      model: LEGACY_GEMINI_MODEL_ALIASES[lowered],
      deprecated: false,
      legacyAlias: true,
    };
  }
  if (normalizedSpace === '4 neon') {
    return { ok: true, model: GEMINI_MODELS.NEON, deprecated: false, legacyAlias: true };
  }
  if (normalizedSpace === '4 carbon') {
    return { ok: true, model: GEMINI_MODELS.CARBON, deprecated: false, legacyAlias: true };
  }
  return {
    ok: false,
    model: null,
    deprecated: false,
    code: ERROR_CODES.MODEL_UNAVAILABLE,
    message: `不支持的 Gemini 模型名：${trimmed}（当前支持 helium / neon / carbon）`,
  };
}

/**
 * 严格校验协议入参中的思考等级枚举（仅接受字符串 low / medium / high，不接受自由文本、数组或非字符串）。
 */
export function normalizeEffortRequest(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  if (VALID_GEMINI_CHAT_EFFORTS.has(cleaned)) {
    return cleaned;
  }
  return null;
}

function matchSingleEffortLine(line) {
  const cleaned = String(line || '')
    .trim()
    .toLowerCase()
    .replace(/^(?:思考等级|thinking\s*level)\s*[:：,\-—，]?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;

  // 严防单行多档拼接穿透（如 "Low Fast, efficient Medium Balanced depth High Super thorough" / "Low Fast High"）
  const enMatches = Number(/\blow\b/.test(cleaned)) + Number(/\bmedium\b/.test(cleaned)) + Number(/\bhigh\b/.test(cleaned));
  if (enMatches > 1) return null;
  const zhMultiToken = Number(/(?:^|\s)低(?:\s|$|快速)/.test(cleaned)) +
    Number(/(?:^|\s)中(?:\s|$|深度)/.test(cleaned)) +
    Number(/(?:^|\s)高(?:\s|$|超级)/.test(cleaned));
  if (zhMultiToken > 1) return null;

  if (
    cleaned === 'low' ||
    cleaned === '低' ||
    /^(?:低\s*[-—]?\s*快速、高效|low(?:\s*[-—,]?\s*(?:fast|quick)(?:[,\s]+(?:and\s+)?efficient)?)?)$/.test(cleaned)
  ) {
    return GEMINI_CHAT_EFFORTS.LOW;
  }
  if (
    cleaned === 'medium' ||
    cleaned === '中' ||
    /^(?:中\s*[-—]?\s*深度适中|medium(?:\s*[-—,]?\s*(?:balanced|moderate)(?:\s+depth)?)?)$/.test(cleaned)
  ) {
    return GEMINI_CHAT_EFFORTS.MEDIUM;
  }
  if (
    cleaned === 'high' ||
    cleaned === '高' ||
    /^(?:高\s*[-—]?\s*超级详尽|high(?:\s*[-—,]?\s*(?:super\s+thorough|thorough|comprehensive|deep)(?:\s+analysis)?)?)$/.test(cleaned)
  ) {
    return GEMINI_CHAT_EFFORTS.HIGH;
  }
  return null;
}

/**
 * 将 Gemini 网页端「思考等级」菜单项或二级单选项文案严格标准化为 low / medium / high。
 * 注意：绝不对副标题做宽泛子串匹配（例如「低 / 快速、高效」副标题中含「高」字），
 * 仅精确匹配主标题行或受控「档位 + 白名单副标题」结构；若同时命中多档或无法唯一证实，一律返回 null。
 */
export function normalizeEffortLabel(raw) {
  if (raw === null || raw === undefined) return null;
  const stripped = String(raw).replace(MATERIAL_ICON_LIGATURE_PATTERN, '\n');
  const lines = stripped
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const matched = new Set();
  for (const line of lines) {
    // 跳过纯标题行「思考等级 / Thinking level」
    if (/^(?:思考等级|thinking\s*level)\s*[:：,\-—，]?$/i.test(line)) {
      continue;
    }
    const m = matchSingleEffortLine(line);
    if (m) {
      matched.add(m);
    }
  }
  if (matched.size === 1) {
    return Array.from(matched)[0];
  }
  if (matched.size > 1) {
    return null;
  }

  // 单行合并场景兜底（如 innerText 折行为 "思考等级 低"、"Thinking level - High" 或 "低 快速、高效"）
  const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
  return matchSingleEffortLine(joined);
}

/**
 * 构建模式切换候选文案。
 */
export function buildModeCandidates(expectedMode) {
  const norm = normalizeModeLabel(expectedMode);
  if (norm === GEMINI_MODES.TASK) {
    return ['任务', 'Task', 'Tasks'];
  }
  if (norm === GEMINI_MODES.CHAT) {
    return ['对话', 'Chat'];
  }
  return [];
}

/**
 * 构建模型文本兜底候选列表（优先用于文本匹配校验；实际点击优先使用双槽一致的 data-test-id 精确锚点）。
 */
export function buildModelCandidates(expectedModel) {
  const resolved = resolveRequestedGeminiModel(expectedModel);
  if (!resolved.ok) return [];
  if (resolved.model === GEMINI_MODELS.HELIUM) {
    return ['Helium', '氦'];
  }
  if (resolved.model === GEMINI_MODELS.NEON) {
    return ['Neon', '4 Neon', '氖'];
  }
  if (resolved.model === GEMINI_MODELS.CARBON) {
    return ['Carbon', '4 Carbon', '碳'];
  }
  return [];
}

/**
 * 构建双槽（Island 2026 & 老 Angular）一致的模型选择定位规格，明确排除「自动」项防误点。
 */
export function buildModelSelectorSpec(expectedModel) {
  const resolved = resolveRequestedGeminiModel(expectedModel);
  if (!resolved.ok) return null;
  const model = resolved.model;
  return {
    model,
    dataTestId: GEMINI_MODEL_OPTION_TEST_IDS[model] || null,
    dataModeId: GEMINI_MODEL_OPTION_MODE_IDS[model] || null,
    excludedDataTestIds: [GEMINI_AUTO_MODEL_OPTION_TEST_ID],
    excludedDataModeIds: [GEMINI_AUTO_MODEL_OPTION_MODE_ID],
    textCandidates: buildModelCandidates(model),
  };
}

/**
 * 对网页 DOM 实际回读的模式、模型与对话思考等级执行严格二次核验：
 * - 已下线模型（4_hydrogen）直接抛 ModelUnavailableError；
 * - task 模式禁止要求 effort，且强制输出 effort: null；
 * - chat 模式若显式要求 effort，实读不符或不可证立即抛 DomVerificationError；
 * - chat 模式若省略 effort，忠实回传实读值（不可证返回 null，绝不瞎填 low）。
 */
export function verifySelectedModeAndModel({
  observedMode,
  observedModel,
  observedEffort = null,
  expectedMode,
  expectedModel,
  expectedEffort = null,
} = {}) {
  const normObservedMode = normalizeModeLabel(observedMode);
  const normObservedModel = normalizeModelLabel(observedModel);
  const normObservedEffort = normalizeEffortLabel(observedEffort);
  const normExpectedMode = expectedMode ? normalizeModeLabel(expectedMode) : null;

  let normExpectedModel = null;
  if (expectedModel !== undefined && expectedModel !== null && String(expectedModel).trim() !== '') {
    const resolvedModel = resolveRequestedGeminiModel(expectedModel);
    if (!resolvedModel.ok) {
      throw new ModelUnavailableError(resolvedModel.message, {
        expectedModel: String(expectedModel),
        deprecated: Boolean(resolvedModel.deprecated),
      });
    }
    normExpectedModel = resolvedModel.model;
  }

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

  if (normExpectedModel !== null) {
    if (normObservedModel !== normExpectedModel) {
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

  const effectiveMode = normObservedMode || normExpectedMode;
  const hasExpectedEffort = expectedEffort !== undefined && expectedEffort !== null && String(expectedEffort).trim() !== '';
  if (hasExpectedEffort) {
    const normExpectedEffort = normalizeEffortRequest(expectedEffort);
    if (effectiveMode !== GEMINI_MODES.CHAT) {
      throw new DomVerificationError(
        `思考等级 DOM 二次核验失败：仅 chat 模式支持 effort（当前模式=${effectiveMode}，收到 effort=${expectedEffort}）`,
        {
          observedMode: normObservedMode,
          observedModel: normObservedModel,
          observedEffort: normObservedEffort,
          expectedMode: normExpectedMode,
          expectedModel: normExpectedModel,
          expectedEffort: normExpectedEffort,
          retryable: false,
        },
      );
    }
    if (!normExpectedEffort) {
      throw new DomVerificationError(
        `思考等级 DOM 二次核验失败：非法的目标 effort=${expectedEffort}（仅支持 low / medium / high）`,
        {
          observedMode: normObservedMode,
          observedModel: normObservedModel,
          observedEffort: normObservedEffort,
          expectedEffort: String(expectedEffort),
          retryable: false,
        },
      );
    }
    if (normObservedEffort !== normExpectedEffort) {
      throw new DomVerificationError(
        `思考等级 DOM 二次核验失败：预期 ${normExpectedEffort}，实际观察 ${observedEffort}（标准化=${normObservedEffort}）`,
        {
          observedMode: normObservedMode,
          observedModel: normObservedModel,
          observedEffort: normObservedEffort,
          expectedMode: normExpectedMode,
          expectedModel: normExpectedModel,
          expectedEffort: normExpectedEffort,
        },
      );
    }
  }

  const finalEffort = effectiveMode === GEMINI_MODES.CHAT ? normObservedEffort : null;
  return {
    ok: true,
    mode: normObservedMode,
    model: normObservedModel,
    effort: finalEffort,
  };
}

/**
 * 基于 DOM 二次核验通过的标准枚举构造白名单 observed_runtime 对象（零自由文本）：
 * - { model, mode }，仅在 mode === "chat" 且网页真实读回合法 low|medium|high 时附加 effort；
 * - task 模式与不可证场景严格不带 effort 键。
 */
export function buildObservedRuntime({ mode, model, effort = null } = {}) {
  const normModel = normalizeModelLabel(model);
  const normMode = normalizeModeLabel(mode);
  if (!normModel || !VALID_GEMINI_MODELS.has(normModel)) return null;
  if (!normMode || !VALID_GEMINI_MODES.has(normMode)) return null;

  const runtime = {
    model: normModel,
    mode: normMode,
  };
  if (normMode === GEMINI_MODES.CHAT) {
    const normEffort = normalizeEffortLabel(effort);
    if (normEffort && VALID_GEMINI_CHAT_EFFORTS.has(normEffort)) {
      runtime.effort = normEffort;
    }
  }
  return runtime;
}
