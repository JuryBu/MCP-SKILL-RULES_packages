import { randomUUID } from "node:crypto";
import { createLinkedAbortSignal } from "./abort-signal.mjs";
import { isCatLinkOwnerAdapterId, safeCatLinkOwnerReceipt } from "./adapters/catlink-owner.mjs";
import {
  WINDSURF_AUTH_ERROR_CATEGORIES,
  WINDSURF_PRE_SEND_STAGES,
  isValidJsonRpcErrorCode,
} from "./adapters/windsurf-acp.mjs";
import {
  CoreError,
  assertExactKeys,
  canAccessMessage,
  decodeCursor,
  digest,
  encodeCursor,
  hasTargetPermission,
  identityKey,
  normalizeIdentity,
  normalizeSendInput,
  principalForCaller,
  normalizeTarget,
  requireInteger,
  requireText,
} from "./contracts.mjs";
import { normalizeReplyForwardingRules, planOwnerReplyForward, replyForwardBindingForMessage } from "./reply-forwarding.mjs";
import { ConversationDirectory, normalizeConversationAddress, normalizeHostScope } from "./conversation-directory.mjs";
import { ChannelBindingManager } from "./channel-bindings.mjs";
import { OwnerWindowMessages } from "./owner-window-messages.mjs";
import { ChannelContentReader } from "./channel-content.mjs";
import { batchRecipientNotice, isReplyOverdueNotice, REPLY_OVERDUE_PRINCIPAL_ID } from "./adapters/host-message.mjs";
import { buildConsumptionActivity as buildActivitySummary, projectConsumptionActivity } from "./consumption-activity.mjs";
import { replyOverdueDedupeKey } from "./reply-overdue-monitor.mjs";
import { deriveBatchDedupeKeys, normalizeRecipientsInput, planReplyAllSubMessages, projectBatchSendReceipt, projectVisibilityForRecipient,
  renderPeerRecipientsForReceiver, validateAndDedupeRecipients } from "./multi-recipient.mjs";
import { isAuthorizedBoardPrincipal, isLocalBoardCaller, isLocalPersonalPrincipal, isLocalSharedHostPrincipal, LOCAL_MODEL_HOSTS, normalizeBoardInvocation } from "./board-entry-contract.mjs";

const DELIVERY_RESULTS = new Set(["accepted", "busy", "failed_before_send", "unknown"]);
const DELIVERY_BOUNDARIES = new Set(["accepted", "failed_before_send", "unknown", "expired", "unsupported"]);
const PROCESSING_TERMINALS = new Set(["done", "failed"]);
const WAIT_CONDITIONS = new Set(["reply", "delivery", "processing", "any"]);
const DELIVERY_PAGE_SIZE = 100;
const REPLY_PAGE_SIZE = 25;
const REPLY_EVENT_PAGE_SIZE = 100;
const CODEX_REPLY_RECENT_MS = 60 * 60 * 1000;
const CODEX_REPLY_PASSIVE_GAP_MS = 10000;
const CODEX_REPLY_WAIT_GAP_MS = 1000;
const QQ_REPLY_RECENT_MS = 15 * 60 * 1000;
const QQ_REPLY_PASSIVE_GAP_MS = 5000;
const QQ_REPLY_WAIT_GAP_MS = 1000;
const AG_REPLY_RECENT_MS = 60 * 60 * 1000;
const AG_REPLY_PASSIVE_GAP_MS = 10000;
const AG_REPLY_WAIT_GAP_MS = 1000;
const MAX_RECENT_QQ_DELIVERIES = 128;
const MAX_ACTIVE_QQ_PER_POLL = 16;
const MAX_REPLIED_MESSAGES_CACHE = 8192;
const ADAPTER_ERROR_MESSAGES = {
  catlink_target_invalid: "当前目标不是本机已配置的猫猫连线路线。",
  catlink_bridge_rejected: "猫猫连线拒绝了本次提交，请检查桥接凭据和收件配置；未改用 QQ。",
  catlink_attachment_unavailable: "附件未能通过本机发件目录、类型或大小核验，尚未交给猫猫连线。",
  catlink_receipt_unconfirmed: "猫猫连线的落盘回执尚未确认，请查这笔原投递，不要改走 QQ 重发。",
  codex_control_origin_not_allowed: "Codex 本地控制入口未授权该消息来源或渠道，已确认尚未发出",
  codex_control_target_not_allowed: "Codex 本地控制入口未授权该目标对话，已确认尚未发出",
  codex_control_invalid_delivery: "Codex 本地控制入口拒绝了本次投递参数或来源格式，已确认尚未发出",
  adapter_error: "适配器调用失败，发送结果待核实",
  delivery_timeout: "适配器调用超时，发送结果待核实",
  closed: "交流核心关闭，发送结果待核实",
  invalid_adapter_result: "适配器结果没有对应原投递和准确目标",
  busy: "适配器暂时忙碌，已确认尚未发送",
  failed_before_send: "适配器已确认本次发送尚未发生",
  unknown: "适配器尚未确认本次发送结果",
  unavailable: "适配器暂时不可用",
  rate_limited: "适配器暂时受到请求限制",
  relay_rate_limited: "跨机中继暂时达到频率限制，已保留原消息自动退避重试",
  pending_capacity: "跨机文件包中继队列暂满，已保留原消息自动退避重试",
  relay_transport_busy: "跨机中继通道暂时繁忙，已确认尚未发出并自动退避重试",
  relay_frame_too_large: "跨机消息超出文本单帧长度上限且未启用文件包通道，已确认尚未发出",
  bundle_transport_unavailable: "跨机文件包通道未启用，无法发送附件或超长正文，已确认尚未发出",
  relay_file_route_denied: "跨机文件包路线未获授权，已确认尚未发出",
  relay_file_caller_denied: "当前调用方或附件路径未通过跨机文件包白名单校验，已确认尚未发出",
  relay_file_request_invalid: "跨机文件包请求参数无效，已确认尚未发出",
  relay_file_body_invalid: "跨机文件包正文校验失败，已确认尚未发出",
  relay_file_id_conflict: "跨机文件包标识与已有请求冲突，已确认尚未发出",
  relay_bundle_too_large: "跨机文件包超出单包体积限制，已确认尚未发出",
  relay_bundle_file_count: "跨机文件包附件数量超出上限，已确认尚未发出",
  relay_route_not_found: "未找到通往目标机器的有效跨机中继路线，已确认尚未发出",
  relay_route_ambiguous: "通往目标机器的中继路线不唯一，已确认尚未发出",
  relay_route_drain_expired: "原中继群排空期已过，已确认尚未发出",
  relay_route_changed: "跨机中继路线已变化，已确认尚未发出",
  relay_dedupe_conflict: "跨机去重键与已有请求不一致，已确认尚未发出",
  relay_recipient_disclosure_blocked: "当前中继路线未允许公开同批收件人名单，已确认尚未发出",
  invalid_input: "跨机发送参数或附件路径无效，已确认尚未发出",
  unsupported_op: "当前对端或跨机路线暂不支持该操作，已确认尚未发出",
  forbidden: "适配器没有执行授权",
  unsupported: "适配器暂不支持该操作",
};
const ADAPTER_EVIDENCE_KINDS = new Set(["simulated", "transport", "receipt", "query"]);

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function registryValues(registry) {
  if (registry instanceof Map) return [...registry.values()];
  if (Array.isArray(registry)) return registry;
  return Object.values(registry ?? {});
}

function lookupAdapter(adapters, adapterId) {
  if (adapters instanceof Map) return adapters.get(adapterId);
  return Object.hasOwn(adapters, adapterId) ? adapters[adapterId] : null;
}

function adapterError(code) {
  const safeCode = typeof code === "string" && Object.hasOwn(ADAPTER_ERROR_MESSAGES, code) ? code : "adapter_error";
  return { code: safeCode, message: ADAPTER_ERROR_MESSAGES[safeCode] };
}

function withCloudFallbackExhausted(error, outcome) {
  const followUp = outcome === "unknown" ? "本次发送结果仍待核实，请沿原消息查询，不要重发。" : error.message;
  return { ...error, cloud_fallback_exhausted: true, message: `本次跨机云中转和 QQ 后备均未能完成发送。${followUp}` };
}

function unknownOutcome(delivery, code) {
  return { outcome: "unknown", delivery_id: delivery.delivery_id, target_key: delivery.target_key, error: adapterError(code) };
}

function safeOwnerRoute(value, targetKey) {
  try {
    if (!value || value.target_key !== targetKey) return null;
    return { route_key: requireText(value.route_key, "reply_route_key", 256), conversation_id: requireText(value.conversation_id, "reply_route_conversation", 256), target_key: targetKey, generation: requireInteger(value.generation, "reply_route_generation", 1) };
  } catch {
    return null;
  }
}

function hasObservablePartialQqReceipt(delivery) {
  return delivery?.target_snapshot?.host === "qq"
    && delivery.status === "unknown"
    && delivery.evidence?.evidence?.partial_delivery === true
    && delivery.evidence?.evidence?.native_receipt?.provider === "napcat_owner"
    && delivery.evidence?.evidence?.native_receipt?.verified === true
    && delivery.evidence?.evidence?.native_receipt?.state_persisted === true
    && Boolean(delivery.evidence?.evidence?.native_receipt?.reply_route);
}

function isReplyObservableDelivery(delivery) {
  return Boolean(delivery && !isCatLinkOwnerAdapterId(delivery.target_snapshot?.adapter_id)
    && (delivery.status === "accepted" || hasObservablePartialQqReceipt(delivery)));
}

function safeAdapterOutcome(result, delivery, method, message, { requestStarted = false } = {}) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return unknownOutcome(delivery, "invalid_adapter_result");
  const outcome = result.outcome;
  if (!DELIVERY_RESULTS.has(outcome) || result.delivery_id !== delivery.delivery_id || result.target_key !== delivery.target_key) {
    return unknownOutcome(delivery, "invalid_adapter_result");
  }
  if (method === "deliver" && delivery.target_snapshot?.host === "windsurf" && requestStarted === true) {
    if (outcome === "busy" || outcome === "failed_before_send" || result.evidence?.request_sent === false) {
      return unknownOutcome(delivery, "invalid_adapter_result");
    }
  }
  if (method === "deliver" && delivery.target_snapshot?.host === "qq" && requestStarted
    && result.error?.reason_code === "qq_onebot_not_ready") {
    return unknownOutcome(delivery, "invalid_adapter_result");
  }
  const evidence = { operation: method };
  const suppliedEvidence = result.evidence;
  const kind = suppliedEvidence?.kind;
  if (ADAPTER_EVIDENCE_KINDS.has(kind)) evidence.kind = kind;
  if ((["codex", "windsurf"].includes(delivery.target_snapshot?.host) && outcome === "busy"
    || delivery.target_snapshot?.adapter_id === "core-remote-relay" && (outcome === "busy" || outcome === "failed_before_send"))
    && kind === "receipt" && suppliedEvidence.request_sent === false) {
    evidence.request_sent = false;
  }
  if (delivery.target_snapshot?.host === "windsurf" && kind === "receipt") {
    if (suppliedEvidence.connector_id === "devin-cli") evidence.connector_id = "devin-cli";
    if (typeof suppliedEvidence.connection_id === "string" && suppliedEvidence.connection_id.length <= 128) evidence.connection_id = suppliedEvidence.connection_id;
    if (Number.isSafeInteger(suppliedEvidence.protocol_version) && suppliedEvidence.protocol_version >= 2) evidence.protocol_version = suppliedEvidence.protocol_version;
    if (method === "deliver" && outcome === "busy" && suppliedEvidence.request_sent === false
      && typeof suppliedEvidence.pre_send_stage === "string"
      && WINDSURF_PRE_SEND_STAGES.includes(suppliedEvidence.pre_send_stage)) {
      evidence.pre_send_stage = suppliedEvidence.pre_send_stage;
      if (evidence.pre_send_stage === "authenticate") {
        if (typeof suppliedEvidence.auth_error_category === "string"
          && WINDSURF_AUTH_ERROR_CATEGORIES.includes(suppliedEvidence.auth_error_category)) {
          evidence.auth_error_category = suppliedEvidence.auth_error_category;
        }
        if (isValidJsonRpcErrorCode(suppliedEvidence.rpc_error_code)) {
          evidence.rpc_error_code = suppliedEvidence.rpc_error_code;
        }
      }
    }
  }
  const observedAt = suppliedEvidence?.observed_at;
  if (typeof observedAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(observedAt) && Number.isFinite(Date.parse(observedAt))) {
    evidence.observed_at = new Date(observedAt).toISOString();
  }
  const retryAfterMs = suppliedEvidence?.retry_after_ms;
  if (Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0 && retryAfterMs <= 45000) evidence.retry_after_ms = retryAfterMs;
  const nativeReceipt = suppliedEvidence?.native_receipt;
  if (outcome === "accepted" && isCatLinkOwnerAdapterId(delivery.target_snapshot?.adapter_id)) {
    const receipt = delivery.target_snapshot?.host === "qq" && kind === "receipt"
      ? safeCatLinkOwnerReceipt(nativeReceipt, delivery.message_id, delivery.delivery_id)
      : null;
    if (!receipt) return unknownOutcome(delivery, "invalid_adapter_result");
    evidence.native_receipt = receipt;
  }
  const isConfirmedPartialAttachmentUnknown = outcome === "unknown"
    && method === "deliver"
    && suppliedEvidence?.partial_delivery === true
    && Array.isArray(message?.envelope?.attachment_refs)
    && message.envelope.attachment_refs.length > 0;
  if ((outcome === "accepted" || isConfirmedPartialAttachmentUnknown) && delivery.target_snapshot?.host === "qq" && kind === "receipt"
    && nativeReceipt?.provider === "napcat_owner" && nativeReceipt.verified === true && nativeReceipt.state_persisted === true
    && typeof nativeReceipt.message_id === "string" && /^-?[1-9]\d{0,19}$/.test(nativeReceipt.message_id)) {
    if (isConfirmedPartialAttachmentUnknown) evidence.partial_delivery = true;
    evidence.native_receipt = { provider: "napcat_owner", message_id: nativeReceipt.message_id, verified: true, state_persisted: true };
    const route = safeOwnerRoute(nativeReceipt.reply_route, delivery.target_snapshot.conversation_id);
    if (route) evidence.native_receipt.reply_route = route;
    if (Array.isArray(nativeReceipt.attachments) && nativeReceipt.attachments.length <= 32) {
      const cleaned = [];
      for (const item of nativeReceipt.attachments) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        if (!Number.isSafeInteger(item.index) || item.index < 0 || item.index >= 32
          || typeof item.file_name !== "string" || !item.file_name.trim() || item.file_name.length > 255
          || !Number.isSafeInteger(item.file_bytes) || item.file_bytes < 1
          || typeof item.message_id !== "string" || !/^-?[1-9]\d{0,19}$/.test(item.message_id)
          || item.verified !== true || typeof item.deduped !== "boolean") continue;
        cleaned.push({
          index: item.index,
          file_name: item.file_name,
          file_bytes: item.file_bytes,
          ...(typeof item.sha256 === "string" && /^[a-f0-9]{64}$/iu.test(item.sha256) ? { sha256: item.sha256.toLowerCase() } : {}),
          message_id: item.message_id,
          ...(typeof item.file_id === "string" && item.file_id.trim() && item.file_id.length <= 512 ? { file_id: item.file_id } : {}),
          verified: true,
          deduped: item.deduped,
        });
      }
      if (cleaned.length || isConfirmedPartialAttachmentUnknown) evidence.native_receipt.attachments = cleaned;
    } else if (isConfirmedPartialAttachmentUnknown) {
      evidence.native_receipt.attachments = [];
    }
  }
  const normalized = { outcome, delivery_id: delivery.delivery_id, target_key: delivery.target_key, evidence };
  const suppliedError = result.error;
  if (suppliedError !== undefined && suppliedError !== null) normalized.error = adapterError(suppliedError?.code);
  else if (outcome !== "accepted") normalized.error = adapterError(outcome);
  const route = delivery.target_snapshot;
  if (route?.host === "qq" && route.adapter_id !== "core-remote-relay"
    && method === "deliver" && outcome === "busy" && !requestStarted
    && suppliedError?.code === "unavailable" && suppliedError.reason_code === "qq_onebot_not_ready"
    && suppliedError.cloud_fallback_exhausted !== true
    && kind === "transport" && suppliedEvidence.request_sent === false
    && suppliedError.request_sent !== true && suppliedEvidence.outcome_unknown !== true
    && suppliedError.outcome_unknown !== true) {
    normalized.error.reason_code = "qq_onebot_not_ready";
    normalized.error.message = "本机 QQ/OneBot 当前不可用，这条 QQ 消息本次未发出，仍在原队列。给 QQ 联系人（含主人私聊）发信需等本机 NapCat 恢复；若要联系另一台机器上的维护对话，请用交流核心跨机直信，已启用云中转时默认走云。";
    evidence.request_sent = false;
  }
  if (route?.adapter_id === "core-remote-relay" && normalized.error && outcome !== "accepted"
    && suppliedError?.cloud_fallback_exhausted === true) {
    normalized.error = withCloudFallbackExhausted(normalized.error, outcome);
  }
  return normalized;
}

function safeOwnerReplySource(result, target, delivery) {
  const source = result.native_source;
  const receipt = delivery?.evidence?.evidence?.native_receipt;
  const route = source?.route;
  const event = source?.event;
  const capturedRoute = safeOwnerRoute(receipt?.reply_route, target.conversation_id);
  if (source?.provider !== "napcat_owner" || receipt?.provider !== "napcat_owner" || receipt.verified !== true || receipt.state_persisted !== true
    || typeof receipt.message_id !== "string" || !/^-?[1-9]\d{0,19}$/.test(receipt.message_id)
    || !capturedRoute || source.original_qq_message_id !== receipt.message_id || route?.target_key !== target.conversation_id
    || route.route_key !== capturedRoute.route_key || route.conversation_id !== capturedRoute.conversation_id || route.generation !== capturedRoute.generation
    || event?.message_id !== result.native_message_id || event?.message_seq !== result.source_step_index
    || event?.quoted_message_id !== receipt.message_id || typeof event.sender_id !== "string" || !/^[1-9]\d{0,19}$/.test(event.sender_id)
    || typeof result.native_message_id !== "string" || !/^-?[1-9]\d{0,19}$/.test(result.native_message_id)) return null;
  return {
    provider: "napcat_owner",
    route: { route_key: requireText(route.route_key, "reply_route_key", 256), conversation_id: requireText(route.conversation_id, "reply_route_conversation", 256), target_key: target.conversation_id, generation: requireInteger(route.generation, "reply_route_generation", 1) },
    original_qq_message_id: receipt.message_id,
    event: { event_id: requireText(event.event_id, "reply_event_id", 256), message_id: result.native_message_id, message_seq: result.source_step_index, quoted_message_id: receipt.message_id, sender_id: event.sender_id },
  };
}

function safeObservedReply(result, target, delivery) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  try {
    const { native_message_id, text, source_step_index, native_conversation_id, native_turn_id, native_trajectory_id, cascade_id, trajectory_id } = result;
    const conversationId = native_conversation_id === undefined ? cascade_id : native_conversation_id;
    if (conversationId !== target.conversation_id || (cascade_id !== undefined && cascade_id !== conversationId)) return null;
    const trajectoryId = native_trajectory_id ?? trajectory_id;
    if (native_trajectory_id !== undefined && native_trajectory_id !== null && trajectory_id !== undefined && trajectory_id !== null
      && native_trajectory_id !== trajectory_id) return null;
    const ownerSource = target.host === "qq" ? safeOwnerReplySource(result, target, delivery) : null;
    if (target.host === "qq" && !ownerSource) return null;
    return {
      native_message_id: requireText(native_message_id, "native_message_id", 256),
      text: requireText(text, "text"),
      source_step_index: requireInteger(source_step_index, "source_step_index"),
      native_conversation_id: conversationId,
      ...(native_turn_id === undefined || native_turn_id === null ? {} : { native_turn_id: requireText(native_turn_id, "native_turn_id", 256) }),
      ...(trajectoryId === undefined || trajectoryId === null ? {} : { native_trajectory_id: requireText(trajectoryId, "native_trajectory_id", 256) }),
      ...(cascade_id === undefined ? {} : { cascade_id }),
      ...(trajectory_id === undefined || trajectory_id === null ? {} : { trajectory_id: trajectoryId }),
      ...(ownerSource ? { native_source: ownerSource } : {}),
    };
  } catch {
    return null;
  }
}

class HostReplyPacer {
  constructor(now, { recentMs, passiveGapMs, waitGapMs, waiters } = {}) {
    this.now = now;
    this.recentMs = recentMs;
    this.waiters = waiters ?? new WeakSet();
    this.reading = new Set();
    this.passive = { cursor: null, cohortBefore: null, reading: false, nextAt: 0, gap: passiveGapMs };
    this.waiting = { cursor: null, reading: false, nextAt: 0, gap: waitGapMs };
  }

  begin() {
    const now = this.now();
    return { now, passive: { lane: this.passive, used: false }, waiting: { lane: this.waiting, used: false } };
  }

  available(pass) {
    return !pass.used && !pass.lane.reading && pass.lane.nextAt <= this.now();
  }

  activelyWaiting(listeners) {
    for (const listener of listeners) if (this.waiters.has(listener)) return true;
    return false;
  }

  isOld(pass, message, delivery, activityAtMs) {
    const referenceAt = Number.isFinite(activityAtMs) ? activityAtMs : Date.parse(delivery.updated_at ?? delivery.created_at);
    return message.envelope.reply_required !== true && Number.isFinite(referenceAt)
      && pass.now - referenceAt > this.recentMs;
  }

  claim(pass, deliveryId) {
    if (!this.available(pass) || pass.lane.cursor !== null && deliveryId <= pass.lane.cursor) return null;
    pass.used = true;
    pass.lane.cursor = deliveryId;
    pass.lane.reading = true;
    return pass.lane;
  }

  reserve(pass, message, delivery, listeners = [], activityAtMs) {
    const deliveryId = delivery.delivery_id;
    if (this.reading.has(deliveryId)) return null;
    let lane = null;
    const referenceAt = Number.isFinite(activityAtMs) ? activityAtMs : Date.parse(delivery.updated_at ?? delivery.created_at);
    if (this.isOld(pass, message, delivery, referenceAt)) {
      if (this.activelyWaiting(listeners)) lane = this.claim(pass.waiting, deliveryId);
      const cohort = this.passive.cohortBefore ?? pass.now - this.recentMs;
      if (lane === null && referenceAt <= cohort) {
        lane = this.claim(pass.passive, deliveryId);
        if (lane !== null) lane.cohortBefore = cohort;
      }
      if (lane === null) return null;
    }
    this.reading.add(deliveryId);
    for (const listener of listeners) this.waiters.delete(listener);
    return () => {
      this.reading.delete(deliveryId);
      if (lane !== null) {
        lane.reading = false;
        lane.nextAt = this.now() + lane.gap;
      }
    };
  }

  finish(pass, scanned) {
    if (scanned && this.available(pass.passive)) {
      this.passive.cursor = null;
      this.passive.cohortBefore = null;
    }
  }
}

export class CommunicationCore {
  #boardEntry;
  #boardNotifyAuthorized = false;
  #eventEntry;
  #eventNotifyAuthorized = false;
  #catLinkOwnerTargets;
  #localMachineId;
  #replyOverdueEnabled;

  constructor({ store, targets, principals, adapters, catLinkOwnerTargets = new Map(), replyForwarding = [], conversationRoutes = [], channelWindows = [], ownerWindowSources = [], downloadLedger, channelDownloadFailure = false, statusProvider, hostContentProvider, automaticReplyForwarding = [], autoCompleteOnReply = false, localMachineId, replyOverdueEnabled = true, now = () => Date.now(), deliveryTimeoutMs = 5000, maxConcurrent = 2, qqReplyRecentMs = QQ_REPLY_RECENT_MS }) {
    this.store = store;
    this.targets = targets ?? [];
    this.#catLinkOwnerTargets = new Map(catLinkOwnerTargets);
    this.principals = principals ?? [];
    for (const principal of registryValues(this.principals)) {
      if (principal?.id === "system:board-notifier" || principal?.id === "system:event-notifier"
        || principal?.id === REPLY_OVERDUE_PRINCIPAL_ID
        || (typeof principal?.id === "string" && principal.id.startsWith("relay-peer:"))) {
        throw new CoreError("invalid_config", "来源标识不得使用核心保留前缀");
      }
    }
    this.adapters = adapters ?? {};
    this.directory = conversationRoutes.length ? new ConversationDirectory({ store, targets: registryValues(this.targets), routes: conversationRoutes }) : null;
    this.statusProvider = statusProvider;
    this.#localMachineId = localMachineId;
    this.#replyOverdueEnabled = replyOverdueEnabled === true;
    this.hostContentProvider = hostContentProvider;
    this.addressBook = null;
    this.relayAcknowledgements = null;
    this.automaticReplyForwarding = automaticReplyForwarding;
    this.autoCompleteOnReply = autoCompleteOnReply === true;
    this.channelBindings = new ChannelBindingManager({ store, windows: channelWindows, resolveCallerTarget: principal => this.directory
      ? this.directory.byIdentity(principal.identity) : this.resolveAddress(principal, principal.identity) });
    this.ownerWindows = new OwnerWindowMessages({ core: this, sources: ownerWindowSources });
    const channelAdapters = this.adapters instanceof Map ? this.adapters : new Map(Object.entries(this.adapters));
    this.createChannelHistoryFallback = () => new ChannelContentReader({ sources: ownerWindowSources, adapters: channelAdapters, now });
    this.channelContent = new ChannelContentReader({ sources: ownerWindowSources, adapters: channelAdapters, now, downloadLedger });
    this.channelDownloadsAvailable = !channelDownloadFailure;
    this.channelHistoryFallback = channelDownloadFailure ? this.channelContent : null;
    this.replyForwarding = Array.isArray(replyForwarding) && replyForwarding.length === 0 ? []
      : normalizeReplyForwardingRules({ rules: replyForwarding, targets: registryValues(this.targets), principals: registryValues(this.principals) });
    this.replyForwardPrincipals = this.replyForwarding.map(rule => ({
      id: rule.principal_id,
      identity: normalizeIdentity(rule.from_target),
      allowed_targets: [rule.to_target.binding_id],
      origin_kinds: ["human_message"],
    }));
    this.now = now;
    this.qqReplyRecentMs = requireInteger(qqReplyRecentMs, "qqReplyRecentMs", 1, 2147483647);
    const replyWaiters = new WeakSet();
    this.replyWaiters = replyWaiters;
    this.replyPacers = new Map([
      ["codex", new HostReplyPacer(() => this.nowMs(), { recentMs: CODEX_REPLY_RECENT_MS, passiveGapMs: CODEX_REPLY_PASSIVE_GAP_MS, waitGapMs: CODEX_REPLY_WAIT_GAP_MS, waiters: replyWaiters })],
      ["qq", new HostReplyPacer(() => this.nowMs(), { recentMs: this.qqReplyRecentMs, passiveGapMs: QQ_REPLY_PASSIVE_GAP_MS, waitGapMs: QQ_REPLY_WAIT_GAP_MS, waiters: replyWaiters })],
      ["antigravity", new HostReplyPacer(() => this.nowMs(), { recentMs: AG_REPLY_RECENT_MS, passiveGapMs: AG_REPLY_PASSIVE_GAP_MS, waitGapMs: AG_REPLY_WAIT_GAP_MS, waiters: replyWaiters })],
    ]);
    this.codexReplies = this.replyPacers.get("codex");
    this.recentQqDeliveries = new Map();
    this.recentQqEnqueuedSeq = new Map();
    this.recentQqSeq = 0;
    this.qqCheckTick = 0;
    this.qqLastCheckedTick = new Map();
    this.agedQqCursor = null;
    this.agedQqCohortBefore = null;
    this.agedQqPreempted = new Set();
    this.agedQqLastWasPreempt = false;
    this.activeTxRecentQq = null;
    this.repliedMessages = new Set();
    this.repliedOwnerEventIds = new Map();
    this.deliveryTimeoutMs = requireInteger(deliveryTimeoutMs, "deliveryTimeoutMs", 1, 2147483647);
    this.maxConcurrent = requireInteger(maxConcurrent, "maxConcurrent", 1);
    this.closed = false;
    this.started = false;
    this.startPromise = null;
    this.closePromise = null;
    this.dispatchPromise = null;
    this.replyPollPromise = null;
    this.replyInvocations = new Set();
    this.backgroundError = null;
    this.jobs = new Map();
    this.queue = [];
    this.activeCount = 0;
    this.controllers = new Set();
    this.waiters = new Map();
  }

  assertOpen() {
    if (this.closed) throw new CoreError("closed", "交流核心已关闭");
  }

  nowMs() {
    const value = this.now();
    const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(ms)) throw new CoreError("invalid_input", "时钟时间无效");
    return ms;
  }

  timestamp() {
    return new Date(this.nowMs()).toISOString();
  }

  principal(context, caller, { remember = true } = {}) {
    this.assertOpen();
    const principalId = requireText(context?.principal_id, "principal_id", 128);
    const matches = [...registryValues(this.principals), ...this.replyForwardPrincipals].filter(principal => principal.id === principalId);
    if (matches.length !== 1) throw new CoreError("unauthorized", "当前连接没有唯一有效的来源授权");
    const principal = matches[0];
    const effective = principalForCaller(principal, caller);
    if (remember && principal.caller_scope) this.directory?.rememberCaller(effective.identity);
    if (context.shared_facade === true) {
      return { ...effective, shared_facade_request: true };
    }
    return effective;
  }

  attachAddressBook(options) {
    if (this.addressBook) throw new CoreError("invalid_config", "通讯录已经接入");
    const machineId = requireText(options.machineId, "本机标识", 128);
    this.addressBook = this.store.openAddressBook({
      ...options,
      machineId,
      now: () => this.timestamp(),
      readInbound: (actor, id) => {
        const message = this.store.getMessage(id);
        const sender = message?.envelope?.caller;
        const recipient = message?.envelope?.target;
        if (message?.delivery_status !== "accepted" ||
          message.target_key !== identityKey(actor) || !sender || !recipient ||
          identityKey(sender) !== message.source_key || identityKey(recipient) !== message.target_key) return null;
        let trustedSender = message.source_identity_verified === true;
        if (!trustedSender && message.relay_inbound !== true
          && message.envelope?.origin?.kind === "agent_message" && LOCAL_MODEL_HOSTS.has(sender.host)
          && message.principal_id !== "system:board-notifier" && message.principal_id !== "system:event-notifier") {
          const matches = registryValues(this.principals).filter(p => p.id === message.principal_id);
          if (matches.length === 1) {
            const matched = matches[0];
            if (isLocalSharedHostPrincipal(matched, machineId)
              && sender.machine_id === machineId
              && sender.host === matched.caller_scope.host
              && sender.surface === matched.caller_scope.surface) {
              trustedSender = true;
            } else if (!matched.caller_scope
              && matched.identity?.machine_id === machineId
              && LOCAL_MODEL_HOSTS.has(matched.identity?.host)
              && identityKey(matched.identity) === message.source_key) {
              trustedSender = true;
            }
          }
        }
        if (!trustedSender) return null;
        return { message_id: id, sender: normalizeIdentity(sender), recipient: normalizeIdentity(recipient), source_verified: true };
      },
    });
    this.addressBookMachineId = machineId;
  }

  attachRelayAcknowledgements({ onReady } = {}) {
    if (this.relayAcknowledgements || (onReady !== undefined && typeof onReady !== "function")) {
      throw new CoreError("invalid_config", "跨机回执入口已配置或参数无效");
    }
    this.relayAcknowledgements = this.store.openRelayAcknowledgements({ now: () => this.nowMs() });
    this.relayAcknowledgementReady = onReady;
    return this.relayAcknowledgements;
  }

  attachBoardEntry({ invoke, principalIds } = {}) {
    this.assertOpen();
    if (this.#boardEntry || !this.addressBook || typeof invoke !== "function" ||
      !Array.isArray(principalIds) || principalIds.length < 1 || principalIds.length > 256) {
      throw new CoreError("invalid_config", "交流板入口需要本机通讯录和唯一的引擎");
    }
    const allowed = new Set(principalIds);
    const principals = registryValues(this.principals);
    if (allowed.size !== principalIds.length || principalIds.some(id => typeof id !== "string" ||
      !principals.some(principal => principal.id === id && isAuthorizedBoardPrincipal(principal, this.addressBookMachineId)))) {
      throw new CoreError("invalid_config", "交流板只可授权已登记的本机对话或宿主连接");
    }
    const lifetime = new AbortController();
    const detach = () => {
      if (this.#boardEntry === entry) this.#boardEntry = undefined;
      lifetime.abort(new CoreError("server_closed", "交流板入口正在关闭"));
      return Promise.allSettled(entry.pending);
    };
    const entry = { invoke, allowed, detach, signal: lifetime.signal, pending: new Set() };
    this.#boardEntry = entry;
    this.#boardNotifyAuthorized = true;
    return detach;
  }

  canUseBoardTool(principalId) {
    if (!this.#boardEntry?.allowed.has(principalId)) return false;
    const matches = registryValues(this.principals).filter(principal => principal.id === principalId);
    return matches.length === 1 && isAuthorizedBoardPrincipal(matches[0], this.addressBookMachineId);
  }

  board(context, input) {
    const entry = this.#boardEntry;
    if (!entry) throw new CoreError("board_unavailable", "本机交流板尚未启用");
    const principal = this.principal(context, input?.caller, { remember: false });
    if (!entry.allowed.has(principal.id) || !isLocalBoardCaller(principal, this.addressBookMachineId)) {
      throw new CoreError("caller_unverified", "当前连接未获本机交流板授权");
    }
    const linked = createLinkedAbortSignal({ signals: [context?.signal, entry.signal] });
    const { signal } = linked;
    let invocation;
    try {
      if (signal.aborted) throw new CoreError("request_cancelled", "交流板请求已取消");
      invocation = normalizeBoardInvocation(input, principal, this.addressBook, this.addressBookMachineId);
    } catch (error) {
      linked.cleanup();
      throw error;
    }
    const boardReadDataBudgetBytes = context?.boardReadDataBudgetBytes;
    const pending = Promise.resolve().then(() => {
      if (signal.aborted) throw new CoreError("request_cancelled", "交流板请求已取消");
      if (invocation.action === "read" && boardReadDataBudgetBytes !== undefined) {
        return entry.invoke({ ...invocation, signal, boardReadDataBudgetBytes });
      }
      return entry.invoke({ ...invocation, signal });
    });
    entry.pending.add(pending);
    const clear = () => {
      entry.pending.delete(pending);
      linked.cleanup();
    };
    pending.then(clear, clear);
    return pending;
  }

  attachEventEntry({ invoke, principalIds, listAddressBookEntries } = {}) {
    this.assertOpen();
    if (this.#eventEntry || !this.addressBook || typeof invoke !== "function" ||
      !Array.isArray(principalIds) || principalIds.length < 1 || principalIds.length > 256) {
      throw new CoreError("invalid_config", "事件订阅入口需要本机通讯录和唯一的引擎");
    }
    const allowed = new Set(principalIds);
    const principals = registryValues(this.principals);
    if (allowed.size !== principalIds.length || principalIds.some(id => typeof id !== "string" ||
      !principals.some(principal => principal.id === id && isAuthorizedBoardPrincipal(principal, this.addressBookMachineId)))) {
      throw new CoreError("invalid_config", "事件订阅只可授权已登记的本机对话或宿主连接");
    }
    const lifetime = new AbortController();
    const detach = () => {
      if (this.#eventEntry === entry) {
        this.#eventEntry = undefined;
        this.addressBook?.setSubscriptionListProvider?.(null);
      }
      lifetime.abort(new CoreError("server_closed", "事件订阅入口正在关闭"));
      return Promise.allSettled(entry.pending);
    };
    const entry = { invoke, allowed, detach, signal: lifetime.signal, pending: new Set() };
    this.#eventEntry = entry;
    this.#eventNotifyAuthorized = true;
    if (typeof listAddressBookEntries === "function") {
      this.addressBook.setSubscriptionListProvider(listAddressBookEntries);
    }
    return detach;
  }

  canUseEventTool(principalId) {
    if (!this.#eventEntry?.allowed.has(principalId)) return false;
    const matches = registryValues(this.principals).filter(principal => principal.id === principalId);
    return matches.length === 1 && isAuthorizedBoardPrincipal(matches[0], this.addressBookMachineId);
  }

  events(context, input) {
    const entry = this.#eventEntry;
    if (!entry) throw new CoreError("events_unavailable", "本机事件订阅尚未启用");
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new CoreError("invalid_input", "事件工具参数必须是对象");
    }
    const principal = this.principal(context, input.caller, { remember: false });
    if (!entry.allowed.has(principal.id) || !isLocalBoardCaller(principal, this.addressBookMachineId)) {
      throw new CoreError("caller_unverified", "当前连接未获本机事件订阅授权");
    }
    const linked = createLinkedAbortSignal({ signals: [context?.signal, entry.signal] });
    const { signal } = linked;
    if (signal.aborted) {
      linked.cleanup();
      throw new CoreError("request_cancelled", "事件请求已取消");
    }
    const pending = Promise.resolve().then(() => {
      if (signal.aborted) throw new CoreError("request_cancelled", "事件请求已取消");
      return entry.invoke(
        {
          principal,
          callerIdentity: principal.identity,
          signal,
          ...(context?.eventTrace ? { eventTrace: context.eventTrace } : {}),
        },
        { ...input, caller: principal.identity },
      );
    });
    entry.pending.add(pending);
    const clear = () => {
      entry.pending.delete(pending);
      linked.cleanup();
    };
    pending.then(clear, clear);
    return pending;
  }

  attachMessageBatches({ machineId }) {
    if (this.messageBatches) throw new CoreError("invalid_config", "群发入口已经接入");
    this.batchMachineId = requireText(machineId, "本机标识", 128);
    this.messageBatches = this.store.openMessageBatches();
  }

  contactAccess(principal) {
    if (!this.addressBook) throw new CoreError("contacts_unavailable", "本机通讯录尚未启用");
    if (principal.identity.machine_id !== this.addressBookMachineId) {
      throw new CoreError("forbidden", "只可查看当前所属机器的通讯录", { expose_message: true, reason_code: "contacts_machine_mismatch" });
    }
    return isLocalPersonalPrincipal(principal, this.addressBookMachineId);
  }

  contactForCaller(principal, alias) {
    const entry = this.contactAccess(principal) ? this.addressBook.resolve(principal, alias) : this.addressBook.resolveShared(alias);
    if (entry.entry_kind === "board") throw new CoreError("board_not_direct_target", "请使用交流板入口，板子不能作为对话收件人");
    return entry;
  }

  resolveDisplayName(receiverIdentity, peerAddress) {
    const receiver = normalizeIdentity(receiverIdentity);
    const peer = normalizeIdentity(peerAddress);
    const name = receiver.machine_id === this.addressBookMachineId ? this.addressBook?.resolveDisplayName(receiver, peer) : undefined;
    return name ?? [peer.machine_id, peer.host, peer.conversation_id].join("/");
  }

  contacts(context, input) {
    const fields = new Map([
      ["list", ["include_machine_routes", "group", "expand_groups"]], ["get", ["contact"]], ["save", ["alias", "target", "note"]],
      ["set_note", ["contact", "note"]], ["rename", ["contact", "alias", "note"]],
      ["save_sender", ["message_id", "alias", "note"]], ["remove", ["contact"]],
    ]).get(input?.action);
    if (!fields) throw new CoreError("invalid_input", "通讯录操作无效");
    assertExactKeys(input, ["caller", "action", ...fields], "通讯录");
    const principal = this.principal(context, input.caller, { remember: false });
    const personal = this.contactAccess(principal);
    if (input.action === "list") return personal ? this.addressBook.list(principal, input) : this.addressBook.listShared(input);
    if (input.action === "get") {
      return personal
        ? this.addressBook.resolve(principal, input.contact, { allowGroup: true })
        : this.addressBook.resolveShared(input.contact, { allowGroup: true });
    }
    if (!personal) throw new CoreError("caller_unverified", "当前入口仅能查看共有通讯录");
    if (input.action === "save") return this.addressBook.saveAddress(principal, input);
    if (input.action === "save_sender") return this.addressBook.saveSender(principal, input);
    if (input.action === "set_note") return this.addressBook.setNote(principal, input);
    if (input.action === "rename") return this.addressBook.rename(principal, input);
    return this.addressBook.remove(principal, input.contact);
  }

  target(bindingId) {
    requireText(bindingId, "binding_id", 128);
    if (this.directory) return this.directory.byBinding(bindingId);
    const matches = registryValues(this.targets).filter(target => target.binding_id === bindingId);
    if (matches.length !== 1) throw new CoreError("target_not_found", "目标绑定不存在或存在歧义");
    return normalizeTarget(matches[0]);
  }

  authorizedMessage(principal, messageId) {
    requireText(messageId, "message_id", 256);
    const message = this.store.getMessage(messageId);
    if (!message) throw new CoreError("message_not_found", "消息不存在");
    if (!canAccessMessage(principal, message)) {
      throw new CoreError("forbidden", "当前对话不是该消息的发送方或接收方，无权访问该消息", { expose_message: true, reason_code: "message_access_denied" });
    }
    return message;
  }

  result(messageId) {
    const message = this.store.getMessage(messageId);
    if (message?.batch_meta && Object.hasOwn(message.batch_meta, "recipient_labels")) {
      const { recipient_labels: privateLabels, ...publicMetadata } = message.batch_meta;
      message.batch_meta = publicMetadata;
    }
    const relayed = this.remoteRelay?.observation(message);
    return copy({
      message,
      delivery: this.store.getDeliveryForMessage(messageId),
      next_cursor: encodeCursor(messageId, 0),
      ...(relayed ? { remote_delivery: relayed } : {}),
    });
  }

  transaction(callback) {
    const changed = new Set();
    let relayAckStaged = false;
    const prevTxRecentQq = this.activeTxRecentQq;
    const pendingRecentQq = prevTxRecentQq ?? [];
    this.activeTxRecentQq = pendingRecentQq;
    let result;
    try {
      result = this.store.transaction(() => callback((messageId, kind, data = {}) => {
        const event = this.store.appendEvent(messageId, kind, copy(data));
        if (kind === "processing" && this.relayAcknowledgements?.stageProcessing(messageId, data.processing)) relayAckStaged = true;
        changed.add(messageId);
        return event;
      }));
    } finally {
      this.activeTxRecentQq = prevTxRecentQq;
    }
    if (!prevTxRecentQq && pendingRecentQq.length) {
      for (const entry of pendingRecentQq) this.rememberRecentQqDelivery(entry.deliveryId, entry.acceptedAtMs);
    }
    if (relayAckStaged && this.relayAcknowledgementReady && !this.relayAcknowledgementSignalPending) {
      this.relayAcknowledgementSignalPending = true;
      queueMicrotask(() => {
        this.relayAcknowledgementSignalPending = false;
        if (this.closed) return;
        Promise.resolve().then(() => this.relayAcknowledgementReady()).catch(error => { this.relayAcknowledgementSignalError = error; });
      });
    }
    for (const messageId of changed) {
      for (const notify of [...(this.waiters.get(messageId) ?? [])]) notify(false);
    }
    return result;
  }

  changeDelivery(deliveryId, status, patch = {}, append) {
    const delivery = this.store.getDelivery(deliveryId);
    const { outcome, ...persistedPatch } = copy(patch);
    const updated = { ...persistedPatch, status, updated_at: this.timestamp() };
    this.store.updateDelivery(deliveryId, updated);
    this.store.updateMessage(delivery.message_id, { delivery_status: status });
    if (delivery.target_snapshot?.host === "qq" && isReplyObservableDelivery({ ...delivery, ...updated })) {
      const acceptedAtMs = Date.parse(updated.updated_at);
      if (this.activeTxRecentQq) this.activeTxRecentQq.push({ deliveryId, acceptedAtMs });
      else this.rememberRecentQqDelivery(deliveryId, acceptedAtMs);
    }
    append(delivery.message_id, "delivery", {
      delivery_id: deliveryId,
      status,
      attempt_count: updated.attempt_count ?? delivery.attempt_count,
      ...(updated.error ? { error: updated.error } : {}),
      ...(outcome ? { outcome } : {}),
    });
  }

  *deliveryPages(statuses, pageSize = DELIVERY_PAGE_SIZE) {
    let afterId;
    while (true) {
      const page = this.store.listDeliveries({ statuses, limit: pageSize, ...(afterId ? { after_id: afterId } : {}) });
      if (!page.length) return;
      let previousId = afterId;
      for (const delivery of page) {
        if (previousId && delivery.delivery_id <= previousId) throw new CoreError("store_pagination_error", "投递分页没有按原游标继续递增");
        previousId = delivery.delivery_id;
      }
      afterId = previousId;
      yield page;
      if (page.length < pageSize) return;
    }
  }

  async start({ deferDispatch = false } = {}) {
    this.assertOpen();
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      if (this.directory) this.directory.store = this.store;
      this.channelBindings.store = this.store;
      for (const interrupted of this.deliveryPages(["dispatching"])) {
        this.transaction(append => {
          for (const delivery of interrupted) {
            if (this.store.getDelivery(delivery.delivery_id)?.status === "dispatching") {
              this.changeDelivery(delivery.delivery_id, "unknown", { error: { code: "interrupted", message: "投递在上次关闭前尚未取得确定结果" } }, append);
            }
          }
        });
      }
      this.recoverReplyForwards();
      this.bootstrapRecentQqDeliveries();
      this.started = true;
      if (!deferDispatch) this.dispatchPending().catch(() => {});
      return { started: true };
    })();
    return this.startPromise;
  }

  listConversations(context, input) {
    assertExactKeys(input, ["caller", "machine_id", "host", "surface", "limit", "cursor", "scope"], "对话列表查询");
    if (input.scope === "host") {
      const principal = this.principal(context, input.caller, { remember: false });
      if (!this.hostContentProvider) throw new CoreError("host_content_unavailable", "宿主列表入口未就绪");
      return this.hostContentProvider.list(principal, input, { signal: context.signal });
    }
    if (input.scope !== undefined && input.scope !== "bindings") throw new CoreError("invalid_input", "不支持的列表范围");
    if (input.machine_id !== undefined || input.surface !== undefined) throw new CoreError("invalid_input", "机器和入口类型筛选仅用于宿主列表");
    const { scope: unusedScope, ...bindingInput } = input;
    const principal = this.principal(context, input.caller);
    if (this.directory) return this.directory.list(principal, bindingInput);
    const limit = requireInteger(input.limit ?? 100, "limit", 1, 100);
    const host = input.host === undefined ? null : requireText(input.host, "host", 64);
    const targets = registryValues(this.targets)
      .map(normalizeTarget)
      .filter(target => hasTargetPermission(principal, target) && (host === null || target.host === host))
      .sort((left, right) => `${identityKey(left)}:${left.binding_id}`.localeCompare(`${identityKey(right)}:${right.binding_id}`));
    const scope = `targets:${digest({ principal_id: principal.id, identity: normalizeIdentity(principal.identity), host, targets })}`;
    const offset = decodeCursor(input.cursor, scope);
    if (offset > targets.length) throw new CoreError("invalid_cursor", "游标超出当前对话列表");
    const page = targets.slice(offset, offset + limit);
    const hasMore = offset + page.length < targets.length;
    return copy({ targets: page, next_cursor: hasMore ? encodeCursor(scope, offset + page.length) : null, has_more: hasMore });
  }

  readRecentSnapshot(context, input) {
    const principal = this.principal(context, input?.caller, { remember: false });
    if (!this.hostContentProvider) throw new CoreError("host_content_unavailable", "宿主近期内容入口未就绪");
    if (input?.target?.contact !== undefined) {
      assertExactKeys(input.target, ["contact"], "联系人地址");
      input = { ...input, target: this.contactForCaller(principal, input.target.contact).target };
    }
    return this.hostContentProvider.snapshot(principal, input, { signal: context.signal });
  }

  resolveTarget(context, input) {
    assertExactKeys(input, ["caller", "binding_id", "machine_id", "host", "surface", "conversation_id", "contact"], "目标解析");
    const principal = this.principal(context, input.caller);
    if (input.contact !== undefined) {
      assertExactKeys(input, ["caller", "contact"], "联系人地址");
      input = { caller: input.caller, ...this.contactForCaller(principal, input.contact).target };
    }
    let target;
    if (input.binding_id !== undefined) {
      if (["machine_id", "host", "surface", "conversation_id"].some(field => input[field] !== undefined)) throw new CoreError("invalid_input", "请选择绑定ID或对话地址其中一种目标写法");
      target = this.target(input.binding_id);
    } else {
      const { caller, ...address } = input;
      target = this.resolveAddress(principal, address);
    }
    if (!hasTargetPermission(principal, target)) {
      throw new CoreError("forbidden", "当前来源没有该目标对话的发送授权，请核对目标机器、宿主与授权范围", { expose_message: true, reason_code: "target_not_authorized" });
    }
    return { target: copy(target) };
  }

  resolveAddress(principal, reference) {
    if (this.directory) return this.directory.resolve(reference, principal);
    const identity = normalizeConversationAddress(reference, principal.identity.machine_id);
    const matches = registryValues(this.targets).filter(target => target.machine_id === identity.machine_id && target.host === identity.host
      && target.conversation_id === identity.conversation_id && (reference.surface === undefined || target.surface === identity.surface));
    if (matches.length !== 1) throw new CoreError("host_not_enabled", "该对话地址尚无可用宿主接线");
    const target = normalizeTarget(matches[0]);
    if (!hasTargetPermission(principal, target)) {
      throw new CoreError("forbidden", "当前来源没有该目标对话的发送授权，请核对目标机器、宿主与授权范围", { expose_message: true, reason_code: "target_not_authorized" });
    }
    return target;
  }

  async getStatus(context, input) {
    assertExactKeys(input, ["caller", "binding_id", "machine_id", "host", "surface", "conversation_id", "contact"], "状态查询");
    const principal = this.principal(context, input.caller);
    if (input.contact !== undefined) {
      assertExactKeys(input, ["caller", "contact"], "联系人地址");
      input = { caller: input.caller, ...this.contactForCaller(principal, input.contact).target };
    }
    const { caller, ...reference } = input;
    let target;
    if (reference.binding_id !== undefined) target = this.resolveTarget(context, input).target;
    else if (reference.conversation_id !== undefined) {
      const identity = normalizeConversationAddress(reference, principal.identity.machine_id);
      const matches = registryValues(this.targets).filter(candidate => candidate.machine_id === identity.machine_id && candidate.host === identity.host
        && candidate.conversation_id === identity.conversation_id && (reference.surface === undefined || candidate.surface === identity.surface));
      if (matches.length > 1) throw new CoreError("target_not_found", "该对话状态地址需要明确窗口类型");
      const known = matches[0];
      target = known ? normalizeTarget(known) : identity;
      if (!hasTargetPermission(principal, target)) {
        throw new CoreError("forbidden", "当前来源没有读取该对话状态的授权", { expose_message: true, reason_code: "status_target_not_authorized" });
      }
    }
    else {
      const { host, machine_id: machineId, surface } = normalizeHostScope({ host: reference.host, machine_id: reference.machine_id ?? principal.identity.machine_id, surface: reference.surface ?? "desktop" });
      const permitted = principal.allowed_target_scopes?.some(scope => scope.machine_id === machineId && scope.host === host && scope.surface === surface)
        || registryValues(this.targets).some(candidate => candidate.machine_id === machineId && candidate.host === host && candidate.surface === surface && hasTargetPermission(principal, candidate));
      if (!permitted) {
        throw new CoreError("forbidden", "当前来源没有读取该宿主状态的授权", { expose_message: true, reason_code: "status_host_not_authorized" });
      }
      target = { machine_id: machineId, host, surface };
    }
    const observed = !this.statusProvider
      ? { target, observed_at: this.timestamp(), host_online: "unknown", conversation_exists: "unknown", conversation_running: "unknown", can_deliver: "unknown",
          delivery_modes: { next_model_boundary: "unknown", when_idle: "unknown" }, source: "status_provider_not_enabled" }
      : await this.statusProvider.getStatus(target, { signal: context.signal });
    const { consumption_activity: omittedActivity, ...status } = observed;
    const canReadActivity = target.conversation_id !== undefined || principal.allowed_target_scopes?.some(scope => (
      scope.machine_id === target.machine_id && scope.host === target.host && scope.surface === target.surface
    ));
    if (canReadActivity) {
      const activity = this.buildConsumptionActivity(target, observed);
      if (activity) status.consumption_activity = activity;
    }
    if (!this.closed && target.conversation_id !== undefined && typeof this.store?.latestDeliveryIssueForTarget === "function") {
      const issue = this.store.latestDeliveryIssueForTarget(identityKey(target));
      if (issue) {
        const issueMessage = typeof this.store.getMessage === "function" ? this.store.getMessage(issue.message_id) : null;
        if (issueMessage && canAccessMessage(principal, issueMessage)) {
          return { ...status, recent_delivery_issue: copy(issue) };
        }
        const { delivery_id: omittedDeliveryId, message_id: omittedMessageId, ...redactedIssue } = issue;
        return { ...status, recent_delivery_issue: copy(redactedIssue) };
      }
    }
    return status;
  }

  buildConsumptionActivity(target, status) {
    if (this.closed || !LOCAL_MODEL_HOSTS.has(target?.host)) return null;
    const scope = target.conversation_id === undefined ? "host" : "conversation";
    const localMachine = this.#localMachineId ?? this.addressBookMachineId;
    if (target.machine_id !== localMachine) {
      const activity = projectConsumptionActivity(status?.consumption_activity, {
        lastInvocation: status?.model_observation?.last_invocation ?? null,
        observedAtMs: Date.parse(status?.observed_at),
      });
      return activity?.scope === scope ? activity : null;
    }
    if (typeof this.store?.summarizeConsumptionActivity !== "function") return null;
    try {
      const nowMs = this.nowMs();
      const summary = this.store.summarizeConsumptionActivity({
        ...(scope === "host" ? { hostScope: target } : { targetKey: identityKey(target) }),
        nowMs,
      });
      return buildActivitySummary({ scope, status, summary, nowMs });
    } catch {
      return null;
    }
  }

  automaticReplyBinding(principal, target) {
    if (!principal.caller_scope || !this.directory || target.host !== "qq") return null;
    const matches = this.automaticReplyForwarding.filter(rule => rule.binding_id === target.binding_id);
    if (matches.length !== 1 || !hasTargetPermission(principal, target)) return null;
    const callerTarget = this.directory.byIdentity(principal.identity);
    const configured = matches[0];
    const rule = normalizeReplyForwardingRules({
      rules: [{ id: `automatic-${digest([principal.id, principal.identity, target.binding_id]).slice(0, 48)}`,
        source_principal_id: principal.id, from_binding_id: target.binding_id, to_binding_id: callerTarget.binding_id,
        owner_sender_allowlist: configured.owner_sender_allowlist, ttl_ms: configured.ttl_ms }],
      targets: [target, callerTarget], principals: [principal],
    })[0];
    return replyForwardBindingForMessage([rule], principal, target);
  }

  forwardPrincipal(binding, message) {
    const configured = this.replyForwardPrincipals.find(principal => principal.id === binding?.principal_id);
    if (configured) return this.principal({ principal_id: configured.id }, binding.from_target);
    const source = registryValues(this.principals).find(principal => principal.id === binding?.source_principal_id && principal.caller_scope);
    if (!source || message.principal_id !== source.id) return null;
    const effective = principalForCaller(source, message.envelope.caller);
    const expected = this.automaticReplyBinding(effective, binding.from_target);
    if (!expected || digest(expected) !== digest(binding)) return null;
    return { id: binding.principal_id, identity: normalizeIdentity(binding.from_target), allowed_targets: [binding.to_target.binding_id], origin_kinds: ["human_message"] };
  }

  forwardedMessagePrincipal(message) {
    const original = this.store.getMessage(message.forward_of?.message_id);
    const binding = original?.reply_forward_binding;
    if (!binding) return null;
    const principal = this.forwardPrincipal(binding, original);
    const delivery = this.store.getDeliveryForMessage(original.message_id);
    const source = message.forward_of?.native_source;
    if (!principal || principal.id !== message.principal_id || delivery?.delivery_id !== message.forward_of?.delivery_id) {
      throw new CoreError("source_unverified", "原回信转交的来源授权已变化");
    }
    const observedTime = Date.parse(message.envelope.expires_at) - binding.ttl_ms;
    if (!Number.isFinite(observedTime)) throw new CoreError("source_unverified", "原回信转交的有效期限无效");
    const observedAt = new Date(observedTime).toISOString();
    const planned = planOwnerReplyForward({ message: original, delivery, binding, observedAt, reply: {
      native_message_id: source?.event?.message_id, native_conversation_id: binding.from_target.conversation_id,
      source_step_index: source?.event?.message_seq, text: message.envelope.text, native_source: source,
    } });
    if (!planned || digest(normalizeSendInput(planned.envelope, principal, planned.target)) !== message.payload_hash
      || digest(planned.forward_of) !== digest(message.forward_of)) throw new CoreError("source_unverified", "原回信转交的原生证据不完整");
    return principal;
  }

  manageChannelBinding(context, input) {
    const principal = this.principal(context, input?.caller);
    if (!this.channelBindings) throw new CoreError("channel_not_enabled", "当前服务尚未启用窗口对应关系管理");
    return this.channelBindings.manage(principal, { ...input, caller: principal.identity });
  }

  ingestOwnerWindowEvent(event, context) {
    return this.ownerWindows.ingest(event, context);
  }

  validateReply(envelope) {
    if (!envelope.in_reply_to) return;
    const original = this.store.getMessage(envelope.in_reply_to);
    if (!original) throw new CoreError("reply_not_found", "引用的原消息不存在");
    if (identityKey(envelope.caller) !== original.target_key || identityKey(envelope.target) !== original.source_key) {
      throw new CoreError("invalid_reply", "回复者和回复目标必须分别对应原接收者和原来源");
    }
  }

  persistOwnerReplyForward(message, delivery, reply, binding, observedAt, append) {
    if (!binding) return null;
    const principal = this.forwardPrincipal(binding, message);
    if (!principal) return null;
    const planned = planOwnerReplyForward({ message, delivery, reply, binding, observedAt });
    if (!planned) return null;
    const envelope = copy(normalizeSendInput(planned.envelope, principal, planned.target));
    this.validateReply(envelope);
    const sourceKey = identityKey(envelope.caller);
    const existing = this.store.findMessageByDedupe(sourceKey, envelope.dedupe_key);
    if (existing) {
      if (existing.envelope.in_reply_to !== message.message_id || existing.envelope.origin.kind !== "human_message"
        || existing.envelope.origin.source_ref !== envelope.origin.source_ref || existing.target_key !== message.source_key
        || digest(existing.forward_of) !== digest(planned.forward_of)) throw new CoreError("dedupe_conflict", "原回信转交身份已经对应其它来源");
      const previousDelivery = this.store.getDeliveryForMessage(existing.message_id);
      if (!previousDelivery) throw new CoreError("store_integrity_error", "原回信转交缺少对应投递");
      return { message_id: existing.message_id, delivery_id: previousDelivery.delivery_id, duplicate: true };
    }
    const messageId = randomUUID();
    const deliveryId = randomUUID();
    const createdAt = this.timestamp();
    this.store.insertMessage({
      message_id: messageId,
      source_key: sourceKey,
      target_key: identityKey(envelope.target),
      dedupe_key: envelope.dedupe_key,
      payload_hash: digest(envelope),
      principal_id: principal.id,
      source_identity_version: 2,
      envelope,
      forward_of: copy(planned.forward_of),
      created_at: createdAt,
      delivery_status: "prepared",
    });
    this.store.insertDelivery({
      delivery_id: deliveryId,
      message_id: messageId,
      target_key: identityKey(envelope.target),
      target_snapshot: copy(planned.target),
      status: "prepared",
      attempt_count: 0,
      created_at: createdAt,
      updated_at: createdAt,
    });
    append(messageId, "message_created", { delivery_id: deliveryId });
    append(message.message_id, "reply_forward_created", {
      message_id: messageId,
      delivery_id: deliveryId,
      native_message_id: reply.native_message_id,
      source_delivery_id: delivery.delivery_id,
      target: copy(envelope.target),
    });
    return { message_id: messageId, delivery_id: deliveryId, duplicate: false };
  }

  recoverReplyForwards() {
    for (const rule of this.replyForwarding) {
      for (const adoption of rule.adopt_reply_events) {
        const message = this.store.getMessage(adoption.message_id);
        const delivery = message && this.store.getDeliveryForMessage(message.message_id);
        const principal = registryValues(this.principals).find(entry => entry.id === rule.source_principal_id);
        const binding = delivery && principal && replyForwardBindingForMessage([rule], principal, delivery.target_snapshot);
        if (!message || !delivery || !binding) throw new CoreError("invalid_forward_recovery", "精确回信恢复缺少原消息或绑定");
        const matches = [];
        let sequence = 0;
        let finished = false;
        for (let page = 0; page < 100; page += 1) {
          const events = this.store.eventsAfter(message.message_id, sequence, REPLY_EVENT_PAGE_SIZE);
          for (const event of events) {
            if (event.message_id !== message.message_id || event.sequence <= sequence) throw new CoreError("store_pagination_error", "回信恢复游标没有递增");
            sequence = event.sequence;
            if (event.kind === "reply" && event.data?.native_source?.event?.event_id === adoption.native_event_id) matches.push(event);
          }
          if (events.length < REPLY_EVENT_PAGE_SIZE) { finished = true; break; }
        }
        if (!finished || matches.length !== 1) throw new CoreError("invalid_forward_recovery", "精确回信恢复没有唯一原事件");
        const event = matches[0];
        const reply = safeObservedReply(event.data, delivery.target_snapshot, delivery);
        const observedAt = event.data?.evidence?.observed_at ?? event.created_at;
        if (!reply || !this.transaction(append => this.persistOwnerReplyForward(message, delivery, reply, binding, observedAt, append))) {
          throw new CoreError("invalid_forward_recovery", "原引用回信没有通过来源核查");
        }
      }
    }
  }

  #catLinkOwnerTarget(target) {
    const selected = this.#catLinkOwnerTargets.get(target.binding_id);
    return selected && isCatLinkOwnerAdapterId(selected.adapter_id)
      && selected.binding_generation === target.binding_generation && identityKey(selected) === identityKey(target)
      ? selected : null;
  }

  #prepareOutgoing(context, input, batchMeta, relayIngress) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new CoreError("invalid_input", "消息必须是对象");
    const principal = relayIngress?.principal ?? this.principal(context, input.caller);
    input = { ...input, caller: principal.identity };
    const viaContact = input.target?.contact;
    if (viaContact !== undefined) {
      assertExactKeys(input.target, ["contact"], "联系人地址");
      input = { ...input, target: this.contactForCaller(principal, viaContact).target };
    }
    if (input.origin === undefined) {
      input = { ...input, origin: { kind: "agent_message", channel: principal.identity.host, source_ref: principal.identity.conversation_id } };
    }
    const sourceKey = identityKey(principal.identity);
    const addressed = input.target?.binding_id === undefined;
    let dedupeKey;
    let existing;
    let target;
    let normalizedInput = input;
    if (input.dedupe_key !== undefined) {
      dedupeKey = requireText(input.dedupe_key, "dedupe_key", 128);
      existing = this.store.findMessageByDedupe(sourceKey, dedupeKey);
      target = existing ? existing.envelope.target : addressed ? this.resolveAddress(principal, input.target) : this.target(input.target.binding_id);
      if (addressed) {
        const identity = normalizeConversationAddress({ ...input.target, surface: input.target?.surface ?? target.surface }, principal.identity.machine_id);
        if (identityKey(identity) !== identityKey(target)) throw new CoreError("dedupe_conflict", "原去重键已经用于另一个对话地址");
        normalizedInput = { ...normalizedInput, target: { ...normalizeIdentity(target), binding_id: target.binding_id, binding_generation: target.binding_generation } };
      }
      if (input.expires_at === undefined) {
        const expiresAt = existing
          ? existing.envelope.expires_at
          : new Date((Math.floor(this.nowMs() / 60000) + 1) * 60000 + 86400000).toISOString();
        normalizedInput = { ...normalizedInput, expires_at: expiresAt };
      }
    } else {
      const resolvedTarget = addressed ? this.resolveAddress(principal, input.target) : this.target(input.target.binding_id);
      const bucket = Math.floor(this.nowMs() / 60000);
      const defaultExpiresAt = new Date((bucket + 1) * 60000 + 86400000).toISOString();
      if (addressed) {
        normalizedInput = { ...normalizedInput, target: { ...normalizeIdentity(resolvedTarget), binding_id: resolvedTarget.binding_id, binding_generation: resolvedTarget.binding_generation } };
      }
      if (input.expires_at === undefined) {
        normalizedInput = { ...normalizedInput, expires_at: defaultExpiresAt };
      }
      const canonicalDraft = normalizeSendInput({ ...normalizedInput, dedupe_key: "__auto__" }, principal, resolvedTarget, {
        allowNullExpiry: relayIngress?.allowNullExpiry === true,
      });
      dedupeKey = `auto-${digest({ ...canonicalDraft, dedupe_key: null, minute_bucket: bucket }).slice(0, 24)}`;
      existing = this.store.findMessageByDedupe(sourceKey, dedupeKey);
      target = existing ? existing.envelope.target : resolvedTarget;
      normalizedInput = { ...normalizedInput, dedupe_key: dedupeKey };
    }
    const envelope = copy(normalizeSendInput(normalizedInput, principal, target, {
      preserveLegacyVisibility: Boolean(existing && !Object.hasOwn(existing.envelope, "message_visibility")),
      allowNullExpiry: relayIngress?.allowNullExpiry === true,
    }));
    const payloadHash = digest(envelope);
    if (existing && existing.payload_hash !== payloadHash) throw new CoreError("dedupe_conflict", "同一去重键已经对应其它消息内容");
    this.validateReply(envelope);
    const persist = append => {
      if (this.addressBook && isLocalPersonalPrincipal(principal, this.addressBookMachineId)) this.addressBook.openForSend(principal);
      const original = this.store.findMessageByDedupe(sourceKey, dedupeKey);
      if (original) {
        if (original.payload_hash !== payloadHash) throw new CoreError("dedupe_conflict", "同一去重键已经对应其它消息内容");
        return { message_id: original.message_id, duplicate: true };
      }
      const messageId = randomUUID();
      const deliveryId = randomUUID();
      const createdAt = this.timestamp();
      const outgoingTarget = envelope.in_reply_to ? target : this.#catLinkOwnerTarget(target) ?? target;
      const replyForwardBinding = isCatLinkOwnerAdapterId(outgoingTarget.adapter_id) ? null
        : replyForwardBindingForMessage(this.replyForwarding, principal, target) ?? this.automaticReplyBinding(principal, target);
      this.store.insertMessage({
        message_id: messageId,
        source_key: sourceKey,
        target_key: identityKey(envelope.target),
        dedupe_key: dedupeKey,
        payload_hash: payloadHash,
        principal_id: principal.id,
        source_identity_version: 2,
        ...(relayIngress?.sourceVerified === true ||
          (principal.shared_facade_request !== true && principal.address_book_identity_bound === true && principal.caller_scope == null)
          ? { source_identity_verified: true } : {}),
        ...(relayIngress && relayIngress.relayInbound !== false ? { relay_inbound: true } : {}),
        envelope,
        ...(batchMeta ? { batch_meta: copy(batchMeta) } : {}),
        ...(replyForwardBinding ? { reply_forward_binding: copy(replyForwardBinding) } : {}),
        created_at: createdAt,
        delivery_status: "prepared",
        processing: "pending",
        model_observed: "unknown",
        ui_observed: "unknown",
      });
      this.store.insertDelivery({
        delivery_id: deliveryId,
        message_id: messageId,
        target_key: identityKey(envelope.target),
        target_snapshot: copy(outgoingTarget),
        status: "prepared",
        attempt_count: 0,
        created_at: createdAt,
        updated_at: createdAt,
      });
      append(messageId, "message_created", { delivery_id: deliveryId });
      if (envelope.in_reply_to) {
        append(envelope.in_reply_to, "reply", { message_id: messageId, delivery_id: deliveryId, text: envelope.text });
        if (this.autoCompleteOnReply) {
          const origMsg = this.store.getMessage(envelope.in_reply_to);
          const origDel = this.store.getDeliveryForMessage(envelope.in_reply_to);
          if (origMsg && origDel && (origDel.status === "accepted" || origDel.status === "unknown")) {
            const origGeneration = origDel.target_snapshot?.binding_generation ?? origMsg.envelope.target.binding_generation;
            if (origDel.status === "unknown" && origDel.evidence?.evidence?.partial_delivery !== true) {
              this.changeDelivery(origDel.delivery_id, "accepted", {
                outcome: "accepted",
                error: null,
                evidence: { source: "reply_ack", binding_generation: origGeneration },
              }, append);
            }
            if (origMsg.processing === "pending") {
              this.store.updateMessage(origMsg.message_id, {
                processing: "done",
                ...(origMsg.model_observed === "unknown" ? { model_observed: "observed" } : {}),
              });
              append(origMsg.message_id, "processing", {
                processing: "done",
                delivery_id: origDel.delivery_id,
                binding_generation: origGeneration,
                auto_completed_by_reply: true,
                reply_message_id: messageId,
              });
            } else if (origMsg.model_observed === "unknown") {
              this.store.updateMessage(origMsg.message_id, { model_observed: "observed" });
            }
          }
        }
      }
      return { message_id: messageId, delivery_id: deliveryId, duplicate: false };
    };
    return { persist, viaContact, existingId: existing?.message_id, envelope };
  }

  #resolveBatchTarget(principal, reference) {
    if (typeof reference === "string") reference = { contact: reference };
    assertExactKeys(reference, ["contact", "binding_id", "binding_generation", "machine_id", "host", "surface", "conversation_id"], "群发收件人");
    if (reference.contact !== undefined) {
      assertExactKeys(reference, ["contact"], "联系人地址");
      return this.resolveAddress(principal, this.contactForCaller(principal, reference.contact).target);
    }
    if (reference.binding_id === undefined) {
      if (reference.binding_generation !== undefined) throw new CoreError("invalid_input", "绑定代次必须与绑定地址一起填写");
      return this.resolveAddress(principal, reference);
    }
    const target = this.target(reference.binding_id);
    if (["machine_id", "host", "surface", "conversation_id", "binding_generation"].some(field => reference[field] !== undefined && reference[field] !== target[field])) {
      throw new CoreError("binding_changed", "群发收件人的绑定已变化");
    }
    return target;
  }

  #sendBatch(context, input) {
    if (!this.messageBatches) throw new CoreError("unsupported_op", "本机尚未启用多收件人发送");
    const { receipt, deliveries } = this.transaction(append => this.#stageBatch(context, input, append));
    for (const deliveryId of deliveries) this.enqueue(deliveryId).catch(error => { this.backgroundError = error; });
    return receipt;
  }

  #stageBatch(context, input, append) {
    assertExactKeys(input, ["caller", "origin", "target", "targets", "dedupe_key", "text", "attachment_refs", "delivery_policy", "reply_required",
      "expires_at", "in_reply_to", "origin_receipt_binding", "message_visibility"], "群发消息");
    const { rawTargets, isBatch } = normalizeRecipientsInput(input);
    if (!isBatch) throw new CoreError("invalid_input", "群发需要提供收件人列表");
    const principal = this.principal(context, input.caller, { remember: false });
    const sourceKey = identityKey(principal.identity);
    const { targets, targetKeys, deduplicatedCount } = validateAndDedupeRecipients(rawTargets.map(target => this.#resolveBatchTarget(principal, target)), { principal });
    if (!this.remoteRelay && targets.some(target => target.machine_id !== this.batchMachineId)) {
      throw new CoreError("unsupported_op", "远端群发尚未接入；本次没有登记或投递任何收件人");
    }
    const original = input.in_reply_to ? this.store.getMessage(requireText(input.in_reply_to, "in_reply_to", 256)) : undefined;
    const reply = input.in_reply_to ? planReplyAllSubMessages({ originalMessage: original, callerIdentity: principal.identity, targets }) : null;
    const replyPlan = new Map(reply?.subMessages.map(entry => [entry.targetKey, entry.envelopeInReplyTo]));
    const messageVisibility = targets.some(target => target.host === "codex") ? input.message_visibility ?? "hidden" : undefined;
    const { batchId, parentDedupeKey, batchPayloadHash, entries } = deriveBatchDedupeKeys({
      parentDedupeKey: input.dedupe_key === undefined ? undefined : requireText(input.dedupe_key, "dedupe_key", 128),
      sourceKey, canonicalTargets: targetKeys, text: input.text, deliveryPolicy: input.delivery_policy, minuteBucket: Math.floor(this.nowMs() / 60000),
      replyToBatchId: reply?.replyToBatchId, replyToMessageId: reply?.replyToMessageId,
      attachmentRefs: input.attachment_refs, replyRequired: input.reply_required, messageVisibility,
    });
    const previous = this.messageBatches.find(sourceKey, parentDedupeKey);
    if (previous && previous.batch_payload_hash !== batchPayloadHash) throw new CoreError("dedupe_conflict", "原去重键已经用于另一批收件人或消息");
    if (input.message_visibility !== undefined && !["hidden", "visible"].includes(input.message_visibility)) throw new CoreError("invalid_input", "Codex 显示方式无效");
    const recipients = targets.map(normalizeIdentity);
    const project = (results, duplicate) => {
      const receipt = projectBatchSendReceipt({ batchId, text: input.text, deduplicatedCount, results });
      const received = results.filter(entry => entry.delivery_status === "accepted").length;
      return { ...receipt, succeeded_count: received, pending_count: results.length - received - receipt.failed_count, duplicate };
    };
    const idsForSizing = "00000000-0000-0000-0000-000000000000";
    const bound = project(recipients.map(target => ({ target, message_id: idsForSizing, delivery_id: idsForSizing,
      delivery_status: "failed_before_send", processing: "processing", duplicate: true,
      error: { code: "failed_before_send", message: "详见原投递" } })), true);
    if (Buffer.byteLength(JSON.stringify(bound), "utf8") > 8704) throw new CoreError("invalid_input", "收件地址太长，无法返回逐人回执，请分两批发送");
    const prepared = targets.map((target, index) => {
      const identity = recipients[index];
      const { targetKey, subDedupeKey } = entries[index];
      const batchMeta = previous ? undefined : {
        batch_id: batchId,
        recipient_group: { batch_id: batchId, recipients },
        recipient_labels: renderPeerRecipientsForReceiver({ receiver: identity, allRecipients: recipients,
          resolveDisplayName: (receiver, peer) => this.resolveDisplayName(receiver, peer) }).recipient_labels,
        ...(reply ? { reply_to_batch_id: reply.replyToBatchId, reply_to_message_id: reply.replyToMessageId } : {}),
      };
      const childVisibility = projectVisibilityForRecipient(messageVisibility, target);
      const chosenTarget = previous ? identity : { ...identity, binding_id: target.binding_id, binding_generation: target.binding_generation };
      const child = this.#prepareOutgoing(context, { caller: principal.identity, target: chosenTarget, origin: input.origin,
        dedupe_key: subDedupeKey, text: input.text, attachment_refs: input.attachment_refs, delivery_policy: input.delivery_policy,
        reply_required: input.reply_required, expires_at: input.expires_at, in_reply_to: replyPlan.get(targetKey) ?? null,
        ...(childVisibility === undefined ? {} : { message_visibility: childVisibility }),
      }, batchMeta);
      if (child.envelope.origin.kind !== "agent_message") throw new CoreError("source_unverified", "群发入口只接受已获准的代理消息");
      const notice = batchMeta ? batchRecipientNotice({ batch_meta: batchMeta, envelope: child.envelope }) : null;
      if (notice && target.host === "codex") requireText(notice + "\n\n" + child.envelope.text, "群发到 Codex 的正文");
      return { targetKey, child };
    });
    const priorChildren = previous ? new Map(previous.members.map(member => [member.target_key, member.message_id])) : null;
    if (previous && prepared.some(({ targetKey, child }) => !child.existingId || priorChildren.get(targetKey) !== child.existingId)) {
      throw new CoreError("dedupe_conflict", "原群发登记没有对应全部子回执；保留原件，请核对原投递");
    }
    const committed = previous ?? (() => {
      const members = prepared.map(({ targetKey, child }) => {
        const record = child.persist(append);
        if (record.duplicate) throw new CoreError("dedupe_conflict", "子投递已属于其它消息，整批未提交");
        return { target_key: targetKey, message_id: record.message_id, delivery_id: record.delivery_id };
      });
      this.remoteRelay?.stageOutgoing(members, recipients);
      return this.messageBatches.insert({ batch_id: batchId, source_key: sourceKey, dedupe_key: parentDedupeKey,
        batch_payload_hash: batchPayloadHash, created_at: this.timestamp(), members }).record;
    })();
    const results = committed.members.map(member => {
      const { message, delivery } = this.result(member.message_id);
      const failure = ["failed_before_send", "expired", "unsupported", "failed"].includes(delivery.status);
      return { target: message.envelope.target, message_id: member.message_id, delivery_id: member.delivery_id,
        delivery_status: delivery.status, processing: message.processing, duplicate: Boolean(previous),
        ...(failure ? { error: { code: delivery.status, message: "详见原投递" } } : {}) };
    });
    return { receipt: project(results, Boolean(previous)), deliveries: previous ? [] : committed.members.map(member => member.delivery_id) };
  }

  async sendMessage(context, input) {
    if (input?.targets !== undefined) return this.#sendBatch(context, input);
    const { persist, viaContact } = this.#prepareOutgoing(context, input);
    const persisted = this.transaction(append => {
      const record = persist(append);
      if (!record.duplicate) this.remoteRelay?.stageOutgoing([record]);
      return record;
    });
    const snapshot = { ...this.result(persisted.message_id), duplicate: persisted.duplicate };
    if (!persisted.duplicate) this.enqueue(persisted.delivery_id).catch(error => { this.backgroundError = error; });
    return viaContact === undefined ? snapshot : { ...snapshot, resolved_target: { ...snapshot.message.envelope.target, via_contact: viaContact } };
  }

  async ingestRelayMessage(inbound) {
    if (!this.remoteRelay) throw new CoreError("unsupported_op", "本机未启用跨机投递");
    const createdFiles = [];
    let rows;
    try {
      rows = this.transaction(append => {
        const relay = this.remoteRelay.planInbound(inbound, { createdFiles });
        return relay.recipients.map(item => {
          const { target, originMessageId } = item;
          const targetKey = identityKey(target);
          const principal = this.remoteRelay.inboundPrincipal(relay.source, target, relay.origin);
          const batchMeta = (relay.origin?.kind ?? "agent_message") === "agent_message"
            && relay.recipientsVisible.length > 1 && relay.recipientsVisible.some(peer => identityKey(peer) === targetKey) ? {
            batch_id: relay.requestId,
            recipient_group: { batch_id: relay.requestId, recipients: relay.recipientsVisible },
            recipient_labels: renderPeerRecipientsForReceiver({ receiver: target, allRecipients: relay.recipientsVisible,
              resolveDisplayName: (receiver, peer) => this.resolveDisplayName(receiver, peer) }).recipient_labels,
          } : undefined;
          const dedupeKey = `relay-in:${digest({ origin: relay.relayId, request: relay.requestId, targetKey }).slice(0, 48)}`;
          const direct = this.#prepareOutgoing(null, {
            caller: relay.source, target, text: relay.body,
            origin: relay.origin ?? { kind: "agent_message", channel: "remote_relay", source_ref: relay.relayId },
            dedupe_key: dedupeKey, delivery_policy: relay.deliveryPolicy, expires_at: relay.expiresAt,
            ...(relay.replyRequired ? { reply_required: true } : {}),
            ...(item.inReplyTo ? { in_reply_to: item.inReplyTo } : {}),
            ...(target.host === "codex" && item.visibility ? { message_visibility: item.visibility } : {}),
          }, batchMeta, { principal, sourceVerified: relay.sourceVerified });
          const notice = batchMeta ? batchRecipientNotice({ batch_meta: batchMeta, envelope: direct.envelope }) : null;
          if (notice && target.host === "codex") requireText(notice + "\n\n" + direct.envelope.text, "群发到 Codex 的正文");
          const record = direct.persist(append);
          const originalDelivery = this.store.getDeliveryForMessage(record.message_id);
          this.relayAcknowledgements.bindInbound({
            local_message_id: record.message_id, origin_relay_id: relay.relayId, origin_message_id: originMessageId,
            from_machine: relay.source.machine_id, reply_relay_key: relay.route.relay_key, reply_group_id: relay.route.group_id,
            reply_route_generation: relay.route.route_generation, target_key: targetKey,
          });
          return { ...record, delivery_id: originalDelivery.delivery_id, target_key: targetKey, origin_message_id: originMessageId };
        });
      });
    } catch (error) {
      if (createdFiles.length) this.remoteRelay.cleanupFiles?.(createdFiles);
      throw error;
    }
    const tasks = rows.filter(row => !row.duplicate).map(row => this.enqueue(row.delivery_id));
    let timer;
    try {
      if (tasks.length) await Promise.race([Promise.allSettled(tasks), new Promise(resolve => { timer = setTimeout(resolve, 150); })]);
    } finally { clearTimeout(timer); }
    return { deliveries: rows.map(row => ({ local_message_id: row.message_id, target_key: row.target_key,
      origin_message_id: row.origin_message_id, delivery_status: this.store.getDelivery(row.delivery_id)?.status ?? "unknown" })) };
  }

  #replyOverduePrincipal(message, target) {
    const machineId = this.#localMachineId ?? this.addressBookMachineId;
    const { caller: source, target: originalTarget, origin, reply_required: replyRequired } = message?.envelope ?? {};
    if (!this.#replyOverdueEnabled || !machineId || source?.machine_id !== machineId
      || replyRequired !== true || origin?.kind !== "agent_message" || message.relay_inbound
      || message.principal_id?.startsWith("system:") || !LOCAL_MODEL_HOSTS.has(source.host)
      || !LOCAL_MODEL_HOSTS.has(originalTarget?.host) || message.source_key === message.target_key
      || identityKey(source) !== identityKey(target)) {
      return null;
    }
    return {
      id: REPLY_OVERDUE_PRINCIPAL_ID,
      identity: { machine_id: machineId, host: "reply-overdue", surface: "system", conversation_id: "reply-overdue-monitor" },
      allowed_targets: [],
      allowed_target_scopes: [{ machine_id: source.machine_id, host: source.host, surface: source.surface }],
      origin_kinds: ["agent_message"],
    };
  }

  #replyOverdueStillNeeded(original, alertKind) {
    return this.store.getDeliveryForMessage(original.message_id)?.status === "accepted"
      && !this.store.hasReplyEvent(original.message_id)
      && (alertKind === "done_without_reply"
        ? original.processing === "done"
        : original.processing === "pending" || original.processing === "processing");
  }

  deliverReplyOverdueNotice({ target, originalMessageId, alertKind, dedupeKey, text, signal } = {}) {
    if (this.closed || signal?.aborted) return { accepted: false, reason: "cancelled" };
    requireText(originalMessageId, "original_message_id", 95);
    if ((alertKind !== "unanswered_timeout" && alertKind !== "done_without_reply")
      || dedupeKey !== replyOverdueDedupeKey(originalMessageId, alertKind)) {
      throw new CoreError("invalid_input", "回复超期提醒与原消息不匹配");
    }
    const targetIdentity = normalizeIdentity(target);
    let persisted;
    try {
      persisted = this.transaction(append => {
        const original = this.store.getMessage(originalMessageId);
        const principal = this.#replyOverduePrincipal(original, targetIdentity);
        if (!principal || !this.#replyOverdueStillNeeded(original, alertKind)) return null;
        const existing = this.store.findMessageByDedupe(identityKey(principal.identity), dedupeKey);
        if (existing) {
          if (!isReplyOverdueNotice(existing) || existing.target_key !== identityKey(targetIdentity)) {
            throw new CoreError("dedupe_conflict", "回复超期提醒的原收件人不匹配");
          }
          return { message_id: existing.message_id, delivery_id: this.store.getDeliveryForMessage(existing.message_id)?.delivery_id, duplicate: true };
        }
        const direct = this.#prepareOutgoing(null, {
          caller: principal.identity,
          target: targetIdentity,
          origin: { kind: "agent_message", channel: "reply_overdue_monitor", source_ref: originalMessageId },
          dedupe_key: dedupeKey,
          text,
          delivery_policy: "next_model_boundary",
          reply_required: false,
          ...(targetIdentity.host === "codex" ? { message_visibility: "hidden" } : {}),
        }, undefined, { principal, sourceVerified: false, relayInbound: false });
        return direct.persist(append);
      });
    } catch (error) {
      if (error instanceof CoreError && ["host_not_enabled", "target_not_found", "forbidden"].includes(error.code)) {
        return { accepted: false, reason: error.code };
      }
      throw error;
    }
    if (!persisted) return { accepted: false, reason: "reply_overdue_not_needed" };
    if (!persisted.duplicate) {
      this.enqueue(persisted.delivery_id).catch(error => { this.backgroundError = error; });
    }
    const status = this.store.getDeliveryForMessage(persisted.message_id)?.status;
    return { ...persisted, accepted: status === "accepted", prepared: status === "prepared" || status === "dispatching" };
  }

  async deliverLocalBoardNotification({ localMachineId, boardId, member, dedupeKey, text, signal } = {}) {
    if (this.closed || signal?.aborted) {
      return { accepted: false, reason: this.closed ? "core_closed" : "aborted" };
    }
    if (!this.#boardEntry || !this.#boardNotifyAuthorized) {
      return { accepted: false, reason: "board_unavailable" };
    }
    const allowedHosts = new Set(["antigravity", "codex", "windsurf"]);
    const boardIdRe = /^[a-z0-9][a-z0-9_-]{0,127}$/u;
    const maxAttempts = 12;
    let targetMember;
    let safeBoardId;
    let safeMachineId;
    let baseDedupeKey;
    try {
      safeMachineId = requireText(localMachineId, "localMachineId", 128);
      safeBoardId = requireText(boardId, "boardId", 128);
      targetMember = normalizeIdentity(member);
      baseDedupeKey = requireText(dedupeKey, "dedupeKey", 112);
      requireText(text, "text", 16384);
    } catch {
      return { accepted: false, reason: "invalid_input" };
    }
    if (
      !boardIdRe.test(safeBoardId)
      || targetMember.machine_id !== safeMachineId
      || (this.addressBookMachineId && safeMachineId !== this.addressBookMachineId)
      || !allowedHosts.has(targetMember.host)
    ) {
      return { accepted: false, terminal: true, reason: "unsupported_target" };
    }
    const callerIdentity = normalizeIdentity({
      machine_id: safeMachineId,
      host: "board",
      surface: "system",
      conversation_id: safeBoardId,
    });
    const sourceKey = identityKey(callerIdentity);
    const principal = {
      id: "system:board-notifier",
      identity: callerIdentity,
      allowed_targets: [],
      allowed_target_scopes: [{
        machine_id: targetMember.machine_id,
        host: targetMember.host,
        surface: targetMember.surface,
      }],
      origin_kinds: ["agent_message"],
    };

    // 检查历史尝试链：严守不重投已送达/在途/未知消息；仅对确定未发出的终态推进新尝试槽位，防永久死锁
    let selectedDedupeKey = baseDedupeKey;
    let latestExisting = null;
    let latestDelivery = null;
    let existingAttempts = 0;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const candidateKey = attempt === 1 ? baseDedupeKey : `${baseDedupeKey}:a${attempt}`;
        const found = this.store.findMessageByDedupe(sourceKey, candidateKey);
        if (!found) {
          selectedDedupeKey = candidateKey;
          break;
        }
        existingAttempts = attempt;
        latestExisting = found;
        latestDelivery = this.store.getDeliveryForMessage(found.message_id);
      }
    } catch (error) {
      return { accepted: false, reason: error instanceof CoreError ? error.code : "store_error" };
    }

    if (latestExisting) {
      const latestStatus = latestDelivery?.status ?? "unknown";
      if (latestStatus === "accepted") {
        return {
          accepted: true,
          message_id: latestExisting.message_id,
          ...(latestDelivery?.delivery_id ? { delivery_id: latestDelivery.delivery_id } : {}),
          delivery_status: "accepted",
          duplicate: true,
        };
      }
      if (latestStatus === "prepared" || latestStatus === "dispatching" || latestStatus === "unknown") {
        if (latestStatus === "prepared" && latestDelivery?.delivery_id && !this.closed) {
          this.enqueue(latestDelivery.delivery_id).catch(error => { this.backgroundError = error; });
        }
        return {
          accepted: false,
          pending: true,
          message_id: latestExisting.message_id,
          ...(latestDelivery?.delivery_id ? { delivery_id: latestDelivery.delivery_id } : {}),
          delivery_status: latestStatus,
          duplicate: true,
        };
      }
      const definiteUnsent = (latestStatus === "failed_before_send" || latestStatus === "expired" || latestStatus === "unsupported")
        && latestDelivery?.evidence?.evidence?.request_sent !== true;
      if (!definiteUnsent) {
        return {
          accepted: false,
          terminal: true,
          message_id: latestExisting.message_id,
          ...(latestDelivery?.delivery_id ? { delivery_id: latestDelivery.delivery_id } : {}),
          delivery_status: latestStatus,
          duplicate: true,
          reason: "ambiguous_terminal_state",
        };
      }
      if (existingAttempts >= maxAttempts) {
        return {
          accepted: false,
          terminal: true,
          message_id: latestExisting.message_id,
          ...(latestDelivery?.delivery_id ? { delivery_id: latestDelivery.delivery_id } : {}),
          delivery_status: latestStatus,
          duplicate: true,
          reason: "max_attempts_exceeded",
        };
      }
    }

    let persisted;
    try {
      const direct = this.#prepareOutgoing(null, {
        caller: callerIdentity,
        target: targetMember,
        origin: { kind: "agent_message", channel: "board_notification", source_ref: safeBoardId },
        dedupe_key: selectedDedupeKey,
        text,
        delivery_policy: "next_model_boundary",
        reply_required: false,
        ...(targetMember.host === "codex" ? { message_visibility: "hidden" } : {}),
      }, undefined, { principal, sourceVerified: false, relayInbound: false });
      persisted = this.transaction(append => {
        const record = direct.persist(append);
        const delivery = this.store.getDeliveryForMessage(record.message_id);
        return { ...record, delivery_id: delivery?.delivery_id ?? record.delivery_id };
      });
    } catch (error) {
      return {
        accepted: false,
        reason: error instanceof CoreError ? error.code : "prepare_failed",
      };
    }

    const canListenAbort = typeof signal?.addEventListener === "function" && typeof signal?.removeEventListener === "function";
    if (!persisted.duplicate && persisted.delivery_id && !this.closed) {
      const task = this.enqueue(persisted.delivery_id).catch(error => {
        this.backgroundError = error;
      });
      let timer;
      let onAbort;
      try {
        await Promise.race([
          task,
          new Promise(resolve => {
            timer = setTimeout(resolve, 200);
            if (canListenAbort) {
              if (signal.aborted) {
                resolve();
                return;
              }
              onAbort = () => resolve();
              signal.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (canListenAbort && onAbort) signal.removeEventListener("abort", onAbort);
      }
    }

    if (this.closed) {
      return { accepted: false, reason: "core_closed" };
    }
    let delivery;
    try {
      delivery = this.store.getDeliveryForMessage(persisted.message_id);
    } catch (error) {
      return { accepted: false, reason: error instanceof CoreError ? error.code : "store_closed" };
    }
    const status = delivery?.status ?? "unknown";
    if (status === "accepted") {
      return {
        accepted: true,
        message_id: persisted.message_id,
        ...(delivery?.delivery_id ? { delivery_id: delivery.delivery_id } : {}),
        delivery_status: "accepted",
        duplicate: Boolean(persisted.duplicate),
      };
    }
    const isPending = status === "prepared" || status === "dispatching" || status === "unknown";
    return {
      accepted: false,
      ...(isPending ? { pending: true } : {}),
      message_id: persisted.message_id,
      ...(delivery?.delivery_id ? { delivery_id: delivery.delivery_id } : {}),
      delivery_status: status,
      duplicate: Boolean(persisted.duplicate),
      ...(signal?.aborted ? { reason: "aborted" } : {}),
    };
  }

  async deliverEventNotification({
    localMachineId,
    subscriptionId,
    target,
    dedupeKey,
    text,
    deliveryPolicy = "next_model_boundary",
    originChannel = "event_hub",
    sourceRef,
    expiresAt = null,
    coreMessageId = null,
    reconcileOnly = false,
    signal,
  } = {}) {
    if (this.closed || signal?.aborted) {
      return { outcome: "retry", error: this.closed ? "core_closed" : "request_cancelled" };
    }
    if (!this.#eventEntry || !this.#eventNotifyAuthorized) {
      return { outcome: "failed", permanent: true, error: "events_unavailable" };
    }
    const allowedHosts = new Set(["antigravity", "codex", "windsurf"]);
    let safeMachineId;
    let safeSubId;
    let targetIdentity;
    let safeDedupeKey;
    let safeChannel;
    let safeSourceRef;
    try {
      safeMachineId = requireText(localMachineId, "localMachineId", 128);
      safeSubId = requireText(subscriptionId, "subscriptionId", 128);
      targetIdentity = normalizeIdentity(target?.identity ?? target);
      safeDedupeKey = requireText(dedupeKey, "dedupeKey", 128);
      safeChannel = requireText(originChannel, "originChannel", 64);
      safeSourceRef = requireText(sourceRef ?? `${safeSubId}:${safeDedupeKey}`, "sourceRef", 512);
      requireText(text, "text", 16384);
      if (!["next_model_boundary", "when_idle"].includes(deliveryPolicy)) throw new Error("policy");
    } catch {
      return { outcome: "failed", permanent: true, error: "invalid_input" };
    }
    if ((this.addressBookMachineId && safeMachineId !== this.addressBookMachineId) || !allowedHosts.has(targetIdentity.host)) {
      return { outcome: "failed", permanent: true, error: "unsupported_target" };
    }

    const callerIdentity = normalizeIdentity({
      machine_id: safeMachineId,
      host: "event",
      surface: "system",
      conversation_id: safeSubId,
    });
    const sourceKey = identityKey(callerIdentity);
    const principal = {
      id: "system:event-notifier",
      identity: callerIdentity,
      allowed_targets: [],
      allowed_target_scopes: [{
        machine_id: targetIdentity.machine_id,
        host: targetIdentity.host,
        surface: targetIdentity.surface,
      }],
      origin_kinds: ["external_event"],
    };

    const inspectExisting = (message) => {
      const delivery = this.store.getDeliveryForMessage(message.message_id);
      const status = delivery?.status ?? "unknown";
      const retryAfterMs = delivery?.evidence?.evidence?.retry_after_ms;
      if (status === "accepted") {
        return { outcome: "accepted", message_id: message.message_id };
      }
      if (status === "expired") {
        return { outcome: "expired", message_id: message.message_id, error: "expired" };
      }
      if (status === "failed_before_send" || status === "unsupported") {
        return { outcome: "failed", permanent: true, message_id: message.message_id, error: delivery?.error?.code ?? status };
      }
      if (status === "prepared" && delivery?.delivery_id && !this.closed) {
        this.enqueue(delivery.delivery_id).catch(error => { this.backgroundError = error; });
      }
      if (delivery?.evidence?.outcome === "busy") {
        return {
          outcome: "busy",
          message_id: message.message_id,
          retry_after_ms: Number.isSafeInteger(retryAfterMs) ? retryAfterMs : 2500,
          error: delivery?.error?.code ?? "busy",
        };
      }
      return {
        outcome: "retry",
        message_id: message.message_id,
        retry_after_ms: Number.isSafeInteger(retryAfterMs) ? retryAfterMs : 2000,
        error: status,
      };
    };

    let existing = null;
    try {
      if (typeof coreMessageId === "string" && coreMessageId.trim()) {
        const byId = this.store.getMessage(coreMessageId.trim());
        if (byId && byId.source_key === sourceKey && byId.dedupe_key === safeDedupeKey) {
          existing = byId;
        }
      }
      if (!existing) {
        existing = this.store.findMessageByDedupe(sourceKey, safeDedupeKey);
      }
    } catch (error) {
      return { outcome: "retry", error: error instanceof CoreError ? error.code : "store_error" };
    }

    if (existing) {
      return inspectExisting(existing);
    }
    if (reconcileOnly === true) {
      return { outcome: "expired", error: "expired_before_dispatch" };
    }

    const isCrossMachine = targetIdentity.machine_id !== safeMachineId;
    if (isCrossMachine) {
      return { outcome: "failed", permanent: true, error: "unsupported_target" };
    }
    const effectiveExpiresAt = expiresAt;

    let persisted;
    try {
      const direct = this.#prepareOutgoing(null, {
        caller: callerIdentity,
        target: targetIdentity,
        origin: { kind: "external_event", channel: safeChannel, source_ref: safeSourceRef },
        dedupe_key: safeDedupeKey,
        text,
        delivery_policy: deliveryPolicy,
        expires_at: effectiveExpiresAt,
        reply_required: false,
        ...(targetIdentity.host === "codex" ? { message_visibility: "hidden" } : {}),
      }, undefined, { principal, sourceVerified: false, relayInbound: false, allowNullExpiry: effectiveExpiresAt === null });
      persisted = this.transaction(append => {
        const record = direct.persist(append);
        const delivery = this.store.getDeliveryForMessage(record.message_id);
        return { ...record, delivery_id: delivery?.delivery_id ?? record.delivery_id };
      });
    } catch (error) {
      const code = error instanceof CoreError ? error.code : "prepare_failed";
      const transient = code === "target_not_found" || code === "pending_capacity" || code === "relay_rate_limited" || code === "relay_transport_busy";
      return { outcome: transient ? "retry" : "failed", ...(transient ? {} : { permanent: true }), retry_after_ms: transient ? 3000 : 0, error: code };
    }

    const canListenAbort = typeof signal?.addEventListener === "function" && typeof signal?.removeEventListener === "function";
    if (!persisted.duplicate && persisted.delivery_id && !this.closed) {
      const task = this.enqueue(persisted.delivery_id).catch(error => {
        this.backgroundError = error;
      });
      let timer;
      let onAbort;
      try {
        await Promise.race([
          task,
          new Promise(resolve => {
            timer = setTimeout(resolve, 350);
            if (canListenAbort) {
              if (signal.aborted) {
                resolve();
                return;
              }
              onAbort = () => resolve();
              signal.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (canListenAbort && onAbort) signal.removeEventListener("abort", onAbort);
      }
    }

    if (this.closed) {
      return { outcome: "retry", message_id: persisted.message_id, error: "core_closed" };
    }
    const storedMessage = this.store.getMessage(persisted.message_id);
    if (!storedMessage) {
      return { outcome: "retry", message_id: persisted.message_id, error: "store_error" };
    }
    return inspectExisting(storedMessage);
  }

  recordRelayedProcessing(messageId, { processing, sequence }) {
    const message = this.store.getMessage(messageId);
    if (!message?.relay_request_id || !["processing", "done", "failed"].includes(processing) ||
      !Number.isSafeInteger(sequence) || sequence <= (message.remote_processing_sequence ?? 0) ||
      (PROCESSING_TERMINALS.has(message.processing) && message.processing !== processing)) return false;
    return this.transaction(append => {
      const delivery = this.store.getDeliveryForMessage(messageId);
      if (!delivery || !["prepared", "dispatching", "unknown", "accepted"].includes(delivery.status)) return false;
      if (delivery.status !== "accepted") this.changeDelivery(delivery.delivery_id, "accepted",
        { outcome: "accepted", error: null, attempt_count: Math.max(1, delivery.attempt_count),
          evidence: { source: "remote_processing_receipt" } }, append);
      this.store.updateMessage(messageId, { processing, remote_processing_sequence: sequence,
        ...(message.model_observed === "unknown" ? { model_observed: "observed" } : {}) });
      if (message.processing !== processing) append(messageId, "processing", {
        processing, delivery_id: delivery.delivery_id, binding_generation: delivery.target_snapshot.binding_generation,
      });
      return true;
    });
  }

  async readChannelMessages(context, input) {
    const principal = this.principal(context, input.caller);
    const attributed = { ...input, caller: principal.identity };
    let result;
    try {
      result = await (this.channelHistoryFallback ?? this.channelContent).read(principal, attributed, { signal: context.signal });
    } catch (error) {
      if (!(error instanceof CoreError) || !/^channel_download_ledger_(?:io|changed|closed)$/.test(error.code)) throw error;
      this.channelDownloadsAvailable = false;
      this.channelHistoryFallback ??= this.createChannelHistoryFallback();
      result = await this.channelHistoryFallback.read(principal, attributed, { signal: context.signal });
    }
    if (!this.channelDownloadsAvailable) {
      result.download_service = { available: false, code: "channel_download_state_unavailable" };
      for (const message of result.messages) for (const attachment of message.attachments) {
        attachment.downloadable = false;
        attachment.download_unavailable = "channel_download_state_unavailable";
        delete attachment.attachment_ref;
        delete attachment.attachment_ref_expires_at;
      }
    }
    return result;
  }

  async downloadAttachment(context, input) {
    const principal = this.principal(context, input.caller);
    if (!this.channelDownloadsAvailable) throw new CoreError("channel_download_state_unavailable", "下载原操作记录未就绪，已保留原件并停止新下载", { request_sent: false });
    try {
      return await this.channelContent.download(principal, { ...input, caller: principal.identity }, { signal: context.signal });
    } catch (error) {
      if (error instanceof CoreError && /^channel_download_ledger_(?:io|changed|closed)$/.test(error.code)) {
        this.channelDownloadsAvailable = false;
        this.channelHistoryFallback ??= this.createChannelHistoryFallback();
      }
      throw error;
    }
  }

  getMessage(context, input) {
    assertExactKeys(input, ["caller", "message_id"], "消息查询");
    const principal = this.principal(context, input.caller);
    const message = this.authorizedMessage(principal, input.message_id);
    return this.result(message.message_id);
  }

  async wait(context, input) {
    assertExactKeys(input, ["caller", "message_id", "after_cursor", "until", "wait_ms", "limit"], "消息等待");
    const principal = this.principal(context, input.caller);
    const message = this.authorizedMessage(principal, input.message_id);
    const until = input.until ?? "reply";
    if (!WAIT_CONDITIONS.has(until)) throw new CoreError("invalid_input", "不支持该等待条件");
    const waitMs = requireInteger(input.wait_ms ?? 0, "wait_ms", 0, 45000);
    const limit = requireInteger(input.limit ?? 100, "limit", 1, 100);
    const sequence = decodeCursor(input.after_cursor, message.message_id);
    if (sequence > this.store.lastSequence(message.message_id)) throw new CoreError("invalid_cursor", "游标超出该消息已有事件");
    const signal = context.signal ?? null;
    if (signal !== null && (typeof signal.aborted !== "boolean" || typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function")) {
      throw new CoreError("invalid_input", "等待取消信号无效");
    }
    const cancelled = {
      message_id: message.message_id,
      matched: false,
      matched_by: "cancelled",
      events: [],
      next_cursor: encodeCursor(message.message_id, sequence),
      timed_out: false,
    };
    if (signal?.aborted) return cancelled;
    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;
      const listeners = this.waiters.get(message.message_id) ?? new Set();
      this.waiters.set(message.message_id, listeners);
      const finish = (response, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        listeners.delete(notify);
        if (!listeners.size && this.waiters.get(message.message_id) === listeners) this.waiters.delete(message.message_id);
        if (error) reject(error);
        else resolve(copy(response));
      };
      const onAbort = () => finish(cancelled);
      const notify = timedOut => {
        if (settled) return;
        try {
          const events = this.store.eventsAfter(message.message_id, sequence, limit);
          const matched = events.some(event => {
            if (until === "any") return true;
            if (until === "reply") return event.kind === "reply";
            if (until === "processing") return event.kind === "processing" && PROCESSING_TERMINALS.has(event.data.processing);
            return event.kind === "delivery" && DELIVERY_BOUNDARIES.has(event.data.status);
          });
          if (matched || events.length >= limit || timedOut || this.closed || waitMs === 0) {
            finish({
              message_id: message.message_id,
              matched,
              matched_by: matched ? until : this.closed ? "closed" : null,
              events,
              next_cursor: encodeCursor(message.message_id, events.at(-1)?.sequence ?? sequence),
              timed_out: !matched && !this.closed && (timedOut || waitMs === 0),
            });
          }
        } catch (error) {
          finish(null, error);
        }
      };
      listeners.add(notify);
      if (until === "reply" && waitMs > 0) this.replyWaiters.add(notify);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      if (settled) return;
      timer = setTimeout(() => notify(true), waitMs);
      notify(false);
    });
  }

  ackProcessing(context, input) {
    assertExactKeys(input, ["caller", "message_id", "delivery_id", "binding_generation", "processing", "note"], "处理回执");
    const principal = this.principal(context, input.caller);
    const message = this.authorizedMessage(principal, input.message_id);
    if (identityKey(principal.identity) !== message.target_key) {
      throw new CoreError("forbidden", "只有原接收对话可以确认该消息的处理状态", { expose_message: true, reason_code: "ack_processing_not_recipient" });
    }
    if (!["processing", "done", "failed"].includes(input.processing)) throw new CoreError("invalid_input", "处理回执状态无效");
    let note;
    if (input.note !== undefined) {
      if (typeof input.note !== "string" || Buffer.byteLength(input.note, "utf8") > 1200) {
        throw new CoreError("invalid_input", "note必须是非空且不超过280字符和1200字节的文本");
      }
      const trimmedNote = input.note.trim();
      if (!trimmedNote || [...trimmedNote].length > 280) {
        throw new CoreError("invalid_input", "note必须是非空且不超过280字符和1200字节的文本");
      }
      note = trimmedNote;
    }
    const delivery = this.store.getDeliveryForMessage(message.message_id);
    let deliveryId;
    if (input.delivery_id !== undefined) {
      deliveryId = requireText(input.delivery_id, "delivery_id", 256);
      if (!delivery || deliveryId !== delivery.delivery_id || delivery.message_id !== message.message_id) {
        throw new CoreError("delivery_mismatch", "处理回执没有对应原投递");
      }
    } else {
      if (!delivery || delivery.message_id !== message.message_id) {
        throw new CoreError("delivery_mismatch", "处理回执没有对应原投递");
      }
      deliveryId = delivery.delivery_id;
    }
    const expectedGeneration = delivery.target_snapshot?.binding_generation ?? message.envelope.target.binding_generation;
    let bindingGeneration;
    if (input.binding_generation !== undefined) {
      bindingGeneration = requireInteger(input.binding_generation, "binding_generation", 1);
      if (bindingGeneration !== expectedGeneration) {
        throw new CoreError("binding_changed", "处理回执没有对应原绑定代次");
      }
    } else {
      bindingGeneration = expectedGeneration;
    }
    const duplicate = this.transaction(append => {
      const current = this.store.getMessage(message.message_id);
      if (current.processing === input.processing) {
        if (input.processing === "processing" && note !== undefined && note !== current.processing_note) {
          const currentDelivery = this.store.getDelivery(deliveryId);
          if (!currentDelivery || !["accepted", "dispatching", "unknown"].includes(currentDelivery.status)) {
            throw new CoreError("invalid_state", "该投递尚无接收依据");
          }
          if (currentDelivery.status !== "accepted" && currentDelivery.evidence?.evidence?.partial_delivery !== true) {
            this.changeDelivery(deliveryId, "accepted", { outcome: "accepted", error: null, evidence: { source: "processing_ack", binding_generation: bindingGeneration } }, append);
          }
          this.store.updateMessage(message.message_id, {
            processing_note: note,
            ...(this.autoCompleteOnReply && current.model_observed === "unknown" ? { model_observed: "observed" } : {}),
          });
          append(message.message_id, "processing", { processing: input.processing, delivery_id: deliveryId, binding_generation: bindingGeneration, note });
          return false;
        }
        return true;
      }
      if (PROCESSING_TERMINALS.has(current.processing)) throw new CoreError("processing_conflict", "原消息已经取得终态处理回执");
      const currentDelivery = this.store.getDelivery(deliveryId);
      if (!currentDelivery || !["accepted", "dispatching", "unknown"].includes(currentDelivery.status)) throw new CoreError("invalid_state", "该投递尚无接收依据");
      if (currentDelivery.status !== "accepted" && currentDelivery.evidence?.evidence?.partial_delivery !== true) {
        this.changeDelivery(deliveryId, "accepted", { outcome: "accepted", error: null, evidence: { source: "processing_ack", binding_generation: bindingGeneration } }, append);
      }
      this.store.updateMessage(message.message_id, {
        processing: input.processing,
        ...(note !== undefined ? { processing_note: note } : {}),
        ...(this.autoCompleteOnReply && current.model_observed === "unknown" ? { model_observed: "observed" } : {}),
      });
      append(message.message_id, "processing", {
        processing: input.processing,
        delivery_id: deliveryId,
        binding_generation: bindingGeneration,
        ...(note !== undefined ? { note } : {}),
      });
      return false;
    });
    return { ...this.result(message.message_id), duplicate };
  }

  enqueue(deliveryId) {
    if (this.closed) return Promise.resolve();
    const previous = this.jobs.get(deliveryId);
    if (previous) return previous.promise;
    let resolveJob;
    let rejectJob;
    const promise = new Promise((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });
    const job = { deliveryId, promise, resolve: resolveJob, reject: rejectJob };
    this.jobs.set(deliveryId, job);
    this.queue.push(job);
    this.pump();
    return promise;
  }

  pump() {
    while (!this.closed && this.activeCount < this.maxConcurrent && this.queue.length) {
      const job = this.queue.shift();
      this.activeCount += 1;
      Promise.resolve().then(() => this.processDelivery(job.deliveryId)).then(job.resolve, job.reject).finally(() => {
        this.jobs.delete(job.deliveryId);
        this.activeCount -= 1;
        this.pump();
      });
    }
  }

  currentDispatchTarget(message, delivery) {
    const ownerWindow = message.envelope.origin.kind === "human_message" && message.envelope.origin.channel === "napcat_owner_window";
    const windowPrincipal = ownerWindow ? this.ownerWindows.recoverPrincipal(message) : null;
    const ownerReply = message.envelope.origin.kind === "human_message" && message.envelope.origin.channel === "napcat_owner_reply";
    const dynamicForward = ownerReply && !this.replyForwardPrincipals.some(principal => principal.id === message.principal_id);
    const forwarded = dynamicForward ? this.forwardedMessagePrincipal(message) : null;
    const target = this.target(message.envelope.target.binding_id);
    if (message.relay_inbound && !this.remoteRelay) throw new CoreError("target_not_found", "跨机原授权入口尚未接回");
    const relayPrincipal = message.relay_inbound ? this.remoteRelay.inboundPrincipal(message.envelope.caller, target, message.envelope.origin) : null;
    const isBoardNotify = message.principal_id === "system:board-notifier"
      && !message.relay_inbound
      && message.envelope.origin.kind === "agent_message"
      && message.envelope.origin.channel === "board_notification"
      && message.envelope.caller.host === "board"
      && message.envelope.caller.surface === "system"
      && message.envelope.caller.conversation_id === message.envelope.origin.source_ref
      && /^[a-z0-9][a-z0-9_-]{0,127}$/u.test(message.envelope.caller.conversation_id)
      && message.envelope.caller.machine_id === target.machine_id
      && (!this.addressBookMachineId || message.envelope.caller.machine_id === this.addressBookMachineId)
      && ["antigravity", "codex", "windsurf"].includes(target.host)
      && this.#boardNotifyAuthorized === true;
    const boardNotifyPrincipal = isBoardNotify ? {
      id: "system:board-notifier",
      identity: normalizeIdentity(message.envelope.caller),
      allowed_targets: [],
      allowed_target_scopes: [{ machine_id: target.machine_id, host: target.host, surface: target.surface }],
      origin_kinds: ["agent_message"],
    } : null;
    const isEventNotify = message.principal_id === "system:event-notifier"
      && !message.relay_inbound
      && message.envelope.origin.kind === "external_event"
      && message.envelope.caller.host === "event"
      && message.envelope.caller.surface === "system"
      && (!this.addressBookMachineId || message.envelope.caller.machine_id === this.addressBookMachineId)
      && ["antigravity", "codex", "windsurf"].includes(target.host)
      && this.#eventNotifyAuthorized === true;
    const eventNotifyPrincipal = isEventNotify ? {
      id: "system:event-notifier",
      identity: normalizeIdentity(message.envelope.caller),
      allowed_targets: [],
      allowed_target_scopes: [{ machine_id: target.machine_id, host: target.host, surface: target.surface }],
      origin_kinds: ["external_event"],
    } : null;
    let replyOverduePrincipal = null;
    if (message.principal_id === REPLY_OVERDUE_PRINCIPAL_ID) {
      const { origin, caller, dedupe_key: dedupeKey, reply_required: replyRequired, in_reply_to: inReplyTo } = message.envelope;
      const original = this.store.getMessage(origin.source_ref);
      const alertKind = ["unanswered_timeout", "done_without_reply"]
        .find(kind => replyOverdueDedupeKey(origin.source_ref, kind) === dedupeKey);
      if (isReplyOverdueNotice(message) && !message.relay_inbound && replyRequired === false && inReplyTo === null && alertKind) {
        replyOverduePrincipal = this.#replyOverduePrincipal(original, target);
      }
      if (!replyOverduePrincipal || identityKey(caller) !== identityKey(replyOverduePrincipal.identity)) {
        throw new CoreError("source_unverified", "回复超期提醒不能用于此收件人");
      }
      if (["prepared", "unsupported"].includes(delivery.status) && !this.#replyOverdueStillNeeded(original, alertKind)) {
        throw new CoreError("reply_overdue_not_needed", "原信已有更新，这条回复超期提醒未发送");
      }
    }
    const principal = relayPrincipal ?? windowPrincipal ?? forwarded ?? boardNotifyPrincipal ?? eventNotifyPrincipal
      ?? replyOverduePrincipal ?? this.principal({ principal_id: message.principal_id }, message.envelope.caller);
    if (ownerReply && !forwarded) {
      const rules = this.replyForwarding.filter(rule => rule.principal_id === principal.id);
      const sender = message.forward_of?.native_source?.event?.sender_id;
      if (rules.length !== 1 || !rules[0].owner_sender_allowlist.includes(sender)) {
        throw new CoreError("source_unverified", "原回信发送者已不在当前本人授权范围");
      }
    }
    normalizeSendInput(message.envelope, principal, target, { allowNullExpiry: isEventNotify });
    const outgoingTarget = isCatLinkOwnerAdapterId(delivery.target_snapshot?.adapter_id) ? this.#catLinkOwnerTarget(target) : target;
    if (!outgoingTarget || identityKey(outgoingTarget) !== delivery.target_key || outgoingTarget.adapter_id !== delivery.target_snapshot?.adapter_id) {
      throw new CoreError("binding_changed", "原投递绑定的身份或适配器已经变化");
    }
    return outgoingTarget;
  }

  async processDelivery(deliveryId) {
    if (this.closed) return;
    let delivery = this.store.getDelivery(deliveryId);
    if (!delivery) return;
    let message = this.store.getMessage(delivery.message_id);
    if (!message) throw new CoreError("message_not_found", "投递没有对应消息");
    if (delivery.status === "unknown") {
      const target = delivery.target_snapshot;
      const adapter = target ? lookupAdapter(this.adapters, target.adapter_id) : null;
      if (typeof adapter?.query !== "function") return;
      const outcome = await this.callAdapter(adapter, "query", message, delivery, target);
      this.applyOutcome(deliveryId, outcome, true);
      return;
    }
    if (!["prepared", "unsupported"].includes(delivery.status)) return;
    if (message.envelope.expires_at !== null && Date.parse(message.envelope.expires_at) <= this.nowMs()) {
      this.transaction(append => this.changeDelivery(deliveryId, "expired", { error: { code: "expired", message: "消息已超过有效期" } }, append));
      return;
    }
    const retryAfterMs = delivery.evidence?.evidence?.retry_after_ms;
    let target;
    try {
      target = this.currentDispatchTarget(message, delivery);
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
      if (error.code === "target_not_found") {
        if (delivery.status === "prepared" && delivery.evidence?.outcome === "busy" && Number.isSafeInteger(retryAfterMs)
          && this.nowMs() < Date.parse(delivery.updated_at) + retryAfterMs) return;
        this.transaction(append => this.changeDelivery(deliveryId, "prepared", {
          error: { code: "target_not_found", message: "准确目标绑定暂时不可用，原消息已保存等待恢复" },
          evidence: { outcome: "busy", delivery_id: deliveryId, target_key: delivery.target_key, evidence: { operation: "resolve", kind: "query", retry_after_ms: 5000 } },
        }, append));
        return;
      }
      this.transaction(append => this.changeDelivery(deliveryId, "failed_before_send", { error: { code: error.code, message: error.message } }, append));
      return;
    }
    if (delivery.status === "prepared" && delivery.evidence?.outcome === "busy" && Number.isSafeInteger(retryAfterMs)
      && retryAfterMs > 0 && retryAfterMs <= 45000 && this.nowMs() < Date.parse(delivery.updated_at) + retryAfterMs) return;
    const adapter = lookupAdapter(this.adapters, target.adapter_id);
    if (!target.capabilities[message.envelope.delivery_policy] || typeof adapter?.deliver !== "function") {
      if (delivery.status !== "unsupported") {
        this.transaction(append => this.changeDelivery(deliveryId, "unsupported", { error: { code: "unsupported", message: "目标暂不支持指定投递策略或缺少适配器" } }, append));
      }
      return;
    }
    const claimed = this.transaction(append => {
      const current = this.store.getDelivery(deliveryId);
      if (!["prepared", "unsupported"].includes(current.status)) return false;
      this.changeDelivery(deliveryId, "dispatching", { attempt_count: current.attempt_count + 1, error: null, outcome: null }, append);
      return true;
    });
    if (!claimed) return;
    delivery = this.store.getDelivery(deliveryId);
    message = this.store.getMessage(delivery.message_id);
    const outcome = await this.callAdapter(adapter, "deliver", message, delivery, target);
    this.applyOutcome(deliveryId, outcome, false);
  }

  async callAdapter(adapter, method, message, delivery, target) {
    const controller = new AbortController();
    this.controllers.add(controller);
    let requestStarted = false;
    let latestPartialOutcome = null;
    const onRequestStarted = () => {
      if (controller.signal.aborted) throw new CoreError("closed", "投递已取消");
      requestStarted = true;
    };
    const onPartialReceipt = partialEvidence => {
      if (method !== "deliver") return;
      try {
        const sanitized = safeAdapterOutcome({
          outcome: "unknown",
          delivery_id: delivery.delivery_id,
          target_key: delivery.target_key,
          evidence: partialEvidence,
        }, delivery, method, message);
        if (sanitized.evidence?.partial_delivery !== true || sanitized.evidence?.native_receipt?.provider !== "napcat_owner") return;
        latestPartialOutcome = sanitized;
        if (!this.closed) {
          const current = this.store.getDelivery(delivery.delivery_id);
          if (current && current.status === "dispatching" && current.target_key === delivery.target_key) {
            this.store.updateDelivery(delivery.delivery_id, { evidence: copy(sanitized), updated_at: this.timestamp() });
          }
        }
      } catch {}
    };
    const interruptedOutcome = code => {
      if (latestPartialOutcome) return { ...copy(latestPartialOutcome), error: adapterError(code) };
      if (method !== "deliver" || adapter.submissionTracking !== true || requestStarted) return unknownOutcome(delivery, code);
      const retryAfterMs = Math.min(45000, 1000 * (2 ** Math.min(6, Math.max(0, (delivery.attempt_count ?? 1) - 1))));
      return { outcome: "busy", delivery_id: delivery.delivery_id, target_key: delivery.target_key, error: adapterError("unavailable"), evidence: { operation: method, kind: "query", retry_after_ms: retryAfterMs } };
    };
    let onAbort;
    const interrupted = new Promise(resolve => {
      onAbort = () => resolve({ error: adapterError(controller.signal.reason?.code ?? "closed") });
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const attachmentCount = method === "deliver" && Array.isArray(message?.envelope?.attachment_refs) ? message.envelope.attachment_refs.length : 0;
    const isLongRelayText = method === "deliver"
      && delivery?.target_snapshot?.adapter_id === "core-remote-relay"
      && typeof message?.envelope?.text === "string"
      && message.envelope.text.length > 1000;
    let effectiveTimeoutMs = attachmentCount > 0
      ? Math.max(this.deliveryTimeoutMs, Math.min(1600000, this.deliveryTimeoutMs + attachmentCount * 48000))
      : isLongRelayText
        ? Math.max(this.deliveryTimeoutMs, 35000)
        : this.deliveryTimeoutMs;
    if (method === "deliver" && typeof adapter.estimateDeliveryTimeoutMs === "function") {
      try {
        const estimatedTimeoutMs = adapter.estimateDeliveryTimeoutMs({ message, baseTimeoutMs: this.deliveryTimeoutMs });
        if (Number.isSafeInteger(estimatedTimeoutMs)) {
          effectiveTimeoutMs = Math.max(effectiveTimeoutMs, Math.min(1_600_000, estimatedTimeoutMs));
        }
      } catch {}
    }
    const timer = setTimeout(() => controller.abort({ code: "delivery_timeout" }), effectiveTimeoutMs);
    try {
      let returned;
      try {
        if (controller.signal.aborted) throw new CoreError("closed", "投递已取消");
        returned = adapter[method]({
          message: copy(message), delivery: copy(delivery), target: copy(target),
          signal: controller.signal, onRequestStarted,
          ...(method === "deliver" ? { onPartialReceipt } : {}),
        });
      } catch {
        return interruptedOutcome("adapter_error");
      }
      const invocation = Promise.resolve(returned).then(result => ({ result }), () => ({ error: adapterError("adapter_error") }));
      const response = await Promise.race([invocation, interrupted]);
      if (response.error) return interruptedOutcome(response.error.code);
      try {
        return safeAdapterOutcome(response.result, delivery, method, message, { requestStarted });
      } catch {
        return unknownOutcome(delivery, "invalid_adapter_result");
      }
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      this.controllers.delete(controller);
    }
  }

  applyOutcome(deliveryId, outcome, queried) {
    this.transaction(append => {
      const current = this.store.getDelivery(deliveryId);
      if (!current) return;
      let normalized = outcome?.evidence?.operation
        ? outcome
        : safeAdapterOutcome(outcome, current, queried ? "query" : "deliver", this.store.getMessage(current.message_id));
      const allowedStatus = ["dispatching", "unknown"].includes(current.status)
        || (queried && current.status === "prepared" && current.target_snapshot?.adapter_id === "core-remote-relay"
          && (normalized.outcome === "accepted" || normalized.outcome === "failed_before_send"));
      if (!allowedStatus) return;
      const confirmedUnsentQuery = queried && current.status === "unknown"
        && (["codex", "windsurf"].includes(current.target_snapshot?.host) || current.target_snapshot?.adapter_id === "core-remote-relay")
        && normalized.evidence?.kind === "receipt" && normalized.evidence.operation === "query" && normalized.evidence.request_sent === false;
      const status = normalized.outcome === "busy" ? queried && !confirmedUnsentQuery ? "unknown" : "prepared" : normalized.outcome;
      if (queried && current.status === "unknown" && status === "unknown") {
        const preservePartialReceipt = current.evidence?.evidence?.partial_delivery === true
          && current.evidence?.evidence?.native_receipt?.provider === "napcat_owner"
          && normalized.evidence?.native_receipt === undefined;
        if (preservePartialReceipt) return;
        const hadCloudFallbackExhausted = current.error?.cloud_fallback_exhausted === true;
        const observedCloudFallbackExhausted = normalized.error?.cloud_fallback_exhausted === true;
        if (current.evidence?.outcome === normalized.outcome
          && (hadCloudFallbackExhausted || !observedCloudFallbackExhausted)
          && (current.error?.code ?? null) === (normalized.error?.code ?? null)) {
          return;
        }
        if (hadCloudFallbackExhausted && !observedCloudFallbackExhausted && normalized.error) {
          normalized = { ...normalized, error: withCloudFallbackExhausted(normalized.error, normalized.outcome) };
        }
      }
      this.changeDelivery(deliveryId, status, { outcome: normalized.outcome, error: normalized.error ?? null, evidence: copy(normalized) }, append);
    });
  }

  async dispatchPending() {
    this.assertOpen();
    if (this.dispatchPromise) return this.dispatchPromise;
    this.backgroundError = null;
    const dispatch = (async () => {
      let checked = 0;
      for (const deliveries of this.deliveryPages(["prepared", "unsupported", "unknown"])) {
        if (this.closed) break;
        await Promise.all(deliveries.map(delivery => this.enqueue(delivery.delivery_id)));
        checked += deliveries.length;
      }
      return { checked };
    })();
    this.dispatchPromise = dispatch;
    try {
      return await dispatch;
    } catch (error) {
      this.backgroundError = error;
      throw error;
    } finally {
      if (this.dispatchPromise === dispatch) this.dispatchPromise = null;
    }
  }

  qqTargetKeys() {
    const keys = new Set();
    for (const target of registryValues(this.targets)) {
      if (target?.host === "qq") {
        try {
          keys.add(identityKey(target));
        } catch {}
      }
    }
    return [...keys];
  }

  *qqDeliveryPages(statuses, pageSize = DELIVERY_PAGE_SIZE) {
    const targetKeys = this.qqTargetKeys();
    if (!targetKeys.length) return;
    if (typeof this.store.listDeliveriesForTargets === "function") {
      let afterId;
      while (true) {
        const page = this.store.listDeliveriesForTargets({ targetKeys, statuses, limit: pageSize, ...(afterId ? { after_id: afterId } : {}) });
        if (!page.length) return;
        let previousId = afterId;
        for (const delivery of page) {
          if (previousId && delivery.delivery_id <= previousId) throw new CoreError("store_pagination_error", "投递分页没有按原游标继续递增");
          previousId = delivery.delivery_id;
        }
        afterId = previousId;
        yield page;
        if (page.length < pageSize) return;
      }
    }
    for (const page of this.deliveryPages(statuses, pageSize)) {
      const filtered = page.filter(delivery => delivery.target_snapshot?.host === "qq");
      if (filtered.length) yield filtered;
    }
  }

  isMultiReplyQqMessage(message, delivery, adapter) {
    if (message?.envelope?.target?.host !== "qq" || !message.reply_forward_binding) return false;
    const resolvedAdapter = adapter ?? lookupAdapter(this.adapters, delivery?.target_snapshot?.adapter_id);
    return typeof resolvedAdapter?.observeReplies === "function";
  }

  isAllowedOwnerReplySender(message, senderId) {
    const binding = message?.reply_forward_binding;
    if (!binding) return true;
    if (!Array.isArray(binding.owner_sender_allowlist) || !binding.owner_sender_allowlist.includes(senderId)) return false;
    const explicitRules = this.replyForwarding.filter(rule => rule.principal_id === binding.principal_id);
    if (explicitRules.length > 0) {
      return explicitRules.length === 1 && explicitRules[0].owner_sender_allowlist.includes(senderId);
    }
    const autoRules = this.automaticReplyForwarding.filter(rule => rule.binding_id === binding.from_target?.binding_id);
    if (autoRules.length > 0) {
      return autoRules.some(rule => rule.owner_sender_allowlist.includes(senderId));
    }
    return true;
  }

  observedOwnerReplyEvents(messageId, { refresh = false } = {}) {
    if (!refresh && this.repliedOwnerEventIds.has(messageId)) {
      return this.repliedOwnerEventIds.get(messageId);
    }
    const ids = new Set();
    let lastObservedAtMs = NaN;
    let sequence = 0;
    while (true) {
      const events = this.store.eventsAfter(messageId, sequence, REPLY_EVENT_PAGE_SIZE);
      if (!events.length) break;
      for (const event of events) {
        if (event.message_id !== messageId || !Number.isSafeInteger(event.sequence) || event.sequence <= sequence) {
          throw new CoreError("store_pagination_error", "回复事件分页没有按原消息游标继续递增");
        }
        sequence = event.sequence;
        if (event.kind === "reply") {
          const eventId = event.data?.native_source?.event?.event_id;
          if (typeof eventId === "string" && eventId) ids.add(eventId);
          const observedMs = Date.parse(event.data?.evidence?.observed_at ?? event.created_at);
          if (Number.isFinite(observedMs) && (!Number.isFinite(lastObservedAtMs) || observedMs > lastObservedAtMs)) {
            lastObservedAtMs = observedMs;
          }
        }
      }
      if (events.length < REPLY_EVENT_PAGE_SIZE) break;
    }
    const entry = { ids, lastObservedAtMs };
    this.repliedOwnerEventIds.delete(messageId);
    if (this.repliedOwnerEventIds.size >= MAX_REPLIED_MESSAGES_CACHE) {
      this.repliedOwnerEventIds.delete(this.repliedOwnerEventIds.keys().next().value);
    }
    this.repliedOwnerEventIds.set(messageId, entry);
    return entry;
  }

  qqActivityAtMs(message, delivery, adapter) {
    const acceptedAtMs = Date.parse(delivery?.updated_at ?? delivery?.created_at);
    if (!this.isMultiReplyQqMessage(message, delivery, adapter)) return acceptedAtMs;
    const observed = this.observedOwnerReplyEvents(message.message_id);
    return Number.isFinite(observed.lastObservedAtMs)
      && (!Number.isFinite(acceptedAtMs) || observed.lastObservedAtMs > acceptedAtMs)
      ? observed.lastObservedAtMs
      : acceptedAtMs;
  }

  rememberOwnerReplyEvent(messageId, eventId, observedAtMs) {
    const entry = this.observedOwnerReplyEvents(messageId);
    if (typeof eventId === "string" && eventId) entry.ids.add(eventId);
    if (Number.isFinite(observedAtMs) && (!Number.isFinite(entry.lastObservedAtMs) || observedAtMs > entry.lastObservedAtMs)) {
      entry.lastObservedAtMs = observedAtMs;
    }
    this.repliedOwnerEventIds.delete(messageId);
    this.repliedOwnerEventIds.set(messageId, entry);
  }

  isReplyForwardActive(message, delivery, nowMs) {
    const observed = this.observedOwnerReplyEvents(message.message_id);
    if (observed.ids.size === 0) return true;
    const ttlMs = Math.max(message.reply_forward_binding?.ttl_ms ?? 0, this.qqReplyRecentMs);
    const acceptedAtMs = Date.parse(delivery.updated_at ?? delivery.created_at);
    if (Number.isFinite(acceptedAtMs) && nowMs - acceptedAtMs <= ttlMs) return true;
    if (Number.isFinite(observed.lastObservedAtMs) && nowMs - observed.lastObservedAtMs <= this.qqReplyRecentMs) return true;
    return false;
  }

  rememberRepliedMessage(messageId) {
    if (this.repliedMessages.has(messageId)) return;
    if (this.repliedMessages.size >= MAX_REPLIED_MESSAGES_CACHE) {
      this.repliedMessages.delete(this.repliedMessages.values().next().value);
    }
    this.repliedMessages.add(messageId);
  }

  rememberRecentQqDelivery(deliveryId, acceptedAtMs = this.nowMs()) {
    this.recentQqDeliveries.delete(deliveryId);
    this.recentQqDeliveries.set(deliveryId, acceptedAtMs);
    this.recentQqEnqueuedSeq.delete(deliveryId);
    this.recentQqEnqueuedSeq.set(deliveryId, ++this.recentQqSeq);
    while (this.recentQqDeliveries.size > MAX_RECENT_QQ_DELIVERIES) {
      const evicted = this.recentQqDeliveries.keys().next().value;
      this.recentQqDeliveries.delete(evicted);
      this.recentQqEnqueuedSeq.delete(evicted);
    }
  }

  deleteRecentQqDelivery(deliveryId) {
    this.recentQqDeliveries.delete(deliveryId);
    this.recentQqEnqueuedSeq.delete(deliveryId);
  }

  markQqChecked(deliveryId) {
    this.qqLastCheckedTick.delete(deliveryId);
    if (this.qqLastCheckedTick.size >= MAX_REPLIED_MESSAGES_CACHE) {
      this.qqLastCheckedTick.delete(this.qqLastCheckedTick.keys().next().value);
    }
    this.qqLastCheckedTick.set(deliveryId, ++this.qqCheckTick);
  }

  bootstrapRecentQqDeliveries() {
    const nowMs = this.nowMs();
    const recent = [];
    for (const page of this.qqDeliveryPages(["accepted", "unknown"])) {
      for (const delivery of page) {
        if (delivery.target_snapshot?.host !== "qq" || !isReplyObservableDelivery(delivery)) continue;
        const message = this.store.getMessage(delivery.message_id);
        if (!message) continue;
        if (this.isMultiReplyQqMessage(message, delivery)) {
          if (!this.isReplyForwardActive(message, delivery, nowMs)) continue;
          const activityMs = this.qqActivityAtMs(message, delivery);
          if (!Number.isFinite(activityMs) || nowMs - activityMs > this.qqReplyRecentMs) continue;
          recent.push({ deliveryId: delivery.delivery_id, acceptedAtMs: activityMs });
          continue;
        }
        const acceptedAtMs = Date.parse(delivery.updated_at ?? delivery.created_at);
        if (!Number.isFinite(acceptedAtMs) || nowMs - acceptedAtMs > this.qqReplyRecentMs) continue;
        if (this.hasReply(delivery.message_id)) continue;
        recent.push({ deliveryId: delivery.delivery_id, acceptedAtMs });
      }
    }
    recent.sort((left, right) => left.acceptedAtMs - right.acceptedAtMs);
    for (const item of recent.slice(-MAX_RECENT_QQ_DELIVERIES)) {
      this.rememberRecentQqDelivery(item.deliveryId, item.acceptedAtMs);
    }
  }

  hasReply(messageId) {
    if (this.repliedMessages.has(messageId)) return true;
    let sequence = 0;
    while (true) {
      const events = this.store.eventsAfter(messageId, sequence, REPLY_EVENT_PAGE_SIZE);
      if (!events.length) return false;
      for (const event of events) {
        if (event.message_id !== messageId || !Number.isSafeInteger(event.sequence) || event.sequence <= sequence) {
          throw new CoreError("store_pagination_error", "回复事件分页没有按原消息游标继续递增");
        }
        sequence = event.sequence;
        if (event.kind === "reply") {
          this.rememberRepliedMessage(messageId);
          return true;
        }
      }
      if (events.length < REPLY_EVENT_PAGE_SIZE) return false;
    }
  }

  async callReplyObserver(adapter, message, delivery, target, release) {
    const controller = new AbortController();
    this.controllers.add(controller);
    let onAbort;
    const interrupted = new Promise(resolve => {
      onAbort = () => resolve(null);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const timer = setTimeout(() => controller.abort({ code: "delivery_timeout" }), this.deliveryTimeoutMs);
    const invocation = Promise.resolve().then(() => {
      if (controller.signal.aborted) return null;
      return adapter.observeReply({ message: copy(message), delivery: copy(delivery), target: copy(target), signal: controller.signal });
    }).then(result => controller.signal.aborted ? null : safeObservedReply(result, target, delivery), () => null).finally(() => {
      this.controllers.delete(controller);
      this.replyInvocations.delete(invocation);
      release?.();
    });
    this.replyInvocations.add(invocation);
    try {
      return await Promise.race([invocation, interrupted]);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  async callReplyObservers(adapter, message, delivery, target, release) {
    if (!this.isMultiReplyQqMessage(message, delivery, adapter)) {
      const single = await this.callReplyObserver(adapter, message, delivery, target, release);
      return single ? [single] : [];
    }
    const controller = new AbortController();
    this.controllers.add(controller);
    let onAbort;
    const interrupted = new Promise(resolve => {
      onAbort = () => resolve([]);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const timer = setTimeout(() => controller.abort({ code: "delivery_timeout" }), this.deliveryTimeoutMs);
    const invocation = Promise.resolve().then(() => {
      if (controller.signal.aborted) return [];
      return adapter.observeReplies({ message: copy(message), delivery: copy(delivery), target: copy(target), signal: controller.signal });
    }).then(results => {
      if (controller.signal.aborted || !Array.isArray(results) || results.length > 100) return [];
      const valid = [];
      for (const item of results) {
        const observed = safeObservedReply(item, target, delivery);
        if (!observed) return [];
        valid.push(observed);
      }
      return valid;
    }, () => []).finally(() => {
      this.controllers.delete(controller);
      this.replyInvocations.delete(invocation);
      release?.();
    });
    this.replyInvocations.add(invocation);
    try {
      return await Promise.race([invocation, interrupted]);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  replyCandidate(delivery) {
    if (!isReplyObservableDelivery(delivery)) return null;
    const message = this.store.getMessage(delivery.message_id);
    if (!message) return null;
    if (message.principal_id === "system:board-notifier" || message.principal_id === "system:event-notifier"
      || message.principal_id === REPLY_OVERDUE_PRINCIPAL_ID
      || message.envelope?.origin?.channel === "board_notification" || message.envelope?.origin?.kind === "external_event") return null;
    let target;
    try {
      target = this.currentDispatchTarget(message, delivery);
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
      return null;
    }
    const adapter = lookupAdapter(this.adapters, target.adapter_id);
    if (this.isMultiReplyQqMessage(message, delivery, adapter)) {
      if (!this.isReplyForwardActive(message, delivery, this.nowMs())) return null;
      return { delivery, message, target, adapter };
    }
    if (typeof adapter?.observeReply !== "function") return null;
    if (this.hasReply(message.message_id)) return null;
    return { delivery, message, target, adapter };
  }

  waitingHostReply(passes, prioritized) {
    for (const [host, pacer] of this.replyPacers.entries()) {
      const pass = passes.get(host);
      if (!pacer.available(pass.waiting)) continue;
      let first = null;
      let next = null;
      for (const [messageId, listeners] of this.waiters.entries()) {
        if (!pacer.activelyWaiting(listeners)) continue;
        const delivery = this.store.getDeliveryForMessage(messageId);
        if (!delivery || prioritized.has(delivery.delivery_id) || pacer.reading.has(delivery.delivery_id)) continue;
        const candidate = this.replyCandidate(delivery);
        const activityAtMs = candidate && host === "qq" ? this.qqActivityAtMs(candidate.message, delivery, candidate.adapter) : undefined;
        if (!candidate || candidate.target.host !== host || !pacer.isOld(pass, candidate.message, delivery, activityAtMs)) continue;
        if (!first || delivery.delivery_id < first.delivery.delivery_id) first = candidate;
        if ((pacer.waiting.cursor === null || delivery.delivery_id > pacer.waiting.cursor)
          && (!next || delivery.delivery_id < next.delivery.delivery_id)) next = candidate;
      }
      if (!next && first) pacer.waiting.cursor = null;
      if (next ?? first) return next ?? first;
    }
    return null;
  }

  hotQqDeliveryIds(nowMs, excluded = null, { minSeq = 0 } = {}) {
    if (!this.recentQqDeliveries.size) return [];
    const ids = [];
    const entries = [...this.recentQqDeliveries.entries()];
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [deliveryId, acceptedAtMs] = entries[index];
      if (!Number.isFinite(acceptedAtMs) || nowMs - acceptedAtMs > this.qqReplyRecentMs) {
        this.deleteRecentQqDelivery(deliveryId);
        continue;
      }
      if (minSeq > 0 && (this.recentQqEnqueuedSeq.get(deliveryId) ?? 0) <= minSeq) continue;
      if (excluded?.has(deliveryId)) continue;
      ids.push(deliveryId);
    }
    return ids;
  }

  takeNextHotQqCandidate(nowMs, prioritized, { minSeq = 0 } = {}) {
    const entries = [...this.recentQqDeliveries.entries()];
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [deliveryId, acceptedAtMs] = entries[index];
      if (!Number.isFinite(acceptedAtMs) || nowMs - acceptedAtMs > this.qqReplyRecentMs) {
        this.deleteRecentQqDelivery(deliveryId);
        continue;
      }
      if (minSeq > 0 && (this.recentQqEnqueuedSeq.get(deliveryId) ?? 0) <= minSeq) continue;
      if (prioritized.has(deliveryId)) continue;
      prioritized.add(deliveryId);
      const candidate = this.replyCandidate(this.store.getDelivery(deliveryId));
      if (!candidate) {
        this.deleteRecentQqDelivery(deliveryId);
        continue;
      }
      return candidate;
    }
    return null;
  }

  takeNextAgedQqCandidate(passes, prioritized, allowWrap = true) {
    const pacer = this.replyPacers.get("qq");
    const pass = passes.get("qq");
    if (!pacer || !pass || !pacer.available(pass.passive)) return null;
    const nowMs = this.nowMs();
    const cohort = this.agedQqCohortBefore ?? (nowMs - this.qqReplyRecentMs);
    const cohortAged = [];
    const freshAged = [];
    for (const page of this.qqDeliveryPages(["accepted", "unknown"])) {
      for (const delivery of page) {
        if (delivery.target_snapshot?.host !== "qq" || !isReplyObservableDelivery(delivery)) continue;
        if (prioritized.has(delivery.delivery_id) || pacer.reading.has(delivery.delivery_id)) continue;
        const candidate = this.replyCandidate(delivery);
        if (!candidate || candidate.target.host !== "qq") continue;
        const activityAtMs = this.qqActivityAtMs(candidate.message, delivery, candidate.adapter);
        if (!Number.isFinite(activityAtMs)) continue;
        if (!pacer.isOld({ now: nowMs }, candidate.message, delivery, activityAtMs)) continue;
        const item = { acceptedAtMs: activityAtMs, deliveryId: delivery.delivery_id, candidate };
        if (this.agedQqCohortBefore !== null && activityAtMs > this.agedQqCohortBefore) {
          if (!this.agedQqPreempted.has(delivery.delivery_id)) freshAged.push(item);
        } else if (activityAtMs <= cohort) {
          cohortAged.push(item);
        }
      }
    }
    const byNewest = (left, right) => (right.acceptedAtMs - left.acceptedAtMs)
      || (left.deliveryId < right.deliveryId ? -1 : left.deliveryId > right.deliveryId ? 1 : 0);
    cohortAged.sort(byNewest);
    freshAged.sort(byNewest);

    let nextCohortItem = null;
    if (cohortAged.length) {
      if (this.agedQqCursor) {
        nextCohortItem = cohortAged.find(item => item.acceptedAtMs < this.agedQqCursor.acceptedAtMs
          || (item.acceptedAtMs === this.agedQqCursor.acceptedAtMs && item.deliveryId > this.agedQqCursor.deliveryId)) ?? null;
      } else {
        nextCohortItem = cohortAged[0];
      }
    }

    let selected = null;
    let usedPreempt = false;
    // 刚跨过 4h 热池线的新老化 QQ 优先插队（避免等完旧批次全部古董），并与旧批次按 1:1 公平交替防饿死历史旧信
    if (freshAged.length && (!this.agedQqLastWasPreempt || !nextCohortItem)) {
      selected = freshAged[0];
      usedPreempt = true;
    } else if (nextCohortItem) {
      selected = nextCohortItem;
    }

    if (!selected) {
      const hadState = this.agedQqCohortBefore !== null || this.agedQqCursor !== null || this.agedQqPreempted.size > 0;
      this.agedQqCursor = null;
      this.agedQqCohortBefore = null;
      this.agedQqPreempted.clear();
      this.agedQqLastWasPreempt = false;
      if (hadState && allowWrap) {
        return this.takeNextAgedQqCandidate(passes, prioritized, false);
      }
      return null;
    }

    if (usedPreempt) {
      if (this.agedQqPreempted.size >= MAX_REPLIED_MESSAGES_CACHE) {
        this.agedQqPreempted.delete(this.agedQqPreempted.values().next().value);
      }
      this.agedQqPreempted.add(selected.deliveryId);
      this.agedQqLastWasPreempt = true;
    } else {
      this.agedQqCohortBefore = cohort;
      this.agedQqCursor = { acceptedAtMs: selected.acceptedAtMs, deliveryId: selected.deliveryId };
      this.agedQqLastWasPreempt = false;
    }
    prioritized.add(selected.deliveryId);
    pass.passive.used = true;
    pacer.passive.reading = true;
    pacer.reading.add(selected.deliveryId);
    const listeners = this.waiters.get(selected.candidate.message.message_id) ?? [];
    for (const listener of listeners) pacer.waiters.delete(listener);
    const release = () => {
      pacer.reading.delete(selected.deliveryId);
      pacer.passive.reading = false;
      pacer.passive.nextAt = this.nowMs() + pacer.passive.gap;
    };
    return { candidate: selected.candidate, release };
  }

  pollReplies() {
    this.assertOpen();
    if (this.replyPollPromise) return this.replyPollPromise;
    const poll = Promise.resolve().then(async () => {
      let checked = 0;
      let replies = 0;
      const passes = new Map([...this.replyPacers.entries()].map(([host, pacer]) => [host, pacer.begin()]));
      const prioritized = new Set();
      let scanned = true;

      const observeCandidate = async (candidate, preReservedRelease) => {
        const { delivery, message, target, adapter } = candidate;
        const pacer = this.replyPacers.get(target.host);
        const activityAtMs = target.host === "qq" ? this.qqActivityAtMs(message, delivery, adapter) : undefined;
        const release = preReservedRelease !== undefined ? preReservedRelease
          : pacer ? pacer.reserve(passes.get(target.host), message, delivery, this.waiters.get(message.message_id), activityAtMs)
          : undefined;
        if (release === null) return;
        checked += 1;
        const observedList = await this.callReplyObservers(adapter, message, delivery, target, release);
        if (!observedList.length || this.closed) return;
        const multiQq = this.isMultiReplyQqMessage(message, delivery, adapter);
        if (!multiQq) {
          const reply = observedList[0];
          const appended = this.transaction(append => {
            const currentDelivery = this.store.getDelivery(delivery.delivery_id);
            const currentMessage = this.store.getMessage(message.message_id);
            if (!isReplyObservableDelivery(currentDelivery) || currentDelivery.message_id !== message.message_id
              || !currentMessage || this.hasReply(message.message_id)) return false;
            let currentTarget;
            try {
              currentTarget = this.currentDispatchTarget(currentMessage, currentDelivery);
            } catch (error) {
              if (!(error instanceof CoreError)) throw error;
              return false;
            }
            if (identityKey(currentTarget) !== identityKey(target) || currentTarget.binding_id !== target.binding_id
              || currentTarget.binding_generation !== target.binding_generation || currentTarget.adapter_id !== target.adapter_id
              || lookupAdapter(this.adapters, target.adapter_id) !== adapter) return false;
            if (currentTarget.host === "qq" && currentMessage.reply_forward_binding
              && !this.isAllowedOwnerReplySender(currentMessage, reply.native_source?.event?.sender_id)) return false;
            const observedAt = this.timestamp();
            const event = append(message.message_id, "reply", {
              delivery_id: delivery.delivery_id,
              ...reply,
              evidence: {
                kind: "native_reply",
                source: "adapter.observeReply",
                ...normalizeIdentity(target),
                adapter_id: target.adapter_id,
                binding_id: target.binding_id,
                binding_generation: target.binding_generation,
                observed_at: observedAt,
              },
            });
            const forward = this.persistOwnerReplyForward(currentMessage, currentDelivery, reply, currentMessage.reply_forward_binding, observedAt, append);
            if (currentMessage.reply_forward_binding && !forward) append(message.message_id, "reply_forward_blocked", { code: "unverified_reply_forward" });
            return { forward_delivery_id: forward?.delivery_id };
          });
          if (appended) {
            replies += 1;
            this.rememberRepliedMessage(message.message_id);
            this.deleteRecentQqDelivery(delivery.delivery_id);
            if (appended.forward_delivery_id) this.enqueue(appended.forward_delivery_id).catch(error => { this.backgroundError = error; });
          }
          return;
        }
        const preSeen = this.observedOwnerReplyEvents(message.message_id).ids;
        const freshReplies = observedList.filter(item => {
          const eventId = item?.native_source?.event?.event_id;
          return typeof eventId === "string" && eventId && !preSeen.has(eventId);
        });
        if (!freshReplies.length) return;
        const committed = this.transaction(append => {
          const currentDelivery = this.store.getDelivery(delivery.delivery_id);
          const currentMessage = this.store.getMessage(message.message_id);
          if (!isReplyObservableDelivery(currentDelivery) || currentDelivery.message_id !== message.message_id
            || !currentMessage || !this.isMultiReplyQqMessage(currentMessage, currentDelivery, adapter)) return [];
          let currentTarget;
          try {
            currentTarget = this.currentDispatchTarget(currentMessage, currentDelivery);
          } catch (error) {
            if (!(error instanceof CoreError)) throw error;
            return [];
          }
          if (identityKey(currentTarget) !== identityKey(target) || currentTarget.binding_id !== target.binding_id
            || currentTarget.binding_generation !== target.binding_generation || currentTarget.adapter_id !== target.adapter_id
            || lookupAdapter(this.adapters, target.adapter_id) !== adapter) return [];
          const persistedSeen = new Set(this.observedOwnerReplyEvents(message.message_id, { refresh: true }).ids);
          const added = [];
          for (const reply of freshReplies) {
            const eventId = reply?.native_source?.event?.event_id;
            if (!eventId || persistedSeen.has(eventId)) continue;
            if (!this.isAllowedOwnerReplySender(currentMessage, reply.native_source?.event?.sender_id)) continue;
            const observedAt = this.timestamp();
            const event = append(message.message_id, "reply", {
              delivery_id: delivery.delivery_id,
              ...reply,
              evidence: {
                kind: "native_reply",
                source: "adapter.observeReply",
                ...normalizeIdentity(target),
                adapter_id: target.adapter_id,
                binding_id: target.binding_id,
                binding_generation: target.binding_generation,
                observed_at: observedAt,
              },
            });
            persistedSeen.add(eventId);
            const forward = this.persistOwnerReplyForward(currentMessage, currentDelivery, reply, currentMessage.reply_forward_binding, observedAt, append);
            if (!forward) append(message.message_id, "reply_forward_blocked", { code: "unverified_reply_forward" });
            const observedAtMs = Date.parse(observedAt);
            added.push({
              eventId,
              observedAtMs: Number.isFinite(observedAtMs) ? observedAtMs : this.nowMs(),
              forward_delivery_id: forward?.duplicate ? null : (forward?.delivery_id ?? null),
            });
          }
          return added;
        });
        if (Array.isArray(committed) && committed.length) {
          replies += committed.length;
          let maxObservedAtMs = NaN;
          for (const item of committed) {
            this.rememberOwnerReplyEvent(message.message_id, item.eventId, item.observedAtMs);
            if (Number.isFinite(item.observedAtMs) && (!Number.isFinite(maxObservedAtMs) || item.observedAtMs > maxObservedAtMs)) {
              maxObservedAtMs = item.observedAtMs;
            }
            if (item.forward_delivery_id) this.enqueue(item.forward_delivery_id).catch(error => { this.backgroundError = error; });
          }
          const renewAtMs = Number.isFinite(maxObservedAtMs) ? maxObservedAtMs : this.qqActivityAtMs(message, delivery, adapter);
          this.rememberRecentQqDelivery(delivery.delivery_id, Number.isFinite(renewAtMs) ? renewAtMs : this.nowMs());
        }
      };

      const qqPacer = this.replyPacers.get("qq");
      const qqPass = passes.get("qq");
      const pollStartSeq = this.recentQqSeq;
      let agedQqExhausted = false;
      let inFlightHotChecks = 0;

      // 热池 + 溢出/reply_required 非老化 QQ 共用统一每轮上限（MAX_ACTIVE_QQ_PER_POLL）与公平轮转，避免满池 QQ 堵死非 QQ 扫描
      const drainActiveQq = async () => {
        if (this.closed || this.replyInvocations.size >= this.maxConcurrent || !qqPacer || !qqPass) return;
        const nowMs = this.nowMs();
        const activeById = new Map();
        const consider = (delivery) => {
          if (!delivery || delivery.target_snapshot?.host !== "qq" || !isReplyObservableDelivery(delivery)) return;
          if (activeById.has(delivery.delivery_id) || prioritized.has(delivery.delivery_id) || qqPacer.reading.has(delivery.delivery_id)) return;
          const candidate = this.replyCandidate(delivery);
          if (!candidate || candidate.target.host !== "qq") {
            this.deleteRecentQqDelivery(delivery.delivery_id);
            return;
          }
          const activityAtMs = this.qqActivityAtMs(candidate.message, delivery, candidate.adapter);
          if (qqPacer.isOld(qqPass, candidate.message, delivery, activityAtMs)) {
            this.deleteRecentQqDelivery(delivery.delivery_id);
            return;
          }
          const multiQq = this.isMultiReplyQqMessage(candidate.message, delivery, candidate.adapter);
          const hasReplied = multiQq && this.observedOwnerReplyEvents(candidate.message.message_id).ids.size > 0;
          const lastTick = this.qqLastCheckedTick.get(delivery.delivery_id) ?? 0;
          const tier = (candidate.message.envelope.reply_required === true || (!hasReplied && lastTick === 0)) ? 0
            : !hasReplied ? 1 : 2;
          activeById.set(delivery.delivery_id, { candidate, tier, lastTick, activityAtMs: Number.isFinite(activityAtMs) ? activityAtMs : 0 });
        };

        for (const deliveryId of this.hotQqDeliveryIds(nowMs, prioritized)) {
          consider(this.store.getDelivery(deliveryId));
        }
        for (const page of this.qqDeliveryPages(["accepted", "unknown"])) {
          for (const delivery of page) consider(delivery);
        }
        if (!activeById.size) return;

        const batch = [...activeById.values()]
          .sort((left, right) => (left.tier - right.tier)
            || (left.lastTick - right.lastTick)
            || (right.activityAtMs - left.activityAtMs)
            || (left.candidate.delivery.delivery_id < right.candidate.delivery.delivery_id ? -1 : 1))
          .slice(0, MAX_ACTIVE_QQ_PER_POLL);

        let idx = 0;
        const activeWorker = async () => {
          while (!this.closed && idx < batch.length && this.replyInvocations.size < this.maxConcurrent) {
            const entry = batch[idx++];
            const deliveryId = entry.candidate.delivery.delivery_id;
            if (prioritized.has(deliveryId)) continue;
            prioritized.add(deliveryId);
            this.markQqChecked(deliveryId);
            await observeCandidate(entry.candidate);
          }
        };
        const results = await Promise.allSettled(Array.from({ length: Math.min(this.maxConcurrent, batch.length) }, activeWorker));
        const failed = results.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
      };

      const drainNewlyEnqueuedHotQq = async () => {
        if (this.closed || this.replyInvocations.size >= this.maxConcurrent || inFlightHotChecks >= MAX_ACTIVE_QQ_PER_POLL) return;
        const remaining = MAX_ACTIVE_QQ_PER_POLL - inFlightHotChecks;
        const freshIds = this.hotQqDeliveryIds(this.nowMs(), prioritized, { minSeq: pollStartSeq }).slice(0, remaining);
        if (!freshIds.length) return;
        let idx = 0;
        const freshWorker = async () => {
          while (!this.closed && idx < freshIds.length && this.replyInvocations.size < this.maxConcurrent && inFlightHotChecks < MAX_ACTIVE_QQ_PER_POLL) {
            const deliveryId = freshIds[idx++];
            if (prioritized.has(deliveryId)) continue;
            prioritized.add(deliveryId);
            const candidate = this.replyCandidate(this.store.getDelivery(deliveryId));
            if (!candidate) {
              this.deleteRecentQqDelivery(deliveryId);
              continue;
            }
            inFlightHotChecks += 1;
            this.markQqChecked(deliveryId);
            await observeCandidate(candidate);
          }
        };
        const results = await Promise.allSettled(Array.from({ length: Math.min(this.maxConcurrent, freshIds.length) }, freshWorker));
        const failed = results.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
      };

      const drainOneAgedQq = async () => {
        if (this.closed || this.replyInvocations.size >= this.maxConcurrent || agedQqExhausted) return;
        if (!qqPacer || !qqPass || !qqPacer.available(qqPass.passive)) return;
        const picked = this.takeNextAgedQqCandidate(passes, prioritized);
        if (!picked) {
          agedQqExhausted = true;
          return;
        }
        await observeCandidate(picked.candidate, picked.release);
      };

      // 1) 先按统一预算检查活跃非老化 QQ（未首回/新发优先 + 已回公平轮转），再按倒序/新过线 1:1 交替检查 1 条慢车道 QQ
      await drainActiveQq();
      await drainOneAgedQq();

      for (const deliveries of this.deliveryPages(["accepted"], REPLY_PAGE_SIZE)) {
        if (this.closed || this.replyInvocations.size >= this.maxConcurrent) { scanned = false; break; }
        let nextIndex = 0;
        const worker = async () => {
          while (!this.closed && nextIndex < deliveries.length && this.replyInvocations.size < this.maxConcurrent) {
            const hotCandidate = inFlightHotChecks < MAX_ACTIVE_QQ_PER_POLL
              ? this.takeNextHotQqCandidate(this.nowMs(), prioritized, { minSeq: pollStartSeq })
              : null;
            if (hotCandidate) {
              inFlightHotChecks += 1;
              this.markQqChecked(hotCandidate.delivery.delivery_id);
            }
            const waiting = hotCandidate ? null : this.waitingHostReply(passes, prioritized);
            let candidate = hotCandidate ?? waiting;
            if (!candidate) {
              // 漫长全库 AG/Codex 扫描期间，无论轮询启动时是否处于冷却期，只要 QQ 慢车道 5s 冷却已满即借空槽立即抢检 1 条慢车道 QQ
              if (!agedQqExhausted && qqPacer && qqPass && !qqPacer.passive.reading && qqPacer.passive.nextAt <= this.nowMs()) {
                qqPass.passive.used = false;
                const agedPicked = this.takeNextAgedQqCandidate(passes, prioritized);
                if (agedPicked) {
                  await observeCandidate(agedPicked.candidate, agedPicked.release);
                  continue;
                }
                agedQqExhausted = true;
              }
              const deliveryId = deliveries[nextIndex++].delivery_id;
              if (prioritized.has(deliveryId)) continue;
              const rawDelivery = this.store.getDelivery(deliveryId);
              if (rawDelivery?.target_snapshot?.host === "qq") continue;
              candidate = this.replyCandidate(rawDelivery);
            }
            if (!candidate) continue;
            if (waiting) prioritized.add(candidate.delivery.delivery_id);
            await observeCandidate(candidate);
          }
        };
        const workers = await Promise.allSettled(Array.from({ length: Math.min(this.maxConcurrent, deliveries.length) }, worker));
        const failed = workers.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
        if (nextIndex < deliveries.length) scanned = false;
      }
      // 尾部追检：仅追检本轮启动后新入池/新续热的 QQ 投递，绝不再重扫满池存量
      await drainNewlyEnqueuedHotQq();
      for (const [host, pacer] of this.replyPacers.entries()) {
        if (host === "qq") continue;
        pacer.finish(passes.get(host), scanned && !this.closed);
      }
      return { checked, replies };
    });
    this.replyPollPromise = poll;
    const clearPoll = () => {
      if (this.replyPollPromise === poll) this.replyPollPromise = null;
    };
    poll.then(clearPoll, clearPoll);
    return poll;
  }

  async drain() {
    while (this.dispatchPromise || this.jobs.size) {
      const pending = [...this.jobs.values()].map(job => job.promise);
      if (this.dispatchPromise) pending.push(this.dispatchPromise);
      await Promise.allSettled(pending);
    }
    if (this.backgroundError) throw this.backgroundError;
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const boardDrain = this.#boardEntry?.detach();
    const eventDrain = this.#eventEntry?.detach();
    this.closePromise = (async () => {
      for (const listeners of [...this.waiters.values()]) {
        for (const notify of [...listeners]) notify(false);
      }
      for (const job of this.queue.splice(0)) {
        this.jobs.delete(job.deliveryId);
        job.resolve();
      }
      for (const controller of this.controllers) controller.abort({ code: "closed" });
      await this.channelContent.close();
      if (this.channelHistoryFallback && this.channelHistoryFallback !== this.channelContent) await this.channelHistoryFallback.close();
      await Promise.allSettled([boardDrain, eventDrain]);
      await Promise.allSettled([this.replyPollPromise, ...this.replyInvocations]);
      await this.drain();
      this.#boardNotifyAuthorized = false;
      this.#eventNotifyAuthorized = false;
      return { closed: true };
    })();
    return this.closePromise;
  }
}
