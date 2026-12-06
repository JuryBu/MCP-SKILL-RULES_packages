import { createLinkedAbortSignal } from "./abort-signal.mjs";
import { identityKey } from "./contracts.mjs";
import {
  currentExecutionFailure, DEFAULT_DONE_GRACE_MS, DEFAULT_STALL_THRESHOLD_MS, executionFailureLabel,
} from "./consumption-activity.mjs";

export const DEFAULT_OVERDUE_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_OVERDUE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_OVERDUE_MAX_ALERTS_PER_TICK = 8;
export const DEFAULT_OVERDUE_STATUS_TIMEOUT_MS = 3_000;

const AGENT_HOSTS = new Set(["antigravity", "codex", "windsurf"]);
const EXECUTION_FAILURE_SUGGESTIONS = Object.freeze({
  plan_model_not_specified: "可以核对目标对话的规划模型配置；不要重发已接收的原信。",
  api_error: "可以查目标宿主的上游服务状态；不要重发已接收的原信。",
  policy_blocked: "先核对请求是否在允许范围内；不要自动重试或换通道发同一请求。",
  executor_error: "可以查目标对话的最近执行并联系其维护对话；不重复投递原信。",
});

export function replyOverdueDedupeKey(messageId, alertKind) {
  return `reply-overdue:${messageId}:${alertKind}`;
}

function positiveInt(value, fallback, minimum, maximum, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name}参数无效`);
  }
  return value;
}

export function normalizeReplyOverdueThresholds({ overdueMs, doneGraceMs, maxAgeMs, maxAlertsPerTick, statusTimeoutMs } = {}) {
  return {
    overdueMs: positiveInt(overdueMs, DEFAULT_STALL_THRESHOLD_MS, 50, 86_400_000, "overdueMs"),
    doneGraceMs: positiveInt(doneGraceMs, DEFAULT_DONE_GRACE_MS, 10, 86_400_000, "doneGraceMs"),
    maxAgeMs: positiveInt(maxAgeMs, DEFAULT_OVERDUE_MAX_AGE_MS, 1000, 7 * 86_400_000, "maxAgeMs"),
    maxAlertsPerTick: positiveInt(maxAlertsPerTick, DEFAULT_OVERDUE_MAX_ALERTS_PER_TICK, 1, 64, "maxAlertsPerTick"),
    statusTimeoutMs: positiveInt(statusTimeoutMs, DEFAULT_OVERDUE_STATUS_TIMEOUT_MS, 100, 15_000, "statusTimeoutMs"),
  };
}

function parseIdentity(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.machine_id !== "string" || typeof raw.host !== "string"
    || typeof raw.surface !== "string" || typeof raw.conversation_id !== "string") {
    return null;
  }
  return {
    machine_id: raw.machine_id,
    host: raw.host,
    surface: raw.surface,
    conversation_id: raw.conversation_id,
  };
}

function formatDurationText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0 秒";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
}

function formatTargetSummary(target) {
  return `${target.machine_id}/${target.host}/${target.conversation_id}`;
}

function classifyRootCause({ alertKind, processing, targetStatus, createdAt, acceptedAt, acrossMachines }) {
  if (alertKind === "done_without_reply") {
    return {
      code: "done_without_reply",
      summary: "对方已标记处理完成，但宽限期过后仍没有关联原信的回复",
      suggestion: "可以核对原信与对方是否发过关联原信（in_reply_to）的结果。",
    };
  }
  const activity = targetStatus?.consumption_activity;
  const running = targetStatus?.conversation_running === true;
  const hostOffline = targetStatus?.host_online === false;
  const isStall = activity?.health_hint === "possible_stall";

  if (hostOffline) {
    return {
      code: "target_host_offline",
      summary: "目标宿主当前离线，原消息虽已 accepted 入队但尚未产生回复",
      suggestion: "请确认目标端软件与网络在线态，必要时联系对应维护对话或稍后复查。",
    };
  }
  const failure = currentExecutionFailure(targetStatus);
  if (failure) {
    const label = executionFailureLabel(failure.code);
    if (acrossMachines) {
      return {
        code: "target_execution_failure_unattributed",
        summary: `目标对话最近一次执行失败：${label}；跨机状态不能确认与这封原信的关系`,
        suggestion: EXECUTION_FAILURE_SUGGESTIONS[failure.code],
      };
    }
    const failureMs = Date.parse(failure.occurred_at);
    const createdMs = Date.parse(createdAt);
    const acceptedMs = Date.parse(acceptedAt);
    const beforeOriginal = Number.isFinite(failureMs) && Number.isFinite(createdMs) && failureMs < createdMs;
    if (!beforeOriginal) {
      const hasOrder = Number.isFinite(failureMs) && Number.isFinite(acceptedMs);
      const afterReceipt = hasOrder && failureMs >= acceptedMs;
      return {
        code: afterReceipt ? `target_execution_${failure.code}` : "target_execution_failure_unattributed",
        summary: afterReceipt
          ? `原信接收后，目标对话出现执行失败：${label}；尚不能确认是这封原信触发的`
          : hasOrder
            ? `目标对话最近一次执行失败：${label}；错误记录早于原信的接收回执，不能确认与原信有关`
            : `目标对话最近一次执行失败：${label}；缺少时间证据，不能和这封原信对应`,
        suggestion: EXECUTION_FAILURE_SUGGESTIONS[failure.code],
      };
    }
  }
  if (isStall) {
    return {
      code: "stalled_or_llm_unavailable",
      summary: running
        ? "对方虽呈运行态但近期未见模型推进，原信在接收后滞留超阈值，疑似阻塞或上游模型不可用"
        : "原信已接收但滞留超阈值且未见处理进展，疑似队列卡滞或上游模型不可用",
      suggestion: "暂不重复投递原信，建议调用 communication_get_status 核查消费活跃度，必要时联系对应维护对话排查。",
    };
  }
  if (running) {
    return {
      code: "target_running_or_processing",
      summary: "对方当前仍在运行，原信尚未收到结果回复",
      suggestion: "可先看对话进展，暂不重复投递原信。",
    };
  }
  if (targetStatus?.host_online === true && targetStatus.conversation_running === false && processing === "pending") {
    return {
      code: "stalled_or_llm_unavailable",
      summary: "原信已接收，但未见处理进展，可能仍在队列等待",
      suggestion: "可查询原信和对端状态，需要排查时联系对应维护对话。",
    };
  }
  if (processing === "processing") {
    return {
      code: "target_running_or_processing",
      summary: "原信已标记开始处理，但还没有结果回复",
      suggestion: "可以查看原信和对方的最新进展。",
    };
  }
  return {
    code: "unanswered_timeout",
    summary: "原信已接收、未收到关联回复，目前无法确认对方是否在运行",
    suggestion: "可以先查原信和对端状态，不必重发。",
  };
}

function buildAlertText({ candidate, alertKind, elapsedMs, rootCause }) {
  const title = alertKind === "done_without_reply"
    ? "【关键消息已标完成但没有结果回信】"
    : "【关键消息超期未收到回应】";
  const targetLabel = formatTargetSummary(candidate.target);
  const waitLabel = alertKind === "done_without_reply"
    ? `距标记完成已过 ${formatDurationText(elapsedMs)}`
    : `距接收已过 ${formatDurationText(elapsedMs)}`;
  return [
    title,
    `- 原消息 ID：${candidate.message_id}`,
    `- 目标对话：${targetLabel}`,
    `- ${waitLabel}。${rootCause.summary}。`,
    `- ${rootCause.suggestion}`,
    "同一原信的同类情况只提醒一次，无需回复本提醒。",
  ].join("\n");
}

export class ReplyOverdueMonitor {
  #store;
  #overdueStore;
  #localMachineId;
  #deliverNotice;
  #inspectTargetStatus;
  #now;
  #overdueMs;
  #doneGraceMs;
  #maxAgeMs;
  #maxAlertsPerTick;
  #statusTimeoutMs;
  #onError;
  #scanning = false;
  #scanPosition = null;
  #lastScanAt = null;
  #alertsSent = 0;

  constructor({
    store,
    overdueStore,
    localMachineId,
    deliverNotice,
    inspectTargetStatus = null,
    now = () => Date.now(),
    overdueMs, doneGraceMs, maxAgeMs, maxAlertsPerTick, statusTimeoutMs,
    onError = () => {},
  } = {}) {
    if (!store || typeof store.listReplyRequiredCandidates !== "function" || typeof store.hasReplyEvent !== "function") {
      throw new TypeError("ReplyOverdueMonitor需要支持listReplyRequiredCandidates的store");
    }
    if (!overdueStore || typeof overdueStore.getEnabledSinceAt !== "function"
      || typeof overdueStore.ensureEnabledSinceAt !== "function"
      || typeof overdueStore.hasAlerted !== "function" || typeof overdueStore.recordAlert !== "function") {
      throw new TypeError("ReplyOverdueMonitor需要有效的overdueStore");
    }
    if (typeof localMachineId !== "string" || !localMachineId.trim()) {
      throw new TypeError("ReplyOverdueMonitor需要有效的localMachineId");
    }
    if (typeof deliverNotice !== "function") {
      throw new TypeError("ReplyOverdueMonitor需要deliverNotice回调");
    }
    this.#store = store;
    this.#overdueStore = overdueStore;
    this.#localMachineId = localMachineId.trim();
    this.#deliverNotice = deliverNotice;
    this.#inspectTargetStatus = typeof inspectTargetStatus === "function" ? inspectTargetStatus : null;
    this.#now = typeof now === "function" ? now : () => Date.now();
    const limits = normalizeReplyOverdueThresholds({ overdueMs, doneGraceMs, maxAgeMs, maxAlertsPerTick, statusTimeoutMs });
    this.#overdueMs = limits.overdueMs;
    this.#doneGraceMs = limits.doneGraceMs;
    this.#maxAgeMs = limits.maxAgeMs;
    this.#maxAlertsPerTick = limits.maxAlertsPerTick;
    this.#statusTimeoutMs = limits.statusTimeoutMs;
    this.#onError = typeof onError === "function" ? onError : () => {};
    this.#overdueStore.ensureEnabledSinceAt(new Date(this.#now()).toISOString());
  }

  async #safeInspectStatus(target, signal, cache) {
    if (!this.#inspectTargetStatus || signal?.aborted) return null;
    const key = identityKey(target);
    if (cache.has(key)) return cache.get(key);
    const linked = createLinkedAbortSignal({
      signals: signal ? [signal] : [],
      timeoutMs: this.#statusTimeoutMs,
      timeoutReason: "reply_overdue_status_timeout",
    });
    let status = null;
    let onAbort;
    try {
      status = await Promise.race([
        new Promise(resolve => {
          onAbort = () => resolve(null);
          if (linked.signal.aborted) onAbort();
          else linked.signal.addEventListener("abort", onAbort, { once: true });
        }),
        Promise.resolve().then(() => linked.signal.aborted ? null : this.#inspectTargetStatus(target, { signal: linked.signal })),
      ]);
    } catch {
      status = null;
    } finally {
      if (onAbort) linked.signal.removeEventListener("abort", onAbort);
      linked.cleanup();
    }
    cache.set(key, status);
    return status;
  }

  #reportError(message) {
    try { Promise.resolve(this.#onError(message)).catch(() => {}); } catch {}
  }

  async scanOnce({ signal } = {}) {
    if (this.#scanning || signal?.aborted) {
      return { scanned: 0, alerted: 0, skipped_busy: this.#scanning };
    }
    this.#scanning = true;
    try {
      const nowMs = this.#now();
      this.#lastScanAt = nowMs;
      const enabledSinceIso = this.#overdueStore.getEnabledSinceAt();
      const enabledSinceMs = Date.parse(enabledSinceIso);
      const minWindowMs = Math.max(
        Number.isFinite(enabledSinceMs) ? enabledSinceMs : nowMs,
        nowMs - this.#maxAgeMs,
      );
      const sinceIso = new Date(minWindowMs).toISOString();

      const query = {
        sinceIso,
        localMachineId: this.#localMachineId,
        acceptedBefore: new Date(nowMs - this.#overdueMs).toISOString(),
        doneBefore: new Date(nowMs - this.#doneGraceMs).toISOString(),
      };
      const pageQuery = { ...query, limit: this.#maxAlertsPerTick };
      let rows = this.#store.listReplyRequiredCandidates({ ...pageQuery, after: this.#scanPosition });
      if (rows.length === 0 && this.#scanPosition) rows = this.#store.listReplyRequiredCandidates(pageQuery);
      const tail = rows.at(-1);
      this.#scanPosition = tail ? { created_at: tail.created_at, message_id: tail.message_id } : null;

      const due = [];
      for (const row of rows) {
        if (signal?.aborted) break;
        if (row.delivery_status !== "accepted") continue;
        if (row.reply_count > 0) continue;
        if (row.processing === "failed") continue;
        if (row.origin_kind !== "agent_message") continue;
        if (typeof row.principal_id === "string" && row.principal_id.startsWith("system:")) continue;

        const source = parseIdentity(row.source);
        const target = parseIdentity(row.target);
        if (!source || !target) continue;
        if (source.machine_id !== this.#localMachineId) continue;
        if (!AGENT_HOSTS.has(source.host) || !AGENT_HOSTS.has(target.host)) continue;
        if (identityKey(source) === identityKey(target)) continue;

        let alertKind = null;
        let elapsedMs = 0;
        if (row.processing === "done") {
          const doneMs = Date.parse(row.done_at);
          if (!Number.isFinite(doneMs)) continue;
          elapsedMs = nowMs - doneMs;
          if (elapsedMs < this.#doneGraceMs) continue;
          alertKind = "done_without_reply";
        } else if (row.processing === "pending" || row.processing === "processing") {
          const acceptedMs = Date.parse(row.accepted_at);
          if (!Number.isFinite(acceptedMs)) continue;
          elapsedMs = nowMs - acceptedMs;
          if (elapsedMs < this.#overdueMs) continue;
          alertKind = "unanswered_timeout";
        } else {
          continue;
        }

        if (this.#overdueStore.hasAlerted(row.message_id, alertKind)) continue;
        due.push({
          ...row,
          source,
          target,
          alertKind,
          elapsedMs,
        });
        if (due.length >= this.#maxAlertsPerTick) break;
      }

      const statusCache = new Map();
      let alerted = 0;
      for (const candidate of due) {
        if (signal?.aborted) break;
        try {
          if (this.#overdueStore.hasAlerted(candidate.message_id, candidate.alertKind)) continue;
          const targetStatus = await this.#safeInspectStatus(candidate.target, signal, statusCache);
          if (signal?.aborted) break;
          if (this.#store.hasReplyEvent(candidate.message_id)) continue;
          const [current] = this.#store.listReplyRequiredCandidates({ ...query, limit: 1, messageId: candidate.message_id });
          if (!current || (current.processing === "done") !== (candidate.alertKind === "done_without_reply")) continue;

          const rootCause = classifyRootCause({
            alertKind: candidate.alertKind,
            processing: current.processing,
            targetStatus,
            createdAt: current.created_at,
            acceptedAt: current.accepted_at,
            acrossMachines: candidate.source.machine_id !== candidate.target.machine_id,
          });
          const text = buildAlertText({
            candidate,
            alertKind: candidate.alertKind,
            elapsedMs: candidate.elapsedMs,
            rootCause,
          });
          const dedupeKey = replyOverdueDedupeKey(candidate.message_id, candidate.alertKind);
          const delivered = await this.#deliverNotice({
            target: candidate.source,
            originalMessageId: candidate.message_id,
            alertKind: candidate.alertKind,
            dedupeKey,
            text,
            signal,
          });
          if (typeof delivered?.message_id === "string"
            && (delivered.accepted === true || delivered.prepared === true || delivered.duplicate === true)) {
            this.#overdueStore.recordAlert({
              messageId: candidate.message_id,
              alertKind: candidate.alertKind,
              alertedAt: new Date(this.#now()).toISOString(),
              alertMessageId: delivered.message_id,
              rootCause: rootCause.code,
            });
            this.#alertsSent += 1;
            alerted += 1;
          }
        } catch {
          this.#reportError("交流核心未能处理一条回复超期提醒。\n");
        }
      }
      return { scanned: rows.length, due: due.length, alerted };
    } catch {
      this.#reportError("交流核心本轮回复超期检查未完成。\n");
      return { scanned: 0, due: 0, alerted: 0, error: "scan_failed" };
    } finally {
      this.#scanning = false;
    }
  }

  getDiagnostics() {
    return {
      enabled_since_at: this.#overdueStore.getEnabledSinceAt(),
      overdue_ms: this.#overdueMs,
      done_grace_ms: this.#doneGraceMs,
      max_age_ms: this.#maxAgeMs,
      last_scan_at: this.#lastScanAt === null ? null : new Date(this.#lastScanAt).toISOString(),
      alerts_sent: this.#alertsSent,
    };
  }
}
