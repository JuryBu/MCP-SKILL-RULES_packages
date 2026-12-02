const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_MIN_OFFLINE_DURATION_MS = 120_000;
const DEFAULT_DURATION_FAILURE_FLOOR = 2;
const DEFAULT_ALERT_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_TRACKED_TARGETS = 64;
const MAX_REASON_LENGTH = 128;
const MAX_TARGET_KEY_LENGTH = 256;

const OFFLINE_REASONS = new Set([
  "napcat_not_ready",
  "napcat_offline",
  "qq_not_ready",
  "qq_offline",
  "onebot_unavailable",
  "manual_login_required",
]);

function positiveInt(value, fallback, minimum, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError("QQ离线监视参数无效");
  }
  return value;
}

function clampText(value, maximum) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length <= maximum ? trimmed : trimmed.slice(0, maximum);
}

function resolveTimestampMs(value, nowFn) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return nowFn();
}

function isOfflineBeforeSendEvent(event) {
  if (!event || typeof event !== "object") return false;
  if (event.request_sent === true || event.outcome_unknown === true) return false;
  if (event.cloud_fallback_exhausted === true) return false;
  const reason = clampText(event.reason ?? event.code ?? "", MAX_REASON_LENGTH).toLowerCase();
  return OFFLINE_REASONS.has(reason);
}

export function isQqTargetIdentity(target) {
  if (!target) return false;
  if (typeof target === "string") {
    try {
      const parsed = JSON.parse(target);
      return Array.isArray(parsed) && parsed[1] === "qq";
    } catch {
      return false;
    }
  }
  return typeof target === "object" && target.host === "qq";
}

export class QqOfflineMonitor {
  #failureThreshold;
  #minOfflineDurationMs;
  #durationFailureFloor;
  #alertCooldownMs;
  #now;
  #onAlert;
  #onRecovered;
  #offline = false;
  #consecutiveFailures = 0;
  #firstFailureMs = null;
  #lastFailureMs = null;
  #lastRecoveredMs = null;
  #lastReason = null;
  #lastAlertMs = null;
  #alertCount = 0;
  #alertedInCurrentOutage = false;
  #affectedTargets = new Map();

  constructor(options = {}) {
    this.#failureThreshold = positiveInt(options.failureThreshold, DEFAULT_FAILURE_THRESHOLD, 1, 1000);
    this.#minOfflineDurationMs = positiveInt(options.minOfflineDurationMs, DEFAULT_MIN_OFFLINE_DURATION_MS, 0, 86_400_000);
    this.#durationFailureFloor = positiveInt(options.durationFailureFloor, DEFAULT_DURATION_FAILURE_FLOOR, 1, 1000);
    this.#alertCooldownMs = positiveInt(options.alertCooldownMs, DEFAULT_ALERT_COOLDOWN_MS, 0, 86_400_000);
    this.#now = typeof options.now === "function" ? options.now : () => Date.now();
    this.#onAlert = typeof options.onAlert === "function" ? options.onAlert : null;
    this.#onRecovered = typeof options.onRecovered === "function" ? options.onRecovered : null;
  }

  recordOfflineFailure(event = {}) {
    if (!isOfflineBeforeSendEvent(event)) {
      return { recorded: false, alerted: false, diagnostics: this.getDiagnostics() };
    }
    const atMs = resolveTimestampMs(event.observed_at ?? event.observedAt, this.#now);
    const reason = clampText(event.reason ?? event.code ?? "napcat_not_ready", MAX_REASON_LENGTH) || "napcat_not_ready";
    const targetKey = clampText(event.target_key ?? event.targetKey ?? "", MAX_TARGET_KEY_LENGTH);

    if (!this.#offline) {
      this.#offline = true;
      this.#firstFailureMs = atMs;
      this.#alertedInCurrentOutage = false;
    }
    this.#consecutiveFailures += 1;
    this.#lastFailureMs = atMs;
    this.#lastReason = reason;

    if (targetKey) {
      if (this.#affectedTargets.has(targetKey)) {
        this.#affectedTargets.delete(targetKey);
      } else if (this.#affectedTargets.size >= MAX_TRACKED_TARGETS) {
        const oldest = this.#affectedTargets.keys().next().value;
        if (oldest !== undefined) this.#affectedTargets.delete(oldest);
      }
      this.#affectedTargets.set(targetKey, {
        last_failure_at: new Date(atMs).toISOString(),
        reason,
        attempt_count: Number.isSafeInteger(event.attempt_count) ? event.attempt_count : undefined,
      });
    }

    const outageDurationMs = this.#firstFailureMs === null ? 0 : Math.max(0, atMs - this.#firstFailureMs);
    const reachedThreshold = this.#consecutiveFailures >= this.#failureThreshold
      || (this.#consecutiveFailures >= this.#durationFailureFloor && outageDurationMs >= this.#minOfflineDurationMs);
    const cooldownElapsed = this.#lastAlertMs === null || (atMs - this.#lastAlertMs) >= this.#alertCooldownMs;
    const shouldAlert = reachedThreshold && (!this.#alertedInCurrentOutage || cooldownElapsed);

    let alerted = false;
    if (shouldAlert) {
      this.#alertedInCurrentOutage = true;
      this.#lastAlertMs = atMs;
      this.#alertCount += 1;
      alerted = true;
      const snapshot = this.getDiagnostics();
      if (this.#onAlert) {
        try {
          const maybePromise = this.#onAlert({
            event: "qq_channel_persistent_offline",
            observed_at: new Date(atMs).toISOString(),
            reason,
            outage_duration_ms: outageDurationMs,
            consecutive_failures: this.#consecutiveFailures,
            affected_targets: snapshot.affected_targets,
            alert_count: this.#alertCount,
            message: `本机 QQ 出站通道持续离线（连续 ${this.#consecutiveFailures} 次发送前不可用，原因：${reason}），面向主人的 QQ 私聊/群通知已滞留；双机跨机协作默认走双云中转不受影响，请本机代理/NapCat 维护对话核查。`,
          });
          if (maybePromise && typeof maybePromise.catch === "function") {
            maybePromise.catch(() => {});
          }
        } catch {}
      }
    }

    return { recorded: true, alerted, diagnostics: this.getDiagnostics() };
  }

  recordSuccess(event = {}) {
    const atMs = resolveTimestampMs(event.observed_at ?? event.observedAt, this.#now);
    const wasOffline = this.#offline;
    const previousFailures = this.#consecutiveFailures;
    const previousOutageMs = wasOffline && this.#firstFailureMs !== null ? Math.max(0, atMs - this.#firstFailureMs) : 0;
    const hadAlerted = this.#alertedInCurrentOutage;

    this.#offline = false;
    this.#consecutiveFailures = 0;
    this.#firstFailureMs = null;
    this.#lastReason = null;
    this.#alertedInCurrentOutage = false;
    this.#affectedTargets.clear();
    if (wasOffline) {
      this.#lastRecoveredMs = atMs;
    }

    if (wasOffline && hadAlerted && this.#onRecovered) {
      try {
        const maybePromise = this.#onRecovered({
          event: "qq_channel_recovered",
          observed_at: new Date(atMs).toISOString(),
          previous_failures: previousFailures,
          outage_duration_ms: previousOutageMs,
        });
        if (maybePromise && typeof maybePromise.catch === "function") {
          maybePromise.catch(() => {});
        }
      } catch {}
    }

    return { recovered: wasOffline, diagnostics: this.getDiagnostics() };
  }

  getDiagnostics() {
    return {
      offline: this.#offline,
      consecutive_failures: this.#consecutiveFailures,
      first_failure_at: this.#firstFailureMs === null ? null : new Date(this.#firstFailureMs).toISOString(),
      last_failure_at: this.#lastFailureMs === null ? null : new Date(this.#lastFailureMs).toISOString(),
      last_recovered_at: this.#lastRecoveredMs === null ? null : new Date(this.#lastRecoveredMs).toISOString(),
      last_reason: this.#lastReason,
      alert_count: this.#alertCount,
      last_alert_at: this.#lastAlertMs === null ? null : new Date(this.#lastAlertMs).toISOString(),
      affected_targets: [...this.#affectedTargets.keys()],
    };
  }
}

export function createSafeLocalMaintenanceAlertSink({ target, send, onRejected = () => {} } = {}) {
  if (isQqTargetIdentity(target)) {
    throw new TypeError("QQ持续离线告警禁止发往QQ通道目标");
  }
  if (typeof send !== "function") {
    throw new TypeError("告警发送器必须为函数");
  }
  return payload => {
    if (isQqTargetIdentity(target)) {
      onRejected("qq_target_forbidden");
      return;
    }
    return send(target, payload);
  };
}
