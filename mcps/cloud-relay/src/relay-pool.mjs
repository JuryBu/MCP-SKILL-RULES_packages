import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DELIVERY_STAGES,
  NODE_STATES,
  ORIGIN_KINDS,
  createRelayError,
} from "./protocol.mjs";
import {
  decryptRelayPayload,
  deriveAccessPinToken,
  derivePinVerifierHash,
  encryptRelayPayload,
  verifyClusterManifest,
} from "./crypto.mjs";
import { packPureDataBundle } from "./pure-data-bundle.mjs";
import { RelayRingStore } from "./ring-store.mjs";
import { CloudNodeConnection } from "./node-connection.mjs";

const DEFAULT_SEND_TIMEOUT_MS = 1_500;
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_PROBE_INTERVAL_MS = 60_000;

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
}

function selectPrimaryEndpoint(nodeDesc) {
  const endpoints = Array.isArray(nodeDesc?.endpoints) ? nodeDesc.endpoints : [];
  if (endpoints.length === 0) return null;
  const highBw = endpoints.find((ep) => ep?.high_bandwidth);
  return highBw ?? endpoints[0];
}

function endpointSignature(nodeDesc) {
  const ep = selectPrimaryEndpoint(nodeDesc);
  if (!ep) return "";
  return `${ep.host}:${ep.port}:${String(nodeDesc.cert_sha256 ?? "").toLowerCase()}`;
}

export class CloudRelayPool extends EventEmitter {
  #clusterSecret;
  #peerId;
  #machineId;
  #role;
  #subscribedEntities;
  #accessTokens;
  #ringStore;
  #ownsRingStore;
  #autoRangeSync;
  #pingIntervalMs;
  #sendTimeoutMs;
  #connectTimeoutMs;
  #reconnectBaseMs;
  #reconnectMaxMs;
  #probeIntervalMs;
  #allowUnsignedBootstrap;
  #defaultCompression;

  #manifest = null;
  #entries = new Map(); // nodeId -> { desc, epSig, conn, failures, successCount, lastSelectedAtMs, lastFailureAtMs, reconnectTimer, connecting }
  #retiringConnections = new Set();
  #started = false;
  #closed = false;
  #closingPromise = null;

  constructor(options) {
    super();
    if (!options || !options.clusterSecret) {
      throw createRelayError("POOL_CONFIG_INVALID", "CloudRelayPool requires clusterSecret");
    }
    this.#clusterSecret = String(options.clusterSecret);
    this.#peerId = String(options.peerId ?? `M_${options.machineId ?? "local"}`);
    this.#machineId = String(options.machineId ?? "local");
    this.#role = String(options.role ?? "machine");
    this.#subscribedEntities = Array.isArray(options.subscribedEntities) ? [...options.subscribedEntities] : [];
    this.#accessTokens = options.accessTokens && typeof options.accessTokens === "object"
      ? { ...options.accessTokens }
      : {};

    if (options.ringStore) {
      this.#ringStore = options.ringStore;
      this.#ownsRingStore = Boolean(options.ownsRingStore ?? false);
    } else {
      this.#ringStore = new RelayRingStore({
        dbPath: options.ringStorePath ?? ":memory:",
        maxEntries: options.ringMaxEntries,
        maxBytes: options.ringMaxBytes,
        ttlMs: options.ringTtlMs,
      });
      this.#ownsRingStore = true;
    }

    this.#autoRangeSync = options.autoRangeSync !== false;
    this.#pingIntervalMs = Number(options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    this.#sendTimeoutMs = Number(options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS);
    this.#connectTimeoutMs = Number(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    this.#reconnectBaseMs = Number(options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.#reconnectMaxMs = Number(options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.#probeIntervalMs = Number(options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS);
    this.#allowUnsignedBootstrap = Boolean(options.allowUnsignedBootstrap ?? false);
    this.#defaultCompression = options.defaultCompression ?? "lz4";

    this.#bootstrapManifest(options.initialManifest ?? null);
  }

  get peerId() {
    return this.#peerId;
  }

  get machineId() {
    return this.#machineId;
  }

  get ringStore() {
    return this.#ringStore;
  }

  get manifest() {
    return this.#manifest;
  }

  get epoch() {
    return Number(this.#manifest?.epoch ?? 0);
  }

  get isClosed() {
    return this.#closed;
  }

  #bootstrapManifest(initialManifest) {
    const persisted = this.#ringStore.loadManifest();
    let chosen = null;

    if (persisted && (verifyClusterManifest(this.#clusterSecret, persisted) || this.#allowUnsignedBootstrap)) {
      chosen = persisted;
    }
    if (initialManifest) {
      const validInitial = verifyClusterManifest(this.#clusterSecret, initialManifest) || this.#allowUnsignedBootstrap;
      if (!validInitial) {
        throw createRelayError("MANIFEST_SIGNATURE_INVALID", "Initial ClusterManifest has invalid HMAC signature");
      }
      if (!chosen || Number(initialManifest.epoch ?? 0) > Number(chosen.epoch ?? 0)) {
        chosen = initialManifest;
        this.#ringStore.saveManifest(chosen);
      }
    }

    if (chosen) {
      this.#manifest = chosen;
      if (Array.isArray(chosen.tombstones) && chosen.tombstones.length > 0) {
        this.#ringStore.mergeTombstones(chosen.tombstones);
      }
    }
  }

  async start({ waitForAny = true, waitForAll = false, timeoutMs = this.#connectTimeoutMs } = {}) {
    if (this.#closed) {
      throw createRelayError("POOL_CLOSED", "Cannot start a closed CloudRelayPool");
    }
    this.#started = true;
    if (!this.#manifest) {
      return { connectedNodes: [] };
    }
    await this.#reconcileEntriesFromManifest({ awaitFirst: waitForAny, awaitAll: waitForAll, timeoutMs });
    return {
      connectedNodes: this.getAuthenticatedNodeIds(),
      epoch: this.epoch,
    };
  }

  getAuthenticatedNodeIds() {
    const ids = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      if (entry.conn?.isAuthenticated) ids.push(nodeId);
    }
    return ids;
  }

  getConnection(nodeId) {
    return this.#entries.get(nodeId)?.conn ?? null;
  }

  async applyManifest(manifest, { allowUnsigned = false } = {}) {
    if (this.#closed) return { applied: false, reason: "POOL_CLOSED" };
    if (!manifest || typeof manifest !== "object") {
      return { applied: false, reason: "MANIFEST_INVALID" };
    }
    if (!allowUnsigned && !verifyClusterManifest(this.#clusterSecret, manifest)) {
      this.emit("security_warning", {
        code: "MANIFEST_SIGNATURE_INVALID",
        epoch: manifest.epoch,
      });
      return { applied: false, reason: "MANIFEST_SIGNATURE_INVALID" };
    }
    const currentEpoch = Number(this.#manifest?.epoch ?? -1);
    const nextEpoch = Number(manifest.epoch ?? 0);
    if (nextEpoch < currentEpoch) {
      return { applied: false, reason: "STALE_EPOCH", currentEpoch, nextEpoch };
    }
    if (nextEpoch === currentEpoch && this.#manifest?.signature_hmac === manifest.signature_hmac) {
      return { applied: false, reason: "UNCHANGED", currentEpoch };
    }

    this.#manifest = manifest;
    this.#ringStore.saveManifest(manifest);
    if (Array.isArray(manifest.tombstones) && manifest.tombstones.length > 0) {
      this.#ringStore.mergeTombstones(manifest.tombstones);
    }

    if (this.#started) {
      await this.#reconcileEntriesFromManifest({ awaitFirst: false, timeoutMs: this.#connectTimeoutMs });
      // Client-assisted manifest gossip: push newer signed manifest only to lagging peer clouds.
      for (const entry of this.#entries.values()) {
        if (entry.conn?.isAuthenticated && Number(entry.conn.epoch ?? 0) < nextEpoch) {
          entry.conn.sendAdminControl("sync_manifest", { manifest }, { timeoutMs: 5_000 }).catch(() => {});
        }
      }
    }
    this.emit("topology_updated", manifest);
    return { applied: true, epoch: nextEpoch };
  }

  async #reconcileEntriesFromManifest({ awaitFirst = false, awaitAll = false, timeoutMs = this.#connectTimeoutMs } = {}) {
    const nodes = Array.isArray(this.#manifest?.nodes) ? this.#manifest.nodes : [];
    const desiredActiveMap = new Map();

    for (const nodeDesc of nodes) {
      if (!nodeDesc?.node_id) continue;
      if (nodeDesc.state === NODE_STATES.ACTIVE || nodeDesc.state === NODE_STATES.DRAINING) {
        desiredActiveMap.set(nodeDesc.node_id, nodeDesc);
      }
    }

    // Remove nodes that transitioned to IDLE/RETIRED or were deleted from manifest.
    const closePromises = [];
    for (const [nodeId, entry] of [...this.#entries.entries()]) {
      const nextDesc = desiredActiveMap.get(nodeId);
      if (!nextDesc || endpointSignature(nextDesc) !== entry.epSig) {
        this.#clearReconnectTimer(entry);
        this.#entries.delete(nodeId);
        if (entry.conn) {
          const retiringConn = entry.conn;
          if (retiringConn.pendingRequestCount > 0) {
            this.#retiringConnections.add(retiringConn);
            retiringConn.drainAndClose({ graceMs: 1_500 }).catch(() => {}).finally(() => {
              this.#retiringConnections.delete(retiringConn);
            });
          } else {
            closePromises.push(retiringConn.close().catch(() => {}));
          }
        }
      } else {
        entry.desc = nextDesc;
        const ep = selectPrimaryEndpoint(nextDesc);
        entry.conn?.setNodeMetadata({
          state: nextDesc.state,
          priority: nextDesc.priority,
          highBandwidth: Boolean(ep?.high_bandwidth),
        });
      }
    }
    if (closePromises.length > 0) {
      await Promise.allSettled(closePromises);
    }

    // Connect newly added ACTIVE/DRAINING nodes.
    const connectPromises = [];
    for (const [nodeId, nodeDesc] of desiredActiveMap.entries()) {
      if (this.#entries.has(nodeId)) continue;
      const ep = selectPrimaryEndpoint(nodeDesc);
      if (!ep) continue;
      const entry = {
        desc: nodeDesc,
        epSig: endpointSignature(nodeDesc),
        conn: null,
        failures: 0,
        successCount: 0,
        lastSelectedAtMs: 0,
        lastFailureAtMs: 0,
        reconnectTimer: null,
        connecting: false,
      };
      this.#entries.set(nodeId, entry);
      connectPromises.push(this.#connectEntry(nodeId, entry));
    }

    if (awaitAll && connectPromises.length > 0) {
      let timer = null;
      const allSettled = Promise.allSettled(connectPromises);
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      await Promise.race([allSettled, timeout]);
      if (timer) clearTimeout(timer);
      for (const p of connectPromises) p.catch(() => {});
    } else if (awaitFirst && connectPromises.length > 0) {
      let timer = null;
      const anySuccess = Promise.any(connectPromises).catch(() => null);
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      await Promise.race([anySuccess, timeout]);
      if (timer) clearTimeout(timer);
      // Let remaining background connects settle without unhandled rejections.
      for (const p of connectPromises) p.catch(() => {});
    } else {
      for (const p of connectPromises) p.catch(() => {});
    }
  }

  #clearReconnectTimer(entry) {
    if (entry?.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
  }

  #scheduleReconnect(nodeId, entry) {
    if (this.#closed || !this.#started) return;
    if (this.#entries.get(nodeId) !== entry) return;
    if (entry.reconnectTimer || entry.connecting) return;

    const exp = Math.min(entry.failures, 8);
    const baseDelay = Math.min(this.#reconnectMaxMs, this.#reconnectBaseMs * (2 ** exp));
    const jitter = Math.floor(Math.random() * Math.min(250, baseDelay * 0.2));
    const delayMs = baseDelay + jitter;

    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (this.#closed || this.#entries.get(nodeId) !== entry) return;
      this.#connectEntry(nodeId, entry).catch(() => {});
    }, delayMs);
  }

  async #connectEntry(nodeId, entry) {
    if (this.#closed || this.#entries.get(nodeId) !== entry) return null;
    if (entry.connecting) return null;
    entry.connecting = true;
    this.#clearReconnectTimer(entry);

    const ep = selectPrimaryEndpoint(entry.desc);
    const conn = new CloudNodeConnection({
      nodeId,
      host: ep.host,
      port: ep.port,
      highBandwidth: Boolean(ep.high_bandwidth),
      priority: Number(entry.desc.priority ?? 100),
      expectedCertSha256: entry.desc.cert_sha256,
      clusterSecret: this.#clusterSecret,
      peerId: this.#peerId,
      machineId: this.#machineId,
      role: this.#role,
      subscribedEntities: this.#subscribedEntities,
      accessTokens: this.#accessTokens,
      knownEpoch: this.epoch,
      initialState: entry.desc.state,
      ringStore: this.#ringStore,
      autoRangeSync: this.#autoRangeSync,
      connectTimeoutMs: this.#connectTimeoutMs,
      pingIntervalMs: this.#pingIntervalMs,
    });

    entry.conn = conn;
    this.#bindConnectionEvents(nodeId, entry, conn);

    try {
      const authOk = await conn.connect({ deferAutoRangeSync: true });
      if (this.#closed || this.#entries.get(nodeId) !== entry) {
        await conn.close();
        return null;
      }
      entry.failures = 0;
      entry.connecting = false;
      if (authOk?.manifest) {
        const remoteEpoch = Number(authOk.manifest.epoch ?? 0);
        if (this.#manifest && this.epoch > remoteEpoch && verifyClusterManifest(this.#clusterSecret, this.#manifest)) {
          // Heal wiped or lagging cloud node with our higher-epoch signed ClusterManifest before RangeSync!
          await conn.sendAdminControl("sync_manifest", { manifest: this.#manifest }, { timeoutMs: 5_000 }).catch(() => {});
        } else {
          await this.applyManifest(authOk.manifest);
        }
      }
      if (this.#autoRangeSync && !this.#closed && this.#entries.get(nodeId) === entry) {
        conn.startBackgroundRangeSync();
      }
      this.emit("node_connected", { nodeId, authOk });
      return authOk;
    } catch (err) {
      entry.connecting = false;
      entry.failures += 1;
      entry.lastFailureAtMs = Date.now();
      this.emit("node_connect_error", { nodeId, error: err });
      // Do not blindly hammer a node that failed cryptographic certificate pinning.
      if (err.code !== "CERT_PIN_MISMATCH" && err.code !== "CERT_PIN_MISSING") {
        this.#scheduleReconnect(nodeId, entry);
      }
      throw err;
    }
  }

  #bindConnectionEvents(nodeId, entry, conn) {
    conn.on("topology_update", (manifest) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry) return;
      this.applyManifest(manifest).catch((err) => this.emit("error", err));
    });

    conn.on("drain_notice", (notice) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry) return;
      entry.desc = { ...entry.desc, state: notice.node_state ?? NODE_STATES.DRAINING };
      conn.setNodeMetadata({ state: entry.desc.state });
      this.emit("drain_notice", { nodeId, notice });
    });

    conn.on("peer_presence", (presence) => {
      if (this.#closed) return;
      this.emit("peer_presence", { nodeId, ...presence });
    });

    conn.on("envelope", (envelope, preStored = null) => {
      if (this.#closed) return;
      this.#handleInboundEnvelope(nodeId, conn, envelope, preStored);
    });

    conn.on("state_track", (stateUpdate, preStateRes = null) => {
      if (this.#closed) return;
      this.#handleInboundStateTrack(nodeId, stateUpdate, preStateRes);
    });

    conn.on("range_sync_complete", (summary) => {
      if (this.#closed) return;
      this.emit("range_sync_complete", summary);
    });

    conn.on("disconnected", () => {
      if (this.#closed || this.#entries.get(nodeId) !== entry) return;
      entry.failures += 1;
      entry.lastFailureAtMs = Date.now();
      this.emit("node_disconnected", { nodeId });
      this.#scheduleReconnect(nodeId, entry);
    });
  }

  #handleInboundEnvelope(nodeId, conn, envelope, preStored = null) {
    if (!envelope?.msg_id) return;
    if (!preStored && this.#ringStore.getEnvelope(envelope.msg_id)) {
      return;
    }

    let decrypted;
    try {
      decrypted = decryptRelayPayload({
        clusterSecret: this.#clusterSecret,
        envelope,
        parseJson: true,
      });
    } catch (err) {
      this.emit("decrypt_error", { nodeId, msgId: envelope.msg_id, error: err, envelope });
      return;
    }

    let putRes;
    try {
      putRes = preStored ?? this.#ringStore.putEnvelope(envelope);
    } catch (err) {
      this.emit("inbound_error", { nodeId, error: err, envelope });
      return;
    }

    if (!putRes.inserted) {
      // Multi-cloud deduplication or tombstoned item: suppress duplicate delivery.
      return;
    }

    // Automatically emit stage 2 MACHINE_RECEIVED state track for envelopes from other peers.
    if (envelope.from_peer !== this.#peerId && conn.isAuthenticated) {
      const receivedState = {
        msg_id: envelope.msg_id,
        target_entity: envelope.target_entity,
        from_peer: envelope.from_peer,
        reporter_peer: this.#peerId,
        stage: DELIVERY_STAGES.MACHINE_RECEIVED,
        ack_seq: 1,
        result: null,
        note: null,
        meta: { received_via_node: nodeId },
        updated_at_ms: Date.now(),
      };
      const stRes = this.#ringStore.upsertStateTrack(receivedState);
      try {
        conn.sendStateUpdate(receivedState);
      } catch {
        // Best effort if socket closed mid-frame.
      }
      if (stRes.updated) {
        this.emit("state_update", stRes.current);
      }
    }

    this.emit("message", {
      msg_id: envelope.msg_id,
      dedupe_key: envelope.dedupe_key,
      from_peer: envelope.from_peer,
      from_machine: envelope.from_machine,
      target_entity: envelope.target_entity,
      origin_kind: envelope.origin_kind,
      external_event_id: envelope.external_event_id ?? null,
      created_at_ms: envelope.created_at_ms,
      local_cursor_seq: putRes.localCursorSeq,
      plain_sha256: decrypted.plainSha256,
      payload: decrypted.payload,
      envelope,
      received_from_node: nodeId,
    });
  }

  #handleInboundStateTrack(_nodeId, stateUpdate, preStateRes = null) {
    try {
      const res = preStateRes ?? this.#ringStore.upsertStateTrack(stateUpdate);
      if (res.updated) {
        this.emit("state_update", res.current);
      }
    } catch (err) {
      this.emit("inbound_error", { error: err, stateUpdate });
    }
  }

  rankNodesForMessage({ nowMs = Date.now() } = {}) {
    const candidates = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      const conn = entry.conn;
      if (!conn || !conn.isAuthenticated) continue;
      if (conn.nodeState !== NODE_STATES.ACTIVE) continue;

      const rtt = conn.ewmaRttMs ?? 50;
      const totalObs = entry.successCount + entry.failures;
      const failureRate = totalObs > 0 ? entry.failures / totalObs : 0;
      const recentPenalty = entry.failures > 0 && nowMs - entry.lastFailureAtMs < 30_000
        ? 500 * Math.min(entry.failures, 6)
        : 0;
      const priorityBonus = Math.min(100, Math.max(0, Number(entry.desc.priority ?? 100))) * 0.1;

      // Give recovered secondary nodes an occasional probe boost if idle > probeIntervalMs.
      const staleProbeBoost =
        entry.failures === 0 && entry.lastSelectedAtMs > 0 && nowMs - entry.lastSelectedAtMs > this.#probeIntervalMs
          ? -5
          : 0;

      const score = rtt + failureRate * 400 + recentPenalty - priorityBonus + staleProbeBoost;
      candidates.push({ nodeId, entry, conn, score });
    }

    candidates.sort((a, b) => a.score - b.score);
    return candidates;
  }

  rankNodesForBundle(totalBytes = 0) {
    const requiredFree = Math.ceil(totalBytes * 1.2);
    const candidates = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      const conn = entry.conn;
      if (!conn || !conn.isAuthenticated) continue;
      if (conn.nodeState !== NODE_STATES.ACTIVE) continue;
      if (conn.freeBytes !== null && conn.freeBytes < requiredFree) continue;

      const bwScore = (conn.highBandwidth ? 60_000_000 : 0) + (conn.ewmaUploadBps ?? 1_000_000);
      const freeScore = conn.freeBytes !== null ? Math.min(conn.freeBytes / (1024 * 1024), 100_000) : 0;
      const failurePenalty = entry.failures * 35_000_000;
      const score = bwScore + freeScore * 100 - failurePenalty;
      candidates.push({ nodeId, entry, conn, score });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates;
  }

  async sendMessage({
    targetEntity,
    payload,
    originKind = ORIGIN_KINDS.AGENT_PEER,
    msgId = makeId("msg"),
    dedupeKey = makeId("dedupe"),
    externalEventId = null,
    createdAtMs = Date.now(),
    ttlSec = 604_800,
    compression = "auto",
    accessToken = undefined,
    timeoutMs = this.#sendTimeoutMs,
    signal,
  }) {
    if (this.#closed) {
      throw createRelayError("POOL_CLOSED", "CloudRelayPool is closed");
    }
    if (!targetEntity) {
      throw createRelayError("TARGET_ENTITY_REQUIRED", "targetEntity is required");
    }

    const encrypted = encryptRelayPayload({
      clusterSecret: this.#clusterSecret,
      msg_id: msgId,
      from_peer: this.#peerId,
      target_entity: targetEntity,
      origin_kind: originKind,
      created_at_ms: createdAtMs,
      payload,
      compression,
      defaultCompression: this.#defaultCompression,
    });

    const resolvedAccessToken = accessToken ?? this.#accessTokens[targetEntity];
    const envelope = {
      msg_id: msgId,
      dedupe_key: dedupeKey,
      from_peer: this.#peerId,
      from_machine: this.#machineId,
      target_entity: targetEntity,
      origin_kind: originKind,
      external_event_id: externalEventId,
      created_at_ms: createdAtMs,
      ttl_sec: ttlSec,
      compression: encrypted.compression,
      nonce_hex: encrypted.nonce_hex,
      ciphertext_b64: encrypted.ciphertext_b64,
      plain_sha256: encrypted.plain_sha256,
      backfill: false,
      drain_handoff: false,
      ...(resolvedAccessToken ? { access_token: resolvedAccessToken } : {}),
    };

    // Persist locally first so even total cloud outage self-heals via RangeSync backfill upon reconnect.
    const putRes = this.#ringStore.putEnvelope(envelope, createdAtMs);

    const ranked = this.rankNodesForMessage();
    if (ranked.length === 0) {
      throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No authenticated ACTIVE cloud nodes available");
    }

    const errors = [];
    for (const candidate of ranked) {
      signal?.throwIfAborted();
      candidate.entry.lastSelectedAtMs = Date.now();
      try {
        // Always reuse identical msg_id & dedupe_key across failover attempts.
        const ack = await candidate.conn.sendEnvelope(envelope, { timeoutMs, signal });
        candidate.entry.successCount += 1;
        candidate.entry.failures = Math.max(0, candidate.entry.failures - 1);

        const storedState = {
          msg_id: msgId,
          target_entity: targetEntity,
          from_peer: this.#peerId,
          reporter_peer: candidate.nodeId,
          stage: DELIVERY_STAGES.CLOUD_STORED,
          ack_seq: 1,
          result: null,
          note: null,
          meta: { node_seq: ack.node_seq ?? null, status: ack.status },
          updated_at_ms: ack.stored_at_ms ?? Date.now(),
        };
        const stRes = this.#ringStore.upsertStateTrack(storedState);
        if (stRes.updated) {
          this.emit("state_update", stRes.current);
        }

        return {
          msg_id: msgId,
          dedupe_key: dedupeKey,
          local_cursor_seq: putRes.localCursorSeq ?? null,
          node_id: candidate.nodeId,
          ack,
          envelope,
          plain_sha256: encrypted.plain_sha256,
        };
      } catch (err) {
        candidate.entry.failures += 1;
        candidate.entry.lastFailureAtMs = Date.now();
        errors.push({ nodeId: candidate.nodeId, code: err.code, message: err.message });
        // Fail fast on deterministic access/auth rejection and evict unauthorized local copy.
        if (err.code === "ACCESS_PIN_REQUIRED") {
          this.#ringStore.deleteEnvelope(msgId);
          throw err;
        }
      }
    }

    throw createRelayError(
      "ALL_CLOUD_NODES_FAILED",
      `Failed to send ${msgId} across ${ranked.length} active nodes: ${errors.map((e) => `${e.nodeId}:${e.code}`).join(", ")}`,
      { msgId, dedupeKey, attempts: errors }
    );
  }

  reportStateTrack({
    msgId,
    targetEntity,
    fromPeer = this.#peerId,
    reporterPeer = this.#peerId,
    stage,
    ackSeq = 1,
    result = null,
    note = null,
    meta = {},
    updatedAtMs = Date.now(),
  }) {
    const update = {
      msg_id: msgId,
      target_entity: targetEntity,
      from_peer: fromPeer,
      reporter_peer: reporterPeer,
      stage,
      ack_seq: ackSeq,
      result,
      note,
      meta,
      updated_at_ms: updatedAtMs,
    };
    const res = this.#ringStore.upsertStateTrack(update);
    const ranked = this.rankNodesForMessage();
    let sentNodeId = null;
    for (const candidate of ranked) {
      try {
        candidate.conn.sendStateUpdate(update);
        sentNodeId = candidate.nodeId;
        break;
      } catch {
        // Try next active node.
      }
    }
    if (res.updated) {
      this.emit("state_update", res.current);
    }
    return { updated: res.updated, current: res.current, sentNodeId };
  }

  async uploadBundle({
    bundlePath = null,
    files = null,
    workDir = os.tmpdir(),
    compress = true,
    bundleId = makeId("bnd"),
    targetEntity,
    expectedReceivers = [],
    accessToken = undefined,
    ttlSec = 172_800,
    timeoutMs = 60_000,
    signal,
  }) {
    if (!targetEntity) {
      throw createRelayError("TARGET_ENTITY_REQUIRED", "uploadBundle requires targetEntity");
    }

    let packed = null;
    let sourcePath = bundlePath;
    let bundleSha256;
    let totalBytes;
    let entries = [];

    if (files && files.length > 0) {
      packed = await packPureDataBundle({ workDir, files, compress, signal });
      sourcePath = packed.bundlePath;
      bundleSha256 = packed.bundleSha256;
      totalBytes = packed.totalBytes;
      entries = packed.entries;
    } else if (sourcePath) {
      const stat = await fs.stat(sourcePath);
      totalBytes = stat.size;
      const hash = crypto.createHash("sha256");
      const fh = await fs.open(sourcePath, "r");
      const buf = Buffer.allocUnsafe(64 * 1024);
      let off = 0;
      try {
        while (off < totalBytes) {
          const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, totalBytes - off), off);
          if (!bytesRead) break;
          hash.update(buf.subarray(0, bytesRead));
          off += bytesRead;
        }
      } finally {
        await fh.close();
      }
      bundleSha256 = hash.digest("hex");
    } else {
      throw createRelayError("BUNDLE_INPUT_REQUIRED", "uploadBundle requires either files[] or bundlePath");
    }

    try {
      const ranked = this.rankNodesForBundle(totalBytes);
      if (ranked.length === 0) {
        throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No ACTIVE cloud nodes with sufficient disk available");
      }

      const resolvedAccessToken = accessToken ?? this.#accessTokens[targetEntity];
      const errors = [];
      for (const candidate of ranked) {
        try {
          const res = await candidate.conn.uploadBundleFile({
            bundleId,
            bundlePath: sourcePath,
            bundleSha256,
            totalBytes,
            targetEntity,
            expectedReceivers,
            accessToken: resolvedAccessToken,
            ttlSec,
            timeoutMs,
            signal,
          });
          candidate.entry.successCount += 1;
          return {
            bundle_id: bundleId,
            bundle_sha256: bundleSha256,
            total_bytes: totalBytes,
            node_id: candidate.nodeId,
            entries,
            status: res.status,
            skipped_upload: Boolean(res.skippedUpload),
          };
        } catch (err) {
          candidate.entry.failures += 1;
          candidate.entry.lastFailureAtMs = Date.now();
          errors.push({ nodeId: candidate.nodeId, code: err.code, message: err.message });
          if (err.code === "ACCESS_PIN_REQUIRED") {
            throw err;
          }
        }
      }

      throw createRelayError(
        "ALL_BUNDLE_UPLOADS_FAILED",
        `Failed to upload bundle ${bundleId}: ${errors.map((e) => `${e.nodeId}:${e.code}`).join(", ")}`,
        { bundleId, attempts: errors }
      );
    } finally {
      if (packed?.directory) {
        await fs.rm(packed.directory, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async downloadBundle({
    bundleId,
    outFilePath,
    preferredNodeId = null,
    expectedSha256 = null,
    releaseAfterDownload = true,
    timeoutMs = 60_000,
    signal,
  }) {
    const order = [];
    if (preferredNodeId && this.#entries.has(preferredNodeId)) {
      const pref = this.#entries.get(preferredNodeId);
      if (pref.conn?.isAuthenticated) order.push({ nodeId: preferredNodeId, conn: pref.conn });
    }
    for (const [nodeId, entry] of this.#entries.entries()) {
      if (nodeId === preferredNodeId) continue;
      if (entry.conn?.isAuthenticated) order.push({ nodeId, conn: entry.conn });
    }
    if (order.length === 0) {
      throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No authenticated cloud nodes available for download");
    }

    const errors = [];
    for (const item of order) {
      try {
        const res = await item.conn.downloadBundleFile({
          bundleId,
          outFilePath,
          expectedSha256,
          timeoutMs,
          signal,
        });
        if (releaseAfterDownload) {
          try {
            item.conn.sendBundleReleaseAck({ bundleId, receiverPeer: this.#peerId });
          } catch {
            // Best effort release ack.
          }
        }
        return res;
      } catch (err) {
        errors.push({ nodeId: item.nodeId, code: err.code, message: err.message });
      }
    }
    throw createRelayError(
      "ALL_BUNDLE_DOWNLOADS_FAILED",
      `Failed to download bundle ${bundleId}: ${errors.map((e) => `${e.nodeId}:${e.code}`).join(", ")}`,
      { bundleId, attempts: errors }
    );
  }

  #pickAdminConnection(targetNodeId = null) {
    if (targetNodeId) {
      const entry = this.#entries.get(targetNodeId);
      if (!entry?.conn?.isAuthenticated) {
        throw createRelayError("NODE_NOT_CONNECTED", `Target node ${targetNodeId} is not connected`);
      }
      return entry.conn;
    }
    const ranked = this.rankNodesForMessage();
    if (ranked.length > 0) return ranked[0].conn;
    for (const entry of this.#entries.values()) {
      if (entry.conn?.isAuthenticated) return entry.conn;
    }
    throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No authenticated cloud node available for admin control");
  }

  async inspectNode(targetNodeId = null, options = {}) {
    const conn = this.#pickAdminConnection(targetNodeId);
    return await conn.sendAdminControl("inspect_status", {}, options);
  }

  async addNode(nodeDescriptor, { targetNodeId = null, timeoutMs = 30_000 } = {}) {
    const conn = this.#pickAdminConnection(targetNodeId);
    return await conn.sendAdminControl("add_node", { node: nodeDescriptor }, { timeoutMs });
  }

  async replaceNode({ oldNodeId, newNode, targetNodeId = null, timeoutMs = 60_000 }) {
    const preferred = targetNodeId ?? (this.#entries.get(oldNodeId)?.conn?.isAuthenticated ? oldNodeId : null);
    const conn = this.#pickAdminConnection(preferred);
    return await conn.sendAdminControl(
      "replace_node",
      { old_node_id: oldNodeId, new_node: newNode },
      { timeoutMs }
    );
  }

  async drainNode({ oldNodeId, targetNodeId = null, timeoutMs = 60_000 }) {
    const preferred = targetNodeId ?? (this.#entries.get(oldNodeId)?.conn?.isAuthenticated ? oldNodeId : null);
    const conn = this.#pickAdminConnection(preferred);
    return await conn.sendAdminControl(
      "drain_node",
      { old_node_id: oldNodeId },
      { timeoutMs }
    );
  }

  async updateSubscriptions(entities = [], { accessTokens = null } = {}) {
    if (this.#closed) {
      throw createRelayError("POOL_CLOSED", "CloudRelayPool is closed");
    }
    this.#subscribedEntities = [...new Set(
      (Array.isArray(entities) ? entities : []).filter((x) => typeof x === "string" && x.length > 0)
    )];
    if (accessTokens && typeof accessTokens === "object") {
      Object.assign(this.#accessTokens, accessTokens);
    }
    if (this.#started && this.#manifest) {
      const closePromises = [];
      for (const [nodeId, entry] of [...this.#entries.entries()]) {
        this.#clearReconnectTimer(entry);
        this.#entries.delete(nodeId);
        if (entry.conn) {
          closePromises.push(entry.conn.close().catch(() => {}));
        }
      }
      if (closePromises.length > 0) {
        await Promise.allSettled(closePromises);
      }
      await this.#reconcileEntriesFromManifest({ awaitFirst: true, timeoutMs: this.#connectTimeoutMs });
    }
    return {
      subscribed_entities: [...this.#subscribedEntities],
      connected_nodes: this.getAuthenticatedNodeIds(),
    };
  }

  async registerWebhook({ hookToken, targetEntity, githubSecret = null, targetNodeId = null, timeoutMs = 15_000 }) {
    const conn = this.#pickAdminConnection(targetNodeId);
    return await conn.sendAdminControl(
      "register_webhook",
      {
        hook_token: hookToken,
        target_entity: targetEntity,
        ...(githubSecret ? { github_secret: githubSecret } : {}),
      },
      { timeoutMs }
    );
  }

  async addTombstone({ kind, targetId, targetNodeId = null, timeoutMs = 15_000 }) {
    const normalizedKind = kind === "msg" ? "message" : String(kind ?? "message");
    const deletedAtMs = Date.now();
    this.#ringStore.addTombstone({ kind: normalizedKind, target_id: targetId, deleted_at_ms: deletedAtMs });
    const conn = this.#pickAdminConnection(targetNodeId);
    return await conn.sendAdminControl(
      "add_tombstone",
      { kind: normalizedKind, target_id: targetId, deleted_at_ms: deletedAtMs },
      { timeoutMs }
    );
  }

  async setEntityPin({ entityId, accessPin = null, pinVerifierHash = null, targetNodeId = null, timeoutMs = 15_000 }) {
    let verifier = pinVerifierHash;
    if (accessPin !== null && !verifier) {
      const token = deriveAccessPinToken(entityId, accessPin);
      this.#accessTokens[entityId] = token;
      verifier = derivePinVerifierHash(token);
    }
    const conn = this.#pickAdminConnection(targetNodeId);
    return await conn.sendAdminControl(
      "set_entity_pin",
      { entity_id: entityId, pin_verifier_hash: verifier },
      { timeoutMs }
    );
  }

  async triggerRangeSyncAll({ entities = this.#subscribedEntities, timeoutMs = 15_000 } = {}) {
    const tasks = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      if (!entry.conn?.isAuthenticated) continue;
      tasks.push(
        entry.conn.runRangeSync({ entities, timeoutMs }).then(
          (res) => ({ nodeId, ok: true, ...res }),
          (err) => ({ nodeId, ok: false, error: err.message, code: err.code })
        )
      );
    }
    return await Promise.all(tasks);
  }

  queryMessages({ targetEntity = null, sinceCursor = 0, limit = 50, order = "asc" } = {}) {
    const rows = this.#ringStore.listEnvelopes({ targetEntity, sinceCursor, limit, order });
    const out = [];
    for (const row of rows) {
      const env = row.envelope;
      let payload = null;
      let decryptError = null;
      try {
        payload = decryptRelayPayload({
          clusterSecret: this.#clusterSecret,
          envelope: env,
          parseJson: true,
        }).payload;
      } catch (err) {
        decryptError = err.code ?? "DECRYPT_ERROR";
      }
      const states = this.#ringStore.getStatesForMessage(env.msg_id);
      out.push({
        msg_id: env.msg_id,
        dedupe_key: env.dedupe_key,
        from_peer: env.from_peer,
        from_machine: env.from_machine,
        target_entity: env.target_entity,
        origin_kind: env.origin_kind,
        external_event_id: env.external_event_id ?? null,
        created_at_ms: env.created_at_ms,
        local_cursor_seq: row.localCursorSeq,
        plain_sha256: env.plain_sha256,
        payload,
        decrypt_error: decryptError,
        states,
      });
    }
    return out;
  }

  getContacts() {
    return this.#ringStore.getMetaJson("contacts_book", { peers: [], entities: [] });
  }

  saveContacts(book) {
    const normalized = {
      peers: Array.isArray(book?.peers) ? book.peers : [],
      entities: Array.isArray(book?.entities) ? book.entities : [],
      updated_at_ms: Date.now(),
    };
    this.#ringStore.setMetaJson("contacts_book", normalized);
    return normalized;
  }

  getPoolStatus() {
    const nodes = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      const metrics = entry.conn ? entry.conn.getMetrics() : {
        node_id: nodeId,
        state: entry.desc.state,
        connected: false,
        authenticated: false,
      };
      nodes.push({
        ...metrics,
        failures: entry.failures,
        success_count: entry.successCount,
      });
    }
    return {
      peer_id: this.#peerId,
      machine_id: this.#machineId,
      role: this.#role,
      epoch: this.epoch,
      subscribed_entities: [...this.#subscribedEntities],
      nodes,
      manifest_nodes: this.#manifest?.nodes ?? [],
      ring_store: this.#ringStore.getStats(),
    };
  }

  async close({ closeRingStore = this.#ownsRingStore } = {}) {
    if (this.#closingPromise) return await this.#closingPromise;
    if (this.#closed) return;
    this.#closed = true;
    this.#started = false;

    this.#closingPromise = (async () => {
      const closePromises = [];
      for (const [nodeId, entry] of this.#entries.entries()) {
        this.#clearReconnectTimer(entry);
        if (entry.conn) {
          closePromises.push(entry.conn.close().catch(() => {}));
        }
        this.#entries.delete(nodeId);
      }
      for (const retiringConn of [...this.#retiringConnections]) {
        this.#retiringConnections.delete(retiringConn);
        closePromises.push(retiringConn.close().catch(() => {}));
      }
      await Promise.allSettled(closePromises);

      if (closeRingStore && this.#ringStore && !this.#ringStore.isClosed) {
        this.#ringStore.close();
      }
    })();

    return await this.#closingPromise;
  }
}
