import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DELIVERY_STAGES, ORIGIN_KINDS, createRelayError } from "./protocol.mjs";
import { extractPureDataBundle, packPureDataBundle } from "./pure-data-bundle.mjs";
import { LanDirectMesh } from "./lan-direct.mjs";

const LAN_ANNOUNCE_OP = "__cloud_relay_lan_announce";
const LAN_ANNOUNCE_MIN_INTERVAL_MS = 10_000;
const LAN_REANNOUNCE_MIN_INTERVAL_MS = 60_000;

function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input ?? ""), "utf8").digest("hex");
}

function computeBodySha256(body) {
  const normalized = String(body ?? "").replace(/\r\n|\r/gu, "\n");
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

function normalizeAttachmentInput(att, index) {
  if (typeof att === "string") {
    return {
      filePath: att,
      originalName: path.basename(att),
    };
  }
  if (att && typeof att === "object") {
    const filePath = att.filePath ?? att.path ?? att.local_path ?? att.file_path;
    if (typeof filePath === "string" && filePath.length > 0) {
      const originalName = typeof att.name === "string" && att.name.length > 0
        ? att.name
        : path.basename(filePath);
      return { filePath, originalName };
    }
  }
  throw createRelayError("INVALID_ATTACHMENT", `Invalid attachment at index ${index}`);
}

function deterministicRelayId(localMachineId, targetMachineId, dedupeKey) {
  const digest = sha256Hex(`CATRELAY-ID-V1|${localMachineId}|${targetMachineId}|${dedupeKey}`).slice(0, 32);
  return `crly_${digest}`;
}

function safeBundleEntryLabel(index, filePath) {
  const rawBase = path.basename(String(filePath ?? `file_${index}`));
  const cleaned = rawBase.replace(/[\\/:<>"|?*\u0000-\u001f\u007f]/gu, "_").slice(0, 180) || `file_${index}`;
  return `${String(index).padStart(2, "0")}__${cleaned}`;
}

/**
 * Zero-intrusion RelayTransport adapter bridging `CloudRelayPool` directly into
 * `communication-core` (`prepareCoreRelay` / `attachCoreRelay` / `RemoteCoreDispatcher`).
 *
 * Key capabilities:
 * 1. Short-circuits `[COMM_RELAY_V1]` text escaping & 1800-char CQ limits via plain object `event.frame`.
 * 2. Converts `delivery_ack` & `processing_ack` into native 5-stage `0x12 STATE_TRACK_UPDATE` wire updates
 *    (zero fake receipt chat messages) and asynchronously promotes `prepared -> accepted` to heal
 *    the legacy 150ms `ingestRelayMessage` race window.
 * 3. Streams multi-file bundles via `PURE-DATA-V2` (`0x20..0x25`) with deterministic spool cleanup.
 */
export class CloudRelayTransport {
  #pool;
  #ownsPool;
  #localMachineId;
  #peersByMachine = new Map(); // machine_id -> { machine_id, peer_id, sender_account, relay_key, group_id, route_generation }
  #peersByPeerId = new Map(); // peer_id -> peerConfig
  #stagingRoot;
  #onInboundReady;
  #onExternalEvent;
  #observeLocalHostAcceptance;

  #eventSeq = 0;
  #textEvents = []; // [{ seq, bytes, event }]
  #textEventsBytes = 0;
  #externalEvents = [];
  #maxRetainedEvents;
  #maxRetainedBytes;
  #bundleEvents = new Map(); // event_id(64 hex) -> { event, stagingDir }
  #pendingBundleMaterializations = new Set();
  #inFlightCursorSeqs = new Set(); // cursorSeqs currently being asynchronously materialized
  #completedCursorSeqs = new Set(); // cursorSeqs finished out-of-order waiting for earlier seq
  #inboundOriginMap = new Map(); // origin_relay_id -> { from_peer, from_machine, target_entity, request_id }
  #ingestedMsgIds = new Set();
  #persistedCursorSeq = 0;
  #cursorMetaKey;
  #deliveryWatchTimers = new Set();
  #onDeferredAckFallback = null;
  #maxTextFrameChars;
  #maxAttachmentBytes;
  #maxTotalAttachmentBytes;
  #closed = false;
  #closingPromise = null;
  #lanMesh = null;
  #lanStartPromise = null;
  #lastLanAnnounceAtMs = 0;
  #lanReannounceMinIntervalMs = LAN_REANNOUNCE_MIN_INTERVAL_MS;
  #lastPeerReannounceAtMs = new Map();
  #lanBundleErrors = 0;

  #boundOnMessage;
  #boundOnStateUpdate;
  #boundOnNodeConnected;
  #boundOnLanReannounceNeeded = null;

  constructor({
    pool,
    ownsPool = false,
    localMachineId,
    peers = [],
    stagingRoot = null,
    maxRetainedEvents = 1024,
    maxRetainedBytes = 8 * 1024 * 1024,
    maxTextFrameChars = 262_144,
    maxAttachmentBytes = 64 * 1024 * 1024,
    maxTotalAttachmentBytes = 128 * 1024 * 1024,
    onInboundReady = null,
    onExternalEvent = null,
    observeLocalHostAcceptance = null,
    lanDirect = null,
  } = {}) {
    if (!pool || typeof pool.sendMessage !== "function") {
      throw createRelayError("INVALID_POOL", "CloudRelayTransport requires a valid CloudRelayPool instance");
    }
    if (!localMachineId || typeof localMachineId !== "string") {
      throw createRelayError("INVALID_MACHINE_ID", "localMachineId is required");
    }
    this.#pool = pool;
    this.#ownsPool = Boolean(ownsPool);
    this.#localMachineId = localMachineId;
    this.#cursorMetaKey = `core_transport_cursor_${localMachineId}`;
    this.#stagingRoot = stagingRoot ?? path.join(os.tmpdir(), `cloud-relay-core-stage-${localMachineId}-${process.pid}`);
    this.#maxRetainedEvents = Math.max(128, Number(maxRetainedEvents) || 1024);
    this.#maxRetainedBytes = Math.max(512 * 1024, Number(maxRetainedBytes) || (8 * 1024 * 1024));
    this.#maxTextFrameChars = Math.max(1800, Number(maxTextFrameChars) || 262_144);
    this.#maxAttachmentBytes = Math.max(15 * 1024 * 1024, Number(maxAttachmentBytes) || (64 * 1024 * 1024));
    this.#maxTotalAttachmentBytes = Math.max(this.#maxAttachmentBytes, Number(maxTotalAttachmentBytes) || (128 * 1024 * 1024));
    this.#onInboundReady = typeof onInboundReady === "function" ? onInboundReady : null;
    this.#onExternalEvent = typeof onExternalEvent === "function" ? onExternalEvent : null;
    this.#observeLocalHostAcceptance = typeof observeLocalHostAcceptance === "function" ? observeLocalHostAcceptance : null;

    for (const raw of peers) {
      const machineId = String(raw.machine_id);
      const peerId = String(raw.peer_id ?? `M_${machineId}`);
      const cfg = Object.freeze({
        machine_id: machineId,
        peer_id: peerId,
        sender_account: String(raw.sender_account ?? peerId),
        relay_key: String(raw.relay_key ?? `cloud-${[localMachineId, machineId].sort().join("-")}`),
        group_id: String(raw.group_id ?? `L_pair_${[localMachineId, machineId].sort().join("_")}`),
        route_generation: Number(raw.route_generation ?? 1),
        channel: raw.channel ? String(raw.channel) : "cloud-relay",
      });
      this.#peersByMachine.set(machineId, cfg);
      this.#peersByPeerId.set(peerId, cfg);
    }

    const lanEnabled = lanDirect === true || (lanDirect && typeof lanDirect === "object" && lanDirect.enabled !== false);
    if (lanEnabled && typeof this.#pool.computeDomainHmac === "function") {
      const lanOpts = lanDirect && typeof lanDirect === "object" ? lanDirect : {};
      this.#lanReannounceMinIntervalMs = Number.isFinite(Number(lanOpts.reannounceMinIntervalMs))
        ? Math.max(0, Number(lanOpts.reannounceMinIntervalMs))
        : LAN_REANNOUNCE_MIN_INTERVAL_MS;
      this.#lanMesh = new LanDirectMesh({
        localMachineId: this.#localMachineId,
        localPeerId: this.#pool.peerId,
        allowedPeers: [...this.#peersByMachine.values()],
        computeAuthMac: (domain, message) => this.#pool.computeDomainHmac(domain, message),
        stagingDir: lanOpts.stagingDir ?? path.join(this.#stagingRoot, "_lan-bundles"),
        listenHost: lanOpts.listenHost,
        listenPort: lanOpts.listenPort,
        strictPort: lanOpts.strictPort,
        connectTimeoutMs: lanOpts.connectTimeoutMs,
        handshakeTimeoutMs: lanOpts.handshakeTimeoutMs,
        idleTimeoutMs: lanOpts.idleTimeoutMs,
        heartbeatIntervalMs: lanOpts.heartbeatIntervalMs,
        maxBundleBytes: lanOpts.maxBundleBytes,
        maxCacheBytes: lanOpts.maxCacheBytes,
        bundleTtlMs: lanOpts.bundleTtlMs,
        reconnectDelayMs: lanOpts.reconnectDelayMs,
        reconnectIntervalMs: lanOpts.reconnectIntervalMs,
        explicitAddresses: lanOpts.explicitAddresses,
        allowLoopback: lanOpts.allowLoopback,
      });
      this.#boundOnLanReannounceNeeded = ({ machine_id: machineId, reason } = {}) => {
        if (this.#closed || !machineId || !this.#lanMesh?.isStarted || !this.isCloudHealthy()) return;
        if (this.#lanMesh.hasActiveSession(machineId)) return;
        const now = Date.now();
        const lastAt = this.#lastPeerReannounceAtMs.get(machineId) ?? 0;
        const minGapMs = (reason === "LAN_CERT_PIN_MISMATCH" || reason === "LAN_SERVER_HMAC_INVALID")
          ? Math.min(this.#lanReannounceMinIntervalMs, 10_000)
          : this.#lanReannounceMinIntervalMs;
        if (now - lastAt < minGapMs) return;
        this.#lastPeerReannounceAtMs.set(machineId, now);
        void this.announceLanCapabilities({
          force: true,
          targetMachine: machineId,
          reply: false,
          needReply: true,
        }).catch(() => {});
      };
      this.#lanMesh.on("peer_reannounce_needed", this.#boundOnLanReannounceNeeded);
    }

    this.#boundOnMessage = (msg) => {
      void this.#onPoolMessage(msg);
    };
    this.#boundOnStateUpdate = (stateTrack) => {
      this.#onPoolStateUpdate(stateTrack);
    };
    this.#boundOnNodeConnected = () => {
      if (this.#closed || !this.#lanMesh?.isStarted) return;
      void this.announceLanCapabilities({ force: true }).catch(() => {});
    };

    this.#pool.on("message", this.#boundOnMessage);
    this.#pool.on("state_update", this.#boundOnStateUpdate);
    if (typeof this.#pool.on === "function") {
      this.#pool.on("node_connected", this.#boundOnNodeConnected);
    }
    this.#replayPendingFromRingStore();
  }

  get lanMesh() {
    return this.#lanMesh;
  }

  getLanDiagnostics() {
    if (!this.#lanMesh) return { enabled: false };
    return {
      ...this.#lanMesh.getDiagnostics(),
      lan_bundle_errors: this.#lanBundleErrors,
    };
  }

  async startLanDirect() {
    if (!this.#lanMesh || this.#closed) return null;
    if (this.#lanMesh.isStarted) return this.#lanMesh.getLocalAnnouncement();
    if (!this.#lanStartPromise) {
      this.#lanStartPromise = this.#lanMesh
        .start()
        .then((ann) => {
          if (!this.#closed && this.isCloudHealthy()) {
            void this.announceLanCapabilities({ force: true }).catch(() => {});
          }
          return ann;
        })
        .catch((err) => {
          this.#lanStartPromise = null;
          throw err;
        });
    }
    return await this.#lanStartPromise;
  }

  async announceLanCapabilities({ force = false, targetMachine = null, reply = false, needReply = false } = {}) {
    if (this.#closed || !this.#lanMesh?.isStarted || !this.isCloudHealthy()) return false;
    const now = Date.now();
    if (!force && !reply && now - this.#lastLanAnnounceAtMs < LAN_ANNOUNCE_MIN_INTERVAL_MS) return false;
    const ann = this.#lanMesh.getLocalAnnouncement();
    if (!ann || !Array.isArray(ann.addrs) || ann.addrs.length === 0) return false;

    const bucket = Math.floor(now / 60_000);
    const targets = targetMachine
      ? (this.#peersByMachine.has(targetMachine) ? [this.#peersByMachine.get(targetMachine)] : [])
      : [...this.#peersByMachine.values()];
    if (targets.length === 0) return false;

    let anySent = false;
    await Promise.allSettled(
      targets.map(async (peer) => {
        const dedupeKey = `lan-ann:${this.#localMachineId}:${peer.machine_id}:${ann.port}:${ann.cert_sha256.slice(0, 12)}:${reply ? "r" : "a"}:${bucket}:${now % 10000}`;
        try {
          await this.#pool.sendMessage({
            targetEntity: peer.peer_id,
            msgId: deterministicRelayId(this.#localMachineId, peer.machine_id, dedupeKey),
            dedupeKey,
            originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
            ttlSec: 300,
            ephemeral: true,
            payload: {
              op: LAN_ANNOUNCE_OP,
              lan: ann,
              reply: Boolean(reply),
              ...(needReply ? { need_reply: true } : {}),
            },
          });
          anySent = true;
        } catch {
          // Best-effort control announcement; do not advance throttle on failure.
        }
      })
    );
    if (anySent && !reply && !targetMachine) {
      this.#lastLanAnnounceAtMs = now;
    }
    return anySent;
  }

  #advancePersistedCursor(cursorSeq) {
    const seq = Number(cursorSeq ?? 0);
    if (!Number.isSafeInteger(seq) || seq <= this.#persistedCursorSeq) return;
    this.#inFlightCursorSeqs.delete(seq);
    // Gate cursor advancement so an out-of-order text message never skips past an in-flight bundle.
    let lowestInFlight = Infinity;
    for (const activeSeq of this.#inFlightCursorSeqs) {
      if (activeSeq < lowestInFlight) lowestInFlight = activeSeq;
    }
    if (seq > lowestInFlight) {
      this.#completedCursorSeqs.add(seq);
      return;
    }
    let nextSeq = seq;
    for (const doneSeq of [...this.#completedCursorSeqs].sort((a, b) => a - b)) {
      if (doneSeq < lowestInFlight) {
        if (doneSeq > nextSeq) nextSeq = doneSeq;
        this.#completedCursorSeqs.delete(doneSeq);
      }
    }
    if (nextSeq <= this.#persistedCursorSeq) return;
    this.#persistedCursorSeq = nextSeq;
    try {
      this.#pool.ringStore?.setMetaJson?.(this.#cursorMetaKey, { seq: nextSeq });
    } catch {
      // Ignore meta write if ringStore is closed.
    }
  }

  #replayPendingFromRingStore() {
    if (typeof this.#pool.queryMessages !== "function") return;
    try {
      const saved = this.#pool.ringStore?.getMetaJson?.(this.#cursorMetaKey, { seq: 0 });
      this.#persistedCursorSeq = Number(saved?.seq ?? 0) || 0;
      let scanCursor = this.#persistedCursorSeq;
      while (!this.#closed) {
        const pending = this.#pool.queryMessages({
          sinceCursor: scanCursor,
          limit: 500,
          order: "asc",
        });
        if (!Array.isArray(pending) || pending.length === 0) break;
        for (const item of pending) {
          scanCursor = Math.max(scanCursor, Number(item.local_cursor_seq ?? 0) || 0);
          if (item.from_peer === this.#pool.peerId) {
            if (Array.isArray(item.states)) {
              for (const st of item.states) {
                this.#onPoolStateUpdate(st);
              }
            }
            this.#advancePersistedCursor(item.local_cursor_seq);
            continue;
          }
          void this.#onPoolMessage(item);
        }
        if (pending.length < 500) break;
      }
    } catch {
      // Best effort startup catch-up.
    }
  }

  get bundleEnabled() {
    return true;
  }

  get submissionTracking() {
    return true;
  }

  get pool() {
    return this.#pool;
  }

  isCloudHealthy() {
    return !this.#closed && !this.#pool.isClosed && this.#pool.rankNodesForMessage().length > 0;
  }

  getEffectiveLimits() {
    return {
      maxFrameChars: this.#maxTextFrameChars,
      enforceCqBudget: false,
      maxAttachmentBytes: this.#maxAttachmentBytes,
      maxTotalAttachmentBytes: this.#maxTotalAttachmentBytes,
      maxInboundAttachmentBytes: this.#maxAttachmentBytes,
      maxInboundTotalAttachmentBytes: this.#maxTotalAttachmentBytes,
      activeTransport: "cloud",
    };
  }

  setInboundReadyHook(fn) {
    this.#onInboundReady = typeof fn === "function" ? fn : null;
  }

  setHostAcceptanceObserver(fn) {
    this.#observeLocalHostAcceptance = typeof fn === "function" ? fn : null;
  }

  setExternalEventHook(fn) {
    this.#onExternalEvent = typeof fn === "function" ? fn : null;
  }

  setDeferredAckFallbackHook(fn) {
    this.#onDeferredAckFallback = typeof fn === "function" ? fn : null;
  }

  evictUnsentEnvelope(targetMachine, dedupeKey) {
    if (!targetMachine || !dedupeKey) return false;
    try {
      const peer = this.#peerForMachine(targetMachine);
      const relayId = deterministicRelayId(this.#localMachineId, peer.machine_id, dedupeKey);
      return Boolean(this.#pool.ringStore?.deleteEnvelope?.(relayId));
    } catch {
      return false;
    }
  }

  readExternalEvents() {
    return [...this.#externalEvents];
  }

  /**
   * Wire push-driven `pollOnce` wakeup, `150ms` slow-host acceptance healing, and optional
   * `/hook/<token>` -> `EventHub` local_event bridge onto a live `communication-core` service.
   */
  bindLiveService(service, { webhookEventCaller = null, webhookTopicPrefix = "cloud.webhook" } = {}) {
    if (service?.core?.store) {
      this.setHostAcceptanceObserver((deliveries) =>
        deliveries.map((d) => {
          const current = d.local_message_id
            ? service.core.store.getDeliveryForMessage(d.local_message_id)?.status
            : null;
          return {
            ...d,
            delivery_status: current === "accepted" ? "accepted" : d.delivery_status,
          };
        }),
      );
    }
    if (service?.eventHub && typeof service.eventHub.invoke === "function" && webhookEventCaller) {
      const previousHook = this.#onExternalEvent;
      this.setExternalEventHook((extRecord) => {
        try {
          previousHook?.(extRecord);
        } catch {}
        const rawPayload = extRecord?.payload && typeof extRecord.payload === "object" ? extRecord.payload : {};
        const hookName = String(rawPayload.hook_token ?? rawPayload.source ?? rawPayload.event ?? "generic")
          .replace(/[^A-Za-z0-9._-]/gu, "_")
          .slice(0, 64) || "generic";
        const topic = `${webhookTopicPrefix}.${hookName}`.slice(0, 256);
        const rawSummary = typeof rawPayload.summary === "string"
          ? rawPayload.summary
          : (typeof rawPayload.body === "string" ? rawPayload.body : JSON.stringify(rawPayload));
        const trimUtf8 = (str, maxBytes) => {
          const buf = Buffer.from(String(str ?? ""), "utf8");
          if (buf.length <= maxBytes) return String(str ?? "");
          let end = maxBytes - 3;
          while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
          return `${buf.subarray(0, end).toString("utf8")}...`;
        };
        const safeSummary = trimUtf8(rawSummary, 1800);
        let safePayload = {
          msg_id: extRecord.msg_id,
          target_entity: extRecord.target_entity,
          from_peer: extRecord.from_peer,
          source: rawPayload.source ?? "cloud-webhook",
          ...(rawPayload.headers && typeof rawPayload.headers === "object" ? { headers: rawPayload.headers } : {}),
          ...(rawPayload.parsed_body && typeof rawPayload.parsed_body === "object" ? { data: rawPayload.parsed_body } : {}),
        };
        if (Buffer.byteLength(JSON.stringify(safePayload), "utf8") > 14_336) {
          safePayload = {
            msg_id: extRecord.msg_id,
            target_entity: extRecord.target_entity,
            from_peer: extRecord.from_peer,
            source: rawPayload.source ?? "cloud-webhook",
            truncated: true,
            preview: trimUtf8(rawSummary, 4096),
          };
        }
        void service.eventHub.invoke(
          { caller: webhookEventCaller },
          {
            action: "emit",
            topic,
            title: trimUtf8(rawPayload.title ?? `Cloud Webhook: ${hookName}`, 240),
            summary: safeSummary,
            payload: safePayload,
            event_id: String(extRecord.msg_id ?? "").slice(0, 120) || undefined,
            occurred_at: new Date(extRecord.created_at_ms || Date.now()).toISOString(),
          },
        ).catch(() => {});
      });
    }
    if (service?.relayDispatcher && typeof service.relayDispatcher.pollOnce === "function") {
      let wakeRunning = false;
      let wakeRequested = false;
      this.setInboundReadyHook(() => {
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
            // Ignore close-time poll errors; periodic schedule handles retries.
          } finally {
            wakeRunning = false;
          }
        })();
      });
      if (this.#textEvents.length > 0 || this.#bundleEvents.size > 0) {
        this.#notifyInboundReady();
      }
    }
    return this;
  }

  #peerForMachine(machineId) {
    const peer = this.#peersByMachine.get(String(machineId ?? ""));
    if (!peer) {
      const err = new Error(`Unknown remote peer machine: ${machineId}`);
      err.code = "relay_route_not_found";
      throw err;
    }
    return peer;
  }

  #notifyInboundReady() {
    if (this.#closed || !this.#onInboundReady) return;
    queueMicrotask(() => {
      if (!this.#closed && this.#onInboundReady) {
        try {
          this.#onInboundReady();
        } catch {
          // Ignore wake hook errors; periodic poll fallback still runs.
        }
      }
    });
  }

  #pushTextEvent(event) {
    this.#eventSeq += 1;
    const seq = this.#eventSeq;
    const bodyLen = typeof event?.frame?.body === "string"
      ? Buffer.byteLength(event.frame.body, "utf8")
      : (typeof event?.frame_text === "string" ? Buffer.byteLength(event.frame_text, "utf8") : 0);
    const estBytes = bodyLen + 1024;
    this.#textEvents.push({
      seq,
      bytes: estBytes,
      event: {
        ...event,
        sequence: seq,
      },
    });
    this.#textEventsBytes += estBytes;
    while (
      this.#textEvents.length > 1 &&
      (this.#textEvents.length > this.#maxRetainedEvents || this.#textEventsBytes > this.#maxRetainedBytes)
    ) {
      const removed = this.#textEvents.shift();
      this.#textEventsBytes = Math.max(0, this.#textEventsBytes - (removed?.bytes ?? 0));
    }
    this.#notifyInboundReady();
  }

  async #onPoolMessage(msg) {
    if (this.#closed || !msg?.msg_id) return;
    if (this.#ingestedMsgIds.has(msg.msg_id)) {
      this.#advancePersistedCursor(msg.local_cursor_seq);
      return;
    }
    this.#ingestedMsgIds.add(msg.msg_id);
    if (this.#ingestedMsgIds.size > this.#maxRetainedEvents * 2) {
      const first = this.#ingestedMsgIds.values().next().value;
      if (first) this.#ingestedMsgIds.delete(first);
    }

    if (msg.origin_kind === ORIGIN_KINDS.EXTERNAL_EVENT) {
      const extRecord = {
        msg_id: msg.msg_id,
        target_entity: msg.target_entity,
        from_peer: msg.from_peer,
        origin_kind: msg.origin_kind,
        created_at_ms: msg.created_at_ms,
        payload: msg.payload,
      };
      this.#externalEvents.push(extRecord);
      if (this.#externalEvents.length > this.#maxRetainedEvents) {
        this.#externalEvents.splice(0, this.#externalEvents.length - this.#maxRetainedEvents);
      }
      this.#advancePersistedCursor(msg.local_cursor_seq);
      try {
        this.#onExternalEvent?.(extRecord);
      } catch {
        // Ignore hook errors.
      }
      return;
    }

    const peer = this.#peersByPeerId.get(msg.from_peer) ?? this.#peersByMachine.get(msg.from_machine);
    if (!peer) {
      this.#advancePersistedCursor(msg.local_cursor_seq);
      return;
    }

    const payload = msg.payload;
    if (!payload || typeof payload !== "object") {
      this.#advancePersistedCursor(msg.local_cursor_seq);
      return;
    }

    if (msg.origin_kind === ORIGIN_KINDS.SYSTEM_CONTROL && payload.op === LAN_ANNOUNCE_OP) {
      if (this.#lanMesh && payload.lan && payload.lan.machine_id === peer.machine_id) {
        this.#lanMesh.updatePeerAnnouncement(payload.lan);
        if (
          !payload.reply &&
          this.#lanMesh.isStarted &&
          (payload.need_reply === true || !this.#lanMesh.hasActiveSession(peer.machine_id))
        ) {
          void this.announceLanCapabilities({ force: true, targetMachine: peer.machine_id, reply: true }).catch(() => {});
        }
      }
      this.#advancePersistedCursor(msg.local_cursor_seq);
      return;
    }

    if (this.#lanMesh && payload.lan_hint && payload.lan_hint.machine_id === peer.machine_id) {
      this.#lanMesh.updatePeerAnnouncement(payload.lan_hint);
    }

    if (this.#inboundOriginMap.size >= 8192) {
      const oldestKey = this.#inboundOriginMap.keys().next().value;
      if (oldestKey !== undefined) this.#inboundOriginMap.delete(oldestKey);
    }
    this.#inboundOriginMap.set(msg.msg_id, {
      from_peer: msg.from_peer,
      from_machine: peer.machine_id,
      target_entity: msg.target_entity,
      request_id: payload.meta?.request_id ?? null,
    });

    const bodyText = typeof payload.body === "string" ? payload.body : "";
    const extraPayloadJson = payload.raw_payload_json && typeof payload.raw_payload_json === "object"
      ? payload.raw_payload_json
      : {};
    const frameObj = {
      ...extraPayloadJson,
      relay_id: msg.msg_id,
      op: payload.op,
      from_machine: peer.machine_id,
      to_machine: this.#localMachineId,
      source: payload.source,
      recipients: Array.isArray(payload.recipients) ? payload.recipients : [],
      ...(payload.in_reply_to ? { in_reply_to: payload.in_reply_to } : {}),
      body: bodyText,
      body_sha256: computeBodySha256(bodyText),
      meta: payload.meta && typeof payload.meta === "object" ? payload.meta : {},
      ...(payload.data !== undefined ? { data: payload.data } : {}),
    };

    if (payload.bundle_ref && payload.bundle_ref.bundle_id) {
      const seq = Number(msg.local_cursor_seq ?? 0);
      if (Number.isSafeInteger(seq) && seq > 0) {
        this.#inFlightCursorSeqs.add(seq);
      }
      const p = this.#materializeInboundBundle(msg, peer, frameObj, payload.bundle_ref);
      this.#pendingBundleMaterializations.add(p);
      p.finally(() => this.#pendingBundleMaterializations.delete(p));
      return;
    }

    const isViaBundle = payload.via_bundle === true || (payload.data !== undefined && payload.op !== "message");
    if (isViaBundle) {
      const eventId = sha256Hex(`bundle-inline:${msg.msg_id}`);
      const bundlePayloadJson = {
        ...frameObj,
        relay_id: msg.msg_id,
        bundle_id: msg.msg_id,
      };
      this.#bundleEvents.set(eventId, {
        stagingDir: null,
        event: {
          event_id: eventId,
          bundle_id: msg.msg_id,
          relay_id: msg.msg_id,
          relay_key: peer.relay_key,
          group_id: peer.group_id,
          route_generation: peer.route_generation,
          sender_id: peer.sender_account,
          source_machine: peer.machine_id,
          sender_verified: true,
          received_at: new Date(msg.created_at_ms || Date.now()).toISOString(),
          payload_json: bundlePayloadJson,
          frame: bundlePayloadJson,
          staged_files: [],
        },
      });
      this.#advancePersistedCursor(msg.local_cursor_seq);
      this.#notifyInboundReady();
      return;
    }

    this.#pushTextEvent({
      event_id: `ev_${msg.msg_id}`,
      relay_id: msg.msg_id,
      relay_key: peer.relay_key,
      group_id: peer.group_id,
      route_generation: peer.route_generation,
      sender_id: peer.sender_account,
      source_machine: peer.machine_id,
      sender_verified: true,
      received_at: new Date(msg.created_at_ms || Date.now()).toISOString(),
      frame: frameObj,
    });
    this.#advancePersistedCursor(msg.local_cursor_seq);
  }

  async #materializeInboundBundle(msg, peer, frameObj, bundleRef) {
    const eventId = sha256Hex(`bundle:${msg.msg_id}:${bundleRef.bundle_id}`);
    if (this.#bundleEvents.has(eventId)) return;

    const workDir = path.join(this.#stagingRoot, eventId.slice(0, 24));
    const archivePath = path.join(workDir, "bundle.v2");
    const extractDir = path.join(workDir, "files");
    await fs.mkdir(extractDir, { recursive: true });

    try {
      let consumedLan = false;
      if (bundleRef.transport === "lan_direct" && this.#lanMesh) {
        for (const delayMs of [0, 250, 500]) {
          if (delayMs > 0) {
            if (this.#closed) return;
            await new Promise((r) => setTimeout(r, delayMs));
          }
          const localHit = await this.#lanMesh.consumeStoredBundle(
            bundleRef.bundle_id,
            bundleRef.bundle_sha256 ?? null,
            archivePath
          );
          if (localHit) {
            consumedLan = true;
            break;
          }
        }
      }
      if (!consumedLan) {
        if (bundleRef.transport === "lan_direct" && !bundleRef.node_id) {
          throw createRelayError(
            "LAN_BUNDLE_NOT_FOUND",
            `LAN-direct bundle ${bundleRef.bundle_id} not found in local staging cache`
          );
        }
        await this.#pool.downloadBundle({
          bundleId: bundleRef.bundle_id,
          outFilePath: archivePath,
          preferredNodeId: bundleRef.node_id ?? null,
          expectedSha256: bundleRef.bundle_sha256 ?? null,
          totalBytes: bundleRef.total_bytes ?? null,
          releaseAfterDownload: true,
        });
      }
      const extracted = await extractPureDataBundle({
        bundlePath: archivePath,
        outDir: extractDir,
      });
      await fs.unlink(archivePath).catch(() => {});

      const nameMap = bundleRef.original_names && typeof bundleRef.original_names === "object"
        ? bundleRef.original_names
        : {};
      const stagedFiles = extracted.files.map((f) => ({
        name: nameMap[f.name] ?? f.name,
        filePath: f.filePath,
        path: f.filePath,
        staged_path: f.filePath,
        file_path: f.filePath,
        bytes: f.bytes,
        sha256: f.sha256,
      }));

      if (this.#closed) {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        return;
      }

      const bundlePayloadJson = {
        ...frameObj,
        relay_id: msg.msg_id,
        bundle_id: msg.msg_id,
      };
      this.#bundleEvents.set(eventId, {
        stagingDir: workDir,
        event: {
          event_id: eventId,
          bundle_id: msg.msg_id,
          relay_id: msg.msg_id,
          relay_key: peer.relay_key,
          group_id: peer.group_id,
          route_generation: peer.route_generation,
          sender_id: peer.sender_account,
          source_machine: peer.machine_id,
          sender_verified: true,
          received_at: new Date(msg.created_at_ms || Date.now()).toISOString(),
          payload_json: bundlePayloadJson,
          frame: bundlePayloadJson,
          staged_files: stagedFiles,
        },
      });
      this.#advancePersistedCursor(msg.local_cursor_seq);
      this.#notifyInboundReady();
    } catch (err) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      if (err?.code === "LAN_BUNDLE_NOT_FOUND") {
        // Terminal cache miss after grace retries: advance cursor so replay never wedges forever,
        // and surface an explicit diagnostic/event rather than silently swallowing.
        this.#lanBundleErrors += 1;
        this.#advancePersistedCursor(msg.local_cursor_seq);
        try {
          this.#pool.emit?.("lan_bundle_missing", {
            msg_id: msg.msg_id,
            bundle_id: bundleRef.bundle_id,
            from_machine: peer.machine_id,
            error: err,
          });
        } catch {}
      } else {
        const seq = Number(msg.local_cursor_seq ?? 0);
        if (Number.isSafeInteger(seq) && seq > 0) {
          this.#inFlightCursorSeqs.delete(seq);
        }
        this.#ingestedMsgIds.delete(msg.msg_id);
      }
    }
  }

  #onPoolStateUpdate(st) {
    if (this.#closed || !st) return;
    const rawReporter = String(st.reporter_peer ?? "");
    const baseReporterPeer = rawReporter.split("#")[0];
    if (baseReporterPeer === this.#pool.peerId) return;
    const peer = this.#peersByPeerId.get(baseReporterPeer);
    if (!peer) return;

    const stage = Number(st.stage);
    const meta = st.meta && typeof st.meta === "object" ? st.meta : {};

    if (stage === DELIVERY_STAGES.CORE_INGESTED || stage === DELIVERY_STAGES.HOST_DELIVERED) {
      const ackFrame = {
        relay_id: `ack_${st.msg_id}_s${stage}_${st.ack_seq ?? 1}`,
        op: "delivery_ack",
        from_machine: peer.machine_id,
        to_machine: this.#localMachineId,
        source: meta.source_endpoint ?? `antigravity/desktop/relay-ack`,
        recipients: [meta.reply_recipient ?? `antigravity/desktop/relay-ack`],
        in_reply_to: st.msg_id,
        body: "",
        body_sha256: computeBodySha256(""),
        meta: {
          ok: meta.ok !== false,
          origin_relay_id: st.msg_id,
          request_id: meta.request_id ?? null,
          recipient_deliveries: Array.isArray(meta.recipient_deliveries)
            ? meta.recipient_deliveries.map((d) => ({
                ...d,
                delivery_status: stage === DELIVERY_STAGES.HOST_DELIVERED ? "accepted" : d.delivery_status,
              }))
            : [],
          ...(meta.error ? { error: meta.error } : {}),
        },
      };
      this.#pushTextEvent({
        event_id: `stev_${st.msg_id}_${peer.peer_id}_s${stage}_${st.ack_seq ?? 1}`,
        relay_id: ackFrame.relay_id,
        relay_key: peer.relay_key,
        group_id: peer.group_id,
        route_generation: peer.route_generation,
        sender_id: peer.sender_account,
        source_machine: peer.machine_id,
        sender_verified: true,
        received_at: new Date(st.updated_at_ms || Date.now()).toISOString(),
        frame: ackFrame,
      });
      return;
    }

    if (stage === DELIVERY_STAGES.PROCESSED && st.result) {
      const procFrame = {
        relay_id: `pack_${st.msg_id}_${st.ack_seq ?? 1}_${st.result}`,
        op: "processing_ack",
        from_machine: peer.machine_id,
        to_machine: this.#localMachineId,
        source: meta.source_endpoint ?? `antigravity/desktop/relay-ack`,
        recipients: [meta.reply_recipient ?? `antigravity/desktop/relay-ack`],
        in_reply_to: st.msg_id,
        body: "",
        body_sha256: computeBodySha256(""),
        meta: {
          origin_relay_id: st.msg_id,
          origin_message_id: meta.origin_message_id ?? null,
          local_message_id: meta.local_message_id ?? null,
          processing: st.result,
          ack_seq: st.ack_seq ?? 1,
          note: st.note ?? null,
          reply_message_id: meta.reply_message_id ?? null,
        },
      };
      this.#pushTextEvent({
        event_id: `stev_${st.msg_id}_${rawReporter}_s5_${st.ack_seq ?? 1}_${st.result}`,
        relay_id: procFrame.relay_id,
        relay_key: peer.relay_key,
        group_id: peer.group_id,
        route_generation: peer.route_generation,
        sender_id: peer.sender_account,
        source_machine: peer.machine_id,
        sender_verified: true,
        received_at: new Date(st.updated_at_ms || Date.now()).toISOString(),
        frame: procFrame,
      });
    }
  }

  #scheduleDeferredHostAcceptanceCheck(originRelayId, fromPeer, targetEntity, baseMeta, recipientDeliveries) {
    if (!this.#observeLocalHostAcceptance || this.#closed) return;
    let attempts = 0;
    const poll = () => {
      if (this.#closed) return;
      attempts += 1;
      let allAccepted = false;
      let updatedDeliveries = recipientDeliveries;
      try {
        const res = this.#observeLocalHostAcceptance(recipientDeliveries);
        if (Array.isArray(res)) {
          updatedDeliveries = res;
          allAccepted = res.length > 0 && res.every((d) => d.delivery_status === "accepted");
        }
      } catch {
        return;
      }
      if (allAccepted) {
        try {
          const rep = this.#pool.reportStateTrack({
            msgId: originRelayId,
            targetEntity,
            fromPeer,
            reporterPeer: this.#pool.peerId,
            stage: DELIVERY_STAGES.HOST_DELIVERED,
            ackSeq: 2,
            meta: {
              ...baseMeta,
              recipient_deliveries: updatedDeliveries,
            },
          });
          if (!rep?.sentNodeId && this.#onDeferredAckFallback) {
            this.#onDeferredAckFallback({
              target_machine: this.#peersByPeerId.get(fromPeer)?.machine_id ?? null,
              op: "delivery_ack",
              source: baseMeta.source_endpoint ?? "core/system/dispatcher",
              recipients: [baseMeta.reply_recipient ?? "core/system/dispatcher"],
              in_reply_to: originRelayId,
              body: "",
              dedupe_key: `deferred_ack_${originRelayId}_s4`,
              meta: {
                ok: baseMeta.ok !== false,
                origin_relay_id: originRelayId,
                request_id: baseMeta.request_id ?? null,
                recipient_deliveries: updatedDeliveries,
              },
            });
          }
        } catch {
          // Ignore if pool closed concurrently.
        }
        return;
      }
      if (attempts < 48 && !this.#closed) {
        const timer = setTimeout(() => {
          this.#deliveryWatchTimers.delete(timer);
          poll();
        }, 250);
        timer.unref?.();
        this.#deliveryWatchTimers.add(timer);
      }
    };
    const firstTimer = setTimeout(() => {
      this.#deliveryWatchTimers.delete(firstTimer);
      poll();
    }, 80);
    firstTimer.unref?.();
    this.#deliveryWatchTimers.add(firstTimer);
  }

  async sendFrame(input, { signal, onRequestStarted } = {}) {
    if (this.#closed) {
      const err = new Error("CloudRelayTransport is closed");
      err.code = "transport_closed";
      throw err;
    }
    const peer = this.#peerForMachine(input.target_machine);
    const op = String(input.op ?? "");
    const bodyText = typeof input.body === "string" ? input.body : "";
    const bodySha = computeBodySha256(bodyText);

    // Intercept delivery_ack & processing_ack into native 5-stage state track updates (0 chat noise)
    // ONLY when originInfo is present (i.e. the original message arrived via cloud in this session).
    // When originInfo is absent (e.g. original arrived via QQ fallback or prior to restart), route
    // the ACK as a regular cloud envelope directly to `peer.peer_id` so the sender's subscribed entity
    // receives it reliably even across staggered reconnects / RangeSync!
    if (op === "delivery_ack") {
      const originRelayId = input.meta?.origin_relay_id ?? input.in_reply_to;
      const originInfo = this.#inboundOriginMap.get(originRelayId);
      if (originInfo) {
        onRequestStarted?.();
        const deliveries = Array.isArray(input.meta?.recipient_deliveries) ? input.meta.recipient_deliveries : [];
        const allAccepted = input.meta?.ok !== false && deliveries.length > 0 && deliveries.every((d) => d.delivery_status === "accepted");
        const stage = allAccepted ? DELIVERY_STAGES.HOST_DELIVERED : DELIVERY_STAGES.CORE_INGESTED;
        const trackMeta = {
          ok: input.meta?.ok !== false,
          origin_relay_id: originRelayId,
          request_id: input.meta?.request_id ?? originInfo.request_id ?? null,
          recipient_deliveries: deliveries,
          source_endpoint: input.source,
          reply_recipient: Array.isArray(input.recipients) ? input.recipients[0] : undefined,
          ...(input.meta?.error ? { error: input.meta.error } : {}),
        };
        const rep = this.#pool.reportStateTrack({
          msgId: originRelayId,
          targetEntity: originInfo.target_entity,
          fromPeer: originInfo.from_peer,
          reporterPeer: this.#pool.peerId,
          stage,
          ackSeq: 1,
          meta: trackMeta,
        });

        if (input.meta?.ok !== false && !allAccepted && deliveries.length > 0) {
          this.#scheduleDeferredHostAcceptanceCheck(
            originRelayId,
            originInfo.from_peer,
            originInfo.target_entity,
            trackMeta,
            deliveries,
          );
        }

        const relayId = deterministicRelayId(this.#localMachineId, peer.machine_id, input.dedupe_key);
        if (!rep.sentNodeId) {
          return {
            ok: false,
            status: "unknown",
            relay_id: relayId,
            relay_key: peer.relay_key,
            group_id: peer.group_id,
            route_generation: peer.route_generation,
            body_sha256: bodySha,
            outcome_unknown: true,
          };
        }

        return {
          ok: true,
          status: "sent_verified",
          relay_id: relayId,
          relay_key: peer.relay_key,
          group_id: peer.group_id,
          route_generation: peer.route_generation,
          body_sha256: bodySha,
          outcome_unknown: false,
        };
      }
    }

    if (op === "processing_ack") {
      const originRelayId = input.meta?.origin_relay_id ?? input.in_reply_to;
      const originInfo = this.#inboundOriginMap.get(originRelayId);
      if (originInfo) {
        onRequestStarted?.();
        const localMsgId = input.meta?.local_message_id ?? "msg";
        const proc = input.meta?.processing ?? "processing";
        const rep = this.#pool.reportStateTrack({
          msgId: originRelayId,
          targetEntity: originInfo.target_entity,
          fromPeer: originInfo.from_peer,
          reporterPeer: `${this.#pool.peerId}#${localMsgId}`,
          stage: DELIVERY_STAGES.PROCESSED,
          ackSeq: Number(input.meta?.ack_seq ?? 1),
          result: proc,
          note: input.meta?.note ?? null,
          meta: {
            origin_relay_id: originRelayId,
            origin_message_id: input.meta?.origin_message_id ?? null,
            local_message_id: localMsgId,
            reply_message_id: input.meta?.reply_message_id ?? null,
            source_endpoint: input.source,
            reply_recipient: Array.isArray(input.recipients) ? input.recipients[0] : undefined,
          },
        });
        const relayId = deterministicRelayId(this.#localMachineId, peer.machine_id, input.dedupe_key);
        if (!rep.sentNodeId) {
          return {
            ok: false,
            status: "unknown",
            relay_id: relayId,
            relay_key: peer.relay_key,
            group_id: peer.group_id,
            route_generation: peer.route_generation,
            body_sha256: bodySha,
            outcome_unknown: true,
          };
        }
        return {
          ok: true,
          status: "sent_verified",
          relay_id: relayId,
          relay_key: peer.relay_key,
          group_id: peer.group_id,
          route_generation: peer.route_generation,
          body_sha256: bodySha,
          outcome_unknown: false,
        };
      }
    }

    const relayId = deterministicRelayId(this.#localMachineId, peer.machine_id, input.dedupe_key);
    if (!this.isCloudHealthy()) {
      const err = createRelayError("NO_ACTIVE_CLOUD_NODES", "No authenticated active cloud node available");
      err.outcomeUnknown = false;
      err.details = { request_sent: false, outcome_unknown: false };
      throw err;
    }
    onRequestStarted?.();
    const lanHint = this.#lanMesh?.isStarted ? this.#lanMesh.getLocalAnnouncement() : null;
    const sent = await this.#pool.sendMessage({
      targetEntity: peer.peer_id,
      msgId: relayId,
      dedupeKey: input.dedupe_key,
      originKind: ORIGIN_KINDS.AGENT_PEER,
      payload: {
        op,
        source: input.source,
        recipients: input.recipients ?? [],
        in_reply_to: input.in_reply_to ?? null,
        body: bodyText,
        meta: input.meta ?? {},
        bundle_ref: null,
        ...(lanHint ? { lan_hint: lanHint } : {}),
      },
      signal,
    });

    return {
      ok: true,
      status: sent.ack?.status === "DUPLICATE" ? "duplicate" : "sent_verified",
      relay_id: relayId,
      relay_key: peer.relay_key,
      group_id: peer.group_id,
      route_generation: peer.route_generation,
      body_sha256: bodySha,
      outcome_unknown: false,
    };
  }

  async sendBundle(bundleInput, { signal, onRequestStarted } = {}) {
    if (this.#closed) {
      const err = new Error("CloudRelayTransport is closed");
      err.code = "transport_closed";
      throw err;
    }
    const peer = this.#peerForMachine(bundleInput.target_machine);
    const attachments = Array.isArray(bundleInput.attachments) ? bundleInput.attachments : [];
    const payloadJson = bundleInput.payload_json && typeof bundleInput.payload_json === "object"
      ? bundleInput.payload_json
      : {};
    const relayId = deterministicRelayId(this.#localMachineId, peer.machine_id, bundleInput.dedupe_key);
    if (!this.isCloudHealthy()) {
      const err = createRelayError("NO_ACTIVE_CLOUD_NODES", "No authenticated active cloud node available");
      err.outcomeUnknown = false;
      err.details = { request_sent: false, outcome_unknown: false };
      throw err;
    }

    onRequestStarted?.();

    let bundleRef = null;
    if (attachments.length > 0) {
      await fs.mkdir(this.#stagingRoot, { recursive: true });
      const originalNames = {};
      const files = attachments.map((att, idx) => {
        const { filePath, originalName } = normalizeAttachmentInput(att, idx);
        const label = safeBundleEntryLabel(idx, originalName);
        originalNames[label] = originalName;
        return { name: label, filePath };
      });
      const bundleId = `bnd_${relayId}`;
      const packed = await packPureDataBundle({
        workDir: this.#stagingRoot,
        files,
        compress: true,
        signal,
      });
      try {
        let lanUploaded = null;
        if (this.#lanMesh?.isStarted) {
          try {
            lanUploaded = await this.#lanMesh.pushBundleFile({
              targetMachine: peer.machine_id,
              bundleId,
              bundlePath: packed.bundlePath,
              bundleSha256: packed.bundleSha256,
              totalBytes: packed.totalBytes,
              signal,
            });
          } catch (err) {
            if (signal?.aborted) throw err;
            this.#lanMesh.recordFallback();
          }
        }
        if (lanUploaded) {
          bundleRef = {
            bundle_id: lanUploaded.bundle_id,
            bundle_sha256: lanUploaded.bundle_sha256,
            total_bytes: lanUploaded.total_bytes,
            node_id: null,
            transport: "lan_direct",
            original_names: originalNames,
          };
        } else {
          const uploaded = await this.#pool.uploadBundle({
            bundlePath: packed.bundlePath,
            bundleSha256: packed.bundleSha256,
            totalBytes: packed.totalBytes,
            targetEntity: peer.peer_id,
            expectedReceivers: [peer.peer_id],
            bundleId,
            signal,
          });
          bundleRef = {
            bundle_id: uploaded.bundle_id,
            bundle_sha256: uploaded.bundle_sha256,
            total_bytes: uploaded.total_bytes,
            node_id: uploaded.node_id,
            transport: "cloud",
            original_names: originalNames,
          };
        }
      } finally {
        if (packed?.directory) {
          await fs.rm(packed.directory, { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    const bodyText = typeof payloadJson.body === "string" ? payloadJson.body : "";
    const lanHint = this.#lanMesh?.isStarted ? this.#lanMesh.getLocalAnnouncement() : null;
    const sent = await this.#pool.sendMessage({
      targetEntity: peer.peer_id,
      msgId: relayId,
      dedupeKey: bundleInput.dedupe_key,
      originKind: ORIGIN_KINDS.AGENT_PEER,
      payload: {
        op: bundleInput.op,
        source: bundleInput.source,
        recipients: bundleInput.recipients ?? [],
        in_reply_to: payloadJson.in_reply_to ?? null,
        body: bodyText,
        meta: bundleInput.meta ?? payloadJson.meta ?? {},
        ...(payloadJson.data !== undefined ? { data: payloadJson.data } : {}),
        raw_payload_json: payloadJson,
        via_bundle: true,
        bundle_ref: bundleRef,
        ...(lanHint ? { lan_hint: lanHint } : {}),
      },
      signal,
    });

    return {
      ok: true,
      status: sent.ack?.status === "DUPLICATE" ? "duplicate" : "sent_verified",
      bundle_id: relayId,
      relay_id: relayId,
      relay_key: peer.relay_key,
      group_id: peer.group_id,
      route_generation: peer.route_generation,
      body_sha256: computeBodySha256(bodyText),
      outcome_unknown: false,
    };
  }

  async verifyFrameDelivery({ dedupe_key, relay_id, target_machine }) {
    const peer = this.#peerForMachine(target_machine);
    const id = relay_id || deterministicRelayId(this.#localMachineId, peer.machine_id, dedupe_key);
    const states = this.#pool.ringStore.getStatesForMessage(id);
    const stored = states.some((s) => Number(s.stage) >= DELIVERY_STAGES.CLOUD_STORED);
    if (stored) {
      return {
        ok: true,
        status: "sent_verified",
        relay_id: id,
        relay_key: peer.relay_key,
        group_id: peer.group_id,
        route_generation: peer.route_generation,
        outcome_unknown: false,
      };
    }
    return {
      ok: false,
      status: "unknown",
      relay_id: id,
      outcome_unknown: true,
    };
  }

  async poll() {
    if (this.#pendingBundleMaterializations.size > 0) {
      await Promise.allSettled([...this.#pendingBundleMaterializations]);
    }
    return {
      ok: true,
      ingested_count: this.#textEvents.length,
      ignored_count: 0,
      history_gaps: [],
    };
  }

  async readEvents({ cursor = null, limit = 50 } = {}) {
    const afterSeq = cursor !== null && cursor !== undefined ? Number(cursor) || 0 : 0;
    const boundedLimit = Math.max(1, Math.min(50, Number(limit) || 50));
    const slice = [];
    for (const item of this.#textEvents) {
      if (item.seq > afterSeq) {
        slice.push(item);
        if (slice.length >= boundedLimit) break;
      }
    }
    const nextCursor = slice.length > 0 ? String(slice[slice.length - 1].seq) : (cursor ?? null);
    const hasMore = slice.length > 0 && this.#textEvents[this.#textEvents.length - 1].seq > slice[slice.length - 1].seq;
    return {
      ok: true,
      events: slice.map((item) => item.event),
      next_cursor: nextCursor,
      has_more: hasMore,
      route_gaps: [],
    };
  }

  async pollBundles() {
    if (this.#pendingBundleMaterializations.size > 0) {
      await Promise.allSettled([...this.#pendingBundleMaterializations]);
    }
    return { ok: true, next_cursor: null };
  }

  async readBundleEvents({ cursor = null, limit = 32 } = {}) {
    const keys = [...this.#bundleEvents.keys()].sort();
    const filtered = cursor ? keys.filter((k) => k > cursor) : keys;
    const pageKeys = filtered.slice(0, Math.max(1, Math.min(32, Number(limit) || 32)));
    return {
      ok: true,
      events: pageKeys.map((k) => this.#bundleEvents.get(k).event),
      next_cursor: pageKeys.length > 0 ? pageKeys[pageKeys.length - 1] : null,
      has_more: filtered.length > pageKeys.length,
      errors: [],
    };
  }

  async ackBundleEvents({ event_ids = [] } = {}) {
    const cleanups = [];
    for (const id of event_ids) {
      const entry = this.#bundleEvents.get(id);
      if (entry) {
        this.#bundleEvents.delete(id);
        if (entry.stagingDir) {
          cleanups.push(fs.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {}));
        }
      }
    }
    await Promise.allSettled(cleanups);
    return { ok: true, acked_count: event_ids.length };
  }

  async close() {
    if (this.#closingPromise) return await this.#closingPromise;
    if (this.#closed) return;
    this.#closed = true;

    this.#closingPromise = (async () => {
      this.#onInboundReady = null;
      this.#observeLocalHostAcceptance = null;
      this.#onExternalEvent = null;
      this.#onDeferredAckFallback = null;
      this.#pool.off("message", this.#boundOnMessage);
      this.#pool.off("state_update", this.#boundOnStateUpdate);
      if (typeof this.#pool.off === "function") {
        this.#pool.off("node_connected", this.#boundOnNodeConnected);
      }
      if (this.#lanMesh) {
        if (this.#boundOnLanReannounceNeeded) {
          this.#lanMesh.off("peer_reannounce_needed", this.#boundOnLanReannounceNeeded);
        }
        await this.#lanMesh.close().catch(() => {});
      }
      this.#lastPeerReannounceAtMs.clear();
      for (const timer of this.#deliveryWatchTimers) {
        clearTimeout(timer);
      }
      this.#deliveryWatchTimers.clear();
      if (this.#pendingBundleMaterializations.size > 0) {
        await Promise.allSettled([...this.#pendingBundleMaterializations]);
      }
      const cleanups = [];
      for (const entry of this.#bundleEvents.values()) {
        if (entry.stagingDir) {
          cleanups.push(fs.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {}));
        }
      }
      this.#bundleEvents.clear();
      this.#textEvents = [];
      this.#textEventsBytes = 0;
      this.#inboundOriginMap.clear();
      this.#ingestedMsgIds.clear();
      this.#inFlightCursorSeqs.clear();
      this.#completedCursorSeqs.clear();
      await Promise.allSettled(cleanups);
      // Clean only ephemeral pack/unpack subdirectories; preserve persistent `_lan-bundles` cache across restarts.
      try {
        const entries = await fs.readdir(this.#stagingRoot);
        await Promise.allSettled(
          entries
            .filter((name) => name !== "_lan-bundles")
            .map((name) => fs.rm(path.join(this.#stagingRoot, name), { recursive: true, force: true }).catch(() => {}))
        );
        if (!this.#lanMesh) {
          await fs.rm(this.#stagingRoot, { recursive: true, force: true }).catch(() => {});
        }
      } catch {
        // Ignore if stagingRoot was never created.
      }
      if (this.#ownsPool) {
        await this.#pool.close();
      }
    })();

    return await this.#closingPromise;
  }
}
