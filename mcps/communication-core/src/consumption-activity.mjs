export const DEFAULT_ACTIVITY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STALL_THRESHOLD_MS = 10 * 60 * 1000;
export const DEFAULT_DONE_GRACE_MS = 60 * 1000;

const HEALTH_HINTS = new Set(["healthy", "busy", "possible_stall", "done_without_reply", "execution_failed", "unknown"]);
const EXECUTION_FAILURE_LABELS = Object.freeze({
  plan_model_not_specified: "未指定有效的规划模型",
  api_error: "上游 API 报错",
  policy_blocked: "请求被安全策略拦截",
  executor_error: "执行器报错",
});
const EXECUTOR_TERMINATION_REASONS = new Set([
  "EXECUTOR_TERMINATION_REASON_ERROR",
  "EXECUTOR_TERMINATION_REASON_USER_CANCELED",
  "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL",
  "EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK",
]);
const RUNNING_ACTIVITY_STATUSES = new Set(["RUNNING", "CASCADE_RUN_STATUS_RUNNING"]);
const STOPPED_ACTIVITY_STATUSES = new Set(["IDLE", "NOT_LOADED", "CASCADE_RUN_STATUS_IDLE", "CASCADE_RUN_STATUS_NOT_LOADED"]);
const FRESHNESS_VALUES = new Set(["live_tail", "cached_last_known", "unavailable"]);
const SCOPES = new Set(["conversation", "host"]);
const ISO_TS_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validIso(value) {
  if (typeof value !== "string" || !ISO_TS_RE.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? value : null;
}

export function projectExecutorTerminationReason(value) {
  return EXECUTOR_TERMINATION_REASONS.has(value) ? value : undefined;
}

export function projectExecutionFailure(value, status) {
  if (!isPlainObject(value) || typeof value.code !== "string"
    || !Object.hasOwn(EXECUTION_FAILURE_LABELS, value.code) || typeof value.current !== "boolean") return undefined;
  const occurredAt = validIso(value.occurred_at);
  const terminationReason = projectExecutorTerminationReason(value.termination_reason);
  const observedStopped = status === undefined || (status?.host_online !== false && status?.conversation_exists !== false
    && status?.conversation_running !== true && !RUNNING_ACTIVITY_STATUSES.has(status?.raw_status)
    && (status?.conversation_running === false || STOPPED_ACTIVITY_STATUSES.has(status?.raw_status)));
  return {
    code: value.code,
    ...(occurredAt ? { occurred_at: occurredAt } : {}),
    current: value.current && observedStopped,
    ...(terminationReason ? { termination_reason: terminationReason } : {}),
  };
}

export function currentExecutionFailure(status) {
  const failure = projectExecutionFailure(status?.execution_failure, status);
  return failure?.current ? failure : undefined;
}

export function executionFailureLabel(code) {
  return Object.hasOwn(EXECUTION_FAILURE_LABELS, code) ? EXECUTION_FAILURE_LABELS[code] : EXECUTION_FAILURE_LABELS.executor_error;
}

function nonNegativeInt(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function nullableNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeHintReason(value, maxChars = 200) {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

function latestIso(...candidates) {
  let bestIso = null;
  let bestMs = -Infinity;
  for (const candidate of candidates) {
    const iso = validIso(candidate);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (ms > bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

function formatAgeMinutes(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0 分钟";
  const mins = Math.max(1, Math.round(ms / 60000));
  return `${mins} 分钟`;
}

export function buildConsumptionActivity({
  scope = "conversation",
  status = null,
  summary = null,
  nowMs = Date.now(),
  windowMs = DEFAULT_ACTIVITY_WINDOW_MS,
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
} = {}) {
  const safeScope = SCOPES.has(scope) ? scope : "conversation";
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeWindowMs = Number.isSafeInteger(windowMs) && windowMs >= 60_000 ? windowMs : DEFAULT_ACTIVITY_WINDOW_MS;
  const safeStallMs = Number.isSafeInteger(stallThresholdMs) && stallThresholdMs >= 1000 ? stallThresholdMs : DEFAULT_STALL_THRESHOLD_MS;

  const lastInvocation = status?.model_observation?.last_invocation;
  const hasRealModel = Boolean(lastInvocation && typeof lastInvocation.model === "string" && lastInvocation.model !== "unknown");
  // 只采信真实模型调用步骤自身的完成时刻（绝不把非模型步 latest_step_at / trajectory_updated_at 冒充模型完成）
  const modelCompletedAt = hasRealModel
    ? (validIso(lastInvocation?.step_completed_at)
      ?? validIso(lastInvocation?.step_started_at)
      ?? validIso(lastInvocation?.step_created_at))
    : null;
  const modelCompletedAgeMs = modelCompletedAt
    ? Math.max(0, Math.round(safeNow - Date.parse(modelCompletedAt)))
    : null;

  let modelFreshness = "unavailable";
  if (hasRealModel && FRESHNESS_VALUES.has(lastInvocation?.observation_freshness)) {
    modelFreshness = lastInvocation.observation_freshness;
  } else if (hasRealModel) {
    modelFreshness = "live_tail";
  }

  const lastAckAt = validIso(summary?.last_ack_at);
  const lastReplyAt = validIso(summary?.last_reply_at);
  const lastActivityAt = latestIso(
    modelCompletedAt,
    lastAckAt,
    lastReplyAt,
    summary?.last_activity_at,
    lastInvocation?.latest_step_at,
    lastInvocation?.trajectory_updated_at,
  );

  const pendingReplyRequired = nonNegativeInt(summary?.pending_reply_required_count, 0);
  const stalledReplyRequired = nonNegativeInt(summary?.stalled_reply_required_count, 0);
  const doneWithoutReply = nonNegativeInt(summary?.done_without_reply_count, 0);
  const unprocessedAccepted = nonNegativeInt(summary?.unprocessed_accepted_count, 0);
  const oldestUnansweredAgeMs = nullableNonNegativeInt(summary?.oldest_unanswered_age_ms);

  const hostOnline = status?.host_online;
  const conversationExists = status?.conversation_exists;
  const conversationRunning = status?.conversation_running;
  const executionFailure = safeScope === "conversation" ? currentExecutionFailure(status) : undefined;

  let healthHint = "unknown";
  let hintReason;

  if (hostOnline === false || (safeScope === "conversation" && conversationExists === false)) {
    healthHint = "unknown";
    hintReason = hostOnline === false ? "目标宿主离线" : "目标对话不存在";
  } else if (executionFailure) {
    healthHint = "execution_failed";
    hintReason = `目标最近一次执行失败：${executionFailureLabel(executionFailure.code)}`;
  } else if (stalledReplyRequired > 0) {
    const recentlyProgressing = conversationRunning === true
      && ((modelCompletedAgeMs !== null && modelCompletedAgeMs < safeStallMs)
        || (lastAckAt !== null && Math.max(0, safeNow - Date.parse(lastAckAt)) < safeStallMs));
    if (recentlyProgressing && unprocessedAccepted === 0) {
      healthHint = "busy";
      hintReason = `目标正在运行且近期有推进，尚有 ${stalledReplyRequired} 条必回消息等待回信（最长 ${formatAgeMinutes(oldestUnansweredAgeMs ?? safeStallMs)}）`;
    } else {
      healthHint = "possible_stall";
      hintReason = `已有 ${stalledReplyRequired} 条必回消息在 accepted 后滞留超阈值（最长 ${formatAgeMinutes(oldestUnansweredAgeMs ?? safeStallMs)}）且未见有效推进，疑似队列卡滞或模型不可用`;
    }
  } else if (doneWithoutReply > 0) {
    healthHint = "done_without_reply";
    hintReason = `近 ${Math.round(safeWindowMs / 3600000)} 小时有 ${doneWithoutReply} 条必回消息已标 done 但缺少挂 in_reply_to 的回信`;
  } else if (unprocessedAccepted > 0) {
    healthHint = "possible_stall";
    hintReason = `已有 ${unprocessedAccepted} 条已接纳消息滞留 pending 超过 ${formatAgeMinutes(safeStallMs)} 未见处理确认`;
  } else if (hostOnline === true || (safeScope === "conversation" && conversationExists === true)) {
    healthHint = "healthy";
    hintReason = pendingReplyRequired > 0
      ? `近期消费正常，当前有 ${pendingReplyRequired} 条必回消息在正常等待窗口内`
      : "近期消费正常，无超期未回应或卡滞积压";
  }

  return {
    scope: safeScope,
    window_minutes: Math.round(safeWindowMs / 60000),
    stall_threshold_ms: safeStallMs,
    last_model_completed_at: modelCompletedAt,
    last_model_completed_age_ms: modelCompletedAgeMs,
    model_observation_freshness: modelFreshness,
    last_ack_at: lastAckAt,
    last_reply_at: lastReplyAt,
    ...(safeScope === "host" ? { last_activity_at: lastActivityAt } : {}),
    pending_reply_required_count: pendingReplyRequired,
    stalled_reply_required_count: stalledReplyRequired,
    done_without_reply_count: doneWithoutReply,
    unprocessed_accepted_count: unprocessedAccepted,
    oldest_unanswered_age_ms: oldestUnansweredAgeMs,
    health_hint: healthHint,
    ...(hintReason ? { hint_reason: safeHintReason(hintReason) } : {}),
  };
}

export function projectConsumptionActivity(value, { lastInvocation = null, observedAtMs = null } = {}) {
  if (!isPlainObject(value)) return undefined;
  const scope = SCOPES.has(value.scope) ? value.scope : null;
  const healthHint = HEALTH_HINTS.has(value.health_hint) ? value.health_hint : null;
  if (!scope || !healthHint) return undefined;
  const windowMinutes = nonNegativeInt(value.window_minutes, 1440);
  const stallThresholdMs = nonNegativeInt(value.stall_threshold_ms, DEFAULT_STALL_THRESHOLD_MS);
  const hasRealModel = Boolean(lastInvocation && typeof lastInvocation.model === "string" && lastInvocation.model !== "unknown");
  const lastModelCompletedAt = validIso(value.last_model_completed_at) ?? (hasRealModel
    ? (validIso(lastInvocation?.step_completed_at)
      ?? validIso(lastInvocation?.step_started_at)
      ?? validIso(lastInvocation?.step_created_at))
    : null);
  const derivedAgeMs = lastModelCompletedAt && Number.isFinite(observedAtMs)
    ? Math.max(0, Math.round(observedAtMs - Date.parse(lastModelCompletedAt)))
    : null;
  const freshness = FRESHNESS_VALUES.has(value.model_observation_freshness)
    ? value.model_observation_freshness
    : FRESHNESS_VALUES.has(lastInvocation?.observation_freshness)
      ? lastInvocation.observation_freshness
      : (lastInvocation?.model && lastInvocation.model !== "unknown" ? "live_tail" : "unavailable");
  const reason = safeHintReason(value.hint_reason);
  const lastActivityAt = validIso(value.last_activity_at);
  return {
    scope,
    window_minutes: Math.min(windowMinutes, 10080),
    stall_threshold_ms: Math.min(stallThresholdMs, 86_400_000),
    last_model_completed_at: lastModelCompletedAt,
    last_model_completed_age_ms: nullableNonNegativeInt(value.last_model_completed_age_ms) ?? derivedAgeMs,
    model_observation_freshness: freshness,
    last_ack_at: validIso(value.last_ack_at),
    last_reply_at: validIso(value.last_reply_at),
    ...(scope === "host" && lastActivityAt !== null ? { last_activity_at: lastActivityAt } : {}),
    pending_reply_required_count: nonNegativeInt(value.pending_reply_required_count, 0),
    stalled_reply_required_count: nonNegativeInt(value.stalled_reply_required_count, 0),
    done_without_reply_count: nonNegativeInt(value.done_without_reply_count, 0),
    unprocessed_accepted_count: nonNegativeInt(value.unprocessed_accepted_count, 0),
    oldest_unanswered_age_ms: nullableNonNegativeInt(value.oldest_unanswered_age_ms),
    health_hint: healthHint,
    ...(reason ? { hint_reason: reason } : {}),
  };
}

export function compactConsumptionActivity(value, minimal = false, { omitModelTimestamp = false } = {}) {
  const projected = projectConsumptionActivity(value);
  if (!projected) return undefined;
  if (!minimal) return projected;
  return {
    scope: projected.scope,
    health_hint: projected.health_hint,
    ...(!omitModelTimestamp && projected.last_model_completed_at ? { last_model_completed_at: projected.last_model_completed_at } : {}),
    ...(!omitModelTimestamp && projected.model_observation_freshness !== "unavailable" ? { model_observation_freshness: projected.model_observation_freshness } : {}),
    ...(projected.last_ack_at ? { last_ack_at: projected.last_ack_at } : {}),
    ...(projected.pending_reply_required_count > 0 ? { pending_reply_required_count: projected.pending_reply_required_count } : {}),
    ...(projected.stalled_reply_required_count > 0 ? { stalled_reply_required_count: projected.stalled_reply_required_count } : {}),
    ...(projected.done_without_reply_count > 0 ? { done_without_reply_count: projected.done_without_reply_count } : {}),
    ...(projected.unprocessed_accepted_count > 0 ? { unprocessed_accepted_count: projected.unprocessed_accepted_count } : {}),
    ...(projected.oldest_unanswered_age_ms !== null ? { oldest_unanswered_age_ms: projected.oldest_unanswered_age_ms } : {}),
  };
}
