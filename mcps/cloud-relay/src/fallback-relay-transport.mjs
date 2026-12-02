import fs from "node:fs/promises";
import path from "node:path";
import { createRelayError } from "./protocol.mjs";
import { CloudRelayPool } from "./relay-pool.mjs";
import { CloudRelayTransport } from "./core-relay-transport.mjs";

const DEFAULT_FALLBACK_COOLDOWN_MS = 5_000;
const DEFAULT_FALLBACK_IDLE_POLL_MS = 4_000;
const DEFAULT_FALLBACK_ACTIVE_WINDOW_MS = 60_000;
const DEFAULT_FALLBACK_ACTIVE_MIN_INTERVAL_MS = 1_500;
const DEFAULT_FALLBACK_MAX_TEXT_CHARS = 1_800;
const DEFAULT_FALLBACK_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
// Match board-sync.mjs multi-file QQ bundle cap (15.75 MiB = 16 MiB - 256 KiB).
const DEFAULT_FALLBACK_MAX_TOTAL_ATTACHMENT_BYTES = 16 * 1024 * 1024 - 256 * 1024;
const MAX_SEEN_KEYS = 16_384;
const MAX_MERGED_EVENTS = 1_024;
const MAX_MERGED_BYTES = 8 * 1024 * 1024;
const MAX_RETAINED_BUNDLES = 512;
const NAPCAT_ACK_BATCH_SIZE = 32;

const IDEMPOTENT_READ_OPS = new Set([
  "status_query",
  "status_reply",
  "list_query",
  "list_reply",
  "directory_query",
  "directory_reply",
  "snapshot_query",
  "snapshot_reply",
]);

const ACK_OPS = new Set(["delivery_ack", "processing_ack"]);

// Strictly pre-send errors that guarantee zero bytes reached any cloud node.
// NOTE: `CONNECTION_CLOSED` is intentionally EXCLUDED because a socket drop after tlsSocket.write()
// is an ambiguous outcome (`outcome_unknown`) and must NEVER be blindly resent under a new QQ relay_id.
const DEFINITE_NOT_SENT_ATTEMPT_CODES = new Set([
  "NO_ACTIVE_CLOUD_NODES",
  "POOL_CLOSED",
  "NOT_AUTHENTICATED",
  "NODE_DRAINING",
  "CERT_PIN_MISMATCH",
  "CERT_PIN_MISSING",
  "CONNECT_TIMEOUT",
]);

// Caller/configuration/abort errors that must NEVER trip the cloud health circuit breaker.
const NON_CLOUD_HEALTH_ERROR_CODES = new Set([
  "relay_route_not_found",
  "INVALID_ATTACHMENT",
  "ABORT_ERR",
  "AbortError",
  "ACCESS_PIN_REQUIRED",
  "invalid_input",
  "relay_bundle_too_large",
  "relay_frame_too_large",
]);

function trimMap(map, maxSize) {
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function trimSet(set, maxSize) {
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function estimateCqLength(text) {
  let len = 0;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code === 38 || code === 91 || code === 93 || code === 44) len += 5;
    else len += 1;
  }
  return len;
}

function estimateFallbackFrameExceedsLimit(input, maxTextChars) {
  const normalizedBody = String(input?.body ?? "").replace(/\r\n|\r/gu, "\n");
  const bodyLines = normalizedBody.length === 0
    ? ""
    : normalizedBody.split("\n").map((line) => (line.length === 0 ? "|" : `| ${line}`)).join("\n");
  const recipientsStr = Array.isArray(input?.recipients)
    ? input.recipients.map((r) => (typeof r === "string" ? r : `${r?.host ?? ""}/${r?.surface ?? ""}/${r?.conversation_id ?? ""}`)).join(", ")
    : "";
  const metaJson = input?.meta && typeof input.meta === "object" ? JSON.stringify(input.meta) : "{}";
  // Fixed header lines: [COMM_RELAY_V1] + relay_id + op + from/to + source + recipients + in_reply_to + body_sha256(64) + meta + --- + [END_COMM_RELAY_V1]
  const syntheticFrame = [
    "[COMM_RELAY_V1]",
    "relay_id: rly_00000000-0000-0000-0000-000000000000",
    `op: ${String(input?.op ?? "message")}`,
    "from_machine: development",
    `to_machine: ${String(input?.target_machine ?? "training")}`,
    `source: ${String(input?.source ?? "antigravity/desktop/00000000-0000-0000-0000-000000000000")}`,
    `recipients: ${recipientsStr}`,
    ...(input?.in_reply_to ? [`in_reply_to: ${String(input.in_reply_to)}`] : []),
    `body_sha256: ${"0".repeat(64)}`,
    `meta: ${metaJson}`,
    "---",
    ...(bodyLines ? [bodyLines] : []),
    "[END_COMM_RELAY_V1]",
  ].join("\n");

  if (syntheticFrame.length > maxTextChars) return true;
  if (estimateCqLength(syntheticFrame) > maxTextChars) return true;
  return false;
}

function isAbortError(err) {
  if (!err || typeof err !== "object") return false;
  return err.name === "AbortError" || err.code === "ABORT_ERR" || err.code === "aborted";
}

function isNonCloudHealthError(err) {
  if (!err || typeof err !== "object") return false;
  if (isAbortError(err)) return true;
  return NON_CLOUD_HEALTH_ERROR_CODES.has(String(err.code ?? ""));
}

function isDefiniteNotSentToCloudError(err) {
  if (!err || typeof err !== "object") return false;
  const code = String(err.code ?? "");
  if (
    code === "NO_ACTIVE_CLOUD_NODES" ||
    code === "POOL_CLOSED" ||
    code === "transport_closed" ||
    code === "ALL_BUNDLE_UPLOADS_FAILED"
  ) {
    return true;
  }
  if (code === "ALL_CLOUD_NODES_FAILED") {
    const attempts = Array.isArray(err.attempts) ? err.attempts : [];
    if (attempts.length === 0) return true;
    return attempts.every((a) => DEFINITE_NOT_SENT_ATTEMPT_CODES.has(String(a?.code ?? "")));
  }
  return false;
}

function isCursorExpiredError(err) {
  if (!err || typeof err !== "object") return false;
  const codes = [
    err.code,
    err.error_code,
    err.details?.code,
    err.details?.error_code,
    err.details?.tool_error_code,
    err.details?.remote_code,
  ]
    .filter(Boolean)
    .map((v) => String(v).toUpperCase());
  if (codes.some((c) => c === "RELAY_CURSOR_EXPIRED" || c.includes("CURSOR_EXPIRED"))) {
    return true;
  }
  const msg = String(err.message ?? "");
  return /cursor_expired|游标已超出/iu.test(msg);
}

function sanitizeFallbackContext(options) {
  if (!options || typeof options !== "object") return {};
  const ctx = {};
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      const reason = options.signal.reason;
      if (reason instanceof Error) throw reason;
      const err = createRelayError("ABORT_ERR", typeof reason === "string" && reason ? reason : "Operation aborted");
      err.name = "AbortError";
      throw err;
    }
    ctx.signal = options.signal;
  }
  if (typeof options.onRequestStarted === "function") {
    ctx.onRequestStarted = options.onRequestStarted;
  }
  if (Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0) {
    ctx.timeoutMs = options.timeoutMs;
  }
  return ctx;
}

function parseRelayFrameHeader(frameText) {
  if (typeof frameText !== "string" || !frameText.startsWith("[COMM_RELAY_V1]")) {
    return null;
  }
  const normalized = frameText.replace(/\r\n|\r/gu, "\n");
  const lines = normalized.split("\n");
  if (lines.length < 3 || lines[0] !== "[COMM_RELAY_V1]") return null;
  const sepIdx = lines.indexOf("---", 1);
  if (sepIdx === -1) return null;

  const headers = Object.create(null);
  for (let i = 1; i < sepIdx; i += 1) {
    const line = lines[i];
    const colonIdx = line.indexOf(": ");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 2);
    headers[key] = value;
  }
  let meta = {};
  if (typeof headers.meta === "string" && headers.meta.length > 0) {
    try {
      const parsed = JSON.parse(headers.meta);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed;
      }
    } catch {
      // Fall back to empty meta if malformed.
    }
  }
  return {
    relay_id: headers.relay_id ?? null,
    op: headers.op ?? null,
    from_machine: headers.from_machine ?? null,
    to_machine: headers.to_machine ?? null,
    in_reply_to: headers.in_reply_to ?? null,
    meta,
  };
}

function extractCanonicalFrame(event) {
  if (event?.frame && typeof event.frame === "object") {
    return event.frame;
  }
  if (typeof event?.frame_text === "string") {
    return parseRelayFrameHeader(event.frame_text);
  }
  return null;
}

function buildMessageCrossTransportKey(sourceMachine, op, meta) {
  if (op === "message" && meta && typeof meta.request_id === "string" && meta.request_id.length > 0) {
    return `msg|${sourceMachine ?? ""}|${meta.request_id}`;
  }
  return null;
}

function buildTextEventSignature(event) {
  const frame = extractCanonicalFrame(event);
  const op = frame?.op ?? event?.op ?? "";
  const meta = frame?.meta && typeof frame.meta === "object" ? frame.meta : {};
  const sourceMachine = event?.source_machine ?? frame?.from_machine ?? "";

  if (op === "delivery_ack") {
    const originId = meta.origin_relay_id ?? frame?.in_reply_to ?? "";
    const reqId = meta.request_id ?? "";
    const deliveries = Array.isArray(meta.recipient_deliveries) ? meta.recipient_deliveries : [];
    const deliveryKey = deliveries
      .map((d) => `${d?.target_key ?? d?.local_message_id ?? d?.endpoint ?? ""}:${d?.delivery_status ?? ""}`)
      .sort()
      .join(",");
    const okFlag = meta.ok === false ? "0" : "1";
    if (originId || reqId) {
      return `dack|${sourceMachine}|${originId}|${reqId}|${okFlag}|${deliveryKey}`;
    }
  }
  if (op === "processing_ack") {
    const originId = meta.origin_relay_id ?? frame?.in_reply_to ?? "";
    const localMsgId = meta.local_message_id ?? "";
    const proc = meta.processing ?? "";
    const ackSeq = meta.ack_seq ?? "";
    if (originId || localMsgId) {
      return `pack|${sourceMachine}|${originId}|${localMsgId}|${proc}|${ackSeq}`;
    }
  }
  const msgKey = buildMessageCrossTransportKey(sourceMachine, op, meta);
  if (msgKey) return msgKey;
  if (frame?.relay_id) {
    return `frm|${sourceMachine}|${op}|${frame.relay_id}`;
  }
  if (event?.relay_id) {
    return `evr|${sourceMachine}|${event.relay_id}`;
  }
  if (event?.event_id) {
    return `evi|${sourceMachine}|${event.event_id}`;
  }
  return null;
}

function buildBundleEventSignature(event) {
  const payload = event?.payload_json && typeof event.payload_json === "object"
    ? event.payload_json
    : extractCanonicalFrame(event);
  const meta = payload?.meta && typeof payload.meta === "object" ? payload.meta : {};
  const op = payload?.op ?? event?.op ?? "";
  const sourceMachine = event?.source_machine ?? payload?.from_machine ?? "";
  const msgKey = buildMessageCrossTransportKey(sourceMachine, op, meta);
  if (msgKey) return msgKey;
  const id = event?.bundle_id ?? event?.relay_id ?? payload?.bundle_id ?? payload?.relay_id;
  if (id) {
    return `bnd|${sourceMachine}|${op}|${id}`;
  }
  return event?.event_id ? `bev|${event.event_id}` : null;
}

async function computeAttachmentsTotalBytes(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { maxSingleBytes: 0, totalBytes: 0 };
  }
  let maxSingleBytes = 0;
  let totalBytes = 0;
  for (const att of attachments) {
    const filePath = typeof att === "string"
      ? att
      : (att?.filePath ?? att?.path ?? att?.local_path ?? att?.file_path ?? null);
    if (!filePath) continue;
    const st = await fs.stat(filePath);
    if (st.size > maxSingleBytes) maxSingleBytes = st.size;
    totalBytes += st.size;
  }
  return { maxSingleBytes, totalBytes };
}

function estimateEventBytes(ev) {
  const bodyLen = typeof ev?.frame?.body === "string"
    ? Buffer.byteLength(ev.frame.body, "utf8")
    : (typeof ev?.frame_text === "string" ? Buffer.byteLength(ev.frame_text, "utf8") : 0);
  return bodyLen + 1024;
}

/**
 * Transparent multi-cloud primary + NapCat QQ automatic fallback RelayTransport wrapper.
 *
 * Guarantees for `communication-core`:
 * 1. Normal traffic routes 100% through the multi-cloud `primary` (`CloudRelayTransport`) at ~20ms RTT.
 * 2. When all cloud nodes are unreachable or fail deterministically before send, seamlessly falls back
 *    to `fallback` (`NapcatRelayTransport`) with zero upper-layer awareness and evicts any unsent
 *    ringStore copy to prevent RangeSync resurrection; auto-promotes back on cloud reconnect.
 * 3. Preserves strict `outcome_unknown` idempotency (never blind-resends after socket write drop).
 * 4. Dynamically advertises relaxed cloud limits when cloud is healthy and tightens back to QQ budgets
 *    (`1800` chars / `15 MiB` single / `15.75 MiB` total) when degraded to fallback.
 * 5. Strictly honors `NapcatRelayTransport` two-argument `(params, ctx)` contract, lexicographic
 *    `next_cursor` pagination (without requiring `has_more`), `RELAY_CURSOR_EXPIRED` auto-recovery,
 *    32-item `ackBundleEvents` chunking, and byte-bounded in-memory queues.
 */
export class FallbackRelayTransport {
  #primary;
  #fallback;
  #ownsPrimary;
  #ownsFallback;
  #fallbackCooldownMs;
  #fallbackIdlePollIntervalMs;
  #fallbackActiveWindowMs;
  #asyncIdleFallbackPoll;
  #fallbackMaxTextChars;
  #fallbackMaxAttachmentBytes;
  #fallbackMaxTotalAttachmentBytes;
  #maxMergedEvents;
  #maxMergedBytes;
  #onModeChange;
  #now;

  #mode = "cloud";
  #cloudCircuitUntilMs = 0;
  #lastFallbackActivityMs = 0;
  #lastFallbackTextPollMs = 0;
  #lastFallbackBundlePollMs = 0;
  #lastFallbackTextDrainMs = 0;
  #lastFallbackBundleDrainMs = 0;
  #fallbackTextPollInFlight = null;
  #fallbackBundlePollInFlight = null;
  #lastFallbackBundlePollCursor = null;

  #primaryEventCursor = null;
  #fallbackEventCursor = null;

  #mergedSeq = 0;
  #mergedTextEvents = []; // [{ seq, bytes, event }]
  #mergedTextBytes = 0;
  #seenTextSignatures = new Set();
  #mergedBundles = new Map(); // event_id -> { owner: "primary"|"fallback", event }
  #pendingBundleErrors = [];
  #seenBundleSignatures = new Set();
  #seenMessageKeys = new Set(); // Shared across text and bundle events for `msg|<machine>|<request_id>`
  #outboundChannelByKey = new Map(); // dedupe_key or relay_id -> "primary" | "fallback"

  #stats = {
    primary_frames_sent: 0,
    fallback_frames_sent: 0,
    primary_bundles_sent: 0,
    fallback_bundles_sent: 0,
    fallback_switches: 0,
    cloud_recoveries: 0,
    deduped_inbound_events: 0,
    cursor_expirations_recovered: 0,
    dual_channel_exhausted_errors: 0,
  };

  #boundOnNodeConnected = null;
  #boundOnNodeDisconnected = null;
  #liveWake = null;
  #closed = false;
  #closingPromise = null;

  constructor({
    primary,
    fallback = null,
    ownsPrimary = true,
    ownsFallback = true,
    fallbackCooldownMs = DEFAULT_FALLBACK_COOLDOWN_MS,
    fallbackIdlePollIntervalMs = DEFAULT_FALLBACK_IDLE_POLL_MS,
    fallbackActiveWindowMs = DEFAULT_FALLBACK_ACTIVE_WINDOW_MS,
    asyncIdleFallbackPoll = undefined,
    fallbackMaxTextChars = DEFAULT_FALLBACK_MAX_TEXT_CHARS,
    fallbackMaxAttachmentBytes = DEFAULT_FALLBACK_MAX_ATTACHMENT_BYTES,
    fallbackMaxTotalAttachmentBytes = DEFAULT_FALLBACK_MAX_TOTAL_ATTACHMENT_BYTES,
    maxMergedEvents = MAX_MERGED_EVENTS,
    maxMergedBytes = MAX_MERGED_BYTES,
    onModeChange = null,
    now = () => Date.now(),
  } = {}) {
    if (!primary || typeof primary.sendFrame !== "function" || typeof primary.readEvents !== "function") {
      throw createRelayError("INVALID_PRIMARY_TRANSPORT", "FallbackRelayTransport requires a valid primary CloudRelayTransport");
    }
    this.#primary = primary;
    this.#fallback = fallback ?? null;
    this.#ownsPrimary = Boolean(ownsPrimary);
    this.#ownsFallback = Boolean(ownsFallback);
    this.#fallbackCooldownMs = Math.max(500, Number(fallbackCooldownMs) || DEFAULT_FALLBACK_COOLDOWN_MS);
    this.#fallbackIdlePollIntervalMs = Math.max(0, Number(fallbackIdlePollIntervalMs ?? DEFAULT_FALLBACK_IDLE_POLL_MS));
    this.#fallbackActiveWindowMs = Math.max(1_000, Number(fallbackActiveWindowMs) || DEFAULT_FALLBACK_ACTIVE_WINDOW_MS);
    this.#asyncIdleFallbackPoll = typeof asyncIdleFallbackPoll === "boolean"
      ? asyncIdleFallbackPoll
      : this.#fallbackIdlePollIntervalMs > 0;
    this.#fallbackMaxTextChars = Math.max(256, Number(fallbackMaxTextChars) || DEFAULT_FALLBACK_MAX_TEXT_CHARS);
    this.#fallbackMaxAttachmentBytes = Math.max(1024, Number(fallbackMaxAttachmentBytes) || DEFAULT_FALLBACK_MAX_ATTACHMENT_BYTES);
    this.#fallbackMaxTotalAttachmentBytes = Math.max(
      this.#fallbackMaxAttachmentBytes,
      Number(fallbackMaxTotalAttachmentBytes) || DEFAULT_FALLBACK_MAX_TOTAL_ATTACHMENT_BYTES
    );
    this.#maxMergedEvents = Math.max(128, Number(maxMergedEvents) || MAX_MERGED_EVENTS);
    this.#maxMergedBytes = Math.max(512 * 1024, Number(maxMergedBytes) || MAX_MERGED_BYTES);
    this.#onModeChange = typeof onModeChange === "function" ? onModeChange : null;
    this.#now = typeof now === "function" ? now : () => Date.now();

    if (!this.isCloudHealthy() && this.#fallback) {
      this.#mode = "fallback";
    }

    if (this.#fallback && typeof this.#primary.setDeferredAckFallbackHook === "function") {
      this.#primary.setDeferredAckFallbackHook((ackInput) => {
        if (this.#closed || !this.#fallback || !ackInput?.target_machine) return;
        void this.#sendViaFallbackFrame(ackInput, {}).catch(() => {});
      });
    }

    const pool = this.#primary.pool;
    if (pool && typeof pool.on === "function") {
      this.#boundOnNodeConnected = () => {
        if (this.#closed) return;
        this.#cloudCircuitUntilMs = 0;
        if (this.isCloudHealthy()) {
          this.#setMode("cloud", "cloud_node_connected");
        }
      };
      this.#boundOnNodeDisconnected = () => {
        if (this.#closed) return;
        if (!this.isCloudHealthy() && this.#fallback) {
          this.#setMode("fallback", "all_cloud_nodes_disconnected");
          this.#triggerWake();
        }
      };
      pool.on("node_connected", this.#boundOnNodeConnected);
      pool.on("node_disconnected", this.#boundOnNodeDisconnected);
    }
  }

  get primary() {
    return this.#primary;
  }

  get fallback() {
    return this.#fallback;
  }

  get mode() {
    return this.#mode;
  }

  get bundleEnabled() {
    return this.#primary.bundleEnabled !== false || this.#fallback?.bundleEnabled !== false;
  }

  get submissionTracking() {
    return true;
  }

  isCloudHealthy() {
    if (this.#closed) return false;
    if (typeof this.#primary.isCloudHealthy === "function") {
      return this.#primary.isCloudHealthy();
    }
    return true;
  }

  #canTryPrimary() {
    if (this.#closed) return false;
    if (!this.isCloudHealthy()) return false;
    return this.#now() >= this.#cloudCircuitUntilMs;
  }

  #setMode(nextMode, reason) {
    if (this.#mode === nextMode) return;
    const prev = this.#mode;
    this.#mode = nextMode;
    if (nextMode === "fallback") {
      this.#stats.fallback_switches += 1;
      this.#lastFallbackActivityMs = this.#now();
    } else if (nextMode === "cloud" && prev === "fallback") {
      this.#stats.cloud_recoveries += 1;
    }
    try {
      this.#onModeChange?.({ from: prev, to: nextMode, reason, at_ms: this.#now() });
    } catch {
      // Never break transport on observer callback errors.
    }
  }

  #tripCloudCircuit(reason) {
    this.#cloudCircuitUntilMs = this.#now() + this.#fallbackCooldownMs;
    if (this.#fallback) {
      this.#setMode("fallback", reason);
    }
  }

  #triggerWake() {
    if (this.#closed || !this.#liveWake) return;
    queueMicrotask(() => {
      if (!this.#closed && this.#liveWake) {
        try {
          this.#liveWake();
        } catch {}
      }
    });
  }

  getEffectiveLimits() {
    const primaryLimits = typeof this.#primary.getEffectiveLimits === "function"
      ? this.#primary.getEffectiveLimits()
      : {
          maxFrameChars: 262_144,
          enforceCqBudget: false,
          maxAttachmentBytes: 64 * 1024 * 1024,
          maxTotalAttachmentBytes: 128 * 1024 * 1024,
          maxInboundAttachmentBytes: 64 * 1024 * 1024,
          maxInboundTotalAttachmentBytes: 128 * 1024 * 1024,
        };
    const maxInFile = primaryLimits.maxInboundAttachmentBytes ?? primaryLimits.maxAttachmentBytes;
    const maxInTotal = primaryLimits.maxInboundTotalAttachmentBytes ?? primaryLimits.maxTotalAttachmentBytes;

    if (this.#canTryPrimary() || !this.#fallback) {
      return {
        ...primaryLimits,
        maxInboundAttachmentBytes: maxInFile,
        maxInboundTotalAttachmentBytes: maxInTotal,
        activeTransport: "cloud",
      };
    }

    return {
      maxFrameChars: this.#fallbackMaxTextChars,
      enforceCqBudget: true,
      maxAttachmentBytes: this.#fallbackMaxAttachmentBytes,
      maxTotalAttachmentBytes: this.#fallbackMaxTotalAttachmentBytes,
      // Keep inbound limits high so already-received cloud attachments are never dropped during a transient dip.
      maxInboundAttachmentBytes: maxInFile,
      maxInboundTotalAttachmentBytes: maxInTotal,
      activeTransport: "fallback",
    };
  }

  getDiagnostics() {
    return {
      mode: this.#mode,
      cloud_healthy: this.isCloudHealthy(),
      circuit_open: this.#now() < this.#cloudCircuitUntilMs,
      has_fallback: Boolean(this.#fallback),
      effective_limits: this.getEffectiveLimits(),
      stats: { ...this.#stats },
      merged_text_buffered: this.#mergedTextEvents.length,
      merged_text_bytes: this.#mergedTextBytes,
      merged_bundles_buffered: this.#mergedBundles.size,
      cloud_pool: typeof this.#primary.pool?.getPoolStatus === "function"
        ? this.#primary.pool.getPoolStatus()
        : null,
      lan_direct: typeof this.#primary.getLanDiagnostics === "function"
        ? this.#primary.getLanDiagnostics()
        : null,
    };
  }

  setExternalEventHook(fn) {
    if (typeof this.#primary.setExternalEventHook === "function") {
      this.#primary.setExternalEventHook(fn);
    }
  }

  readExternalEvents() {
    return typeof this.#primary.readExternalEvents === "function"
      ? this.#primary.readExternalEvents()
      : [];
  }

  bindLiveService(service, options = {}) {
    if (typeof this.#primary.bindLiveService === "function") {
      this.#primary.bindLiveService(service, options);
    }
    if (service?.relayDispatcher && typeof service.relayDispatcher.pollOnce === "function") {
      let wakeRunning = false;
      let wakeRequested = false;
      this.#liveWake = () => {
        if (this.#closed || !service?.relayDispatcher) return;
        wakeRequested = true;
        if (wakeRunning) return;
        wakeRunning = true;
        void (async () => {
          try {
            while (wakeRequested && !this.#closed) {
              wakeRequested = false;
              await service.relayDispatcher.pollOnce();
            }
          } catch {
            // Periodic scheduler handles retries.
          } finally {
            wakeRunning = false;
          }
        })();
      };
    }
    return this;
  }

  #recordOutboundRoute(channel, input, result) {
    if (input?.dedupe_key) {
      this.#outboundChannelByKey.set(`dk:${input.dedupe_key}`, channel);
    }
    const relayId = result?.relay_id ?? result?.bundle_id;
    if (relayId) {
      this.#outboundChannelByKey.set(`rid:${relayId}`, channel);
    }
    trimMap(this.#outboundChannelByKey, MAX_SEEN_KEYS);
  }

  #annotateFallbackExhaustedError(rawErr, { cloudReason = null, cloudError = null, fallbackChannel = "qq" } = {}) {
    const base = rawErr instanceof Error ? rawErr : new Error(String(rawErr ?? "Fallback transport failed"));
    const existingDetails = base.details && typeof base.details === "object" && !Array.isArray(base.details)
      ? base.details
      : {};
    const cloudCode = cloudError?.code ? String(cloudError.code) : (cloudReason ? String(cloudReason) : "cloud_unavailable");
    const fallbackCode = base.code ? String(base.code) : "fallback_send_failed";
    const origMsg = String(base.message ?? fallbackCode);
    const annotatedMsg = origMsg.includes("双云中转")
      ? origMsg
      : `双云中转不可用且 QQ 兜底失败（双通道均不可用，勿再改试中转云）：${origMsg}`;

    let outErr = base;
    if (Object.isFrozen(base)) {
      outErr = new Error(annotatedMsg);
      if (base.code !== undefined) outErr.code = base.code;
      if (base.outcomeUnknown !== undefined) outErr.outcomeUnknown = base.outcomeUnknown;
      if (base.cause !== undefined) outErr.cause = base.cause;
    } else {
      outErr.message = annotatedMsg;
    }

    outErr.cloud_fallback_exhausted = true;
    outErr.details = {
      ...existingDetails,
      cloud_fallback_exhausted: true,
      fallback_origin: "cloud_relay",
      fallback_channel: fallbackChannel,
      attempted_transports: ["cloud", fallbackChannel],
      cloud_error_code: cloudCode,
      fallback_error_code: fallbackCode,
    };
    this.#stats.dual_channel_exhausted_errors += 1;
    return outErr;
  }

  async #sendViaFallbackFrame(input, options, { cloudReason = null, cloudError = null } = {}) {
    if (!this.#fallback) {
      throw this.#annotateFallbackExhaustedError(
        createRelayError("NO_FALLBACK_TRANSPORT", "Cloud relay unavailable and no fallback transport configured"),
        { cloudReason, cloudError }
      );
    }
    const safeCtx = sanitizeFallbackContext(options);
    // If RemoteCoreDispatcher sized the frame under cloud limits, signal `relay_frame_too_large` cleanly
    // (with request_sent=false) so RemoteCoreDispatcher upgrades to `sendBundle` on QQ automatically.
    const op = String(input?.op ?? "");
    if (!ACK_OPS.has(op) && this.#fallback.bundleEnabled !== false && estimateFallbackFrameExceedsLimit(input, this.#fallbackMaxTextChars)) {
      const err = new Error("Fallback QQ text frame exceeds 1800-char/CQ budget; upgrading to bundle");
      err.code = "relay_frame_too_large";
      err.outcomeUnknown = false;
      err.details = {
        request_sent: false,
        outcome_unknown: false,
        max_frame_chars: this.#fallbackMaxTextChars,
        fallback_channel: "qq",
        via_cloud_fallback: true,
      };
      throw err;
    }
    this.#lastFallbackActivityMs = this.#now();
    try {
      const res = await this.#fallback.sendFrame(input, safeCtx);
      this.#stats.fallback_frames_sent += 1;
      this.#recordOutboundRoute("fallback", input, res);
      return res;
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) throw err;
      throw this.#annotateFallbackExhaustedError(err, { cloudReason, cloudError });
    }
  }

  async #sendViaFallbackBundle(bundleInput, options, { cloudReason = null, cloudError = null } = {}) {
    if (!this.#fallback || typeof this.#fallback.sendBundle !== "function" || this.#fallback.bundleEnabled === false) {
      const err = new Error("Cloud relay unavailable and fallback bundle transport is not enabled");
      err.code = "bundle_transport_unavailable";
      err.outcomeUnknown = false;
      err.details = { request_sent: false, outcome_unknown: false };
      throw this.#annotateFallbackExhaustedError(err, { cloudReason, cloudError });
    }
    const safeCtx = sanitizeFallbackContext(options);
    const { maxSingleBytes, totalBytes } = await computeAttachmentsTotalBytes(bundleInput?.attachments);
    if (maxSingleBytes > this.#fallbackMaxAttachmentBytes || totalBytes > this.#fallbackMaxTotalAttachmentBytes) {
      const err = new Error(
        `Cloud relay is currently offline and attachment exceeds QQ fallback size limit (${Math.round(this.#fallbackMaxAttachmentBytes / 1048576)} MiB)`
      );
      err.code = "relay_bundle_too_large";
      err.outcomeUnknown = false;
      err.details = {
        request_sent: false,
        outcome_unknown: false,
        max_single_bytes: this.#fallbackMaxAttachmentBytes,
        max_total_bytes: this.#fallbackMaxTotalAttachmentBytes,
        actual_max_single_bytes: maxSingleBytes,
        actual_total_bytes: totalBytes,
      };
      throw this.#annotateFallbackExhaustedError(err, { cloudReason, cloudError });
    }
    this.#lastFallbackActivityMs = this.#now();
    try {
      const res = await this.#fallback.sendBundle(bundleInput, safeCtx);
      this.#stats.fallback_bundles_sent += 1;
      this.#recordOutboundRoute("fallback", bundleInput, res);
      return res;
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) throw err;
      throw this.#annotateFallbackExhaustedError(err, { cloudReason, cloudError });
    }
  }

  async sendFrame(input, options = {}) {
    if (this.#closed) {
      const err = new Error("FallbackRelayTransport is closed");
      err.code = "transport_closed";
      throw err;
    }
    if (options?.signal?.aborted) {
      sanitizeFallbackContext(options);
    }

    const op = String(input?.op ?? "");
    const tryPrimary = this.#canTryPrimary();

    if (tryPrimary) {
      let primaryStarted = false;
      const primaryOptions = {
        ...options,
        onRequestStarted: () => {
          primaryStarted = true;
        },
      };
      try {
        const res = await this.#primary.sendFrame(input, primaryOptions);
        // For idempotent ACK frames, if primary had no active socket (`status: "unknown"`), fall back to QQ immediately.
        if (ACK_OPS.has(op) && (!res?.ok || res.outcome_unknown === true) && this.#fallback) {
          this.#tripCloudCircuit("ack_primary_unavailable");
          return await this.#sendViaFallbackFrame(input, options, { cloudReason: "ack_primary_unavailable" });
        }
        if (primaryStarted) options.onRequestStarted?.();
        this.#setMode("cloud", "primary_send_ok");
        this.#stats.primary_frames_sent += 1;
        this.#recordOutboundRoute("primary", input, res);
        return res;
      } catch (err) {
        if (isNonCloudHealthError(err) || options?.signal?.aborted) {
          if (primaryStarted) options.onRequestStarted?.();
          throw err;
        }
        const definitePreSend = isDefiniteNotSentToCloudError(err);
        const canSafelyFallback = Boolean(this.#fallback) && (
          definitePreSend ||
          ACK_OPS.has(op) ||
          IDEMPOTENT_READ_OPS.has(op)
        );
        if (canSafelyFallback) {
          // Evict unsent ringStore copy so cloud RangeSync never resurrects a frame handed off to QQ.
          this.#primary.evictUnsentEnvelope?.(input?.target_machine, input?.dedupe_key);
          this.#tripCloudCircuit(`primary_frame_error:${err?.code ?? "unknown"}`);
          return await this.#sendViaFallbackFrame(input, options, {
            cloudReason: `primary_frame_error:${err?.code ?? "unknown"}`,
            cloudError: err,
          });
        }
        if (primaryStarted) options.onRequestStarted?.();
        // Ambiguous timeout or write-then-close after hitting cloud socket: open short circuit for future frames,
        // but preserve outcome_unknown for this exact frame to prevent duplicate/dedupe_conflict or dropped ACKs.
        this.#tripCloudCircuit(`primary_frame_ambiguous:${err?.code ?? "unknown"}`);
        throw err;
      }
    }

    if (this.#fallback) {
      this.#setMode("fallback", "primary_unhealthy");
      return await this.#sendViaFallbackFrame(input, options, { cloudReason: "primary_unhealthy" });
    }

    return await this.#primary.sendFrame(input, options);
  }

  async sendBundle(bundleInput, options = {}) {
    if (this.#closed) {
      const err = new Error("FallbackRelayTransport is closed");
      err.code = "transport_closed";
      throw err;
    }
    if (options?.signal?.aborted) {
      sanitizeFallbackContext(options);
    }

    const tryPrimary = this.#canTryPrimary();
    if (tryPrimary) {
      let primaryStarted = false;
      const primaryOptions = {
        ...options,
        onRequestStarted: () => {
          primaryStarted = true;
        },
      };
      try {
        const res = await this.#primary.sendBundle(bundleInput, primaryOptions);
        if (primaryStarted) options.onRequestStarted?.();
        this.#setMode("cloud", "primary_bundle_ok");
        this.#stats.primary_bundles_sent += 1;
        this.#recordOutboundRoute("primary", bundleInput, res);
        return res;
      } catch (err) {
        if (isNonCloudHealthError(err) || options?.signal?.aborted) {
          if (primaryStarted) options.onRequestStarted?.();
          throw err;
        }
        if (this.#fallback && isDefiniteNotSentToCloudError(err)) {
          this.#primary.evictUnsentEnvelope?.(bundleInput?.target_machine, bundleInput?.dedupe_key);
          this.#tripCloudCircuit(`primary_bundle_error:${err?.code ?? "unknown"}`);
          return await this.#sendViaFallbackBundle(bundleInput, options, {
            cloudReason: `primary_bundle_error:${err?.code ?? "unknown"}`,
            cloudError: err,
          });
        }
        if (primaryStarted) options.onRequestStarted?.();
        this.#tripCloudCircuit(`primary_bundle_ambiguous:${err?.code ?? "unknown"}`);
        throw err;
      }
    }

    if (this.#fallback) {
      this.#setMode("fallback", "primary_unhealthy");
      return await this.#sendViaFallbackBundle(bundleInput, options, { cloudReason: "primary_unhealthy" });
    }

    return await this.#primary.sendBundle(bundleInput, options);
  }

  async verifyFrameDelivery(input, options) {
    const preferred = (input?.relay_id && this.#outboundChannelByKey.get(`rid:${input.relay_id}`))
      ?? (input?.dedupe_key && this.#outboundChannelByKey.get(`dk:${input.dedupe_key}`))
      ?? "primary";

    const order = preferred === "fallback"
      ? [this.#fallback, this.#primary]
      : [this.#primary, this.#fallback];

    let lastRes = { ok: false, status: "unknown", relay_id: input?.relay_id ?? null, outcome_unknown: true };
    for (const transport of order) {
      if (!transport || typeof transport.verifyFrameDelivery !== "function") continue;
      try {
        const ctx = transport === this.#fallback ? sanitizeFallbackContext(options) : options;
        const res = await transport.verifyFrameDelivery(input, ctx);
        if (res?.ok && res.status && res.status !== "unknown" && res.outcome_unknown !== true) {
          return res;
        }
        lastRes = res ?? lastRes;
      } catch {
        // Try alternate transport.
      }
    }
    return lastRes;
  }

  #isFallbackActiveWindow() {
    if (!this.#fallback) return false;
    if (!this.#canTryPrimary()) return true;
    return this.#now() - this.#lastFallbackActivityMs < this.#fallbackActiveWindowMs;
  }

  #shouldPollFallback(lastPollMs) {
    if (!this.#fallback) return false;
    if (!this.#canTryPrimary()) return true;
    const minInterval = this.#isFallbackActiveWindow()
      ? Math.min(this.#fallbackIdlePollIntervalMs, DEFAULT_FALLBACK_ACTIVE_MIN_INTERVAL_MS)
      : this.#fallbackIdlePollIntervalMs;
    return this.#now() - lastPollMs >= minInterval;
  }

  #kickBackgroundFallbackTextPoll(params = {}) {
    if (this.#closed || !this.#fallback || this.#fallbackTextPollInFlight) return;
    this.#lastFallbackTextPollMs = this.#now();
    const task = (async () => {
      try {
        await this.#fallback.poll(params, {}).catch(() => ({ ok: false, ingested_count: 0, ignored_count: 0, history_gaps: [] }));
        if (this.#closed) return 0;
        const added = await this.#drainTextTransport(this.#fallback, "fallback", "fallback", {}).catch(() => 0);
        if (added > 0 && !this.#closed) {
          this.#triggerWake();
        }
        return added;
      } finally {
        if (this.#fallbackTextPollInFlight === task) {
          this.#fallbackTextPollInFlight = null;
        }
      }
    })();
    task.catch(() => {});
    this.#fallbackTextPollInFlight = task;
  }

  #kickBackgroundFallbackBundlePoll(params = {}) {
    if (
      this.#closed ||
      !this.#fallback ||
      typeof this.#fallback.pollBundles !== "function" ||
      this.#fallbackBundlePollInFlight
    ) {
      return;
    }
    this.#lastFallbackBundlePollMs = this.#now();
    const task = (async () => {
      try {
        const res = await this.#fallback.pollBundles(params, {}).catch(() => ({ ok: false, next_cursor: null }));
        if (res && Object.prototype.hasOwnProperty.call(res, "next_cursor")) {
          this.#lastFallbackBundlePollCursor = res.next_cursor ?? null;
        }
        if (this.#closed) return 0;
        const added = await this.#drainBundleTransport(this.#fallback, "fallback", {}).catch(() => 0);
        if (added > 0 && !this.#closed) {
          this.#triggerWake();
        }
        return added;
      } finally {
        if (this.#fallbackBundlePollInFlight === task) {
          this.#fallbackBundlePollInFlight = null;
        }
      }
    })();
    task.catch(() => {});
    this.#fallbackBundlePollInFlight = task;
  }

  #ingestTextEvents(events, sourceTag) {
    let added = 0;
    for (const ev of events ?? []) {
      const sig = buildTextEventSignature(ev);
      const isMsgSig = Boolean(sig && sig.startsWith("msg|"));
      if (sig && (this.#seenTextSignatures.has(sig) || (isMsgSig && this.#seenMessageKeys.has(sig)))) {
        this.#stats.deduped_inbound_events += 1;
        continue;
      }
      if (sig) {
        this.#seenTextSignatures.add(sig);
        trimSet(this.#seenTextSignatures, MAX_SEEN_KEYS);
        if (isMsgSig) {
          this.#seenMessageKeys.add(sig);
          trimSet(this.#seenMessageKeys, MAX_SEEN_KEYS);
        }
      }
      if (sourceTag === "fallback") {
        this.#lastFallbackActivityMs = this.#now();
      }
      this.#mergedSeq += 1;
      const seq = this.#mergedSeq;
      const estBytes = estimateEventBytes(ev);
      this.#mergedTextEvents.push({
        seq,
        bytes: estBytes,
        event: {
          ...ev,
          sequence: seq,
        },
      });
      this.#mergedTextBytes += estBytes;
      while (
        this.#mergedTextEvents.length > 1 &&
        (this.#mergedTextEvents.length > this.#maxMergedEvents || this.#mergedTextBytes > this.#maxMergedBytes)
      ) {
        const removed = this.#mergedTextEvents.shift();
        this.#mergedTextBytes = Math.max(0, this.#mergedTextBytes - (removed?.bytes ?? 0));
      }
      added += 1;
    }
    return added;
  }

  async #drainTextTransport(transport, cursorKey, sourceTag, options) {
    const safeCtx = sourceTag === "fallback" ? sanitizeFallbackContext(options) : options;
    let cur = cursorKey === "primary" ? this.#primaryEventCursor : this.#fallbackEventCursor;
    let totalAdded = 0;
    let cursorRecovered = false;
    for (let pageCount = 0; pageCount < 8; pageCount += 1) {
      let page;
      try {
        page = await transport.readEvents({ cursor: cur, limit: 50 }, safeCtx);
      } catch (err) {
        // Recover cleanly when NapCat QQ fallback ring buffer has rotated past a stale idle cursor.
        if (sourceTag === "fallback" && !cursorRecovered && cur !== null && isCursorExpiredError(err)) {
          cursorRecovered = true;
          this.#fallbackEventCursor = null;
          cur = null;
          this.#stats.cursor_expirations_recovered += 1;
          pageCount -= 1;
          continue;
        }
        throw err;
      }
      const events = Array.isArray(page?.events) ? page.events : [];
      totalAdded += this.#ingestTextEvents(events, sourceTag);
      const nextCur = page?.next_cursor ?? null;
      const cursorChanged = nextCur !== null && nextCur !== cur;
      if (nextCur !== null) {
        cur = nextCur;
      }
      const hasMore = typeof page?.has_more === "boolean"
        ? page.has_more
        : (events.length >= 50 && cursorChanged);
      if (!hasMore || events.length === 0) break;
    }
    if (cursorKey === "primary") this.#primaryEventCursor = cur;
    else {
      this.#fallbackEventCursor = cur;
      this.#lastFallbackTextDrainMs = this.#now();
    }
    return totalAdded;
  }

  async poll(params = {}, options = {}) {
    if (this.#closed) {
      return { ok: true, ingested_count: 0, ignored_count: 0, history_gaps: [] };
    }
    const safeCtx = sanitizeFallbackContext(options);
    const nonBlockingFallback = this.#canTryPrimary() && this.#asyncIdleFallbackPoll;
    const tasks = [
      this.#primary.poll(params, options).catch(() => ({ ok: false, ingested_count: 0, ignored_count: 0, history_gaps: [] })),
    ];
    let polledFallbackSync = false;
    if (this.#shouldPollFallback(this.#lastFallbackTextPollMs)) {
      if (nonBlockingFallback) {
        // Cloud is healthy: run idle QQ fallback poll asynchronously so slow NapCat HTTP calls
        // NEVER block cloud push wakeups or RemoteCoreDispatcher.#pollInFlight.
        this.#kickBackgroundFallbackTextPoll(params);
      } else if (this.#fallbackTextPollInFlight) {
        await this.#fallbackTextPollInFlight.catch(() => 0);
      } else {
        this.#lastFallbackTextPollMs = this.#now();
        polledFallbackSync = true;
        tasks.push(
          this.#fallback.poll(params, safeCtx).catch(() => ({ ok: false, ingested_count: 0, ignored_count: 0, history_gaps: [] }))
        );
      }
    }
    const results = await Promise.all(tasks);
    const historyGaps = [];
    for (const r of results) {
      if (Array.isArray(r?.history_gaps)) historyGaps.push(...r.history_gaps);
    }

    let added = 0;
    added += await this.#drainTextTransport(this.#primary, "primary", "primary", options).catch(() => 0);
    if (polledFallbackSync && this.#fallback) {
      added += await this.#drainTextTransport(this.#fallback, "fallback", "fallback", safeCtx).catch(() => 0);
    }

    return {
      ok: results.some((r) => r?.ok !== false),
      ingested_count: added,
      ignored_count: 0,
      history_gaps: historyGaps,
    };
  }

  async readEvents({ cursor = null, limit = 50 } = {}, options = {}) {
    if (!this.#closed) {
      await this.#drainTextTransport(this.#primary, "primary", "primary", options).catch(() => 0);
      const nonBlockingFallback = this.#canTryPrimary() && this.#asyncIdleFallbackPoll;
      // Avoid duplicate fallback readEvents in the same pollOnce turn right after poll() drained it.
      const recentlyDrained = this.#now() - this.#lastFallbackTextDrainMs < 250;
      if (this.#fallback && !recentlyDrained && this.#shouldPollFallback(this.#lastFallbackTextPollMs)) {
        if (nonBlockingFallback) {
          this.#kickBackgroundFallbackTextPoll({});
        } else if (!this.#fallbackTextPollInFlight) {
          this.#lastFallbackTextPollMs = this.#now();
          const safeCtx = sanitizeFallbackContext(options);
          await this.#drainTextTransport(this.#fallback, "fallback", "fallback", safeCtx).catch(() => 0);
        }
      }
    }
    const afterSeq = cursor !== null && cursor !== undefined ? Number(cursor) || 0 : 0;
    const boundedLimit = Math.max(1, Math.min(50, Number(limit) || 50));
    const slice = [];
    for (const item of this.#mergedTextEvents) {
      if (item.seq > afterSeq) {
        slice.push(item);
        if (slice.length >= boundedLimit) break;
      }
    }
    const nextCursor = slice.length > 0 ? String(slice[slice.length - 1].seq) : (cursor ?? null);
    const hasMore = slice.length > 0 && this.#mergedTextEvents[this.#mergedTextEvents.length - 1].seq > slice[slice.length - 1].seq;
    return {
      ok: true,
      events: slice.map((item) => item.event),
      next_cursor: nextCursor,
      has_more: hasMore,
      route_gaps: [],
    };
  }

  async #drainBundleTransport(transport, owner, options) {
    if (!transport || typeof transport.readBundleEvents !== "function") return 0;
    const safeCtx = owner === "fallback" ? sanitizeFallbackContext(options) : options;
    // Bundle events are paginated lexicographically by 64-char SHA-256 event_id and removed on ack;
    // every drain pass MUST start from cursor=null and terminate on next_cursor === null || next_cursor === cur
    // (real NapcatRelayTransport does NOT return a `has_more` boolean).
    let cur = null;
    let addedCount = 0;
    const duplicateIdsToAck = [];
    for (let pageCount = 0; pageCount < 16; pageCount += 1) {
      const page = await transport.readBundleEvents({ cursor: cur, limit: 32 }, safeCtx);
      if (Array.isArray(page?.errors) && page.errors.length > 0) {
        for (const e of page.errors) {
          this.#pendingBundleErrors.push(e);
          if (this.#pendingBundleErrors.length > 64) this.#pendingBundleErrors.shift();
        }
      }
      const events = Array.isArray(page?.events) ? page.events : [];
      for (const ev of events) {
        if (!ev?.event_id) continue;
        if (this.#mergedBundles.has(ev.event_id)) continue;
        const sig = buildBundleEventSignature(ev);
        const isMsgSig = Boolean(sig && sig.startsWith("msg|"));
        if (sig && (this.#seenBundleSignatures.has(sig) || (isMsgSig && this.#seenMessageKeys.has(sig)))) {
          this.#stats.deduped_inbound_events += 1;
          duplicateIdsToAck.push(ev.event_id);
          continue;
        }
        if (sig) {
          this.#seenBundleSignatures.add(sig);
          trimSet(this.#seenBundleSignatures, MAX_SEEN_KEYS);
          if (isMsgSig) {
            this.#seenMessageKeys.add(sig);
            trimSet(this.#seenMessageKeys, MAX_SEEN_KEYS);
          }
        }
        if (owner === "fallback") {
          this.#lastFallbackActivityMs = this.#now();
        }
        this.#mergedBundles.set(ev.event_id, { owner, event: ev });
        trimMap(this.#mergedBundles, MAX_RETAINED_BUNDLES);
        addedCount += 1;
      }
      const nextCur = page?.next_cursor ?? null;
      if (events.length === 0 || !nextCur || nextCur === cur) break;
      cur = nextCur;
    }

    if (owner === "fallback") {
      this.#lastFallbackBundleDrainMs = this.#now();
    }

    if (duplicateIdsToAck.length > 0 && typeof transport.ackBundleEvents === "function") {
      for (let i = 0; i < duplicateIdsToAck.length; i += NAPCAT_ACK_BATCH_SIZE) {
        await transport.ackBundleEvents({ event_ids: duplicateIdsToAck.slice(i, i + NAPCAT_ACK_BATCH_SIZE) }, safeCtx).catch(() => {});
      }
    }
    return addedCount;
  }

  async pollBundles(params = {}, options = {}) {
    if (this.#closed) return { ok: true, next_cursor: null };
    const safeCtx = sanitizeFallbackContext(options);
    const nonBlockingFallback = this.#canTryPrimary() && this.#asyncIdleFallbackPoll;
    const tasks = [];
    if (typeof this.#primary.pollBundles === "function") {
      tasks.push(this.#primary.pollBundles(params, options).catch(() => ({ ok: false })));
    }
    let polledFallbackSync = false;
    let fallbackPollPromise = null;
    if (
      this.#fallback &&
      typeof this.#fallback.pollBundles === "function" &&
      this.#shouldPollFallback(this.#lastFallbackBundlePollMs)
    ) {
      if (nonBlockingFallback) {
        this.#kickBackgroundFallbackBundlePoll(params);
      } else if (this.#fallbackBundlePollInFlight) {
        await this.#fallbackBundlePollInFlight.catch(() => 0);
      } else {
        this.#lastFallbackBundlePollMs = this.#now();
        polledFallbackSync = true;
        fallbackPollPromise = this.#fallback.pollBundles(params, safeCtx).catch(() => ({ ok: false, next_cursor: null }));
        tasks.push(fallbackPollPromise);
      }
    }
    await Promise.all(tasks);
    const fallbackPollRes = fallbackPollPromise ? await fallbackPollPromise : null;
    if (fallbackPollRes && Object.prototype.hasOwnProperty.call(fallbackPollRes, "next_cursor")) {
      this.#lastFallbackBundlePollCursor = fallbackPollRes.next_cursor ?? null;
    }
    await this.#drainBundleTransport(this.#primary, "primary", options).catch(() => 0);
    if (polledFallbackSync) {
      await this.#drainBundleTransport(this.#fallback, "fallback", safeCtx).catch(() => 0);
    }
    return { ok: true, next_cursor: fallbackPollRes?.next_cursor ?? this.#lastFallbackBundlePollCursor ?? null };
  }

  async readBundleEvents({ cursor = null, limit = 32 } = {}, options = {}) {
    if (!this.#closed) {
      await this.#drainBundleTransport(this.#primary, "primary", options).catch(() => 0);
      const nonBlockingFallback = this.#canTryPrimary() && this.#asyncIdleFallbackPoll;
      const recentlyDrained = this.#now() - this.#lastFallbackBundleDrainMs < 250;
      if (this.#fallback && !recentlyDrained && this.#shouldPollFallback(this.#lastFallbackBundlePollMs)) {
        if (nonBlockingFallback) {
          this.#kickBackgroundFallbackBundlePoll({});
        } else if (!this.#fallbackBundlePollInFlight) {
          this.#lastFallbackBundlePollMs = this.#now();
          const safeCtx = sanitizeFallbackContext(options);
          await this.#drainBundleTransport(this.#fallback, "fallback", safeCtx).catch(() => 0);
        }
      }
    }
    const keys = [...this.#mergedBundles.keys()].sort();
    const filtered = cursor ? keys.filter((k) => k > cursor) : keys;
    const pageKeys = filtered.slice(0, Math.max(1, Math.min(32, Number(limit) || 32)));
    const errors = this.#pendingBundleErrors.splice(0, this.#pendingBundleErrors.length);
    return {
      ok: true,
      events: pageKeys.map((k) => this.#mergedBundles.get(k).event),
      next_cursor: pageKeys.length > 0 ? pageKeys[pageKeys.length - 1] : null,
      has_more: filtered.length > pageKeys.length,
      errors,
    };
  }

  async ackBundleEvents({ event_ids = [] } = {}, options = {}) {
    const primaryIds = [];
    const fallbackIds = [];
    const fallbackActive = this.#isFallbackActiveWindow();
    for (const id of event_ids) {
      const entry = this.#mergedBundles.get(id);
      if (entry) {
        this.#mergedBundles.delete(id);
        if (entry.owner === "fallback") fallbackIds.push(id);
        else primaryIds.push(id);
      } else {
        primaryIds.push(id);
        // Only forward unknown IDs to fallback when fallback was recently active,
        // avoiding 30s RPC stalls against an offline fallback during steady cloud operation.
        if (this.#fallback && fallbackActive) fallbackIds.push(id);
      }
    }
    const ackTasks = [];
    if (primaryIds.length > 0 && typeof this.#primary.ackBundleEvents === "function") {
      ackTasks.push(this.#primary.ackBundleEvents({ event_ids: primaryIds }, options).catch(() => {}));
    }
    if (fallbackIds.length > 0 && this.#fallback && typeof this.#fallback.ackBundleEvents === "function") {
      const safeCtx = sanitizeFallbackContext(options);
      for (let i = 0; i < fallbackIds.length; i += NAPCAT_ACK_BATCH_SIZE) {
        ackTasks.push(
          this.#fallback.ackBundleEvents({ event_ids: fallbackIds.slice(i, i + NAPCAT_ACK_BATCH_SIZE) }, safeCtx).catch(() => {})
        );
      }
    }
    await Promise.allSettled(ackTasks);
    return { ok: true, acked_count: event_ids.length };
  }

  async close() {
    if (this.#closingPromise) return await this.#closingPromise;
    if (this.#closed) return;
    this.#closed = true;
    this.#liveWake = null;

    this.#closingPromise = (async () => {
      if (typeof this.#primary.setDeferredAckFallbackHook === "function") {
        this.#primary.setDeferredAckFallbackHook(null);
      }
      const pool = this.#primary.pool;
      if (pool && typeof pool.off === "function") {
        if (this.#boundOnNodeConnected) pool.off("node_connected", this.#boundOnNodeConnected);
        if (this.#boundOnNodeDisconnected) pool.off("node_disconnected", this.#boundOnNodeDisconnected);
      }
      this.#boundOnNodeConnected = null;
      this.#boundOnNodeDisconnected = null;

      const pendingPolls = [this.#fallbackTextPollInFlight, this.#fallbackBundlePollInFlight].filter(Boolean);
      if (pendingPolls.length > 0) {
        let timer = null;
        await Promise.race([
          Promise.allSettled(pendingPolls),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 500);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }

      const closeTasks = [];
      if (this.#ownsPrimary && typeof this.#primary.close === "function") {
        closeTasks.push(this.#primary.close().catch(() => {}));
      }
      if (this.#ownsFallback && this.#fallback && typeof this.#fallback.close === "function") {
        closeTasks.push(this.#fallback.close().catch(() => {}));
      }
      await Promise.allSettled(closeTasks);
      this.#mergedTextEvents = [];
      this.#mergedTextBytes = 0;
      this.#mergedBundles.clear();
      this.#pendingBundleErrors = [];
      this.#seenTextSignatures.clear();
      this.#seenBundleSignatures.clear();
      this.#seenMessageKeys.clear();
      this.#outboundChannelByKey.clear();
    })();

    return await this.#closingPromise;
  }
}

/**
 * Convenience production factory that boots a `CloudRelayPool` + `CloudRelayTransport` from a private
 * cluster JSON config and wraps an existing fallback transport (e.g. `NapcatRelayTransport`) inside
 * a transparent `FallbackRelayTransport`.
 *
 * Startup resilience: if a `fallback` transport is provided and all cloud nodes are unreachable at boot,
 * this factory never throws on connect timeout—it starts immediately in `fallback` mode while the pool
 * keeps reconnecting in the background and auto-promotes back to `cloud` as soon as any node connects.
 */
export async function createCloudFallbackRelay({
  cloudConfigPath = null,
  cloudConfig = null,
  localMachineId,
  peerId = null,
  peers = [],
  fallback = null,
  ownsFallback = true,
  ringStorePath = null,
  stagingRoot = null,
  connectTimeoutMs = 3_000,
  autoRangeSync = true,
  maxTextFrameChars = 262_144,
  maxAttachmentBytes = 64 * 1024 * 1024,
  maxTotalAttachmentBytes = 128 * 1024 * 1024,
  fallbackCooldownMs = DEFAULT_FALLBACK_COOLDOWN_MS,
  fallbackIdlePollIntervalMs = DEFAULT_FALLBACK_IDLE_POLL_MS,
  fallbackActiveWindowMs = DEFAULT_FALLBACK_ACTIVE_WINDOW_MS,
  asyncIdleFallbackPoll = undefined,
  onModeChange = null,
  onExternalEvent = null,
  lanDirect = undefined,
  logger = null,
} = {}) {
  if (!localMachineId || typeof localMachineId !== "string") {
    throw createRelayError("INVALID_MACHINE_ID", "createCloudFallbackRelay requires localMachineId");
  }
  if (!cloudConfig && (!cloudConfigPath || typeof cloudConfigPath !== "string")) {
    throw createRelayError("INVALID_CLOUD_CONFIG", "createCloudFallbackRelay requires cloudConfig or cloudConfigPath");
  }
  const cfg = cloudConfig && typeof cloudConfig === "object"
    ? cloudConfig
    : JSON.parse(await fs.readFile(path.resolve(cloudConfigPath), "utf8"));
  const resolvedPeerId = peerId ?? `M_${localMachineId}`;
  const normalizedPeers = (Array.isArray(peers) ? peers : []).map((raw) => ({
    ...raw,
    machine_id: String(raw.machine_id),
    peer_id: String(raw.peer_id ?? `M_${raw.machine_id}`),
  }));

  if (ringStorePath && ringStorePath !== ":memory:") {
    await fs.mkdir(path.dirname(path.resolve(ringStorePath)), { recursive: true });
  }
  if (stagingRoot) {
    await fs.mkdir(path.resolve(stagingRoot), { recursive: true });
  }

  let pool = null;
  let primary = null;
  try {
    pool = new CloudRelayPool({
      clusterSecret: cfg.cluster_secret ?? cfg.clusterSecret,
      peerId: resolvedPeerId,
      machineId: localMachineId,
      role: "machine",
      subscribedEntities: [resolvedPeerId],
      initialManifest: cfg.manifest ?? cfg.initialManifest ?? null,
      endpointOverrides: cfg.endpoint_overrides ?? null,
      ringStorePath: ringStorePath ?? ":memory:",
      autoRangeSync: Boolean(autoRangeSync),
      allowUnsignedBootstrap: Boolean(cfg.allow_unsigned_bootstrap ?? false),
    });

    const envLanDisabled = process.env.CLOUD_RELAY_LAN_DIRECT === "0" || process.env.CLOUD_RELAY_LAN_DIRECT === "false";
    const envLanPort = Number(process.env.CLOUD_RELAY_LAN_PORT);
    const resolvedLanDirect = lanDirect === false || (lanDirect === undefined && envLanDisabled)
      ? false
      : lanDirect && typeof lanDirect === "object"
        ? lanDirect
        : {
            enabled: true,
            listenPort: Number.isInteger(envLanPort) && envLanPort > 0 ? envLanPort : 19443,
            strictPort: false,
          };

    primary = new CloudRelayTransport({
      pool,
      ownsPool: true,
      localMachineId,
      peers: normalizedPeers,
      stagingRoot,
      maxTextFrameChars,
      maxAttachmentBytes,
      maxTotalAttachmentBytes,
      onExternalEvent,
      lanDirect: resolvedLanDirect,
    });

    if (resolvedLanDirect !== false && typeof primary.startLanDirect === "function") {
      try {
        const lanInfo = await primary.startLanDirect();
        if (lanInfo?.port_fallback) {
          try {
            logger?.warn?.(
              `[cloud-relay] LAN-direct requested port ${lanInfo.requested_port} was busy; fell back to ephemeral port ${lanInfo.port}`
            );
          } catch {}
        }
      } catch (err) {
        try {
          logger?.warn?.(`[cloud-relay] LAN-direct listener deferred/disabled on bind error: ${err?.message ?? err}`);
        } catch {}
      }
    }

    try {
      await pool.start({ waitForAny: true, timeoutMs: Math.max(500, Number(connectTimeoutMs) || 3_000) });
    } catch (err) {
      if (!fallback) throw err;
      try {
        logger?.warn?.(`[cloud-relay] initial connect deferred, starting in fallback mode: ${err?.message ?? err}`);
      } catch {}
    }

    const transport = new FallbackRelayTransport({
      primary,
      fallback,
      ownsPrimary: true,
      ownsFallback,
      fallbackCooldownMs,
      fallbackIdlePollIntervalMs,
      fallbackActiveWindowMs,
      asyncIdleFallbackPoll,
      onModeChange,
    });

    return {
      pool,
      primary,
      transport,
    };
  } catch (err) {
    if (primary) {
      await primary.close().catch(() => {});
    } else if (pool) {
      await pool.close({ closeRingStore: true }).catch(() => {});
    }
    throw err;
  }
}
