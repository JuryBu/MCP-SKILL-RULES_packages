/**
 * SuperSwarm MCP 控制面 Runner 主动出站协议客户端（/runner/v1/*）。
 * 严格对齐 docs/PROTOCOL_CONTRACT_V02.md 第 4.2 节全部 7 个出站接口，
 * 并在发送前执行隐私不离机断言（严禁任何 chat_url、profileDir 或账号邮箱出站）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ADMIT_REASONS,
  APPROVAL_CLEAR_REASONS,
  APPROVAL_KINDS,
  APPROVAL_OUTCOMES,
  DEFAULTS,
  GEMINI_CHAT_EFFORTS,
  GEMINI_MODELS,
  GEMINI_MODES,
  PROTOCOL_VERSION,
  SAMPLE_OUTCOMES,
  SAMPLE_QUALITIES,
  SAMPLE_SKIP_OR_ERROR_REASONS,
  SPEED_DISPATCH_STAGES,
  SPEED_FINISH_BASES,
  SPEED_NET_ANCHOR_MODES,
  SPEED_PROMPT_PROFILES,
  SPEED_SAMPLE_DEFAULTS,
  SPEED_SHORT_ANSWER_CLASSES,
  SPEED_STOP_CHECK_STATES,
  SPEED_TOKENIZER_VERSIONS,
} from '../constants.mjs';
import { assertQuotaObservationContract } from '../browser/quota-parser.mjs';
import { LogicalIngressHttpClient } from './ipv4-client.mjs';

const ALLOWED_ADMIT_REASONS = new Set(Object.values(ADMIT_REASONS));
const ALLOWED_OBSERVED_MODELS = new Set(Object.values(GEMINI_MODELS));
const ALLOWED_OBSERVED_MODES = new Set(Object.values(GEMINI_MODES));
const ALLOWED_OBSERVED_EFFORTS = new Set(Object.values(GEMINI_CHAT_EFFORTS));
const ALLOWED_OBSERVED_RUNTIME_KEYS = new Set(['model', 'mode', 'effort']);
const REQUIRED_APPROVAL_REPORT_KEYS = new Set([
  'session_gen',
  'task_id',
  'lease_generation',
  'slot_id',
  'outcome',
  'approval_kind',
]);
const OPTIONAL_APPROVAL_REPORT_KEYS = new Set([
  'clear_reason',
]);
const ALLOWED_APPROVAL_REPORT_KEYS = new Set([
  ...REQUIRED_APPROVAL_REPORT_KEYS,
  ...OPTIONAL_APPROVAL_REPORT_KEYS,
]);
const ALLOWED_APPROVAL_OUTCOMES = new Set(Object.values(APPROVAL_OUTCOMES));
const ALLOWED_APPROVAL_KINDS = new Set(Object.values(APPROVAL_KINDS));
const ALLOWED_APPROVAL_CLEAR_REASONS = new Set(Object.values(APPROVAL_CLEAR_REASONS));
const REQUIRED_SAMPLE_REPORT_KEYS = new Set([
  'session_gen',
  'probe_id',
  'slot_id',
  'requested_model',
  'observed_model',
  'mode',
  'prompt_profile',
  'outcome',
  'sample_quality',
  'skip_or_error_reason',
  't_req_to_think_ms',
  't_req_to_answer_ms',
  't_10_90_ms',
  't_total_ms',
  'render_lag_ms',
  'first_chunk_chars',
  'chunk_count',
  'max_chunk_jump_ratio',
  'ols_r2',
  'answer_chars',
  'chars_cjk',
  'chars_ascii',
  'utf8_bytes',
  'tokenizer_version',
  'est_tokens',
  'steady_cps',
  'steady_est_tps',
  'dup_ngram_ratio',
  'observed_at',
]);
const V2_DIAGNOSTIC_SAMPLE_REPORT_KEYS = new Set([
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
  'short_turn_verified',
]);
const OPTIONAL_SAMPLE_REPORT_KEYS = new Set([
  'requested_effort',
  'observed_effort',
  ...V2_DIAGNOSTIC_SAMPLE_REPORT_KEYS,
]);
const ALLOWED_SAMPLE_REPORT_KEYS = new Set([
  ...REQUIRED_SAMPLE_REPORT_KEYS,
  ...OPTIONAL_SAMPLE_REPORT_KEYS,
]);
const ALLOWED_SAMPLE_OUTCOMES = new Set(Object.values(SAMPLE_OUTCOMES));
const ALLOWED_SAMPLE_QUALITIES = new Set(Object.values(SAMPLE_QUALITIES));
const ALLOWED_SAMPLE_SKIP_OR_ERROR_REASONS = new Set(Object.values(SAMPLE_SKIP_OR_ERROR_REASONS));
const ALLOWED_SPEED_DISPATCH_STAGES = new Set(Object.values(SPEED_DISPATCH_STAGES));
const ALLOWED_SPEED_STOP_CHECK_STATES = new Set(Object.values(SPEED_STOP_CHECK_STATES));
const ALLOWED_SPEED_SHORT_ANSWER_CLASSES = new Set(Object.values(SPEED_SHORT_ANSWER_CLASSES));
const ALLOWED_SPEED_NET_ANCHOR_MODES = new Set(Object.values(SPEED_NET_ANCHOR_MODES));
const ALLOWED_SPEED_FINISH_BASES = new Set(Object.values(SPEED_FINISH_BASES));
const ALLOWED_SPEED_TOKENIZER_VERSIONS = new Set(Object.values(SPEED_TOKENIZER_VERSIONS));
const SAMPLE_NULLABLE_INT_FIELDS = [
  't_req_to_think_ms',
  't_req_to_answer_ms',
  't_10_90_ms',
  't_total_ms',
  'render_lag_ms',
  'first_chunk_chars',
  'chunk_count',
  'answer_chars',
  'chars_cjk',
  'chars_ascii',
  'utf8_bytes',
  'est_tokens',
];
const SAMPLE_NULLABLE_FLOAT_FIELDS = [
  'max_chunk_jump_ratio',
  'ols_r2',
  'steady_cps',
  'steady_est_tps',
  'dup_ngram_ratio',
];

/**
 * 严格校验 POST /runner/v1/sample_report 脱敏契约与组合不变量（29 必填键 + 可选 requested_effort / observed_effort，严禁原文、URL、路径或多余键）。
 */
export function assertSampleReportContract(payload, currentPath = '$') {
  const fail = (message) => {
    const err = new Error(message);
    err.code = 'LOCAL_CONTRACT_REJECTED';
    throw err;
  };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    fail(`协议契约拦截：${currentPath} 必须为纯对象`);
  }
  const keys = Object.keys(payload);
  for (const key of keys) {
    if (!ALLOWED_SAMPLE_REPORT_KEYS.has(key)) {
      fail(`协议契约拦截：sample_report 包含未授权字段 ${currentPath}.${key}`);
    }
  }
  for (const requiredKey of REQUIRED_SAMPLE_REPORT_KEYS) {
    if (!(requiredKey in payload)) {
      fail(`协议契约拦截：sample_report 缺少必填字段 ${currentPath}.${requiredKey}`);
    }
  }
  if (!Number.isInteger(payload.session_gen) || payload.session_gen < 0) {
    fail(`协议契约拦截：${currentPath}.session_gen 必须为非负整数`);
  }
  for (const strKey of ['probe_id', 'slot_id', 'requested_model', 'mode', 'prompt_profile']) {
    if (typeof payload[strKey] !== 'string' || !payload[strKey].trim()) {
      fail(`协议契约拦截：${currentPath}.${strKey} 必须为非空字符串`);
    }
  }
  if (!ALLOWED_OBSERVED_MODELS.has(payload.requested_model)) {
    fail(`协议契约拦截：${currentPath}.requested_model 必须为白名单模型枚举，收到：${String(payload.requested_model)}`);
  }
  if (!ALLOWED_OBSERVED_MODES.has(payload.mode)) {
    fail(`协议契约拦截：${currentPath}.mode 必须为白名单模式枚举，收到：${String(payload.mode)}`);
  }
  if (payload.mode !== GEMINI_MODES.CHAT) {
    if (
      ('requested_effort' in payload && payload.requested_effort !== null) ||
      ('observed_effort' in payload && payload.observed_effort !== null)
    ) {
      fail(`协议契约拦截：仅 mode=chat 允许携带非空 requested_effort/observed_effort，当前 mode=${payload.mode}`);
    }
  }
  if (payload.observed_model !== null && (typeof payload.observed_model !== 'string' || !ALLOWED_OBSERVED_MODELS.has(payload.observed_model))) {
    fail(`协议契约拦截：${currentPath}.observed_model 非法：${String(payload.observed_model)}`);
  }
  if (
    'requested_effort' in payload &&
    payload.requested_effort !== null &&
    (typeof payload.requested_effort !== 'string' || !ALLOWED_OBSERVED_EFFORTS.has(payload.requested_effort))
  ) {
    fail(`协议契约拦截：${currentPath}.requested_effort 非法：${String(payload.requested_effort)}`);
  }
  if (
    'observed_effort' in payload &&
    payload.observed_effort !== null &&
    (typeof payload.observed_effort !== 'string' || !ALLOWED_OBSERVED_EFFORTS.has(payload.observed_effort))
  ) {
    fail(`协议契约拦截：${currentPath}.observed_effort 非法：${String(payload.observed_effort)}`);
  }
  if (typeof payload.outcome !== 'string' || !ALLOWED_SAMPLE_OUTCOMES.has(payload.outcome)) {
    fail(`协议契约拦截：${currentPath}.outcome 非法：${String(payload.outcome)}`);
  }
  if (typeof payload.sample_quality !== 'string' || !ALLOWED_SAMPLE_QUALITIES.has(payload.sample_quality)) {
    fail(`协议契约拦截：${currentPath}.sample_quality 非法：${String(payload.sample_quality)}`);
  }
  if (
    payload.skip_or_error_reason !== null &&
    (typeof payload.skip_or_error_reason !== 'string' || !ALLOWED_SAMPLE_SKIP_OR_ERROR_REASONS.has(payload.skip_or_error_reason))
  ) {
    fail(`协议契约拦截：${currentPath}.skip_or_error_reason 非法：${String(payload.skip_or_error_reason)}`);
  }
  if (typeof payload.tokenizer_version !== 'string' || !ALLOWED_SPEED_TOKENIZER_VERSIONS.has(payload.tokenizer_version)) {
    fail(`协议契约拦截：${currentPath}.tokenizer_version 非法（仅允许 tok_est_v1 / tok_est_v2），收到：${String(payload.tokenizer_version)}`);
  }
  if (!Number.isInteger(payload.observed_at) || payload.observed_at <= 0) {
    fail(`协议契约拦截：${currentPath}.observed_at 必须为正整数 UTC epoch ms`);
  }

  for (const field of SAMPLE_NULLABLE_INT_FIELDS) {
    const v = payload[field];
    if (v !== null && (!Number.isInteger(v) || v < 0)) {
      fail(`协议契约拦截：${currentPath}.${field} 必须为非负整数或 null，收到：${String(v)}`);
    }
  }
  for (const field of SAMPLE_NULLABLE_FLOAT_FIELDS) {
    const v = payload[field];
    if (v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
      fail(`协议契约拦截：${currentPath}.${field} 必须为非负有限数值或 null，收到：${String(v)}`);
    }
  }
  for (const ratioField of ['ols_r2', 'max_chunk_jump_ratio', 'dup_ngram_ratio']) {
    const v = payload[ratioField];
    if (v !== null && v > 1) {
      fail(`协议契约拦截：${currentPath}.${ratioField} 必须在 [0, 1] 区间内，收到：${String(v)}`);
    }
  }

  // V2.2.10 可选扁平 10 诊断键严格白名单校验（均可省略或 null，严禁自由文本与非法类型）
  const hasV2Diagnostics = keys.some((k) => V2_DIAGNOSTIC_SAMPLE_REPORT_KEYS.has(k));
  if (
    'dispatch_stage' in payload &&
    payload.dispatch_stage !== null &&
    (typeof payload.dispatch_stage !== 'string' || !ALLOWED_SPEED_DISPATCH_STAGES.has(payload.dispatch_stage))
  ) {
    fail(`协议契约拦截：${currentPath}.dispatch_stage 非法：${String(payload.dispatch_stage)}`);
  }
  if (
    'stop_check_state' in payload &&
    payload.stop_check_state !== null &&
    (typeof payload.stop_check_state !== 'string' || !ALLOWED_SPEED_STOP_CHECK_STATES.has(payload.stop_check_state))
  ) {
    fail(`协议契约拦截：${currentPath}.stop_check_state 非法：${String(payload.stop_check_state)}`);
  }
  if ('page_closed_confirmed' in payload && payload.page_closed_confirmed !== null && typeof payload.page_closed_confirmed !== 'boolean') {
    fail(`协议契约拦截：${currentPath}.page_closed_confirmed 必须为布尔值或 null`);
  }
  if ('nonce_matched' in payload && payload.nonce_matched !== null && typeof payload.nonce_matched !== 'boolean') {
    fail(`协议契约拦截：${currentPath}.nonce_matched 必须为布尔值或 null`);
  }
  if (
    'short_answer_class' in payload &&
    payload.short_answer_class !== null &&
    (typeof payload.short_answer_class !== 'string' || !ALLOWED_SPEED_SHORT_ANSWER_CLASSES.has(payload.short_answer_class))
  ) {
    fail(`协议契约拦截：${currentPath}.short_answer_class 非法：${String(payload.short_answer_class)}`);
  }
  if (
    'net_anchor_mode' in payload &&
    payload.net_anchor_mode !== null &&
    (typeof payload.net_anchor_mode !== 'string' || !ALLOWED_SPEED_NET_ANCHOR_MODES.has(payload.net_anchor_mode))
  ) {
    fail(`协议契约拦截：${currentPath}.net_anchor_mode 非法：${String(payload.net_anchor_mode)}`);
  }
  if (
    payload.net_anchor_mode === SPEED_NET_ANCHOR_MODES.PRECONNECTED_STREAM &&
    payload.tokenizer_version !== SPEED_TOKENIZER_VERSIONS.TOK_EST_V2
  ) {
    fail(`协议契约拦截：仅 tokenizer_version=tok_est_v2 允许上报 net_anchor_mode=preconnected_stream，防老核心 400`);
  }
  if (
    'steady_points' in payload &&
    payload.steady_points !== null &&
    (!Number.isInteger(payload.steady_points) || payload.steady_points < 0)
  ) {
    fail(`协议契约拦截：${currentPath}.steady_points 必须为非负整数或 null`);
  }
  if ('text_regressed' in payload && payload.text_regressed !== null && typeof payload.text_regressed !== 'boolean') {
    fail(`协议契约拦截：${currentPath}.text_regressed 必须为布尔值或 null`);
  }
  if (
    'finish_basis' in payload &&
    payload.finish_basis !== null &&
    (typeof payload.finish_basis !== 'string' || !ALLOWED_SPEED_FINISH_BASES.has(payload.finish_basis))
  ) {
    fail(`协议契约拦截：${currentPath}.finish_basis 非法：${String(payload.finish_basis)}`);
  }
  if (
    'prompt_version' in payload &&
    payload.prompt_version !== null &&
    (!Number.isInteger(payload.prompt_version) || payload.prompt_version <= 0)
  ) {
    fail(`协议契约拦截：${currentPath}.prompt_version 必须为正整数或 null`);
  }
  if (payload.prompt_profile === SPEED_PROMPT_PROFILES.NATURAL_PROSE_ZH_V1) {
    if (payload.tokenizer_version !== SPEED_TOKENIZER_VERSIONS.TOK_EST_V2) {
      fail(
        `协议契约拦截：prompt_profile=${SPEED_PROMPT_PROFILES.NATURAL_PROSE_ZH_V1} 必须携带 tokenizer_version=tok_est_v2，当前=${String(payload.tokenizer_version)}`,
      );
    }
    if (payload.prompt_version !== SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V3) {
      fail(
        `协议契约拦截：prompt_profile=${SPEED_PROMPT_PROFILES.NATURAL_PROSE_ZH_V1} 必须携带 prompt_version=${SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V3}，当前=${String(payload.prompt_version)}`,
      );
    }
  } else if (
    payload.prompt_profile === SPEED_PROMPT_PROFILES.HIGH_ENTROPY_ZH_EN_V1 &&
    'prompt_version' in payload &&
    payload.prompt_version !== null &&
    payload.prompt_version === SPEED_SAMPLE_DEFAULTS.PROMPT_VERSION_V3
  ) {
    fail(
      `协议契约拦截：prompt_profile=${SPEED_PROMPT_PROFILES.HIGH_ENTROPY_ZH_EN_V1} 不允许携带 prompt_version=3`,
    );
  }
  if (
    'short_turn_verified' in payload &&
    payload.short_turn_verified !== null &&
    typeof payload.short_turn_verified !== 'boolean'
  ) {
    fail(`协议契约拦截：${currentPath}.short_turn_verified 必须为布尔值或 null`);
  }
  if (payload.short_turn_verified === true) {
    if (payload.outcome !== SAMPLE_OUTCOMES.COMPLETED) {
      fail(`协议契约拦截：仅 outcome=completed 允许 short_turn_verified=true，当前 outcome=${String(payload.outcome)}`);
    }
    if (payload.sample_quality !== SAMPLE_QUALITIES.SHORT_OUTPUT) {
      fail(`协议契约拦截：short_turn_verified=true 要求 sample_quality=short_output，当前=${String(payload.sample_quality)}`);
    }
    if (
      !Number.isInteger(payload.answer_chars) ||
      payload.answer_chars < 1 ||
      payload.answer_chars > SPEED_SAMPLE_DEFAULTS.SHORT_TURN_MAX_CHARS
    ) {
      fail(`协议契约拦截：short_turn_verified=true 要求 answer_chars 在 1..=${SPEED_SAMPLE_DEFAULTS.SHORT_TURN_MAX_CHARS}，当前=${String(payload.answer_chars)}`);
    }
    if (payload.nonce_matched === true) {
      fail(`协议契约拦截：short_turn_verified=true 要求 nonce_matched=false`);
    }
    if (payload.text_regressed === true) {
      fail(`协议契约拦截：short_turn_verified=true 要求 text_regressed=false`);
    }
    if (payload.page_closed_confirmed === false) {
      fail(`协议契约拦截：short_turn_verified=true 要求 page_closed_confirmed 不得为 false`);
    }
    if (
      'short_answer_class' in payload &&
      payload.short_answer_class !== null &&
      payload.short_answer_class !== SPEED_SHORT_ANSWER_CLASSES.UNCLASSIFIED_SHORT
    ) {
      fail(`协议契约拦截：short_turn_verified=true 要求 short_answer_class=unclassified_short，当前=${String(payload.short_answer_class)}`);
    }
  }

  // 三态联动不变量与字符计数自洽守卫
  if (payload.outcome === SAMPLE_OUTCOMES.COMPLETED) {
    if (payload.observed_model === null || payload.observed_model !== payload.requested_model) {
      fail(
        `协议契约拦截：outcome=completed 时 observed_model（${String(payload.observed_model)}）必须非空且严格等于 requested_model（${String(payload.requested_model)}）`,
      );
    }
    if (payload.skip_or_error_reason !== null) {
      fail(`协议契约拦截：outcome=completed 时 skip_or_error_reason 必须为 null`);
    }
    if (payload.sample_quality === SAMPLE_QUALITIES.FAILED || payload.sample_quality === SAMPLE_QUALITIES.SKIPPED) {
      fail(`协议契约拦截：outcome=completed 时 sample_quality 不得为 ${payload.sample_quality}`);
    }
    // 对齐 wire.rs completed_fields() 非空与数值自洽不变量（严防 0 字/缺块直撞核心 400）
    for (const reqCompletedField of [
      't_req_to_answer_ms',
      't_total_ms',
      'first_chunk_chars',
      'chunk_count',
      'max_chunk_jump_ratio',
      'answer_chars',
      'chars_cjk',
      'chars_ascii',
      'utf8_bytes',
      'est_tokens',
      'dup_ngram_ratio',
    ]) {
      if (payload[reqCompletedField] === null || payload[reqCompletedField] === undefined) {
        fail(`协议契约拦截：outcome=completed 时 ${reqCompletedField} 不得为 null`);
      }
    }
    if (payload.answer_chars <= 0 || payload.utf8_bytes <= 0 || payload.est_tokens <= 0) {
      fail(`协议契约拦截：outcome=completed 时 answer_chars/utf8_bytes/est_tokens 必须大于 0`);
    }
    if (payload.first_chunk_chars > payload.answer_chars) {
      fail(`协议契约拦截：first_chunk_chars（${payload.first_chunk_chars}）不得大于 answer_chars（${payload.answer_chars}）`);
    }
    if (payload.chars_cjk + payload.chars_ascii > payload.answer_chars) {
      fail(`协议契约拦截：chars_cjk + chars_ascii 超过 answer_chars`);
    }
    // 时间单调不变量（对齐 wire.rs:233-235 consistent_observation）
    if (payload.t_req_to_think_ms !== null && payload.t_req_to_think_ms > payload.t_req_to_answer_ms) {
      fail(`协议契约拦截：t_req_to_think_ms 不得大于 t_req_to_answer_ms`);
    }
    if (payload.t_req_to_answer_ms > payload.t_total_ms) {
      fail(`协议契约拦截：t_req_to_answer_ms 不得大于 t_total_ms`);
    }
    if (payload.t_10_90_ms !== null && payload.t_10_90_ms > payload.t_total_ms) {
      fail(`协议契约拦截：t_10_90_ms 不得大于 t_total_ms`);
    }
    // 老核心兼容守卫：无 V2 开关且缺 4 项回归字段时仅允许 short_output / bursty
    const hasRegMetrics =
      payload.t_10_90_ms !== null &&
      payload.ols_r2 !== null &&
      payload.steady_cps !== null &&
      payload.steady_est_tps !== null;
    if (
      !hasV2Diagnostics &&
      !hasRegMetrics &&
      payload.sample_quality !== SAMPLE_QUALITIES.SHORT_OUTPUT &&
      payload.sample_quality !== SAMPLE_QUALITIES.BURSTY
    ) {
      fail(`协议契约拦截：老核心模式下缺回归字段的 completed 仅允许 short_output/bursty，收到 ${payload.sample_quality}`);
    }
    if (
      'requested_effort' in payload &&
      payload.requested_effort !== null &&
      payload.observed_effort !== payload.requested_effort
    ) {
      fail(`协议契约拦截：outcome=completed 且显式指定 requested_effort=${payload.requested_effort} 时 observed_effort 必须严格匹配`);
    }
  } else {
    if (payload.outcome === SAMPLE_OUTCOMES.SKIPPED && payload.sample_quality !== SAMPLE_QUALITIES.SKIPPED) {
      fail(`协议契约拦截：outcome=skipped 时 sample_quality 必须为 skipped`);
    }
    if (
      (payload.outcome === SAMPLE_OUTCOMES.FAILED || payload.outcome === SAMPLE_OUTCOMES.TIMEOUT) &&
      payload.sample_quality !== SAMPLE_QUALITIES.FAILED
    ) {
      fail(`协议契约拦截：outcome=${payload.outcome} 时 sample_quality 必须为 failed`);
    }
    if (payload.skip_or_error_reason === null) {
      fail(`协议契约拦截：outcome=${payload.outcome} 时 skip_or_error_reason 不得为 null`);
    }
    // 旧版（未带 V2 诊断键）继续严校非 completed 时 observed_model/observed_effort 必为 null；
    // V2.2.10（diagnostics_v2）允许非 completed 保留已实核的白名单 observed_model/observed_effort。
    if (!hasV2Diagnostics) {
      if (payload.observed_model !== null) {
        fail(`协议契约拦截：outcome=${payload.outcome} 时 observed_model 必须为 null`);
      }
      if ('observed_effort' in payload && payload.observed_effort !== null) {
        fail(`协议契约拦截：outcome=${payload.outcome} 时 observed_effort 必须为 null`);
      }
    }
    for (const field of [...SAMPLE_NULLABLE_INT_FIELDS, ...SAMPLE_NULLABLE_FLOAT_FIELDS]) {
      if (payload[field] !== null) {
        fail(`协议契约拦截：outcome=${payload.outcome} 时 ${field} 必须为 null`);
      }
    }
  }
}

/**
 * 严格校验 POST /runner/v1/approval_report 白名单契约（6 必填键 + 可选 clear_reason）与组合不变量
 * （严禁任何命令原文、URL、路径或自由文本；仅 outcome="clear" 允许 clear_reason="generating"）。
 */
export function assertApprovalReportContract(payload, currentPath = '$') {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`协议契约拦截：${currentPath} 必须为纯对象`);
  }
  const keys = Object.keys(payload);
  for (const key of keys) {
    if (!ALLOWED_APPROVAL_REPORT_KEYS.has(key)) {
      throw new Error(`协议契约拦截：approval_report 包含未授权字段 ${currentPath}.${key}`);
    }
  }
  for (const requiredKey of REQUIRED_APPROVAL_REPORT_KEYS) {
    if (!(requiredKey in payload)) {
      throw new Error(`协议契约拦截：approval_report 缺少必填字段 ${currentPath}.${requiredKey}`);
    }
  }
  if (!Number.isInteger(payload.session_gen) || payload.session_gen < 0) {
    throw new Error(`协议契约拦截：${currentPath}.session_gen 必须为非负整数`);
  }
  if (typeof payload.task_id !== 'string' || !payload.task_id.trim()) {
    throw new Error(`协议契约拦截：${currentPath}.task_id 必须为非空字符串`);
  }
  if (!Number.isInteger(payload.lease_generation) || payload.lease_generation < 0) {
    throw new Error(`协议契约拦截：${currentPath}.lease_generation 必须为非负整数`);
  }
  if (typeof payload.slot_id !== 'string' || !payload.slot_id.trim()) {
    throw new Error(`协议契约拦截：${currentPath}.slot_id 必须为非空字符串`);
  }
  if (typeof payload.outcome !== 'string' || !ALLOWED_APPROVAL_OUTCOMES.has(payload.outcome)) {
    throw new Error(`协议契约拦截：${currentPath}.outcome 非法：${String(payload.outcome)}`);
  }
  if (
    payload.outcome === APPROVAL_OUTCOMES.CLEAR ||
    payload.outcome === APPROVAL_OUTCOMES.FINISHED_WITHOUT_COMPLETE ||
    payload.outcome === APPROVAL_OUTCOMES.PLATFORM_TRANSIENT_ERROR ||
    payload.outcome === APPROVAL_OUTCOMES.POLICY_REFUSAL
  ) {
    if (payload.approval_kind !== null) {
      throw new Error(`协议契约拦截：outcome=${payload.outcome} 时 approval_kind 必须为 null，收到：${String(payload.approval_kind)}`);
    }
  } else if (payload.outcome === APPROVAL_OUTCOMES.AUTO_APPROVED) {
    if (
      payload.approval_kind !== APPROVAL_KINDS.SANDBOX_RUN_COMMAND &&
      payload.approval_kind !== APPROVAL_KINDS.SUPERSWARM_MCP_TOOL &&
      payload.approval_kind !== APPROVAL_KINDS.CLOUD_TOOL_ACTION
    ) {
      throw new Error(
        `协议契约拦截：outcome=auto_approved 仅允许 approval_kind=sandbox_run_command|superswarm_mcp_tool|cloud_tool_action，收到：${String(payload.approval_kind)}`,
      );
    }
  } else if (payload.outcome === APPROVAL_OUTCOMES.WAITING_APPROVAL) {
    if (typeof payload.approval_kind !== 'string' || !ALLOWED_APPROVAL_KINDS.has(payload.approval_kind)) {
      throw new Error(
        `协议契约拦截：outcome=waiting_approval 仅允许 sandbox_run_command|superswarm_mcp_tool|cloud_tool_action|other_confirmation，收到：${String(payload.approval_kind)}`,
      );
    }
  }
  if ('clear_reason' in payload && payload.clear_reason !== null) {
    if (typeof payload.clear_reason !== 'string' || !ALLOWED_APPROVAL_CLEAR_REASONS.has(payload.clear_reason)) {
      throw new Error(`协议契约拦截：${currentPath}.clear_reason 非法：${String(payload.clear_reason)}`);
    }
    if (payload.outcome !== APPROVAL_OUTCOMES.CLEAR) {
      throw new Error(
        `协议契约拦截：outcome=${payload.outcome} 时严禁携带非空 clear_reason，收到：${String(payload.clear_reason)}`,
      );
    }
  }
}

/**
 * 严格校验心跳顶层 admit_reason 枚举白名单（零自由文本）。
 */
export function assertAdmitReasonContract(val, currentPath = '$.admit_reason') {
  if (typeof val !== 'string' || !ALLOWED_ADMIT_REASONS.has(val)) {
    throw new Error(`协议契约拦截：字段 ${currentPath} 必须为合法 admit_reason 枚举，收到：${String(val)}`);
  }
}

/**
 * 严格校验 observed_runtime 白名单契约（{model, mode, effort?}：仅限 3 模型 + 2 模式，仅 mode==="chat" 且实读时允许 effort，严禁自由文本与多余键）。
 */
export function assertObservedRuntimeContract(val, currentPath = '$.observed_runtime') {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new Error(`协议契约拦截：字段 ${currentPath} 必须为纯对象`);
  }
  const keys = Object.keys(val);
  for (const key of keys) {
    if (!ALLOWED_OBSERVED_RUNTIME_KEYS.has(key)) {
      throw new Error(`协议契约拦截：字段 ${currentPath}.${key} 属于未授权字段`);
    }
  }
  if (typeof val.model !== 'string' || !ALLOWED_OBSERVED_MODELS.has(val.model)) {
    throw new Error(`协议契约拦截：字段 ${currentPath}.model 必须为白名单模型枚举，收到：${String(val.model)}`);
  }
  if (typeof val.mode !== 'string' || !ALLOWED_OBSERVED_MODES.has(val.mode)) {
    throw new Error(`协议契约拦截：字段 ${currentPath}.mode 必须为白名单模式枚举，收到：${String(val.mode)}`);
  }
  if ('effort' in val) {
    if (val.mode !== GEMINI_MODES.CHAT) {
      throw new Error(`协议契约拦截：字段 ${currentPath}.effort 仅允许在 mode=chat 时出现，当前 mode=${val.mode}`);
    }
    if (typeof val.effort !== 'string' || !ALLOWED_OBSERVED_EFFORTS.has(val.effort)) {
      throw new Error(`协议契约拦截：字段 ${currentPath}.effort 必须为白名单思考等级枚举（low/medium/high），收到：${String(val.effort)}`);
    }
  }
}

const FORBIDDEN_OUTBOUND_KEYS = new Set([
  'chat_url',
  'chatUrl',
  'profile_dir',
  'profileDir',
  'user_data_dir',
  'userDataDir',
  'cookie',
  'cookies',
  'email',
]);

/**
 * 出站载荷隐私护栏：递归检查载荷中不含严禁外传的本地敏感键。
 */
export function assertOutboundPrivacy(payload, currentPath = '$') {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i += 1) {
      assertOutboundPrivacy(payload[i], `${currentPath}[${i}]`);
    }
    return;
  }
  for (const [key, val] of Object.entries(payload)) {
    if (FORBIDDEN_OUTBOUND_KEYS.has(key)) {
      throw new Error(`隐私不离机拦截：禁止将敏感字段 ${currentPath}.${key} 发送至远程网关`);
    }
    if (key === 'quota_observation' && val !== null && val !== undefined) {
      assertQuotaObservationContract(val, `${currentPath}.${key}`);
    }
    if (key === 'admit_reason' && val !== null && val !== undefined) {
      assertAdmitReasonContract(val, `${currentPath}.${key}`);
    }
    if (key === 'observed_runtime' && val !== null && val !== undefined) {
      assertObservedRuntimeContract(val, `${currentPath}.${key}`);
    }
    if (typeof val === 'string') {
      if (/https?:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]{6,}/i.test(val)) {
        throw new Error(`隐私不离机拦截：字段 ${currentPath}.${key} 包含本机专属会话网址`);
      }
      if (/[A-Za-z]:[/\\]Users[/\\][A-Za-z0-9._-]+/i.test(val) || /\/(?:home|Users)\/[A-Za-z0-9._-]+\//.test(val) || /^file:\/\//i.test(val)) {
        throw new Error(`隐私不离机拦截：字段 ${currentPath}.${key} 包含本机私有路径`);
      }
      if (/\b[A-Za-z0-9._%+-]+@(?!example\.com\b|google\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(val)) {
        throw new Error(`隐私不离机拦截：字段 ${currentPath}.${key} 包含邮箱地址`);
      }
    }
    assertOutboundPrivacy(val, `${currentPath}.${key}`);
  }
}

export class GatewayHttpError extends Error {
  constructor(message, { statusCode, path: routePath, payload } = {}) {
    super(message);
    this.name = 'GatewayHttpError';
    this.statusCode = statusCode;
    this.routePath = routePath;
    this.payload = payload;
  }
}

async function tryVerifyCachedAttachment(
  destPath,
  expectedSha256,
  expectedSize = null,
  signal = null,
  maxBytes = DEFAULTS.ATTACHMENT_MAX_BYTES,
) {
  if (signal?.aborted) {
    const abortErr = new Error('附件缓存校验已中止');
    abortErr.code = 'ABORT_ERR';
    throw abortErr;
  }
  const expectedLower = String(expectedSha256 || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedLower)) {
    return null;
  }
  const parsedExpectedSize =
    typeof expectedSize === 'number'
      ? expectedSize
      : typeof expectedSize === 'string' && expectedSize.trim() !== ''
        ? Number(expectedSize)
        : null;
  const hasExpectedSize =
    parsedExpectedSize !== null &&
    Number.isInteger(parsedExpectedSize) &&
    parsedExpectedSize >= 0;

  let lstat;
  try {
    lstat = fs.lstatSync(destPath);
  } catch {
    return null;
  }
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    return null;
  }

  let fd = null;
  let fstat = null;
  try {
    fd = fs.openSync(destPath, 'r');
    fstat = fs.fstatSync(fd);
  } catch {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    return null;
  }
  const effectiveMaxBytes = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULTS.ATTACHMENT_MAX_BYTES;
  if (
    !fstat.isFile() ||
    (Number.isInteger(fstat.nlink) && fstat.nlink > 1) ||
    fstat.size > effectiveMaxBytes ||
    (hasExpectedSize && fstat.size !== parsedExpectedSize)
  ) {
    try { fs.closeSync(fd); } catch {}
    return null;
  }
  if (signal?.aborted) {
    try { fs.closeSync(fd); } catch {}
    const abortErr = new Error('附件缓存校验已中止');
    abortErr.code = 'ABORT_ERR';
    throw abortErr;
  }

  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(null, { fd, autoClose: true });
    let bytesRead = 0;
    let settled = false;
    let onAbort = null;

    const cleanup = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };

    // 紧贴 createReadStream 立即绑定 error 监听，杜绝 destroy/abort 时触发 Unhandled error 崩进程
    rs.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    });

    onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const abortErr = new Error('附件缓存校验已中止');
      abortErr.code = 'ABORT_ERR';
      let done = false;
      const finishAbort = () => {
        if (done) return;
        done = true;
        clearTimeout(closeGuard);
        reject(abortErr);
      };
      const closeGuard = setTimeout(finishAbort, 250);
      if (typeof closeGuard.unref === 'function') closeGuard.unref();
      if (rs.closed) {
        finishAbort();
      } else {
        rs.once('close', finishAbort);
        rs.destroy();
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    rs.on('data', (chunk) => {
      if (settled) return;
      bytesRead += chunk.length;
      if (bytesRead > effectiveMaxBytes) {
        settled = true;
        cleanup();
        rs.destroy();
        resolve(null);
        return;
      }
      hash.update(chunk);
    });
    rs.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (bytesRead !== fstat.size) {
        resolve(null);
        return;
      }
      const actualSha256 = hash.digest('hex').toLowerCase();
      if (actualSha256 !== expectedLower) {
        resolve(null);
        return;
      }
      resolve({
        destPath,
        totalBytes: bytesRead,
        sha256: actualSha256,
        ingressUrl: 'local_cache',
        downloadAttempts: 0,
        cacheHit: true,
      });
    });
  });
}

export class GatewayClient {
  constructor({ config, httpClient = null }) {
    this.config = config;
    this.http = httpClient || new LogicalIngressHttpClient({
      ingressUrls: config.logicalIngressUrls,
      proxyUrl: config.proxyUrl,
      preferIpv4: config.preferIpv4,
      defaultTimeoutMs: config.httpRequestTimeoutMs,
    });
  }

  destroy() {
    this.http.destroy();
  }

  buildAuthHeaders(extra = {}) {
    const headers = {
      'X-Runner-Id': this.config.runnerId,
      ...extra,
    };
    if (this.config.runnerToken) {
      headers.Authorization = `Bearer ${this.config.runnerToken}`;
    }
    return headers;
  }

  async postJson(routePath, payload, { timeoutMs, signal, failoverOnError = true, extraHeaders = null } = {}) {
    assertOutboundPrivacy(payload);
    const res = await this.http.requestJson(routePath, {
      method: 'POST',
      headers: this.buildAuthHeaders(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
      body: payload,
      timeoutMs: timeoutMs ?? this.config.httpRequestTimeoutMs,
      signal,
      failoverOnError,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new GatewayHttpError(
        `网关接口 ${routePath} 返回异常 HTTP ${res.statusCode}`,
        { statusCode: res.statusCode, path: routePath, payload: res.json || res.text },
      );
    }
    return res.json ?? {};
  }

  /**
   * 1. POST /runner/v1/register
   */
  async register({ bootInstanceId, capabilities, slots }) {
    return this.postJson('/runner/v1/register', {
      runner_id: this.config.runnerId,
      machine_role: this.config.machineRole,
      protocol_version: PROTOCOL_VERSION,
      boot_instance_id: bootInstanceId,
      max_browser_pages: this.config.maxBrowserPages,
      capabilities,
      slots,
    });
  }

  /**
   * 2. POST /runner/v1/heartbeat
   */
  async heartbeat({
    sessionGen,
    heartbeatSeq,
    availRamMb,
    memLoadPct,
    admitNewDispatch,
    admitReason = null,
    browserActivePages,
    slots,
    activeLeases,
  }) {
    const payload = {
      runner_id: this.config.runnerId,
      session_gen: sessionGen,
      heartbeat_seq: heartbeatSeq,
      avail_ram_mb: availRamMb,
      mem_load_pct: memLoadPct,
      admit_new_dispatch: Boolean(admitNewDispatch),
      counters: {
        browser_active_pages: browserActivePages,
      },
      slots,
      active_leases: activeLeases,
    };
    if (admitReason !== null && admitReason !== undefined) {
      payload.admit_reason = admitReason;
    }
    return this.postJson('/runner/v1/heartbeat', payload);
  }

  /**
   * 3. POST /runner/v1/pull_lease（长轮询 <= 25s，按 request_id 幂等去重）
   */
  async pullLease({ sessionGen, requestId, availableSlotIds, waitMs, signal }) {
    const boundedWaitMs = Math.min(Math.max(Number(waitMs ?? this.config.pullLeaseTimeoutMs), 500), 25000);
    return this.postJson(
      '/runner/v1/pull_lease',
      {
        runner_id: this.config.runnerId,
        session_gen: sessionGen,
        request_id: requestId,
        available_slot_ids: availableSlotIds,
        wait_ms: boundedWaitMs,
      },
      {
        timeoutMs: boundedWaitMs + 5000,
        signal,
      },
    );
  }

  _prepareAttachmentDownloadSpec({ taskId, attachment, destDir }) {
    const makeSpecError = (message, code = 'INVALID_ATTACHMENT_SPEC') => {
      const err = new Error(message);
      err.code = code;
      err.retryable = false;
      err.downloadAttempts = 0;
      return err;
    };
    const rawFileId = String(attachment?.file_id || '').trim();
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(rawFileId) || rawFileId === '.' || rawFileId === '..') {
      throw makeSpecError(`附件 file_id 非法（拒绝路径穿越风险）：${rawFileId}`);
    }
    const rawTaskId = String(taskId || '').trim();
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(rawTaskId) || rawTaskId === '.' || rawTaskId === '..') {
      throw makeSpecError(`任务 task_id 非法（拒绝路径穿越风险）：${rawTaskId}`);
    }
    if (!attachment?.sha256 || !/^[0-9a-f]{64}$/i.test(String(attachment.sha256))) {
      throw makeSpecError(`附件 ${rawFileId} 缺少合法 64 位 SHA-256，拒绝下载`, 'ATTACHMENT_CHECKSUM_MISMATCH');
    }
    const fileId = encodeURIComponent(rawFileId);
    const defaultRoute = `/runner/v1/tasks/${encodeURIComponent(rawTaskId)}/attachments/${fileId}`;
    const routePath = attachment.download_path ? String(attachment.download_path).trim() : defaultRoute;
    const routeMatch = routePath.match(/^\/runner\/v1\/tasks\/([^/?#]+)\/attachments\/([^/?#]+)$/);
    const isSafeRouteSegment = (seg) => {
      if (!seg || !/^[a-zA-Z0-9._%-]{1,256}$/.test(seg) || seg === '.' || seg === '..') return false;
      try {
        const decoded = decodeURIComponent(seg);
        if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
          return false;
        }
      } catch {
        return false;
      }
      return true;
    };
    if (!routeMatch || !isSafeRouteSegment(routeMatch[1]) || !isSafeRouteSegment(routeMatch[2])) {
      throw makeSpecError(`附件 download_path 超出允许路由前缀，已拒绝：${routePath}`);
    }
    const safeBaseName = path.basename(String(attachment.rel_path || rawFileId)).replace(/[<>:"/\\|?*]/g, '_');
    // 引入 12 位稳定键哈希彻底隔绝 (a, b_c) vs (a_b, c) 下划线拼接与 Windows NTFS 大小写不敏感碰撞，同时同项重试 100% 命中同一路径
    const fileKeyHash = crypto
      .createHash('sha256')
      .update(`${rawFileId}\0${String(attachment.rel_path || '')}\0${String(attachment.sha256).toLowerCase()}`)
      .digest('hex')
      .slice(0, 12);
    const resolvedDir = path.resolve(destDir);
    const destPath = path.resolve(resolvedDir, `${fileKeyHash}_${rawFileId}_${safeBaseName}`);
    if (!destPath.startsWith(resolvedDir + path.sep)) {
      throw makeSpecError('附件目标落盘路径越界，已拒绝写入');
    }
    const expectedSize = attachment.total_bytes ?? attachment.size_bytes ?? attachment.size ?? null;
    return {
      routePath,
      destPath,
      expectedSha256: attachment.sha256,
      expectedSize,
    };
  }

  /**
   * 4a. 本地 SHA-256 附件缓存预检（不消耗跨机网络并发槽位；命中直接返回 cacheHit=true）。
   */
  async tryGetCachedAttachment({ taskId, attachment, destDir, signal }) {
    const spec = this._prepareAttachmentDownloadSpec({ taskId, attachment, destDir });
    return tryVerifyCachedAttachment(spec.destPath, spec.expectedSha256, spec.expectedSize, signal);
  }

  /**
   * 4. GET /runner/v1/tasks/{task_id}/attachments/{file_id}
   * 携带认证头、X-Runner-Id 与 X-Lease-Generation 流式下载并强制校验 SHA-256。
   * 严防 file_id / taskId / rel_path 路径穿越。
   */
  async downloadAttachment({ taskId, leaseGeneration, attachment, destDir, signal, skipCacheCheck = false }) {
    const spec = this._prepareAttachmentDownloadSpec({ taskId, attachment, destDir });
    if (!skipCacheCheck) {
      const cached = await tryVerifyCachedAttachment(spec.destPath, spec.expectedSha256, spec.expectedSize, signal);
      if (cached) {
        return cached;
      }
    }
    return this.http.downloadStreamToFile(spec.routePath, {
      destPath: spec.destPath,
      expectedSha256: spec.expectedSha256,
      headers: this.buildAuthHeaders({
        'X-Lease-Generation': String(leaseGeneration),
      }),
      signal,
    });
  }

  /**
   * 5. POST /runner/v1/begin_send（点击发送按钮前一瞬的两阶段持久防双投门控）
   * 严禁跨入口自动 failover 重发（failoverOnError: false），防止入口 1 落盘后断流引发跨入口隐蔽双投。
   * 同步主路径携带 DOM 二次核验后的白名单 observed_runtime（{model, mode, effort?}），避免极速模型先认领交卷导致未核实。
   */
  async beginSend({
    sessionGen,
    taskId,
    leaseGeneration,
    messageSeq,
    slotId,
    slotFenceGen,
    opId,
    observedRuntime = null,
  }) {
    const payload = {
      runner_id: this.config.runnerId,
      session_gen: sessionGen,
      task_id: taskId,
      lease_generation: leaseGeneration,
      message_seq: messageSeq,
      slot_id: slotId,
      slot_fence_gen: slotFenceGen,
      op_id: opId,
    };
    if (observedRuntime !== null && observedRuntime !== undefined) {
      payload.observed_runtime = observedRuntime;
    }
    return this.postJson(
      '/runner/v1/begin_send',
      payload,
      { failoverOnError: false },
    );
  }

  /**
   * 6. POST /runner/v1/report_progress（完整 6 枚举幂等进度上报）
   */
  async reportProgress({
    sessionGen,
    taskId,
    leaseGeneration,
    messageSeq,
    opId,
    slotId,
    phase,
    reasonCode = null,
    retryable = false,
    detail = null,
    pageOpen = null,
    observedRuntime = null,
  }) {
    const payload = {
      runner_id: this.config.runnerId,
      session_gen: sessionGen,
      task_id: taskId,
      lease_generation: leaseGeneration,
      message_seq: messageSeq,
      op_id: opId,
      slot_id: slotId,
      phase,
    };
    if (reasonCode !== null && reasonCode !== undefined) payload.reason_code = reasonCode;
    if (retryable !== undefined) payload.retryable = Boolean(retryable);
    if (detail !== null && detail !== undefined) payload.detail = String(detail).slice(0, 500);
    if (pageOpen !== null && pageOpen !== undefined) payload.page_open = Boolean(pageOpen);
    if (observedRuntime !== null && observedRuntime !== undefined) payload.observed_runtime = observedRuntime;
    return this.postJson('/runner/v1/report_progress', payload);
  }

  /**
   * 7. POST /runner/v1/reconcile_query（启动/重连首拍批量送审非终态账本）
   */
  async reconcileQuery({ sessionGen, items }) {
    return this.postJson('/runner/v1/reconcile_query', {
      runner_id: this.config.runnerId,
      session_gen: sessionGen,
      items,
    });
  }

  /**
   * 8. POST /runner/v1/approval_report（V2.1.2 / V2.2.10 审批巡检与 follow_up 进门前审批卡严格 6 必填键 + 可选 clear_reason 白名单上报）
   * 严禁跨入口自动重试（failoverOnError: false），防止网络回执不明造成跨巡检重复计数；
   * 必带私有 HTTP 请求头 X-Approval-Ref（probe:<heartbeat_seq> 或 follow_up:<op_id>）供核心精确一次消费防跨次迟报。
   */
  async reportApproval({
    sessionGen,
    taskId,
    leaseGeneration,
    slotId,
    outcome,
    approvalKind = null,
    clearReason = null,
    approvalRef,
  }) {
    const normalizedRef = String(approvalRef || '').trim();
    if (normalizedRef.length > 110 || !/^(?:probe:\d+|follow_up:[A-Za-z0-9._:-]{1,100})$/.test(normalizedRef)) {
      throw new Error(`协议契约拦截：approval_report 缺少或非法 X-Approval-Ref（须 <=110 字符且为 probe:<seq> 或 follow_up:<op_id>），收到：${normalizedRef}`);
    }
    const payload = {
      session_gen: Number(sessionGen),
      task_id: String(taskId || '').trim(),
      lease_generation: Number(leaseGeneration),
      slot_id: String(slotId || '').trim(),
      outcome: String(outcome || '').trim(),
      approval_kind: approvalKind === undefined ? null : approvalKind,
    };
    if (clearReason !== null && clearReason !== undefined) {
      payload.clear_reason = clearReason;
    }
    assertApprovalReportContract(payload);
    return this.postJson(
      '/runner/v1/approval_report',
      payload,
      {
        failoverOnError: false,
        extraHeaders: { 'X-Approval-Ref': normalizedRef },
      },
    );
  }

  /**
   * 9. POST /runner/v1/sample_report（V2.2 / V2.2.4 渠道 B 双锚流式测速脱敏上报：29 必填键 + 可选 requested_effort/observed_effort）
   * 严禁跨入口自动重试（failoverOnError: false），必带私有请求头 X-Sample-Ref: <probe_id> 供核心一次性幂等消费。
   */
  async reportSample(report, { sampleRef = null } = {}) {
    const normalizedRef = String(sampleRef || report?.probe_id || '').trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(normalizedRef)) {
      throw new Error(`协议契约拦截：sample_report 缺少或非法 X-Sample-Ref（probe_id），收到：${normalizedRef}`);
    }
    if (normalizedRef !== String(report?.probe_id || '').trim()) {
      throw new Error(`协议契约拦截：X-Sample-Ref（${normalizedRef}）必须与 report.probe_id（${String(report?.probe_id || '')}）严格一致`);
    }
    assertSampleReportContract(report);
    return this.postJson(
      '/runner/v1/sample_report',
      report,
      {
        failoverOnError: false,
        extraHeaders: { 'X-Sample-Ref': normalizedRef },
      },
    );
  }
}
