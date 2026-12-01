import { assertExactKeys, CoreError, requireText } from "./contracts.mjs";

const RULE_KEYS = ["topic", "conditions", "threshold", "ignore_authors", "ignore_authors_by_topic"];
const CONDITION_KEYS = ["field", "op", "value"];
const THRESHOLD_KEYS = ["field", "op", "value", "mode", "step", "run_key_field", "reset_below"];

const VALID_CONDITION_OPS = new Set([
  "eq",
  "ne",
  "in",
  "not_in",
  "contains",
  "starts_with",
  "gt",
  "gte",
  "lt",
  "lte",
  "exists",
  "regex",
]);

const VALID_THRESHOLD_OPS = new Set(["gte", "gt", "lte", "lt"]);
const VALID_THRESHOLD_MODES = new Set(["first_crossing", "every", "step"]);
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

const MAX_TOPIC_PATTERNS = 32;
const MAX_TOPIC_PATTERN_BYTES = 256;
const MAX_CONDITIONS = 32;
const MAX_FIELD_BYTES = 256;
const MAX_FIELD_DEPTH = 16;
const MAX_LIST_VALUES = 128;
const MAX_STRING_VALUE_BYTES = 1024;
const MAX_REGEX_LENGTH = 128;
const MAX_REGEX_INPUT_CHARS = 2048;
const MAX_REGEX_QUANTIFIER_BOUND = 100;
const MAX_REGEX_REPEATING_QUANTIFIERS = 3;
const MAX_IGNORE_AUTHORS = 64;
const MAX_TRACKED_RUN_KEYS = 32;
const MAX_RUN_KEY_CHARS = 64;
const STEP_EPSILON = 1e-9;

function hasControlChars(text) {
  return /[\u0000-\u001f\u007f]/.test(text);
}

export function validateTopicPattern(pattern, name = "topic") {
  const text = requireText(pattern, name, MAX_TOPIC_PATTERN_BYTES).trim();
  if (!text || hasControlChars(text)) {
    throw new CoreError("invalid_input", `${name}包含非法控制字符或为空`);
  }
  return text;
}

function splitTopicWithSeparator(pattern, topic) {
  const hasDot = pattern.includes(".");
  const hasSlash = pattern.includes("/");
  if (hasDot && !hasSlash) {
    return { pSegs: pattern.split("."), tSegs: topic.split(".") };
  }
  if (hasSlash && !hasDot) {
    return { pSegs: pattern.split("/"), tSegs: topic.split("/") };
  }
  return { pSegs: pattern.split(/[./]/), tSegs: topic.split(/[./]/) };
}

function collapseDoubleStars(segments) {
  const out = [];
  for (const seg of segments) {
    if (seg === "**" && out[out.length - 1] === "**") continue;
    out.push(seg);
  }
  return out;
}

function matchSingleSegment(patternSeg, topicSeg) {
  if (patternSeg === "*") return topicSeg.length > 0;
  if (!patternSeg.includes("*")) return patternSeg === topicSeg;
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < topicSeg.length) {
    if (pi < patternSeg.length && patternSeg[pi] === topicSeg[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < patternSeg.length && patternSeg[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < patternSeg.length && patternSeg[pi] === "*") pi += 1;
  return pi === patternSeg.length;
}

export function matchTopicPattern(pattern, topic) {
  if (typeof pattern !== "string" || typeof topic !== "string") return false;
  const cleanPattern = pattern.trim();
  const cleanTopic = topic.trim();
  if (!cleanPattern || !cleanTopic) return false;
  if (cleanPattern === "**") return true;

  const { pSegs: rawPSegs, tSegs } = splitTopicWithSeparator(cleanPattern, cleanTopic);
  const pSegs = collapseDoubleStars(rawPSegs);
  const pLen = pSegs.length;
  const tLen = tSegs.length;

  let prev = new Array(tLen + 1).fill(false);
  prev[0] = true;

  for (let i = 1; i <= pLen; i += 1) {
    const seg = pSegs[i - 1];
    const curr = new Array(tLen + 1).fill(false);
    if (seg === "**") {
      curr[0] = prev[0];
      for (let j = 1; j <= tLen; j += 1) {
        curr[j] = prev[j] || curr[j - 1];
      }
    } else {
      for (let j = 1; j <= tLen; j += 1) {
        if (prev[j - 1] && matchSingleSegment(seg, tSegs[j - 1])) {
          curr[j] = true;
        }
      }
    }
    prev = curr;
  }
  return prev[tLen];
}

function parseSafeFieldPath(field, name = "field") {
  const raw = requireText(field, name, MAX_FIELD_BYTES).trim();
  if (hasControlChars(raw)) {
    throw new CoreError("invalid_input", `${name}包含非法字符`);
  }
  const segments = raw.split(".");
  if (segments.length === 0 || segments.length > MAX_FIELD_DEPTH) {
    throw new CoreError("invalid_input", `${name}路径层级超出范围`);
  }
  for (const segment of segments) {
    if (!segment) {
      throw new CoreError("invalid_input", `${name}不能包含空路径段`);
    }
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new CoreError("invalid_input", `${name}禁止访问原型链敏感属性: ${segment}`);
    }
  }
  return segments;
}

function getFieldPathValue(root, segments) {
  let current = root;
  for (const segment of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      return { found: false, value: undefined };
    }
    if (current === null || current === undefined || typeof current !== "object") {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment)) {
        return { found: false, value: undefined };
      }
      const idx = Number(segment);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[idx];
      continue;
    }
    if (!Object.hasOwn(current, segment)) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function parseBraceQuantifier(pattern, startIndex) {
  let j = startIndex + 1;
  let minStr = "";
  while (j < pattern.length && pattern[j] >= "0" && pattern[j] <= "9") {
    minStr += pattern[j];
    j += 1;
  }
  if (!minStr) return null;
  let maxStr = minStr;
  let unbounded = false;
  if (j < pattern.length && pattern[j] === ",") {
    j += 1;
    maxStr = "";
    while (j < pattern.length && pattern[j] >= "0" && pattern[j] <= "9") {
      maxStr += pattern[j];
      j += 1;
    }
    if (!maxStr) unbounded = true;
  }
  if (j >= pattern.length || pattern[j] !== "}") return null;
  const min = Number(minStr);
  const max = unbounded ? Infinity : Number(maxStr);
  if (!Number.isSafeInteger(min) || min > MAX_REGEX_QUANTIFIER_BOUND) {
    throw new CoreError("invalid_input", "regex 量词重复次数超出安全上限");
  }
  if (!unbounded && (!Number.isSafeInteger(max) || max > MAX_REGEX_QUANTIFIER_BOUND || max < min)) {
    throw new CoreError("invalid_input", "regex 量词范围无效或超出安全上限");
  }
  let endIndex = j;
  if (endIndex + 1 < pattern.length && pattern[endIndex + 1] === "?") {
    endIndex += 1;
  }
  return { endIndex, repeating: unbounded || max > 1, isQuantifier: true };
}

function readQuantifierAfter(pattern, index) {
  if (index >= pattern.length) return null;
  const ch = pattern[index];
  if (ch === "+" || ch === "*") {
    let endIndex = index;
    if (endIndex + 1 < pattern.length && pattern[endIndex + 1] === "?") endIndex += 1;
    return { endIndex, repeating: true, isQuantifier: true };
  }
  if (ch === "?") {
    let endIndex = index;
    if (endIndex + 1 < pattern.length && pattern[endIndex + 1] === "?") endIndex += 1;
    return { endIndex, repeating: false, isQuantifier: true };
  }
  if (ch === "{") {
    return parseBraceQuantifier(pattern, index);
  }
  return null;
}

export function assertSafeRegexPattern(pattern) {
  if (typeof pattern !== "string" || !pattern.length || pattern.length > MAX_REGEX_LENGTH || Buffer.byteLength(pattern, "utf8") > MAX_REGEX_LENGTH) {
    throw new CoreError("invalid_input", `regex 模式必须是非空且不超过 ${MAX_REGEX_LENGTH} 字节的字符串`);
  }
  let compiled;
  try {
    compiled = new RegExp(pattern);
  } catch {
    throw new CoreError("invalid_input", "regex 模式语法无效");
  }

  let inCharClass = false;
  const groupStack = [];
  let repeatingQuantifierCount = 0;
  let lastRepeatingAtom = null;

  const atomsMayOverlap = (a, b) => {
    if (!a || !b) return false;
    if (a === "." || b === "." || a === b) return true;
    const disjointPairs = new Set(["\\s|\\d", "\\d|\\s", "\\s|\\w", "\\w|\\s", "\\s|\\S", "\\S|\\s", "\\d|\\D", "\\D|\\d", "\\w|\\W", "\\W|\\w"]);
    if (disjointPairs.has(`${a}|${b}`)) return false;
    if (a.startsWith("class:") || b.startsWith("class:") || a === "group" || b === "group") return true;
    return false;
  };

  const recordQuantifier = (q, atomTag) => {
    if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuantifier = true;
    if (q.repeating) {
      repeatingQuantifierCount += 1;
      if (repeatingQuantifierCount > MAX_REGEX_REPEATING_QUANTIFIERS) {
        throw new CoreError("invalid_input", `regex 最多允许 ${MAX_REGEX_REPEATING_QUANTIFIERS} 个重复量词以防范 ReDoS`);
      }
      if (atomsMayOverlap(lastRepeatingAtom, atomTag)) {
        throw new CoreError("invalid_input", "regex 禁止连续重叠重复量词以防范 ReDoS");
      }
      lastRepeatingAtom = atomTag;
    } else {
      lastRepeatingAtom = null;
    }
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (i + 1 >= pattern.length) break;
      const next = pattern[i + 1];
      if (!inCharClass && ((next >= "1" && next <= "9") || next === "k")) {
        throw new CoreError("invalid_input", "regex 禁止使用反向引用以防范 ReDoS");
      }
      i += 1;
      const q = !inCharClass ? readQuantifierAfter(pattern, i + 1) : null;
      if (q) {
        recordQuantifier(q, `\\${next}`);
        i = q.endIndex;
      } else if (!inCharClass) {
        lastRepeatingAtom = null;
      }
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        const q = readQuantifierAfter(pattern, i + 1);
        if (q) {
          recordQuantifier(q, "class:any");
          i = q.endIndex;
        } else {
          lastRepeatingAtom = null;
        }
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      continue;
    }

    if (ch === "(") {
      if (pattern[i + 1] === "?" && (pattern[i + 2] === "=" || pattern[i + 2] === "!" || pattern[i + 2] === "<")) {
        if (pattern[i + 2] === "=" || pattern[i + 2] === "!" || pattern[i + 3] === "=" || pattern[i + 3] === "!") {
          throw new CoreError("invalid_input", "regex 禁止使用前后瞻断言以防范 ReDoS");
        }
      }
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      lastRepeatingAtom = null;
      continue;
    }

    if (ch === "|") {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasAlternation = true;
      }
      lastRepeatingAtom = null;
      continue;
    }

    if (ch === ")") {
      const group = groupStack.pop();
      if (!group) continue;
      const q = readQuantifierAfter(pattern, i + 1);
      if (q) {
        if (q.repeating && group.hasQuantifier) {
          throw new CoreError("invalid_input", "regex 检测到嵌套量词，已拦截防范 ReDoS");
        }
        if (q.repeating && group.hasAlternation) {
          throw new CoreError("invalid_input", "regex 检测到带重复量词的分支交替，已拦截防范 ReDoS");
        }
        recordQuantifier(q, "group");
        i = q.endIndex;
      } else {
        if (groupStack.length > 0) {
          if (group.hasQuantifier) groupStack[groupStack.length - 1].hasQuantifier = true;
          if (group.hasAlternation) groupStack[groupStack.length - 1].hasAlternation = true;
        }
        lastRepeatingAtom = null;
      }
      continue;
    }

    const q = readQuantifierAfter(pattern, i + 1);
    if (q) {
      recordQuantifier(q, ch);
      i = q.endIndex;
    } else {
      lastRepeatingAtom = null;
    }
  }

  return compiled;
}

function isPrimitiveScalar(value) {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function validateCondition(condition, index) {
  const label = `conditions[${index}]`;
  assertExactKeys(condition, CONDITION_KEYS, label);
  const fieldSegments = parseSafeFieldPath(condition.field, `${label}.field`);
  const op = condition.op;
  if (typeof op !== "string" || !VALID_CONDITION_OPS.has(op)) {
    throw new CoreError("invalid_input", `${label}.op 不受支持`);
  }

  let normalizedValue = condition.value;
  let compiledRegex = null;

  switch (op) {
    case "exists": {
      if (normalizedValue === undefined) normalizedValue = true;
      if (typeof normalizedValue !== "boolean") {
        throw new CoreError("invalid_input", `${label}.value 在 exists 操作下必须是布尔值`);
      }
      break;
    }
    case "eq":
    case "ne": {
      if (normalizedValue === undefined || !isPrimitiveScalar(normalizedValue)) {
        throw new CoreError("invalid_input", `${label}.value 必须是标量值`);
      }
      if (typeof normalizedValue === "number" && !Number.isFinite(normalizedValue)) {
        throw new CoreError("invalid_input", `${label}.value 必须是有限数字`);
      }
      if (typeof normalizedValue === "string" && Buffer.byteLength(normalizedValue, "utf8") > MAX_STRING_VALUE_BYTES) {
        throw new CoreError("invalid_input", `${label}.value 文本长度超出上限`);
      }
      break;
    }
    case "in":
    case "not_in": {
      if (!Array.isArray(normalizedValue) || normalizedValue.length === 0 || normalizedValue.length > MAX_LIST_VALUES) {
        throw new CoreError("invalid_input", `${label}.value 必须是 1~${MAX_LIST_VALUES} 项数组`);
      }
      for (const item of normalizedValue) {
        if (!isPrimitiveScalar(item) || (typeof item === "number" && !Number.isFinite(item))) {
          throw new CoreError("invalid_input", `${label}.value 数组元素必须是有限标量值`);
        }
        if (typeof item === "string" && Buffer.byteLength(item, "utf8") > MAX_STRING_VALUE_BYTES) {
          throw new CoreError("invalid_input", `${label}.value 数组文本元素过长`);
        }
      }
      normalizedValue = [...normalizedValue];
      break;
    }
    case "contains": {
      if (normalizedValue === undefined || !isPrimitiveScalar(normalizedValue) || normalizedValue === null) {
        throw new CoreError("invalid_input", `${label}.value 在 contains 操作下必须是字符串、数字或布尔值`);
      }
      if (typeof normalizedValue === "string" && Buffer.byteLength(normalizedValue, "utf8") > MAX_STRING_VALUE_BYTES) {
        throw new CoreError("invalid_input", `${label}.value 文本长度超出上限`);
      }
      break;
    }
    case "starts_with": {
      if (typeof normalizedValue !== "string" || Buffer.byteLength(normalizedValue, "utf8") > MAX_STRING_VALUE_BYTES) {
        throw new CoreError("invalid_input", `${label}.value 在 starts_with 操作下必须是长度受限的字符串`);
      }
      break;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (typeof normalizedValue !== "number" || !Number.isFinite(normalizedValue)) {
        throw new CoreError("invalid_input", `${label}.value 在数值比较下必须是有限数字`);
      }
      break;
    }
    case "regex": {
      compiledRegex = assertSafeRegexPattern(normalizedValue);
      break;
    }
  }

  return {
    field: fieldSegments.join("."),
    fieldSegments,
    op,
    value: normalizedValue,
    compiledRegex,
  };
}

function validateThreshold(threshold) {
  assertExactKeys(threshold, THRESHOLD_KEYS, "match.threshold");
  const fieldSegments = parseSafeFieldPath(threshold.field, "match.threshold.field");
  if (typeof threshold.op !== "string" || !VALID_THRESHOLD_OPS.has(threshold.op)) {
    throw new CoreError("invalid_input", "match.threshold.op 只支持 gte/gt/lte/lt");
  }
  if (typeof threshold.value !== "number" || !Number.isFinite(threshold.value)) {
    throw new CoreError("invalid_input", "match.threshold.value 必须是有限数字");
  }
  const mode = threshold.mode ?? "first_crossing";
  if (typeof mode !== "string" || !VALID_THRESHOLD_MODES.has(mode)) {
    throw new CoreError("invalid_input", "match.threshold.mode 只支持 first_crossing/every/step");
  }
  let step = null;
  if (mode === "step") {
    if (typeof threshold.step !== "number" || !Number.isFinite(threshold.step) || threshold.step <= 0) {
      throw new CoreError("invalid_input", "match.threshold 在 step 模式下必须提供正数 step");
    }
    step = threshold.step;
  } else if (threshold.step !== undefined) {
    if (typeof threshold.step !== "number" || !Number.isFinite(threshold.step) || threshold.step <= 0) {
      throw new CoreError("invalid_input", "match.threshold.step 必须是正有限数字");
    }
    step = threshold.step;
  }
  let runKeyField = null;
  let runKeySegments = null;
  if (threshold.run_key_field !== undefined) {
    runKeySegments = parseSafeFieldPath(threshold.run_key_field, "match.threshold.run_key_field");
    runKeyField = runKeySegments.join(".");
  }
  const resetBelow = threshold.reset_below ?? false;
  if (typeof resetBelow !== "boolean") {
    throw new CoreError("invalid_input", "match.threshold.reset_below 必须是布尔值");
  }

  return {
    field: fieldSegments.join("."),
    fieldSegments,
    op: threshold.op,
    value: threshold.value,
    mode,
    step,
    run_key_field: runKeyField,
    runKeySegments,
    reset_below: resetBelow,
  };
}

function compileMatchRule(rule) {
  if (rule === undefined || rule === null) {
    return { topics: null, conditions: [], threshold: null, ignoreAuthors: null };
  }
  assertExactKeys(rule, RULE_KEYS, "match");

  let topics = null;
  if (rule.topic !== undefined) {
    if (typeof rule.topic === "string") {
      topics = [validateTopicPattern(rule.topic, "match.topic")];
    } else if (Array.isArray(rule.topic)) {
      if (rule.topic.length === 0 || rule.topic.length > MAX_TOPIC_PATTERNS) {
        throw new CoreError("invalid_input", `match.topic 数组长度必须在 1~${MAX_TOPIC_PATTERNS} 之间`);
      }
      topics = rule.topic.map((item, idx) => validateTopicPattern(item, `match.topic[${idx}]`));
    } else {
      throw new CoreError("invalid_input", "match.topic 必须是字符串或字符串数组");
    }
  }

  let conditions = [];
  if (rule.conditions !== undefined) {
    if (!Array.isArray(rule.conditions) || rule.conditions.length > MAX_CONDITIONS) {
      throw new CoreError("invalid_input", `match.conditions 必须是最多 ${MAX_CONDITIONS} 条的数组`);
    }
    conditions = rule.conditions.map((cond, idx) => validateCondition(cond, idx));
  }

  let threshold = null;
  if (rule.threshold !== undefined) {
    threshold = validateThreshold(rule.threshold);
  }

  let ignoreAuthors = null;
  if (rule.ignore_authors !== undefined) {
    if (!Array.isArray(rule.ignore_authors) || rule.ignore_authors.length > MAX_IGNORE_AUTHORS) {
      throw new CoreError("invalid_input", `match.ignore_authors 必须是最多 ${MAX_IGNORE_AUTHORS} 项的字符串数组`);
    }
    const normalized = rule.ignore_authors.map((item, idx) => requireText(item, `match.ignore_authors[${idx}]`, 256).trim());
    ignoreAuthors = {
      raw: normalized,
      lowerSet: new Set(normalized.map(item => item.toLowerCase())),
    };
  }

  let ignoreAuthorsByTopic = null;
  if (rule.ignore_authors_by_topic !== undefined) {
    if (!rule.ignore_authors_by_topic || typeof rule.ignore_authors_by_topic !== "object" || Array.isArray(rule.ignore_authors_by_topic)) {
      throw new CoreError("invalid_input", "match.ignore_authors_by_topic 必须是对象");
    }
    const entries = Object.entries(rule.ignore_authors_by_topic);
    if (entries.length > MAX_TOPIC_PATTERNS) {
      throw new CoreError("invalid_input", `match.ignore_authors_by_topic 最多支持 ${MAX_TOPIC_PATTERNS} 个主题模式`);
    }
    const raw = {};
    const rules = [];
    for (const [topicPattern, authors] of entries) {
      const safePattern = validateTopicPattern(topicPattern, "match.ignore_authors_by_topic key");
      if (!Array.isArray(authors) || authors.length > MAX_IGNORE_AUTHORS) {
        throw new CoreError("invalid_input", `match.ignore_authors_by_topic[${safePattern}] 必须是最多 ${MAX_IGNORE_AUTHORS} 项的字符串数组`);
      }
      const list = authors.map((item, idx) => requireText(item, `match.ignore_authors_by_topic[${safePattern}][${idx}]`, 256).trim());
      raw[safePattern] = list;
      rules.push({ pattern: safePattern, lowerSet: new Set(list.map(item => item.toLowerCase())) });
    }
    ignoreAuthorsByTopic = { raw, rules };
  }

  return { topics, conditions, threshold, ignoreAuthors, ignoreAuthorsByTopic };
}

export function validateMatchRule(rule) {
  const compiled = compileMatchRule(rule);
  const normalized = {};
  if (compiled.topics !== null) {
    normalized.topic = Array.isArray(rule.topic) ? [...compiled.topics] : compiled.topics[0];
  }
  if (rule?.conditions !== undefined) {
    normalized.conditions = compiled.conditions.map(c => ({
      field: c.field,
      op: c.op,
      value: Array.isArray(c.value) ? [...c.value] : c.value,
    }));
  }
  if (compiled.threshold !== null) {
    const t = compiled.threshold;
    normalized.threshold = {
      field: t.field,
      op: t.op,
      value: t.value,
      mode: t.mode,
      ...(t.step !== null ? { step: t.step } : {}),
      ...(t.run_key_field !== null ? { run_key_field: t.run_key_field } : {}),
      ...(rule.threshold.reset_below !== undefined ? { reset_below: t.reset_below } : {}),
    };
  }
  if (compiled.ignoreAuthors !== null) {
    normalized.ignore_authors = [...compiled.ignoreAuthors.raw];
  }
  if (compiled.ignoreAuthorsByTopic !== null) {
    normalized.ignore_authors_by_topic = structuredClone(compiled.ignoreAuthorsByTopic.raw);
  }
  return normalized;
}

function compareNumber(actual, op, expected) {
  switch (op) {
    case "gt": return actual > expected;
    case "gte": return actual >= expected;
    case "lt": return actual < expected;
    case "lte": return actual <= expected;
    default: return false;
  }
}

function evaluateCondition(condition, event) {
  const { found, value: actual } = getFieldPathValue(event, condition.fieldSegments);
  const expected = condition.value;

  switch (condition.op) {
    case "exists": {
      const present = found && actual !== undefined && actual !== null;
      return present === expected;
    }
    case "eq":
      return found && actual === expected;
    case "ne":
      return actual !== expected;
    case "in":
      return found && actual !== undefined && expected.includes(actual);
    case "not_in":
      return !found || actual === undefined || !expected.includes(actual);
    case "contains":
      if (!found) return false;
      if (typeof actual === "string" && typeof expected === "string") return actual.includes(expected);
      if (Array.isArray(actual)) return actual.includes(expected);
      return false;
    case "starts_with":
      return found && typeof actual === "string" && actual.startsWith(expected);
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return found && typeof actual === "number" && Number.isFinite(actual) && compareNumber(actual, condition.op, expected);
    case "regex": {
      if (!found || typeof actual !== "string") return false;
      const bounded = actual.length > MAX_REGEX_INPUT_CHARS ? actual.slice(0, MAX_REGEX_INPUT_CHARS) : actual;
      return condition.compiledRegex.test(bounded);
    }
    default:
      return false;
  }
}

function cloneRuntimeState(runtimeState) {
  if (!runtimeState || typeof runtimeState !== "object" || Array.isArray(runtimeState)) {
    return {};
  }
  return structuredClone(runtimeState);
}

function resolveRunKey(threshold, event) {
  if (!threshold.runKeySegments) return "default";
  const { found, value } = getFieldPathValue(event, threshold.runKeySegments);
  if (!found || value === undefined || value === null) return "default";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const str = String(value).trim();
    if (!str) return "default";
    return str.length > MAX_RUN_KEY_CHARS ? str.slice(0, MAX_RUN_KEY_CHARS) : str;
  }
  return "default";
}

function pruneRunEntries(runs) {
  const keys = Object.keys(runs);
  if (keys.length <= MAX_TRACKED_RUN_KEYS) return runs;
  const trimmed = {};
  for (const key of keys.slice(keys.length - MAX_TRACKED_RUN_KEYS)) {
    trimmed[key] = runs[key];
  }
  return trimmed;
}

function evaluateThreshold(threshold, event, nextState) {
  const { found, value: actual } = getFieldPathValue(event, threshold.fieldSegments);
  if (!found || typeof actual !== "number" || !Number.isFinite(actual)) {
    return { matched: false, nextRuntimeState: nextState, reason: "threshold_field_not_number" };
  }

  const crossed = compareNumber(actual, threshold.op, threshold.value);
  if (threshold.mode === "every") {
    return crossed
      ? { matched: true, nextRuntimeState: nextState }
      : { matched: false, nextRuntimeState: nextState, reason: "threshold_not_met" };
  }

  const runKey = resolveRunKey(threshold, event);
  const existingThresholdState = nextState.threshold && typeof nextState.threshold === "object" && !Array.isArray(nextState.threshold)
    ? nextState.threshold
    : {};
  const existingRuns = existingThresholdState.runs && typeof existingThresholdState.runs === "object" && !Array.isArray(existingThresholdState.runs)
    ? { ...existingThresholdState.runs }
    : {};
  const prevRun = Object.hasOwn(existingRuns, runKey) && existingRuns[runKey] && typeof existingRuns[runKey] === "object"
    ? { ...existingRuns[runKey] }
    : {};

  if (threshold.mode === "first_crossing") {
    const wasTriggered = prevRun.triggered === true;
    if (crossed) {
      if (!wasTriggered) {
        delete existingRuns[runKey];
        existingRuns[runKey] = { triggered: true, last_value: actual };
        nextState.threshold = { ...existingThresholdState, runs: pruneRunEntries(existingRuns) };
        return { matched: true, nextRuntimeState: nextState };
      }
      delete existingRuns[runKey];
      existingRuns[runKey] = { triggered: true, last_value: actual };
      nextState.threshold = { ...existingThresholdState, runs: pruneRunEntries(existingRuns) };
      return { matched: false, nextRuntimeState: nextState, reason: "threshold_already_crossed" };
    }
    const nextTriggered = threshold.reset_below ? false : wasTriggered;
    delete existingRuns[runKey];
    existingRuns[runKey] = { triggered: nextTriggered, last_value: actual };
    nextState.threshold = { ...existingThresholdState, runs: pruneRunEntries(existingRuns) };
    return { matched: false, nextRuntimeState: nextState, reason: "threshold_not_met" };
  }

  // mode === "step"
  const prevStepIndex = Number.isSafeInteger(prevRun.last_step_index) ? prevRun.last_step_index : -1;
  if (!crossed) {
    const nextStepIndex = threshold.reset_below ? -1 : prevStepIndex;
    delete existingRuns[runKey];
    existingRuns[runKey] = { last_step_index: nextStepIndex, last_value: actual };
    nextState.threshold = { ...existingThresholdState, runs: pruneRunEntries(existingRuns) };
    return { matched: false, nextRuntimeState: nextState, reason: "threshold_not_met" };
  }

  const isDescending = threshold.op === "lte" || threshold.op === "lt";
  const delta = isDescending ? threshold.value - actual : actual - threshold.value;
  const stepIndex = Math.floor(delta / threshold.step + STEP_EPSILON);
  if (stepIndex > prevStepIndex) {
    delete existingRuns[runKey];
    existingRuns[runKey] = { last_step_index: stepIndex, last_value: actual };
    nextState.threshold = { ...existingThresholdState, runs: pruneRunEntries(existingRuns) };
    return { matched: true, nextRuntimeState: nextState };
  }

  delete existingRuns[runKey];
  existingRuns[runKey] = { last_step_index: prevStepIndex, last_value: actual };
  nextState.threshold = { ...existingThresholdState, runs: pruneRunEntries(existingRuns) };
  return { matched: false, nextRuntimeState: nextState, reason: "threshold_step_not_advanced" };
}

function isAuthorIgnored(ignoreAuthors, ignoreAuthorsByTopic, event) {
  const candidates = [];
  if (typeof event?.author === "string" && event.author.trim()) {
    candidates.push(event.author.trim().toLowerCase());
  }
  if (event?.payload && typeof event.payload === "object" && !Array.isArray(event.payload) && Object.hasOwn(event.payload, "author")) {
    const payloadAuthor = event.payload.author;
    if (typeof payloadAuthor === "string" && payloadAuthor.trim()) {
      candidates.push(payloadAuthor.trim().toLowerCase());
    }
  }
  if (candidates.length === 0) return false;
  if (ignoreAuthors && ignoreAuthors.lowerSet.size > 0 && candidates.some(candidate => ignoreAuthors.lowerSet.has(candidate))) {
    return true;
  }
  if (ignoreAuthorsByTopic && ignoreAuthorsByTopic.rules.length > 0) {
    const topic = typeof event?.topic === "string" ? event.topic : "";
    for (const rule of ignoreAuthorsByTopic.rules) {
      if (matchTopicPattern(rule.pattern, topic) && candidates.some(candidate => rule.lowerSet.has(candidate))) {
        return true;
      }
    }
  }
  return false;
}

export function evaluateMatch(rule, event, runtimeState = {}) {
  const compiled = compileMatchRule(rule);
  const nextState = cloneRuntimeState(runtimeState);

  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return { matched: false, nextRuntimeState: nextState, reason: "invalid_event" };
  }

  if (isAuthorIgnored(compiled.ignoreAuthors, compiled.ignoreAuthorsByTopic, event)) {
    return { matched: false, nextRuntimeState: nextState, reason: "author_ignored" };
  }

  if (compiled.topics !== null) {
    const topic = typeof event.topic === "string" ? event.topic : "";
    const topicMatched = compiled.topics.some(pattern => matchTopicPattern(pattern, topic));
    if (!topicMatched) {
      return { matched: false, nextRuntimeState: nextState, reason: "topic_mismatch" };
    }
  }

  for (let i = 0; i < compiled.conditions.length; i += 1) {
    const condition = compiled.conditions[i];
    if (!evaluateCondition(condition, event)) {
      return {
        matched: false,
        nextRuntimeState: nextState,
        reason: `condition_failed:${condition.field}:${condition.op}`,
      };
    }
  }

  if (compiled.threshold !== null) {
    return evaluateThreshold(compiled.threshold, event, nextState);
  }

  return { matched: true, nextRuntimeState: nextState };
}
