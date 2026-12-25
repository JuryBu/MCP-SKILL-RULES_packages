import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CATLINK_PEER_SYNC_ENTITY,
  DELIVERY_STAGES,
  NODE_STATES,
  ORIGIN_KINDS,
  TRANSFER_TOMBSTONE_ENTITY_ID,
  computeDynamicBundleTimeoutMs,
  createRelayError,
  isSocialEntity,
  resolveOwnerLogicalEntity,
} from "./protocol.mjs";
import {
  decryptRelayPayload,
  deriveAccessPinToken,
  deriveEntityAeadKey,
  derivePinVerifierHash,
  encryptRelayPayload,
  verifyClusterManifest,
} from "./crypto.mjs";
import { packPureDataBundle } from "./pure-data-bundle.mjs";
import { RelayRingStore } from "./ring-store.mjs";
import { CloudNodeConnection } from "./node-connection.mjs";
import { CloudPresenceTracker } from "./presence-tracker.mjs";

const DEFAULT_SEND_TIMEOUT_MS = 3_500;
const EPHEMERAL_CONTROL_DEFAULT_TTL_SEC = 300;
const DETERMINISTIC_ENVELOPE_REJECT_CODES = new Set([
  "ACCESS_PIN_REQUIRED",
  "TOMBSTONED",
  "NAMESPACE_FORBIDDEN",
  "INVALID_SENDER_DEVICE_CERT",
  "INVALID_ENVELOPE_CRYPTO_META",
  "INVALID_ENVELOPE",
  "QUOTA_EXCEEDED",
  "GUEST_POOL_QUOTA_EXCEEDED",
  "TENANT_KICKED",
  "BLOCKED_BY_RECIPIENT",
  "FRIEND_REMOVED",
  "FORBIDDEN",
  "EXPIRED",
  "INVALID_TIMESTAMP",
]);
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_PROBE_INTERVAL_MS = 60_000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 30_000;
const DEFAULT_PRIMARY_PROMOTE_BASE_MS = 60_000;
const DEFAULT_PRIMARY_PROMOTE_MAX_MS = 300_000;

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
}

function selectOrderedEndpoints(nodeDesc) {
  const endpoints = Array.isArray(nodeDesc?.endpoints) ? nodeDesc.endpoints.filter((ep) => ep && ep.host && ep.port) : [];
  if (endpoints.length <= 1) return endpoints;
  const high = endpoints.filter((ep) => Boolean(ep.high_bandwidth));
  const rest = endpoints.filter((ep) => !ep.high_bandwidth);
  return [...high, ...rest];
}

function selectPrimaryEndpoint(nodeDesc) {
  return selectOrderedEndpoints(nodeDesc)[0] ?? null;
}

function endpointSignature(nodeDesc) {
  const ordered = selectOrderedEndpoints(nodeDesc);
  if (ordered.length === 0) return "";
  const cert = String(nodeDesc.cert_sha256 ?? "").toLowerCase();
  return `${cert}|${ordered
    .map((ep) => {
      const sni = typeof ep.servername === "string" ? ep.servername : "";
      const alpn = Array.isArray(ep.alpn_protocols ?? ep.alpn)
        ? (ep.alpn_protocols ?? ep.alpn).join(",")
        : "";
      return `${ep.host}:${ep.port}:${sni}:${alpn}`;
    })
    .join(";")}`;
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
  #pingTimeoutMs;
  #sendTimeoutMs;
  #connectTimeoutMs;
  #reconnectBaseMs;
  #reconnectMaxMs;
  #probeIntervalMs;
  #watchdogIntervalMs;
  #primaryPromoteBaseMs;
  #primaryPromoteMaxMs;
  #watchdogTimer = null;
  #allowUnsignedBootstrap;
  #defaultCompression;
  #socialAuthProvider = null;
  #envelopeCryptoProvider = null;
  #lanAuthKeyProvider = null;
  #tenantMode = false;
  #domainTopology = null;
  #endpointOverrides = new Map(); // nodeId -> { certSha256, endpoints }

  #manifest = null;
  #entries = new Map(); // nodeId -> { desc, epSig, conn, failures, successCount, lastSelectedAtMs, lastFailureAtMs, reconnectTimer, connecting }
  #retiringConnections = new Set();
  #inflightThumbSyncIds = new Map(); // msgId -> tsMs (dedupe dual-cloud fanout while async thumb write settles)
  #presenceTracker;
  #started = false;
  #closed = false;
  #closingPromise = null;

  constructor(options) {
    super();
    const hasSecret = Boolean(options?.clusterSecret);
    const hasSocialAuth = typeof options?.socialAuthProvider === "function";
    const hasCryptoProvider = Boolean(options?.envelopeCryptoProvider);
    const explicitTenant = Boolean(options?.tenantMode);
    if (!options || (!hasSecret && !hasSocialAuth && !hasCryptoProvider && !explicitTenant)) {
      throw createRelayError(
        "POOL_CONFIG_INVALID",
        "CloudRelayPool requires clusterSecret or secretless tenantMode/socialAuthProvider"
      );
    }
    this.#clusterSecret = hasSecret ? String(options.clusterSecret) : "";
    this.#tenantMode = explicitTenant || !hasSecret;
    this.#envelopeCryptoProvider = options.envelopeCryptoProvider ?? null;
    this.#lanAuthKeyProvider = typeof options.lanAuthKeyProvider === "function" ? options.lanAuthKeyProvider : null;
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
    this.#pingTimeoutMs = options.pingTimeoutMs !== undefined ? Math.max(50, Number(options.pingTimeoutMs)) : undefined;
    this.#sendTimeoutMs = Number(options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS);
    this.#connectTimeoutMs = Number(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    this.#reconnectBaseMs = Number(options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.#reconnectMaxMs = Number(options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.#probeIntervalMs = Number(options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS);
    this.#watchdogIntervalMs = options.watchdogIntervalMs !== undefined
      ? Number(options.watchdogIntervalMs)
      : DEFAULT_WATCHDOG_INTERVAL_MS;
    this.#primaryPromoteBaseMs = options.primaryPromoteBaseMs !== undefined
      ? Math.max(0, Number(options.primaryPromoteBaseMs))
      : DEFAULT_PRIMARY_PROMOTE_BASE_MS;
    this.#primaryPromoteMaxMs = options.primaryPromoteMaxMs !== undefined
      ? Math.max(this.#primaryPromoteBaseMs, Number(options.primaryPromoteMaxMs))
      : Math.max(this.#primaryPromoteBaseMs, DEFAULT_PRIMARY_PROMOTE_MAX_MS);
    this.#allowUnsignedBootstrap = Boolean(options.allowUnsignedBootstrap ?? false);
    this.#defaultCompression = options.defaultCompression ?? "lz4";
    this.#socialAuthProvider = typeof options.socialAuthProvider === "function" ? options.socialAuthProvider : null;

    if (Array.isArray(options.endpointOverrides)) {
      for (const item of options.endpointOverrides) {
        if (!item?.node_id || !Array.isArray(item.endpoints) || item.endpoints.length === 0) continue;
        this.#endpointOverrides.set(String(item.node_id), {
          certSha256: item.cert_sha256 ? String(item.cert_sha256).toLowerCase() : null,
          endpoints: item.endpoints
            .filter((ep) => ep && ep.host && ep.port)
            .map((ep) => ({ ...ep })),
        });
      }
    }

    this.#bootstrapManifest(options.initialManifest ?? null);
    this.#presenceTracker = new CloudPresenceTracker({
      selfPeerId: this.#peerId,
      selfMachineId: this.#machineId,
      selfRole: this.#role,
      selfSubscribedEntities: this.#subscribedEntities,
    });
  }

  #emitMachinePresenceDiffs(events) {
    if (!Array.isArray(events) || events.length === 0) return;
    for (const ev of events) {
      this.emit("machine_presence", ev);
    }
  }

  #seedPresenceFromAuthOk(nodeId, conn, authOk) {
    const hasCap =
      (Array.isArray(conn?.capabilities) && conn.capabilities.includes("presence_online_peers_v1")) ||
      Array.isArray(authOk?.online_peers);
    const diffs = this.#presenceTracker.seedNode(nodeId, authOk?.online_peers, {
      replaceWhenEmpty: hasCap,
    });
    this.#emitMachinePresenceDiffs(diffs);
    if (typeof conn?.drainBufferedPresence === "function") {
      for (const presence of conn.drainBufferedPresence()) {
        this.emit("peer_presence", { nodeId, ...presence });
        this.#emitMachinePresenceDiffs(this.#presenceTracker.applyPresence(nodeId, presence));
      }
    }
    const entry = this.#entries.get(nodeId);
    if (entry && entry.conn === conn) {
      entry.presenceAuthoritative = Boolean(hasCap);
    }
  }

  #mergeEndpointOverrides(nodeDesc) {
    if (!nodeDesc?.node_id || this.#endpointOverrides.size === 0) return nodeDesc;
    const ov = this.#endpointOverrides.get(nodeDesc.node_id);
    if (!ov || ov.endpoints.length === 0) return nodeDesc;
    const nodeCert = String(nodeDesc.cert_sha256 ?? "").toLowerCase();
    if (ov.certSha256 && nodeCert && ov.certSha256 !== nodeCert) {
      return nodeDesc;
    }
    const merged = [];
    const seen = new Set();
    const pushEp = (ep) => {
      if (!ep || !ep.host || !ep.port) return;
      const alpn = Array.isArray(ep.alpn_protocols ?? ep.alpn)
        ? (ep.alpn_protocols ?? ep.alpn).join(",")
        : "";
      const key = `${ep.host}:${ep.port}:${ep.servername ?? ""}:${alpn}`;
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(ep);
    };
    for (const ep of ov.endpoints) pushEp(ep);
    for (const ep of Array.isArray(nodeDesc.endpoints) ? nodeDesc.endpoints : []) pushEp(ep);
    return { ...nodeDesc, endpoints: merged };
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

  get subscribedEntities() {
    return [...this.#subscribedEntities];
  }

  get isTenantMode() {
    return this.#tenantMode;
  }

  get hasClusterSecret() {
    return Boolean(this.#clusterSecret);
  }

  get domainTopology() {
    return this.#domainTopology;
  }

  get envelopeCryptoProvider() {
    return this.#envelopeCryptoProvider;
  }

  setSocialAuthProvider(provider) {
    this.#socialAuthProvider = typeof provider === "function" ? provider : null;
  }

  setEnvelopeCryptoProvider(provider) {
    this.#envelopeCryptoProvider = provider ?? null;
  }

  setLanAuthKeyProvider(provider) {
    this.#lanAuthKeyProvider = typeof provider === "function" ? provider : null;
  }

  setTenantMode(enabled) {
    this.#tenantMode = Boolean(enabled);
  }

  setPeerId(peerId) {
    if (typeof peerId === "string" && peerId.trim()) {
      this.#peerId = peerId.trim();
      this.#emitMachinePresenceDiffs(this.#presenceTracker.setSelfIdentity({ peerId: this.#peerId }));
    }
  }

  getOnlinePresenceSnapshot() {
    return this.#presenceTracker.getSnapshot();
  }

  /**
   * Returns true only when every configured ACTIVE cloud node is currently authenticated
   * and has seeded authoritative online_peers presence (v1 AUTH_OK.online_peers or v2 `presence_online_peers_v1`),
   * and NO node is mid-drain (DRAINING), so missing remote machines are known offline in 0ms without false positives.
   */
  hasAuthoritativeCloudPresence() {
    let configuredActive = 0;
    let authenticatedWithPresence = 0;
    for (const entry of this.#entries.values()) {
      const state = entry.desc?.state ?? NODE_STATES.ACTIVE;
      if (state === NODE_STATES.DRAINING) {
        return false;
      }
      if (state !== NODE_STATES.ACTIVE) continue;
      configuredActive += 1;
      const conn = entry.conn;
      if (conn && conn.isAuthenticated && entry.presenceAuthoritative === true) {
        authenticatedWithPresence += 1;
      }
    }
    return configuredActive > 0 && authenticatedWithPresence === configuredActive;
  }

  /**
   * Computes a domain-separated HMAC-SHA256 keyed by the pool's cluster secret
   * (or v3 tenant lan_auth_key when running secretless) without ever exposing raw keys.
   */
  computeDomainHmac(domain, message) {
    const key = this.#clusterSecret || (typeof this.#lanAuthKeyProvider === "function" ? this.#lanAuthKeyProvider() : null);
    if (!key) {
      throw createRelayError("LAN_AUTH_KEY_MISSING", "No clusterSecret or tenant lan_auth_key available for HMAC");
    }
    return crypto
      .createHmac("sha256", key)
      .update(`${String(domain)}|${String(message)}`, "utf8")
      .digest("hex");
  }

  /**
   * Derives the 32-byte ChaCha20-Poly1305 entity key without exposing raw clusterSecret.
   */
  deriveEntityKey(entityId = "P_owner") {
    if (!this.#clusterSecret) {
      throw createRelayError("CLUSTER_SECRET_MISSING", "deriveEntityKey requires clusterSecret (use CBIN-V2 in tenant mode)");
    }
    return deriveEntityAeadKey(this.#clusterSecret, entityId);
  }

  #encryptPayloadHelper(params) {
    if (this.#envelopeCryptoProvider && typeof this.#envelopeCryptoProvider.encryptPayload === "function") {
      return this.#envelopeCryptoProvider.encryptPayload(params);
    }
    if (!this.#clusterSecret) {
      throw createRelayError("CLUSTER_SECRET_MISSING", "Envelope encryption requires clusterSecret or envelopeCryptoProvider");
    }
    return encryptRelayPayload({
      clusterSecret: this.#clusterSecret,
      ...params,
    });
  }

  #decryptEnvelopeHelper(envelope, { parseJson = true, maxPlainBytes = 16 * 1024 * 1024 } = {}) {
    if (this.#envelopeCryptoProvider && typeof this.#envelopeCryptoProvider.decryptEnvelope === "function") {
      return this.#envelopeCryptoProvider.decryptEnvelope({ envelope, parseJson, maxPlainBytes });
    }
    if (!this.#clusterSecret) {
      throw createRelayError("CLUSTER_SECRET_MISSING", "Envelope decryption requires clusterSecret or envelopeCryptoProvider");
    }
    const res = decryptRelayPayload({ clusterSecret: this.#clusterSecret, envelope, parseJson, maxPlainBytes });
    return {
      ...res,
      encScheme: envelope?.enc_scheme || "v1",
      historicalReadOnly: false,
      externalUntrusted: envelope?.origin_kind === ORIGIN_KINDS.EXTERNAL_EVENT,
      senderDeviceRevoked: false,
    };
  }

  #bootstrapManifest(initialManifest) {
    const persisted = this.#ringStore.loadManifest();
    let chosen = null;

    if (!this.#clusterSecret) {
      if (initialManifest && Array.isArray(initialManifest.nodes)) {
        chosen = initialManifest;
      } else if (persisted && Array.isArray(persisted.nodes)) {
        chosen = persisted;
      }
      if (chosen) {
        this.#manifest = chosen;
      }
      return;
    }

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
    this.#startWatchdog();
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

  #preRangeSyncHook = null;

  setPreRangeSyncHook(hook) {
    this.#preRangeSyncHook = typeof hook === "function" ? hook : null;
  }

  acceptVerifiedDomainTopology(nodeId, topology) {
    if (!topology || typeof topology !== "object") return;
    if (nodeId) {
      const entry = this.#entries.get(nodeId);
      entry?.conn?.applyVerifiedDomainTopology?.(topology);
      return;
    }
    for (const entry of this.#entries.values()) {
      entry.conn?.applyVerifiedDomainTopology?.(topology);
    }
  }

  async applyManifest(manifest, { allowUnsigned = false } = {}) {
    if (this.#closed) return { applied: false, reason: "POOL_CLOSED" };
    if (!this.#clusterSecret || this.#tenantMode) {
      return { applied: false, reason: "TENANT_MODE_V1_MANIFEST_FORBIDDEN" };
    }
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

  /**
   * Applies a cryptographically verified DomainTopology (from DomainService / 0x62 / AuthOkV2).
   * In secretless tenant mode, reconciles active cloud connections directly from `topology.nodes[]`
   * so adding/replacing/draining clouds seamlessly migrates all tenants with zero manual config.
   */
  async applyDomainTopology(topology, { awaitFirst = false, awaitAll = false, timeoutMs = this.#connectTimeoutMs } = {}) {
    if (this.#closed) return { applied: false, reason: "POOL_CLOSED" };
    if (!topology || typeof topology !== "object" || !Array.isArray(topology.nodes)) {
      return { applied: false, reason: "TOPOLOGY_INVALID" };
    }
    this.#domainTopology = topology;
    if (!this.#clusterSecret || this.#tenantMode) {
      const syntheticManifest = {
        epoch: Number(topology.epoch ?? 1),
        updated_at_ms: Number(topology.updated_at_ms ?? Date.now()),
        nodes: topology.nodes.map((n) => ({
          node_id: n.node_id,
          endpoints: Array.isArray(n.endpoints) ? n.endpoints : [],
          cert_sha256: n.cert_sha256,
          state: n.state || NODE_STATES.ACTIVE,
          priority: Number(n.priority ?? 100),
          ...(n.remote_relay ? { remote_relay: n.remote_relay } : {}),
        })),
        entities: {},
        tombstones: [],
        signature_hmac: "",
      };
      this.#manifest = syntheticManifest;
      if (this.#started) {
        await this.#reconcileEntriesFromManifest({ awaitFirst, awaitAll, timeoutMs });
      }
    }
    this.emit("domain_topology_applied", topology);
    return { applied: true, epoch: Number(topology.epoch ?? 0), domain_id: topology.domain_id ?? null };
  }

  /**
   * Replaces bootstrap relay descriptors in secretless tenant mode (e.g., before initial a1# join)
   * and connects to them without requiring a signed v1 ClusterManifest.
   */
  async setBootstrapRelays(
    relays,
    { awaitFirst = true, awaitAll = false, sequentialFirst = false, timeoutMs = this.#connectTimeoutMs } = {}
  ) {
    if (this.#closed) return { connectedNodes: [] };
    const nodes = (Array.isArray(relays) ? relays : [])
      .filter((r) => r && r.node_id && r.host && r.port && r.cert_sha256)
      .map((r, idx) => ({
        node_id: r.node_id,
        endpoints: [
          {
            host: r.host,
            port: Number(r.port),
            servername: r.sni || r.servername || "catrelay-v1.internal",
            high_bandwidth: true,
          },
        ],
        cert_sha256: String(r.cert_sha256).toLowerCase(),
        state: NODE_STATES.ACTIVE,
        priority: 100 + idx * 10,
      }));
    this.#manifest = {
      epoch: Number(this.#manifest?.epoch ?? 0),
      updated_at_ms: Date.now(),
      nodes,
      entities: {},
      tombstones: [],
      signature_hmac: "",
    };
    if (this.#started) {
      await this.#reconcileEntriesFromManifest({ awaitFirst, awaitAll, sequentialFirst, timeoutMs });
    }
    return { connectedNodes: this.getAuthenticatedNodeIds() };
  }

  /**
   * Cleanly disconnects all cloud sockets and cancels reconnect timers while preserving local ringStore history.
   */
  async disconnectAllNodes({ clearManifest = false } = {}) {
    const closePromises = [];
    for (const [nodeId, entry] of [...this.#entries.entries()]) {
      this.#clearReconnectTimer(entry);
      entry.connectAttemptId += 1;
      entry.connecting = false;
      this.#entries.delete(nodeId);
      if (entry.probingConn) {
        const p = entry.probingConn;
        entry.probingConn = null;
        p.removeAllListeners?.();
        closePromises.push(p.close().catch(() => {}));
      }
      if (entry.conn) {
        const c = entry.conn;
        entry.conn = null;
        entry.presenceAuthoritative = false;
        c.removeAllListeners?.();
        closePromises.push(c.close().catch(() => {}));
      }
    }
    this.#emitMachinePresenceDiffs(this.#presenceTracker.clearAll());
    if (closePromises.length > 0) {
      await Promise.allSettled(closePromises);
    }
    if (clearManifest) {
      this.#manifest = null;
      this.#domainTopology = null;
    }
  }

  async #reconcileEntriesFromManifest({
    awaitFirst = false,
    awaitAll = false,
    sequentialFirst = false,
    timeoutMs = this.#connectTimeoutMs,
  } = {}) {
    const nodes = Array.isArray(this.#manifest?.nodes) ? this.#manifest.nodes : [];
    const desiredActiveMap = new Map();

    for (const rawNodeDesc of nodes) {
      if (!rawNodeDesc?.node_id) continue;
      if (rawNodeDesc.state === NODE_STATES.ACTIVE || rawNodeDesc.state === NODE_STATES.DRAINING) {
        desiredActiveMap.set(rawNodeDesc.node_id, this.#mergeEndpointOverrides(rawNodeDesc));
      }
    }

    // Remove nodes that transitioned to IDLE/RETIRED or were deleted from manifest.
    const closePromises = [];
    for (const [nodeId, entry] of [...this.#entries.entries()]) {
      const nextDesc = desiredActiveMap.get(nodeId);
      if (!nextDesc || endpointSignature(nextDesc) !== entry.epSig) {
        this.#clearReconnectTimer(entry);
        entry.connectAttemptId += 1;
        entry.connecting = false;
        entry.presenceAuthoritative = false;
        this.#entries.delete(nodeId);
        this.#emitMachinePresenceDiffs(this.#presenceTracker.clearNode(nodeId));
        if (entry.probingConn) {
          const pConn = entry.probingConn;
          entry.probingConn = null;
          pConn.removeAllListeners?.();
          closePromises.push(pConn.close().catch(() => {}));
        }
        if (entry.conn) {
          const retiringConn = entry.conn;
          entry.conn = null;
          entry.presenceAuthoritative = false;
          retiringConn.removeAllListeners?.("peer_presence");
          retiringConn.removeAllListeners?.("disconnected");
          if (retiringConn.pendingRequestCount > 0) {
            this.#retiringConnections.add(retiringConn);
            retiringConn.drainAndClose({ graceMs: 1_500 }).catch(() => {}).finally(() => {
              this.#retiringConnections.delete(retiringConn);
            });
          } else {
            retiringConn.removeAllListeners?.();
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
    const addedEntries = [];
    for (const [nodeId, nodeDesc] of desiredActiveMap.entries()) {
      if (this.#entries.has(nodeId)) continue;
      const ep = selectPrimaryEndpoint(nodeDesc);
      if (!ep) continue;
      const entry = {
        desc: nodeDesc,
        epSig: endpointSignature(nodeDesc),
        conn: null,
        failures: 0,
        bundleFailures: 0,
        successCount: 0,
        lastSelectedAtMs: 0,
        lastFailureAtMs: 0,
        lastBundleFailureAtMs: 0,
        lastErrorCode: null,
        lastErrorMessage: null,
        reconnectTimer: null,
        nextReconnectAtMs: 0,
        connecting: false,
        connectingStartedAtMs: 0,
        connectAttemptId: 0,
        activeEndpoint: null,
        activeEndpointIndex: 0,
        probingPrimary: false,
        probingConn: null,
        primaryProbeFailures: 0,
        nextPrimaryProbeAtMs: 0,
        lastPrimaryProbeAtMs: 0,
        lastPrimaryProbeErrorCode: null,
        lastPrimaryProbeErrorMessage: null,
        presenceAuthoritative: false,
      };
      this.#entries.set(nodeId, entry);
      addedEntries.push([nodeId, entry]);
    }

    addedEntries.sort((a, b) => Number(a[1].desc?.priority ?? 100) - Number(b[1].desc?.priority ?? 100));

    const connectPromises = [];
    let firstConnectedIdx = -1;
    if (sequentialFirst && addedEntries.length > 0) {
      for (let i = 0; i < addedEntries.length; i += 1) {
        const [nid, ent] = addedEntries[i];
        try {
          await this.#connectEntry(nid, ent);
          if (ent.conn?.isAuthenticated) {
            firstConnectedIdx = i;
            break;
          }
        } catch {
          // Try next bootstrap node sequentially
        }
      }
      if (firstConnectedIdx >= 0) {
        for (let i = firstConnectedIdx + 1; i < addedEntries.length; i += 1) {
          const [nid, ent] = addedEntries[i];
          connectPromises.push(this.#connectEntry(nid, ent));
        }
      }
    } else {
      for (const [nodeId, entry] of addedEntries) {
        connectPromises.push(this.#connectEntry(nodeId, entry));
      }
    }

    if (awaitAll && connectPromises.length > 0) {
      let timer = null;
      const allSettled = Promise.allSettled(connectPromises);
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      });
      await Promise.race([allSettled, timeout]);
      if (timer) clearTimeout(timer);
      for (const p of connectPromises) p.catch(() => {});
    } else if (awaitFirst && firstConnectedIdx < 0 && connectPromises.length > 0) {
      let timer = null;
      const anySuccess = Promise.any(connectPromises).catch(() => null);
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      });
      await Promise.race([anySuccess, timeout]);
      if (timer) clearTimeout(timer);
      // Let remaining background connects settle without unhandled rejections.
      for (const p of connectPromises) p.catch(() => {});
    } else {
      for (const p of connectPromises) p.catch(() => {});
    }
  }

  #startWatchdog() {
    this.#stopWatchdog();
    if (!Number.isFinite(this.#watchdogIntervalMs) || this.#watchdogIntervalMs <= 0) return;
    this.#watchdogTimer = setInterval(() => {
      if (this.#closed || !this.#started) return;
      const now = Date.now();
      for (const [nodeId, entry] of this.#entries.entries()) {
        if (entry.conn?.isAuthenticated && entry.conn?.isConnected) {
          // If connected on a lower-priority fallback endpoint (e.g. :80 after a transient WAN flap),
          // periodically probe higher-priority endpoints (e.g. :443 SNI) and Make-Before-Break promote!
          if (
            entry.activeEndpointIndex > 0 &&
            !entry.connecting &&
            !entry.probingPrimary &&
            this.#primaryPromoteBaseMs > 0 &&
            entry.nextPrimaryProbeAtMs > 0 &&
            now >= entry.nextPrimaryProbeAtMs
          ) {
            void this.#probeAndPromotePrimary(nodeId, entry).catch(() => {});
          }
          continue;
        }
        if (entry.connecting) {
          const epCount = Math.max(1, selectOrderedEndpoints(entry.desc).length);
          const maxStuckMs = Math.max(60_000, epCount * (this.#connectTimeoutMs + 5_000) + 30_000);
          if (entry.connectingStartedAtMs > 0 && now - entry.connectingStartedAtMs >= maxStuckMs) {
            const stuckMs = now - entry.connectingStartedAtMs;
            entry.connectAttemptId += 1;
            entry.connecting = false;
            entry.connectingStartedAtMs = 0;
            entry.lastErrorCode = "CONNECT_STUCK_RESET";
            entry.lastErrorMessage = `Connect attempt stuck for ${stuckMs}ms; reset by watchdog`;
            entry.lastFailureAtMs = now;
            this.emit("node_connect_error", {
              nodeId,
              error: createRelayError("CONNECT_STUCK_RESET", entry.lastErrorMessage),
            });
          } else {
            continue;
          }
        }
        if (entry.reconnectTimer) continue;
        const isCertPinError =
          entry.lastErrorCode === "CERT_PIN_MISMATCH" || entry.lastErrorCode === "CERT_PIN_MISSING";
        this.#scheduleReconnect(nodeId, entry, {
          minDelayMs: isCertPinError ? this.#reconnectMaxMs : 0,
        });
      }
    }, this.#watchdogIntervalMs);
    this.#watchdogTimer.unref?.();
  }

  #stopWatchdog() {
    if (this.#watchdogTimer) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = null;
    }
  }

  #clearReconnectTimer(entry) {
    if (entry?.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry) {
      entry.nextReconnectAtMs = 0;
    }
  }

  #scheduleReconnect(nodeId, entry, { minDelayMs = 0 } = {}) {
    if (this.#closed || !this.#started) return;
    if (this.#entries.get(nodeId) !== entry) return;
    if (entry.reconnectTimer || entry.connecting) return;

    const exp = Math.min(entry.failures, 8);
    const baseDelay = Math.max(
      Math.max(0, Number(minDelayMs) || 0),
      Math.min(this.#reconnectMaxMs, this.#reconnectBaseMs * (2 ** exp))
    );
    const jitter = Math.floor(Math.random() * Math.min(250, baseDelay * 0.2));
    const delayMs = baseDelay + jitter;
    entry.nextReconnectAtMs = Date.now() + delayMs;

    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      entry.nextReconnectAtMs = 0;
      if (this.#closed || this.#entries.get(nodeId) !== entry) return;
      this.#connectEntry(nodeId, entry).catch(() => {});
    }, delayMs);
    entry.reconnectTimer.unref?.();
  }

  async #connectEntry(nodeId, entry) {
    if (this.#closed || this.#entries.get(nodeId) !== entry) return null;
    if (entry.connecting) return null;
    const attemptId = ++entry.connectAttemptId;
    entry.connecting = true;
    entry.connectingStartedAtMs = Date.now();
    entry.presenceAuthoritative = false;
    this.#clearReconnectTimer(entry);

    const isStillCurrentAttempt = () =>
      !this.#closed && this.#entries.get(nodeId) === entry && entry.connectAttemptId === attemptId;

    let lastErr = null;
    try {
      const endpoints = selectOrderedEndpoints(entry.desc);
      if (endpoints.length === 0) {
        throw createRelayError("NO_NODE_ENDPOINTS", `Node ${nodeId} has no valid endpoints`);
      }

      const previousProbe = entry.probingConn;
      if (previousProbe) {
        entry.probingConn = null;
        previousProbe.removeAllListeners?.();
        await previousProbe.close().catch(() => {});
      }
      const previousConn = entry.conn;
      if (previousConn) {
        entry.conn = null;
        entry.presenceAuthoritative = false;
        previousConn.removeAllListeners?.();
        this.#emitMachinePresenceDiffs(this.#presenceTracker.clearNode(nodeId));
        await previousConn.close().catch(() => {});
      }

      for (let epIndex = 0; epIndex < endpoints.length; epIndex += 1) {
        const ep = endpoints[epIndex];
        if (!isStillCurrentAttempt()) return null;
        const conn = new CloudNodeConnection({
          nodeId,
          host: ep.host,
          port: ep.port,
          highBandwidth: Boolean(ep.high_bandwidth),
          priority: Number(entry.desc.priority ?? 100),
          expectedCertSha256: entry.desc.cert_sha256,
          servername: ep.servername ?? null,
          alpnProtocols: ep.alpn_protocols ?? ep.alpn ?? null,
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
          ...(this.#pingTimeoutMs !== undefined ? { pingTimeoutMs: this.#pingTimeoutMs } : {}),
          ...(this.#socialAuthProvider ? { socialAuthProvider: this.#socialAuthProvider } : {}),
          ...(this.#envelopeCryptoProvider ? { envelopeCryptoProvider: this.#envelopeCryptoProvider } : {}),
        });

        try {
          const authOk = await conn.connect({ deferAutoRangeSync: true, deferPresenceDrain: true });
          if (!isStillCurrentAttempt()) {
            conn.removeAllListeners?.();
            await conn.close().catch(() => {});
            return null;
          }
          entry.conn = conn;
          entry.activeEndpoint = { host: ep.host, port: ep.port, servername: ep.servername ?? null };
          entry.activeEndpointIndex = epIndex;
          entry.primaryProbeFailures = 0;
          entry.lastPrimaryProbeAtMs = 0;
          entry.lastPrimaryProbeErrorCode = null;
          entry.lastPrimaryProbeErrorMessage = null;
          entry.nextPrimaryProbeAtMs =
            epIndex > 0 && this.#primaryPromoteBaseMs > 0
              ? Date.now() + this.#computePrimaryProbeDelayMs(0)
              : 0;
          this.#bindConnectionEvents(nodeId, entry, conn);
          entry.failures = 0;
          entry.lastErrorCode = null;
          entry.lastErrorMessage = null;
          entry.nextReconnectAtMs = 0;
          entry.connecting = false;
          entry.connectingStartedAtMs = 0;
          if (!conn.isAuthenticated || !conn.isConnected) {
            entry.failures += 1;
            entry.lastFailureAtMs = Date.now();
            this.#emitMachinePresenceDiffs(this.#presenceTracker.clearNode(nodeId));
            this.emit("node_disconnected", { nodeId });
            this.#scheduleReconnect(nodeId, entry);
            return null;
          }
          this.#seedPresenceFromAuthOk(nodeId, conn, authOk);
          if (authOk?.manifest && this.#clusterSecret) {
            const remoteEpoch = Number(authOk.manifest.epoch ?? 0);
            if (this.#manifest && this.epoch > remoteEpoch && verifyClusterManifest(this.#clusterSecret, this.#manifest)) {
              // Heal wiped or lagging cloud node with our higher-epoch signed ClusterManifest before RangeSync!
              await conn.sendAdminControl("sync_manifest", { manifest: this.#manifest }, { timeoutMs: 5_000 }).catch(() => {});
            } else {
              await this.applyManifest(authOk.manifest);
            }
          }
          if (authOk?.domain_context?.domain_topology) {
            this.emit("domain_topology_update", {
              nodeId,
              topology: authOk.domain_context.domain_topology,
              fromAuthOk: true,
              domainContext: authOk.domain_context,
            });
          }
          if (this.#autoRangeSync && isStillCurrentAttempt() && entry.conn === conn && (this.#clusterSecret || conn.isTenantV3)) {
            if (this.#preRangeSyncHook && (this.#tenantMode || this.#envelopeCryptoProvider)) {
              const hookTimer = { id: null };
              await Promise.race([
                Promise.resolve()
                  .then(() => this.#preRangeSyncHook({ nodeId, conn, authOk }))
                  .catch(() => {}),
                new Promise((resolve) => {
                  hookTimer.id = setTimeout(resolve, 2_000);
                  hookTimer.id.unref?.();
                }),
              ]);
              if (hookTimer.id) clearTimeout(hookTimer.id);
            }
            if (isStillCurrentAttempt() && entry.conn === conn && conn.isAuthenticated) {
              conn.startBackgroundRangeSync();
            }
          }
          this.emit("node_connected", { nodeId, authOk, endpoint: { host: ep.host, port: ep.port, servername: ep.servername ?? null } });
          return authOk;
        } catch (err) {
          lastErr = err;
          conn.removeAllListeners?.();
          await conn.close().catch(() => {});
          if (err?.code === "CERT_PIN_MISMATCH" || err?.code === "CERT_PIN_MISSING") {
            // Reject this untrusted connection strictly (zero credentials sent), emit warning,
            // and still allow trying alternate pinned endpoints (each enforces its own strict SHA-256 pin).
            this.emit("security_warning", {
              code: err.code,
              nodeId,
              endpoint: { host: ep.host, port: ep.port, servername: ep.servername ?? null },
              message: err.message,
            });
          }
        }
      }
    } finally {
      if (entry.connectAttemptId === attemptId) {
        entry.connecting = false;
        entry.connectingStartedAtMs = 0;
      }
    }

    if (!isStillCurrentAttempt()) return null;
    entry.failures += 1;
    entry.lastFailureAtMs = Date.now();
    entry.lastErrorCode = lastErr?.code ?? "CONNECT_FAILED";
    entry.lastErrorMessage = lastErr?.message ? String(lastErr.message).slice(0, 240) : null;
    this.emit("node_connect_error", { nodeId, error: lastErr });
    // Even on transient ISP/captive-portal CERT_PIN_* interruptions during WAN flaps, never permanently
    // wedge the node at 0/N: enforce strict pin rejection on every attempt and probe conservatively.
    const isCertPinError = lastErr?.code === "CERT_PIN_MISMATCH" || lastErr?.code === "CERT_PIN_MISSING";
    this.#scheduleReconnect(nodeId, entry, {
      minDelayMs: isCertPinError ? this.#reconnectMaxMs : 0,
    });
    throw lastErr;
  }

  #computePrimaryProbeDelayMs(failures, { minDelayMs = 0 } = {}) {
    if (this.#primaryPromoteBaseMs <= 0) return 0;
    const exp = Math.min(Math.max(0, Number(failures) || 0), 4);
    const base = Math.max(
      Math.max(0, Number(minDelayMs) || 0),
      Math.min(this.#primaryPromoteMaxMs, this.#primaryPromoteBaseMs * (2 ** exp))
    );
    const jitterCap = this.#primaryPromoteBaseMs >= 1_000 ? Math.min(5_000, Math.floor(base * 0.1)) : 0;
    const jitter = jitterCap > 0 ? Math.floor(Math.random() * jitterCap) : 0;
    return base + jitter;
  }

  /**
   * Make-Before-Break background probe that promotes a node currently stuck on a fallback
   * endpoint (e.g. TCP :80) back to its preferred higher-priority endpoint (e.g. TCP :443 SNI)
   * without dropping the healthy fallback connection if the probe fails.
   */
  async #probeAndPromotePrimary(nodeId, entry) {
    if (this.#closed || !this.#started || this.#entries.get(nodeId) !== entry) return false;
    if (entry.connecting || entry.probingPrimary || entry.activeEndpointIndex <= 0) return false;
    const baseConn = entry.conn;
    if (!baseConn?.isAuthenticated || !baseConn?.isConnected) return false;

    const endpoints = selectOrderedEndpoints(entry.desc);
    const betterCount = Math.min(entry.activeEndpointIndex, endpoints.length);
    if (betterCount <= 0) {
      entry.nextPrimaryProbeAtMs = 0;
      return false;
    }

    const attemptId = entry.connectAttemptId;
    const fromEndpoint = entry.activeEndpoint ? { ...entry.activeEndpoint } : null;
    entry.probingPrimary = true;
    entry.lastPrimaryProbeAtMs = Date.now();
    let sawCertPinErr = false;

    try {
      for (let idx = 0; idx < betterCount; idx += 1) {
        if (
          this.#closed ||
          !this.#started ||
          this.#entries.get(nodeId) !== entry ||
          entry.connectAttemptId !== attemptId ||
          entry.conn !== baseConn
        ) {
          return false;
        }
        const ep = endpoints[idx];
        const probeConn = new CloudNodeConnection({
          nodeId,
          host: ep.host,
          port: ep.port,
          highBandwidth: Boolean(ep.high_bandwidth),
          priority: Number(entry.desc.priority ?? 100),
          expectedCertSha256: entry.desc.cert_sha256,
          servername: ep.servername ?? null,
          alpnProtocols: ep.alpn_protocols ?? ep.alpn ?? null,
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
          ...(this.#pingTimeoutMs !== undefined ? { pingTimeoutMs: this.#pingTimeoutMs } : {}),
          ...(this.#socialAuthProvider ? { socialAuthProvider: this.#socialAuthProvider } : {}),
          ...(this.#envelopeCryptoProvider ? { envelopeCryptoProvider: this.#envelopeCryptoProvider } : {}),
        });
        entry.probingConn = probeConn;

        try {
          const authOk = await probeConn.connect({ deferAutoRangeSync: true, deferPresenceDrain: true });
          if (entry.probingConn === probeConn) entry.probingConn = null;
          if (
            this.#closed ||
            !this.#started ||
            this.#entries.get(nodeId) !== entry ||
            entry.connectAttemptId !== attemptId ||
            entry.conn !== baseConn ||
            !probeConn.isAuthenticated ||
            !probeConn.isConnected
          ) {
            probeConn.removeAllListeners?.();
            await probeConn.close().catch(() => {});
            return false;
          }

          // Atomic Make-Before-Break swap: detach old fallback listeners first so draining it never fires disconnected!
          baseConn.removeAllListeners?.();
          const toEndpoint = { host: ep.host, port: ep.port, servername: ep.servername ?? null };
          entry.conn = probeConn;
          entry.activeEndpoint = toEndpoint;
          entry.activeEndpointIndex = idx;
          entry.primaryProbeFailures = 0;
          entry.lastPrimaryProbeErrorCode = null;
          entry.lastPrimaryProbeErrorMessage = null;
          entry.nextPrimaryProbeAtMs =
            idx > 0 && this.#primaryPromoteBaseMs > 0
              ? Date.now() + this.#computePrimaryProbeDelayMs(0)
              : 0;
          entry.lastErrorCode = null;
          entry.lastErrorMessage = null;
          this.#bindConnectionEvents(nodeId, entry, probeConn);
          this.#seedPresenceFromAuthOk(nodeId, probeConn, authOk);

          // Gracefully retire previous fallback connection without dropping any in-flight requests
          if (baseConn.pendingRequestCount > 0) {
            this.#retiringConnections.add(baseConn);
            baseConn.drainAndClose({ graceMs: 3_000 }).catch(() => {}).finally(() => {
              this.#retiringConnections.delete(baseConn);
            });
          } else {
            void baseConn.close().catch(() => {});
          }

          if (authOk?.manifest && this.#clusterSecret) {
            const remoteEpoch = Number(authOk.manifest.epoch ?? 0);
            if (this.#manifest && this.epoch > remoteEpoch && verifyClusterManifest(this.#clusterSecret, this.#manifest)) {
              await probeConn.sendAdminControl("sync_manifest", { manifest: this.#manifest }, { timeoutMs: 5_000 }).catch(() => {});
            } else {
              await this.applyManifest(authOk.manifest);
            }
          }
          if (authOk?.domain_context?.domain_topology) {
            this.emit("domain_topology_update", {
              nodeId,
              topology: authOk.domain_context.domain_topology,
              fromAuthOk: true,
              domainContext: authOk.domain_context,
            });
          }
          if (this.#autoRangeSync && !this.#closed && this.#entries.get(nodeId) === entry && entry.conn === probeConn && (this.#clusterSecret || probeConn.isTenantV3)) {
            probeConn.startBackgroundRangeSync();
          }

          this.emit("node_endpoint_promoted", {
            nodeId,
            fromEndpoint,
            toEndpoint,
            authOk,
          });
          this.emit("node_connected", {
            nodeId,
            authOk,
            endpoint: toEndpoint,
            promoted: true,
          });
          return true;
        } catch (err) {
          if (entry.probingConn === probeConn) entry.probingConn = null;
          probeConn.removeAllListeners?.();
          await probeConn.close().catch(() => {});
          const probeErrCode = err?.code ?? "PRIMARY_PROBE_FAILED";
          const probeErrMsg = err?.message ? String(err.message).slice(0, 240) : null;
          entry.lastPrimaryProbeAtMs = Date.now();
          entry.lastPrimaryProbeErrorCode = probeErrCode;
          entry.lastPrimaryProbeErrorMessage = probeErrMsg;
          const probeEndpoint = { host: ep.host, port: ep.port, servername: ep.servername ?? null };
          this.emit("primary_probe_error", {
            nodeId,
            endpoint: probeEndpoint,
            code: probeErrCode,
            message: probeErrMsg,
            failures: entry.primaryProbeFailures + 1,
            error: err,
          });
          if (err?.code === "CERT_PIN_MISMATCH" || err?.code === "CERT_PIN_MISSING") {
            sawCertPinErr = true;
            this.emit("security_warning", {
              code: err.code,
              nodeId,
              endpoint: probeEndpoint,
              message: err.message,
            });
          }
        }
      }

      if (
        !this.#closed &&
        this.#entries.get(nodeId) === entry &&
        entry.conn === baseConn &&
        entry.activeEndpointIndex > 0
      ) {
        entry.primaryProbeFailures += 1;
        entry.nextPrimaryProbeAtMs =
          Date.now() +
          this.#computePrimaryProbeDelayMs(entry.primaryProbeFailures, {
            minDelayMs: sawCertPinErr ? this.#primaryPromoteMaxMs : 0,
          });
      }
      return false;
    } finally {
      entry.probingPrimary = false;
      if (entry.probingConn) {
        const leftover = entry.probingConn;
        entry.probingConn = null;
        leftover.removeAllListeners?.();
        void leftover.close().catch(() => {});
      }
    }
  }

  #bindConnectionEvents(nodeId, entry, conn) {
    conn.on("topology_update", (manifest) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      if (!this.#clusterSecret || this.#tenantMode) return;
      this.applyManifest(manifest).catch((err) => this.emit("error", err));
    });

    conn.on("drain_notice", (notice) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      entry.desc = { ...entry.desc, state: notice.node_state ?? NODE_STATES.DRAINING };
      conn.setNodeMetadata({ state: entry.desc.state });
      this.emit("drain_notice", { nodeId, notice });
    });

    conn.on("peer_presence", (presence) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.emit("peer_presence", { nodeId, ...presence });
      this.#emitMachinePresenceDiffs(this.#presenceTracker.applyPresence(nodeId, presence));
    });

    conn.on("envelope", (envelope, preStored = null) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.#handleInboundEnvelope(nodeId, conn, envelope, preStored);
    });

    conn.on("state_track", (stateUpdate, preStateRes = null) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.#handleInboundStateTrack(nodeId, stateUpdate, preStateRes);
    });

    conn.on("range_sync_complete", (summary) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.emit("range_sync_complete", summary);
    });

    conn.on("social_event", (ev) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.emit("social_event", { nodeId, ...ev });
    });

    conn.on("social_auth_mismatch", (info) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.emit("social_auth_mismatch", { nodeId, ...info });
    });

    conn.on("public_topology_update", (topo) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.emit("public_topology_update", { nodeId, topology: topo });
    });

    conn.on("domain_topology_update", (topo) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.emit("domain_topology_update", { nodeId, topology: topo, fromAuthOk: false });
    });

    conn.on("domain_event", (ev) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      this.emit("domain_event", { nodeId, ...ev });
    });

    conn.on("disconnected", (info) => {
      if (this.#closed || this.#entries.get(nodeId) !== entry || entry.conn !== conn) return;
      entry.failures += 1;
      entry.lastFailureAtMs = Date.now();
      entry.presenceAuthoritative = false;
      this.#emitMachinePresenceDiffs(this.#presenceTracker.clearNode(nodeId));
      this.emit("node_disconnected", { nodeId, reason: info?.reason ?? null });
      this.#scheduleReconnect(nodeId, entry);
    });
  }

  #handleInboundEnvelope(nodeId, conn, envelope, preStored = null) {
    if (!envelope?.msg_id) return;
    // Strict namespace isolation: social envelopes (u:* / dm:* / room:*) NEVER touch owner cluster decryption or ringStore!
    if (isSocialEntity(envelope.target_entity)) {
      this.emit("social_envelope", { nodeId, conn, envelope });
      return;
    }
    const isSystemControl = envelope.origin_kind === ORIGIN_KINDS.SYSTEM_CONTROL;
    if (!isSystemControl && !preStored && this.#ringStore.getEnvelope(envelope.msg_id)) {
      return;
    }

    let decrypted;
    try {
      decrypted = this.#decryptEnvelopeHelper(envelope, { parseJson: true });
    } catch (err) {
      this.emit("decrypt_error", { nodeId, msgId: envelope.msg_id, error: err, envelope });
      return;
    }

    const isHistoricalReadOnly = Boolean(decrypted.historicalReadOnly);
    const isExternalUntrusted = Boolean(decrypted.externalUntrusted);

    if (isSystemControl) {
      // Never allow external untrusted or revoked-device envelopes to act as system_control!
      if (isHistoricalReadOnly || isExternalUntrusted) {
        return;
      }
      // Ephemeral system_control envelopes (e.g., LAN endpoint announcements) never pollute ringStore
      // or generate stage-2 MACHINE_RECEIVED state tracks.
      this.emit("message", {
        msg_id: envelope.msg_id,
        dedupe_key: envelope.dedupe_key,
        from_peer: envelope.from_peer,
        from_machine: envelope.from_machine,
        target_entity: envelope.target_entity,
        origin_kind: envelope.origin_kind,
        external_event_id: envelope.external_event_id ?? null,
        created_at_ms: envelope.created_at_ms,
        local_cursor_seq: 0,
        node_id: nodeId,
        payload: decrypted.payload,
        plain_sha256: envelope.plain_sha256,
        enc_scheme: decrypted.encScheme ?? "v1",
        historical_read_only: false,
        external_untrusted: false,
      });
      return;
    }

    // Durable 48h bridge-to-bridge peer sync on L_catlink_owner_sync (thumb / avatar / profile):
    // persists on cloud for offline shift recovery via RangeSync without ever bloating local ringStore `envelopes`.
    // Downstream `catlink-rpc.mjs` marks `ignored_ephemeral_ids` ONLY after persistence succeeds (or deterministic rejection).
    if (
      envelope.target_entity === CATLINK_PEER_SYNC_ENTITY &&
      (decrypted.payload?.op === "catlink_thumb_sync" ||
        decrypted.payload?.op === "catlink_avatar_sync" ||
        decrypted.payload?.op === "catlink_profile_sync")
    ) {
      if (isHistoricalReadOnly || isExternalUntrusted || envelope.from_peer === this.#peerId) {
        try {
          this.#ringStore.markIgnoredEphemeralBatch?.([envelope.msg_id], Date.now());
        } catch {}
        return;
      }
      if (this.#ringStore.isIgnoredEphemeral?.(envelope.msg_id)) {
        return;
      }
      const nowThumbMs = Date.now();
      const prevTs = this.#inflightThumbSyncIds.get(envelope.msg_id);
      if (prevTs && nowThumbMs - prevTs < 30_000) {
        return;
      }
      this.#inflightThumbSyncIds.set(envelope.msg_id, nowThumbMs);
      if (this.#inflightThumbSyncIds.size > 512) {
        for (const [k, ts] of this.#inflightThumbSyncIds.entries()) {
          if (nowThumbMs - ts >= 30_000 || this.#inflightThumbSyncIds.size > 512) {
            this.#inflightThumbSyncIds.delete(k);
          } else {
            break;
          }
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
        local_cursor_seq: 0,
        node_id: nodeId,
        payload: decrypted.payload,
        plain_sha256: envelope.plain_sha256,
        enc_scheme: decrypted.encScheme ?? "v1",
        historical_read_only: false,
        external_untrusted: false,
      });
      return;
    }

    // Hard anti-injection quarantine for external_untrusted (v3_webhook_sealed) & historical_read_only:
    // - external_untrusted NEVER routes to conv:*/board:*/owner:transfer/sys:transfer_tombstone (always owner:inbox).
    // - historical_read_only NEVER writes to sys:transfer_tombstone.
    let logicalEntity = isExternalUntrusted ? "owner:inbox" : resolveOwnerLogicalEntity(decrypted.payload);
    if (isHistoricalReadOnly && logicalEntity === TRANSFER_TOMBSTONE_ENTITY_ID) {
      logicalEntity = "owner:inbox";
    }
    const safeOriginKind = isExternalUntrusted ? ORIGIN_KINDS.EXTERNAL_EVENT : envelope.origin_kind;
    const safePayload = isExternalUntrusted && decrypted.payload && typeof decrypted.payload === "object"
      ? { ...decrypted.payload, op: "external_event", meta: { ...(decrypted.payload.meta && typeof decrypted.payload.meta === "object" ? decrypted.payload.meta : {}), conversation_entity: "owner:inbox" } }
      : decrypted.payload;

    let putRes;
    try {
      putRes = preStored ?? this.#ringStore.putEnvelope(envelope, Date.now(), { logicalEntity });
      if (preStored && logicalEntity) {
        this.#ringStore.setLogicalEntity(envelope.msg_id, logicalEntity);
      }
    } catch (err) {
      this.emit("inbound_error", { nodeId, error: err, envelope });
      return;
    }

    if (!putRes.inserted) {
      // Multi-cloud deduplication or tombstoned item: suppress duplicate delivery.
      return;
    }

    // Automatically emit stage 2 MACHINE_RECEIVED state track for envelopes from other peers
    // (skip internal peer-sync / transfer-tombstone control channels, explicit backfill envelopes,
    // and historical P_owner messages fetched via RangeSync >5min after creation to avoid bogus multi-hour stage-2 deltas).
    const isBackfillOrLegacyOwnerHistory =
      Boolean(envelope.backfill) ||
      /^(?:msg_in_bf_|msg_out_bf_|msg_tr_bf_)/.test(String(envelope.msg_id ?? "")) ||
      (Boolean(preStored?.fromRangeSync) &&
        envelope.target_entity === "P_owner" &&
        Date.now() - Number(envelope.created_at_ms ?? 0) > 5 * 60 * 1000);
    if (
      envelope.from_peer !== this.#peerId &&
      conn.isAuthenticated &&
      logicalEntity !== TRANSFER_TOMBSTONE_ENTITY_ID &&
      envelope.target_entity !== CATLINK_PEER_SYNC_ENTITY &&
      !isBackfillOrLegacyOwnerHistory
    ) {
      const receivedState = {
        msg_id: envelope.msg_id,
        target_entity: envelope.target_entity,
        from_peer: envelope.from_peer,
        reporter_peer: this.#peerId,
        stage: DELIVERY_STAGES.MACHINE_RECEIVED,
        ack_seq: 1,
        result: null,
        note: null,
        meta: {
          received_via_node: nodeId,
          ...(logicalEntity && logicalEntity !== envelope.target_entity ? { conversation_entity: logicalEntity } : {}),
        },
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
      origin_kind: safeOriginKind,
      external_event_id: envelope.external_event_id ?? null,
      created_at_ms: envelope.created_at_ms,
      local_cursor_seq: putRes.localCursorSeq,
      plain_sha256: decrypted.plainSha256,
      payload: safePayload,
      envelope,
      received_from_node: nodeId,
      enc_scheme: decrypted.encScheme ?? "v1",
      historical_read_only: isHistoricalReadOnly,
      external_untrusted: isExternalUntrusted,
    });
  }

  #handleInboundStateTrack(nodeId, stateUpdate, preStateRes = null) {
    if (isSocialEntity(stateUpdate?.target_entity)) {
      this.emit("social_state_track", { nodeId, stateUpdate });
      return;
    }
    try {
      let normalized = stateUpdate;
      if (normalized?.target_entity === CATLINK_PEER_SYNC_ENTITY) {
        const resolvedConv =
          typeof normalized?.meta?.conversation_entity === "string"
            ? normalized.meta.conversation_entity.trim()
            : "";
        if (!resolvedConv) return;
        const rawReporter = String(normalized.reporter_peer ?? "");
        const canonicalReporter = rawReporter.endsWith(":sync") ? rawReporter.slice(0, -5) : rawReporter;
        if (canonicalReporter === this.#peerId) return;
        normalized = {
          ...normalized,
          target_entity: resolvedConv,
          reporter_peer: canonicalReporter,
        };
      }
      const res = preStateRes ?? this.#ringStore.upsertStateTrack(normalized);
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

  static #BUNDLE_FAILURE_COOLDOWN_MS = 180_000;
  static #NON_CLOUD_BUNDLE_ERROR_CODES = new Set([
    "ACCESS_PIN_REQUIRED",
    "BUNDLE_READ_EOF",
    "FORBIDDEN",
    "NAMESPACE_FORBIDDEN",
    "TENANT_BUNDLE_MUST_BE_CBIN_V2",
    "BUNDLE_TOO_LARGE",
    "PAYLOAD_TOO_LARGE",
    "INVALID_BUNDLE_ID",
  ]);

  rankNodesForBundle(totalBytes = 0, { nowMs = Date.now() } = {}) {
    const requiredFree = Math.ceil(totalBytes * 1.2);
    const candidates = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      const conn = entry.conn;
      if (!conn || !conn.isAuthenticated) continue;
      if (conn.nodeState !== NODE_STATES.ACTIVE) continue;
      if (conn.freeBytes !== null && conn.freeBytes < requiredFree) continue;

      const cappedUploadBps = Math.min(20_000_000, Math.max(0, conn.ewmaUploadBps ?? 1_000_000));
      const bwScore = (conn.highBandwidth ? 60_000_000 : 0) + cappedUploadBps;
      // Only tie-break disk headroom up to 4 GiB (+204.8k max) so large disk differences never drown RTT penalties.
      const freeScore = conn.freeBytes !== null ? Math.min(conn.freeBytes / (1024 * 1024), 4_096) * 50 : 0;
      const failurePenalty = entry.failures * 35_000_000;
      const rttPenalty = Math.min(5_000, Math.max(0, conn.ewmaRttMs ?? 50)) * 20_000;
      const recentlyDegradedBundle =
        (entry.bundleFailures ?? 0) > 0 &&
        entry.lastBundleFailureAtMs > 0 &&
        nowMs - entry.lastBundleFailureAtMs < CloudRelayPool.#BUNDLE_FAILURE_COOLDOWN_MS;
      const recentBundlePenalty = recentlyDegradedBundle
        ? 50_000_000 * Math.min(entry.bundleFailures, 4)
        : 0;
      const score = bwScore + freeScore - failurePenalty - rttPenalty - recentBundlePenalty;
      candidates.push({ nodeId, entry, conn, score, recentlyDegradedBundle });
    }

    // Hard tiering: any node inside 180s bundle failure cooldown always ranks behind healthy nodes,
    // regardless of highBandwidth flag or stale ewmaUploadBps history.
    candidates.sort((a, b) => {
      if (a.recentlyDegradedBundle !== b.recentlyDegradedBundle) {
        return a.recentlyDegradedBundle ? 1 : -1;
      }
      return b.score - a.score;
    });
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
    ttlSec = undefined,
    ephemeral = false,
    compression = "auto",
    accessToken = undefined,
    logicalEntity = null,
    preferredNodeId = null,
    fanoutAllNodes = false,
    timeoutMs = this.#sendTimeoutMs,
    signal,
  }) {
    if (this.#closed) {
      throw createRelayError("POOL_CLOSED", "CloudRelayPool is closed");
    }
    if (!targetEntity) {
      throw createRelayError("TARGET_ENTITY_REQUIRED", "targetEntity is required");
    }

    const encrypted = this.#encryptPayloadHelper({
      msg_id: msgId,
      from_peer: this.#peerId,
      target_entity: targetEntity,
      origin_kind: originKind,
      created_at_ms: createdAtMs,
      payload,
      compression,
      defaultCompression: this.#defaultCompression,
    });

    const isEphemeralControl =
      Boolean(ephemeral) ||
      originKind === ORIGIN_KINDS.SYSTEM_CONTROL ||
      targetEntity === "L_catlink_rpc" ||
      (typeof targetEntity === "string" && targetEntity.startsWith("L_catlink_rpc:"));
    const resolvedTtlSec =
      ttlSec !== undefined && ttlSec !== null
        ? Number(ttlSec)
        : isEphemeralControl
          ? EPHEMERAL_CONTROL_DEFAULT_TTL_SEC
          : 604_800;

    const resolvedAccessToken = accessToken ?? this.#accessTokens[targetEntity];
    const envelope = {
      msg_id: msgId,
      dedupe_key: dedupeKey,
      from_peer: encrypted.from_peer || this.#peerId,
      from_machine: this.#machineId,
      target_entity: targetEntity,
      origin_kind: originKind,
      external_event_id: externalEventId,
      created_at_ms: createdAtMs,
      ttl_sec: resolvedTtlSec,
      compression: encrypted.compression,
      nonce_hex: encrypted.nonce_hex,
      ciphertext_b64: encrypted.ciphertext_b64,
      plain_sha256: encrypted.plain_sha256,
      backfill: false,
      drain_handoff: false,
      ...(encrypted.enc_scheme ? { enc_scheme: encrypted.enc_scheme } : {}),
      ...(encrypted.msg_salt_hex ? { msg_salt_hex: encrypted.msg_salt_hex } : {}),
      ...(encrypted.from_uid ? { from_uid: encrypted.from_uid } : {}),
      ...(encrypted.sender_device_cert ? { sender_device_cert: encrypted.sender_device_cert } : {}),
      ...(encrypted.sender_sig_hex ? { sender_sig_hex: encrypted.sender_sig_hex } : {}),
      ...(resolvedAccessToken ? { access_token: resolvedAccessToken } : {}),
    };

    const skipRingStore = Boolean(ephemeral) || originKind === ORIGIN_KINDS.SYSTEM_CONTROL;
    const resolvedLogicalEntity =
      typeof logicalEntity === "string" && logicalEntity.trim()
        ? logicalEntity.trim()
        : resolveOwnerLogicalEntity(payload);
    // Persist locally first so even total cloud outage self-heals via RangeSync backfill upon reconnect.
    const putRes = skipRingStore
      ? { localCursorSeq: null }
      : this.#ringStore.putEnvelope(envelope, createdAtMs, { logicalEntity: resolvedLogicalEntity });

    const ranked = this.rankNodesForMessage();
    if (ranked.length === 0) {
      throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No authenticated ACTIVE cloud nodes available");
    }
    if (preferredNodeId) {
      const prefIdx = ranked.findIndex((c) => c.nodeId === preferredNodeId);
      if (prefIdx > 0) {
        const [pref] = ranked.splice(prefIdx, 1);
        ranked.unshift(pref);
      }
    }

    const recordCloudStored = (candidate, ack) => {
      if (skipRingStore) return;
      if (resolvedLogicalEntity === TRANSFER_TOMBSTONE_ENTITY_ID || targetEntity === CATLINK_PEER_SYNC_ENTITY) return;
      const storedState = {
        msg_id: msgId,
        target_entity: targetEntity,
        from_peer: this.#peerId,
        reporter_peer: candidate.nodeId,
        stage: DELIVERY_STAGES.CLOUD_STORED,
        ack_seq: 1,
        result: null,
        note: null,
        meta: {
          node_seq: ack.node_seq ?? null,
          status: ack.status,
          ...(resolvedLogicalEntity && resolvedLogicalEntity !== targetEntity
            ? { conversation_entity: resolvedLogicalEntity }
            : {}),
        },
        updated_at_ms: ack.stored_at_ms ?? Date.now(),
      };
      const stRes = this.#ringStore.upsertStateTrack(storedState);
      if (stRes.updated) {
        this.emit("state_update", stRes.current);
      }
    };

    const cipherBytes = typeof envelope.ciphertext_b64 === "string" ? envelope.ciphertext_b64.length : 0;
    const effectiveTimeoutMs =
      cipherBytes > 64 * 1024
        ? Math.max(timeoutMs, Math.min(20_000, 1_500 + Math.ceil(cipherBytes / (128 * 1024)) * 1_500))
        : timeoutMs;

    const sendOne = async (candidate) => {
      signal?.throwIfAborted();
      candidate.entry.lastSelectedAtMs = Date.now();
      try {
        // Always reuse identical msg_id & dedupe_key across failover / fanout attempts.
        const ack = await candidate.conn.sendEnvelope(envelope, { timeoutMs: effectiveTimeoutMs, signal });
        candidate.entry.successCount += 1;
        candidate.entry.failures = Math.max(0, candidate.entry.failures - 1);
        recordCloudStored(candidate, ack);
        return { candidate, ack };
      } catch (err) {
        candidate.entry.failures += 1;
        candidate.entry.lastFailureAtMs = Date.now();
        throw { nodeId: candidate.nodeId, err };
      }
    };

    // Multi-cloud fanout mode (for P_owner pushes & catlink_rpc_reply):
    // Dispatches simultaneously to all ACTIVE cloud nodes so single-node 5G mobile clients ALWAYS receive
    // replies & live pushes regardless of which cloud node they are currently connected to, while resolving
    // immediately as soon as the first (or preferred) node ACKs (zero tail-latency penalty from a slow sibling!).
    if (fanoutAllNodes && ranked.length > 1) {
      const attempts = ranked.map((candidate) => sendOne(candidate));
      // Prevent unhandled rejections from sibling nodes after Promise.any resolves
      for (const p of attempts) p.catch(() => {});
      try {
        const first = await Promise.any(attempts);
        return {
          msg_id: msgId,
          dedupe_key: dedupeKey,
          local_cursor_seq: putRes.localCursorSeq ?? null,
          node_id: first.candidate.nodeId,
          fanout_all_nodes: true,
          fanout_node_ids: ranked.map((c) => c.nodeId),
          ack: first.ack,
          envelope,
          plain_sha256: encrypted.plain_sha256,
        };
      } catch (aggErr) {
        const aggErrors = Array.isArray(aggErr?.errors) ? aggErr.errors : [];
        const pinErr = aggErrors.find((e) => e?.err?.code === "ACCESS_PIN_REQUIRED");
        if (pinErr) {
          if (!skipRingStore) this.#ringStore.deleteEnvelope(msgId);
          throw pinErr.err;
        }
        if (
          aggErrors.length > 0 &&
          aggErrors.every((e) => DETERMINISTIC_ENVELOPE_REJECT_CODES.has(e?.err?.code))
        ) {
          if (!skipRingStore) this.#ringStore.deleteEnvelope(msgId);
          throw aggErrors[0].err;
        }
        throw createRelayError(
          "ALL_CLOUD_NODES_FAILED",
          `Failed to send ${msgId} across ${ranked.length} active nodes: ${aggErrors.map((e) => `${e.nodeId}:${e.err?.code ?? "ERR"}`).join(", ")}`,
          { msgId, dedupeKey, attempts: aggErrors.map((e) => ({ nodeId: e.nodeId, code: e.err?.code, message: e.err?.message })) }
        );
      }
    }

    const errors = [];
    let firstDeterministicErr = null;
    for (const candidate of ranked) {
      signal?.throwIfAborted();
      try {
        const { ack } = await sendOne(candidate);
        return {
          msg_id: msgId,
          dedupe_key: dedupeKey,
          local_cursor_seq: putRes.localCursorSeq ?? null,
          node_id: candidate.nodeId,
          ack,
          envelope,
          plain_sha256: encrypted.plain_sha256,
        };
      } catch (wrapped) {
        const err = wrapped?.err ?? wrapped;
        errors.push({ nodeId: candidate.nodeId, code: err.code, message: err.message });
        if (!firstDeterministicErr && DETERMINISTIC_ENVELOPE_REJECT_CODES.has(err.code)) {
          firstDeterministicErr = err;
        }
        // Fail fast on deterministic access/auth rejection and evict unauthorized local copy.
        if (err.code === "ACCESS_PIN_REQUIRED") {
          if (!skipRingStore) this.#ringStore.deleteEnvelope(msgId);
          throw err;
        }
      }
    }

    if (
      firstDeterministicErr &&
      errors.length > 0 &&
      errors.every((e) => DETERMINISTIC_ENVELOPE_REJECT_CODES.has(e.code))
    ) {
      if (!skipRingStore) this.#ringStore.deleteEnvelope(msgId);
      throw firstDeterministicErr;
    }

    throw createRelayError(
      "ALL_CLOUD_NODES_FAILED",
      `Failed to send ${msgId} across ${ranked.length} active nodes: ${errors.map((e) => `${e.nodeId}:${e.code}`).join(", ")}`,
      { msgId, dedupeKey, attempts: errors }
    );
  }

  /**
   * Re-dispatches an already locally persisted envelope (preserving identical msg_id & dedupe_key)
   * to currently authenticated ACTIVE cloud nodes so transient timeouts self-heal quickly without
   * waiting for the next reconnect RangeSync.
   */
  async repushStoredEnvelope(msgId, { fanoutAllNodes = true, timeoutMs = this.#sendTimeoutMs, signal } = {}) {
    if (this.#closed || !msgId || this.#ringStore.isClosed) {
      return { ok: false, reason: "POOL_CLOSED", nodes: [], failedTransientNodes: [], attempts: [] };
    }
    const stored = this.#ringStore.getEnvelope(msgId);
    if (!stored?.envelope) {
      return { ok: false, reason: "NOT_FOUND", nodes: [], failedTransientNodes: [], attempts: [] };
    }
    const env = stored.envelope;
    if (this.#ringStore.isTombstoned(env.msg_id, env.target_entity)) {
      return { ok: false, reason: "TOMBSTONED", nodes: [], failedTransientNodes: [], attempts: [] };
    }
    const ranked = this.rankNodesForMessage();
    if (ranked.length === 0) {
      return { ok: false, reason: "NO_ACTIVE_CLOUD_NODES", nodes: [], failedTransientNodes: [], attempts: [] };
    }

    // Strip any stale req_id so node-connection assigns a fresh unique request id; prefer current rotated PIN.
    const { req_id: _ignoredReqId, ...cleanEnv } = env;
    const resolvedAccessToken = this.#accessTokens[env.target_entity] ?? env.access_token;
    const wireEnv = resolvedAccessToken ? { ...cleanEnv, access_token: resolvedAccessToken } : cleanEnv;
    const resolvedLogicalEntity = stored.logicalEntity || env.target_entity;
    const cipherBytes = typeof wireEnv.ciphertext_b64 === "string" ? wireEnv.ciphertext_b64.length : 0;
    const effectiveTimeoutMs =
      cipherBytes > 64 * 1024
        ? Math.max(timeoutMs, Math.min(20_000, 1_500 + Math.ceil(cipherBytes / (128 * 1024)) * 1_500))
        : timeoutMs;

    const recordCloudStored = (candidate, ack) => {
      if (this.#closed || this.#ringStore.isClosed) return;
      if (env.origin_kind === ORIGIN_KINDS.SYSTEM_CONTROL) return;
      if (resolvedLogicalEntity === TRANSFER_TOMBSTONE_ENTITY_ID || env.target_entity === CATLINK_PEER_SYNC_ENTITY) return;
      const storedState = {
        msg_id: env.msg_id,
        target_entity: env.target_entity,
        from_peer: env.from_peer || this.#peerId,
        reporter_peer: candidate.nodeId,
        stage: DELIVERY_STAGES.CLOUD_STORED,
        ack_seq: 1,
        result: null,
        note: null,
        meta: {
          node_seq: ack.node_seq ?? null,
          status: ack.status,
          ...(resolvedLogicalEntity && resolvedLogicalEntity !== env.target_entity
            ? { conversation_entity: resolvedLogicalEntity }
            : {}),
        },
        updated_at_ms: ack.stored_at_ms ?? Date.now(),
      };
      const stRes = this.#ringStore.upsertStateTrack(storedState);
      if (stRes.updated) {
        this.emit("state_update", stRes.current);
      }
    };

    const tryCandidate = async (candidate) => {
      signal?.throwIfAborted();
      candidate.entry.lastSelectedAtMs = Date.now();
      try {
        const ack = await candidate.conn.sendEnvelope(wireEnv, { timeoutMs: effectiveTimeoutMs, signal });
        candidate.entry.successCount += 1;
        candidate.entry.failures = Math.max(0, candidate.entry.failures - 1);
        recordCloudStored(candidate, ack);
        return { ok: true, nodeId: candidate.nodeId, ack };
      } catch (err) {
        if (err?.name !== "AbortError" && err?.code !== "ABORT_ERR") {
          candidate.entry.failures += 1;
          candidate.entry.lastFailureAtMs = Date.now();
        }
        return {
          ok: false,
          nodeId: candidate.nodeId,
          code: err?.code ?? "SEND_FAILED",
          message: err?.message ?? String(err),
        };
      }
    };

    const succeeded = [];
    const attempts = [];
    if (fanoutAllNodes) {
      const results = await Promise.all(ranked.map((candidate) => tryCandidate(candidate)));
      for (const r of results) {
        if (r.ok) succeeded.push(r.nodeId);
        else attempts.push({ nodeId: r.nodeId, code: r.code, message: r.message });
      }
    } else {
      for (const candidate of ranked) {
        if (signal?.aborted || this.#closed) break;
        const r = await tryCandidate(candidate);
        if (r.ok) {
          succeeded.push(r.nodeId);
          break;
        }
        attempts.push({ nodeId: r.nodeId, code: r.code, message: r.message });
        if (r.code === "ACCESS_PIN_REQUIRED") break;
      }
    }

    const pinRejected = attempts.some((a) => a.code === "ACCESS_PIN_REQUIRED");
    const allDeterministicReject =
      succeeded.length === 0 &&
      attempts.length > 0 &&
      (pinRejected || attempts.every((a) => DETERMINISTIC_ENVELOPE_REJECT_CODES.has(a.code)));
    if (allDeterministicReject && !this.#ringStore.isClosed) {
      try {
        this.#ringStore.deleteEnvelope(env.msg_id);
      } catch {}
    }

    const failedTransientNodes = attempts
      .filter((a) => !DETERMINISTIC_ENVELOPE_REJECT_CODES.has(a.code) && a.code !== "ABORT_ERR")
      .map((a) => a.nodeId);
    return {
      ok: succeeded.length > 0,
      nodes: succeeded,
      failedTransientNodes,
      attempts,
      ...(allDeterministicReject ? { deterministicRejected: true } : {}),
    };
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
    fanoutAllNodes = false,
    mirrorEntities = null,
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
    if (res.tombstoned || !res.updated) {
      return {
        updated: false,
        tombstoned: Boolean(res.tombstoned),
        current: res.current,
        sentNodeId: null,
        sentNodeIds: [],
      };
    }
    const mirrors = Array.isArray(mirrorEntities)
      ? mirrorEntities.filter((e) => typeof e === "string" && e && e !== targetEntity)
      : [];
    const ranked = this.rankNodesForMessage();
    let sentNodeId = null;
    const sentNodeIds = [];
    for (const candidate of ranked) {
      try {
        candidate.conn.sendStateUpdate(update);
        for (const mEnt of mirrors) {
          candidate.conn.sendStateUpdate({
            ...update,
            target_entity: mEnt,
            // Use distinct `:sync` reporter suffix so Rust server's (msg_id, reporter_peer) primary key
            // advances and forwards the mirrored copy to peer Bridges without colliding with the primary state row.
            reporter_peer: `${update.reporter_peer}:sync`,
            meta: {
              ...(update.meta && typeof update.meta === "object" ? update.meta : {}),
              conversation_entity: update.meta?.conversation_entity || targetEntity,
            },
          });
        }
        if (!sentNodeId) sentNodeId = candidate.nodeId;
        sentNodeIds.push(candidate.nodeId);
        if (!fanoutAllNodes) break;
      } catch {
        // Try next active node.
      }
    }
    this.emit("state_update", res.current);
    return { updated: true, tombstoned: false, current: res.current, sentNodeId, sentNodeIds };
  }

  async uploadBundle({
    bundlePath = null,
    bundleSha256: precomputedSha256 = null,
    totalBytes: precomputedBytes = null,
    files = null,
    workDir = os.tmpdir(),
    compress = true,
    bundleId = makeId("bnd"),
    targetEntity,
    expectedReceivers = [],
    preferredNodeId = null,
    accessToken = undefined,
    namespace = null,
    ttlSec = 172_800,
    timeoutMs = undefined,
    idleTimeoutMs = 45_000,
    initTimeoutMs = undefined,
    finishTimeoutMs = undefined,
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
      totalBytes = Number.isSafeInteger(precomputedBytes) && precomputedBytes === stat.size
        ? precomputedBytes
        : stat.size;
      if (typeof precomputedSha256 === "string" && /^[a-f0-9]{64}$/iu.test(precomputedSha256) && precomputedBytes === stat.size) {
        bundleSha256 = precomputedSha256.toLowerCase();
      } else {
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
      }
    } else {
      throw createRelayError("BUNDLE_INPUT_REQUIRED", "uploadBundle requires either files[] or bundlePath");
    }

    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Number(timeoutMs)
      : computeDynamicBundleTimeoutMs(totalBytes);

    try {
      const ranked = this.rankNodesForBundle(totalBytes);
      if (ranked.length === 0) {
        throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No ACTIVE cloud nodes with sufficient disk available");
      }
      if (preferredNodeId) {
        const prefIdx = ranked.findIndex((c) => c.nodeId === preferredNodeId);
        if (prefIdx > 0) {
          const pref = ranked[prefIdx];
          if (!pref.recentlyDegradedBundle || ranked.every((c) => c.recentlyDegradedBundle)) {
            ranked.splice(prefIdx, 1);
            ranked.unshift(pref);
          }
        }
      }

      const resolvedAccessToken = accessToken ?? this.#accessTokens[targetEntity];
      const resolvedNamespace = namespace ?? (this.#tenantMode && !isSocialEntity(targetEntity) ? "tenant" : null);
      const effectiveIdleTimeoutMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? Number(idleTimeoutMs) : 45_000;
      const explicitInitTimeoutMs = Number.isFinite(initTimeoutMs) && initTimeoutMs > 0 ? Number(initTimeoutMs) : undefined;
      const explicitFinishTimeoutMs = Number.isFinite(finishTimeoutMs) && finishTimeoutMs > 0 ? Number(finishTimeoutMs) : undefined;
      const errors = [];
      for (let i = 0; i < ranked.length; i += 1) {
        const candidate = ranked[i];
        const hasBackup = i < ranked.length - 1;
        signal?.throwIfAborted();
        const candTotalTimeoutMs = hasBackup
          ? Math.min(
              effectiveTimeoutMs,
              computeDynamicBundleTimeoutMs(totalBytes, {
                baseMs: 20_000,
                floorBytesPerSec: 256 * 1024,
                maxMs: 300_000,
              })
            )
          : effectiveTimeoutMs;
        const candIdleTimeoutMs = hasBackup ? Math.min(effectiveIdleTimeoutMs, 12_000) : effectiveIdleTimeoutMs;
        const candInitTimeoutMs =
          explicitInitTimeoutMs !== undefined
            ? Math.min(candTotalTimeoutMs, explicitInitTimeoutMs)
            : hasBackup
              ? Math.min(candTotalTimeoutMs, 8_000)
              : undefined;
        // Align backup finish timeout with draining up to 8 MiB of OS TCP send buffer at 256 KiB/s
        // so slow-but-healthy uplinks are never falsely killed while true blackholes still fail over quickly.
        const defaultBackupFinishTimeoutMs = Math.max(
          15_000,
          Math.min(35_000, 10_000 + Math.ceil(Math.min(Math.max(0, totalBytes), 8 * 1024 * 1024) / (256 * 1024)) * 1_000)
        );
        const candFinishTimeoutMs =
          explicitFinishTimeoutMs !== undefined
            ? Math.min(candTotalTimeoutMs, explicitFinishTimeoutMs)
            : hasBackup
              ? Math.min(candTotalTimeoutMs, defaultBackupFinishTimeoutMs)
              : undefined;
        try {
          const res = await candidate.conn.uploadBundleFile({
            bundleId,
            bundlePath: sourcePath,
            bundleSha256,
            totalBytes,
            targetEntity,
            expectedReceivers,
            accessToken: resolvedAccessToken,
            namespace: resolvedNamespace,
            ttlSec,
            timeoutMs: candTotalTimeoutMs,
            idleTimeoutMs: candIdleTimeoutMs,
            ...(candInitTimeoutMs !== undefined ? { initTimeoutMs: candInitTimeoutMs } : {}),
            ...(candFinishTimeoutMs !== undefined ? { finishTimeoutMs: candFinishTimeoutMs } : {}),
            signal,
          });
          candidate.entry.successCount += 1;
          candidate.entry.failures = Math.max(0, candidate.entry.failures - 1);
          candidate.entry.bundleFailures = 0;
          candidate.entry.lastBundleFailureAtMs = 0;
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
          if (signal?.aborted || err?.name === "AbortError" || err?.code === "ABORT_ERR") {
            throw err;
          }
          if (CloudRelayPool.#NON_CLOUD_BUNDLE_ERROR_CODES.has(err?.code)) {
            throw err;
          }
          const failNow = Date.now();
          candidate.entry.failures += 1;
          candidate.entry.lastFailureAtMs = failNow;
          const prevBundleFailures =
            candidate.entry.lastBundleFailureAtMs > 0 &&
            failNow - candidate.entry.lastBundleFailureAtMs >= CloudRelayPool.#BUNDLE_FAILURE_COOLDOWN_MS
              ? 0
              : (candidate.entry.bundleFailures ?? 0);
          candidate.entry.bundleFailures = prevBundleFailures + 1;
          candidate.entry.lastBundleFailureAtMs = failNow;
          errors.push({ nodeId: candidate.nodeId, code: err.code, message: err.message });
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
    totalBytes = null,
    releaseAfterDownload = true,
    namespace = null,
    timeoutMs = undefined,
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

    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Number(timeoutMs)
      : Math.max(45_000, Math.min(180_000, computeDynamicBundleTimeoutMs(totalBytes ?? 0)));

    const resolvedNamespace = namespace ?? (this.#tenantMode ? "tenant" : null);
    const errors = [];
    for (const item of order) {
      signal?.throwIfAborted();
      try {
        const res = await item.conn.downloadBundleFile({
          bundleId,
          outFilePath,
          expectedSha256,
          namespace: resolvedNamespace,
          timeoutMs: effectiveTimeoutMs,
          signal,
        });
        if (releaseAfterDownload) {
          try {
            item.conn.sendBundleReleaseAck({ bundleId, receiverPeer: this.#peerId, namespace: resolvedNamespace });
          } catch {
            // Best effort release ack.
          }
        }
        return res;
      } catch (err) {
        if (
          signal?.aborted ||
          err?.name === "AbortError" ||
          err?.code === "ABORT_ERR" ||
          err?.code === "BUNDLE_SHA256_MISMATCH" ||
          err?.code === "BUNDLE_SIZE_MISMATCH" ||
          err?.code === "ACCESS_PIN_REQUIRED"
        ) {
          throw err;
        }
        errors.push({ nodeId: item.nodeId, code: err.code, message: err.message });
      }
    }
    if (errors.length > 0 && errors.every((e) => e.code === "BUNDLE_NOT_FOUND")) {
      throw createRelayError(
        "BUNDLE_NOT_FOUND",
        `Bundle ${bundleId} not found on any active cloud node`,
        { bundleId, attempts: errors }
      );
    }
    throw createRelayError(
      "ALL_BUNDLE_DOWNLOADS_FAILED",
      `Failed to download bundle ${bundleId}: ${errors.map((e) => `${e.nodeId}:${e.code}`).join(", ")}`,
      { bundleId, attempts: errors }
    );
  }

  /**
   * Sends 0x25 BUNDLE_RELEASE_ACK to a specific cloud node (or all connected nodes if omitted)
   * so the cloud immediately deletes the bundle once all expected_receivers have ACKed.
   */
  releaseBundle({ bundleId, nodeId = null, receiverPeer = this.#peerId, namespace = null }) {
    if (!bundleId) return false;
    const resolvedNamespace = namespace ?? (this.#tenantMode ? "tenant" : null);
    if (nodeId) {
      const conn = this.#entries.get(nodeId)?.conn;
      if (conn?.isAuthenticated) {
        try {
          conn.sendBundleReleaseAck({ bundleId, receiverPeer, namespace: resolvedNamespace });
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
    let anySent = false;
    for (const entry of this.#entries.values()) {
      if (entry.conn?.isAuthenticated) {
        try {
          entry.conn.sendBundleReleaseAck({ bundleId, receiverPeer, namespace: resolvedNamespace });
          anySent = true;
        } catch {}
      }
    }
    return anySent;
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

  async sendAdminControl(action, params = {}, { targetNodeId = null, timeoutMs = 15_000 } = {}) {
    const conn = this.#pickAdminConnection(targetNodeId);
    return await conn.sendAdminControl(action, params, { timeoutMs });
  }

  getV2AuthenticatedConnections({ includeDraining = false } = {}) {
    const ranked = this.rankNodesForMessage();
    const active = ranked.filter((c) => c.conn?.isAuthenticated && c.conn?.isV2 && c.conn.nodeState !== NODE_STATES.DRAINING);
    if (active.length > 0) return active;
    const out = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      if (!entry.conn?.isAuthenticated || !entry.conn?.isV2) continue;
      if (!includeDraining && entry.conn.nodeState === NODE_STATES.DRAINING) continue;
      out.push({ nodeId, entry, conn: entry.conn, score: 9999 });
    }
    if (out.length > 0 || includeDraining) return out;
    // Last-resort fallback only when zero ACTIVE v2 nodes exist
    for (const [nodeId, entry] of this.#entries.entries()) {
      if (entry.conn?.isAuthenticated && entry.conn?.isV2) {
        out.push({ nodeId, entry, conn: entry.conn, score: 99999 });
      }
    }
    return out;
  }

  /**
   * Forces all tracked cloud nodes to tear down existing sockets and reconnect with fresh auth
   * (e.g., immediately after importing a device migration QR or recovery code).
   * When `sequentialFirst` is true, connects the highest-priority node first so a single-use
   * `device_enroll_token` yields a reusable `account_cert` before sibling nodes connect.
   */
  async reconnectAllNodes({ sequentialFirst = false } = {}) {
    if (this.#closed || !this.#started) return;
    const pairs = [...this.#entries.entries()].sort(
      (a, b) => Number(a[1].desc?.priority ?? 100) - Number(b[1].desc?.priority ?? 100)
    );
    for (const [nodeId, entry] of pairs) {
      this.#clearReconnectTimer(entry);
      this.#emitMachinePresenceDiffs(this.#presenceTracker.clearNode(nodeId));
      entry.connectAttemptId += 1;
      entry.connecting = false;
      entry.presenceAuthoritative = false;
      const oldConn = entry.conn;
      entry.conn = null;
      if (oldConn) {
        oldConn.removeAllListeners?.();
        await oldConn.close().catch(() => {});
      }
      const oldProbe = entry.probingConn;
      entry.probingConn = null;
      if (oldProbe) {
        oldProbe.removeAllListeners?.();
        await oldProbe.close().catch(() => {});
      }
    }
    if (pairs.length === 0) {
      if (this.#manifest) {
        await this.#reconcileEntriesFromManifest({ awaitFirst: true, timeoutMs: this.#connectTimeoutMs });
      }
      return;
    }
    if (sequentialFirst) {
      const [firstId, firstEntry] = pairs[0];
      await this.#connectEntry(firstId, firstEntry).catch(() => {});
      await Promise.allSettled(pairs.slice(1).map(([id, entry]) => this.#connectEntry(id, entry)));
    } else {
      await Promise.allSettled(pairs.map(([id, entry]) => this.#connectEntry(id, entry)));
    }
  }

  async sendSocialControl(action, params = {}, { targetNodeId = null, timeoutMs = 15_000 } = {}) {
    const list = this.getV2AuthenticatedConnections();
    if (targetNodeId) {
      const hit = list.find((c) => c.nodeId === targetNodeId);
      if (!hit) {
        throw createRelayError("NODE_NOT_CONNECTED", `V2 node ${targetNodeId} is not connected`);
      }
      return await hit.conn.sendSocialControl(action, params, { timeoutMs });
    }
    if (list.length === 0) {
      throw createRelayError("NO_ACTIVE_V2_CLOUD_NODES", "No authenticated v2 cloud nodes available");
    }
    let lastErr = null;
    for (const item of list) {
      try {
        return await item.conn.sendSocialControl(action, params, { timeoutMs });
      } catch (err) {
        lastErr = err;
        // Deterministic business errors do not retry on sibling nodes unless node-unavailable
        if (
          err?.code &&
          ![
            "CONNECTION_CLOSED",
            "REQUEST_TIMEOUT",
            "NOT_AUTHENTICATED",
            "ADMISSION_AUTHORITY_UNAVAILABLE",
          ].includes(err.code)
        ) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  async sendDomainControl(action, params = {}, { targetNodeId = null, timeoutMs = 15_000, signal } = {}) {
    const list = this.getV2AuthenticatedConnections();
    if (targetNodeId) {
      const hit = list.find((c) => c.nodeId === targetNodeId);
      if (!hit) {
        throw createRelayError("NODE_NOT_CONNECTED", `V2 node ${targetNodeId} is not connected`);
      }
      return await hit.conn.sendDomainControl(action, params, { timeoutMs, signal });
    }
    if (list.length === 0) {
      throw createRelayError("NO_ACTIVE_V2_CLOUD_NODES", "No authenticated v2 cloud nodes available");
    }
    let lastErr = null;
    for (const item of list) {
      try {
        return await item.conn.sendDomainControl(action, params, { timeoutMs, signal });
      } catch (err) {
        lastErr = err;
        if (
          err?.code &&
          !["CONNECTION_CLOSED", "REQUEST_TIMEOUT", "NOT_AUTHENTICATED", "DOMAIN_CAS_AUTHORITY_UNAVAILABLE"].includes(err.code)
        ) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  getNodeHelloMetadata() {
    const out = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      const c = entry.conn;
      out.push({
        node_id: nodeId,
        state: c?.nodeState ?? entry.desc?.state ?? NODE_STATES.ACTIVE,
        priority: Number(entry.desc?.priority ?? 100),
        endpoints: Array.isArray(entry.desc?.endpoints) ? entry.desc.endpoints : [],
        cert_sha256: c?.expectedCertSha256 ?? entry.desc?.cert_sha256 ?? null,
        connected: Boolean(c?.isConnected),
        authenticated: Boolean(c?.isAuthenticated),
        is_v2: Boolean(c?.isV2),
        auth_mode: c?.negotiatedAuthMode ?? null,
        node_ed25519_pk: c?.nodeEd25519Pk ?? null,
        domain_id: c?.domainId ?? null,
        domain_root_pk: c?.domainRootPk ?? null,
        domain_epoch: c?.domainEpoch ?? null,
        capabilities: c?.capabilities ?? [],
        domain_context: c?.lastDomainContext ?? null,
      });
    }
    return out;
  }

  async updateSocialSubscriptionsAll({ add = [], remove = [] } = {}, { timeoutMs = 10_000 } = {}) {
    const list = this.getV2AuthenticatedConnections();
    const results = await Promise.allSettled(
      list.map((c) => c.conn.updateSocialSubscriptions({ add, remove }, { timeoutMs }))
    );
    return results.map((r, i) => ({
      node_id: list[i].nodeId,
      ok: r.status === "fulfilled",
      ...(r.status === "fulfilled" ? { ack: r.value } : { error: r.reason?.message }),
    }));
  }

  async fanoutSocialEnvelope(envelope, { timeoutMs = 8_000 } = {}) {
    const list = this.getV2AuthenticatedConnections();
    if (list.length === 0) {
      throw createRelayError("NO_ACTIVE_V2_CLOUD_NODES", "No authenticated v2 cloud nodes available");
    }
    const attempts = list.map(async (c) => {
      try {
        const ack = await c.conn.sendEnvelope(envelope, { timeoutMs });
        if (c.entry) {
          c.entry.successCount = Number(c.entry.successCount || 0) + 1;
          c.entry.failures = 0;
        }
        return { nodeId: c.nodeId, ack };
      } catch (err) {
        if (
          c.entry &&
          (!err?.code ||
            ["CONNECTION_CLOSED", "REQUEST_TIMEOUT", "NOT_AUTHENTICATED", "NODE_DRAINING"].includes(err.code))
        ) {
          c.entry.failures = Number(c.entry.failures || 0) + 1;
          c.entry.lastFailureAtMs = Date.now();
        }
        throw err;
      }
    });
    for (const p of attempts) p.catch(() => {});
    try {
      const first = await Promise.any(attempts);
      return {
        node_id: first.nodeId,
        ack: first.ack,
        fanout_node_ids: list.map((c) => c.nodeId),
      };
    } catch (aggErr) {
      const errs = Array.isArray(aggErr?.errors) ? aggErr.errors : [];
      const deterministic = errs.find(
        (e) =>
          e?.code &&
          ["BLOCKED_BY_RECIPIENT", "FRIEND_REMOVED", "QUOTA_EXCEEDED", "NAMESPACE_FORBIDDEN", "FORBIDDEN"].includes(
            e.code
          )
      );
      if (deterministic) throw deterministic;
      throw errs[0] ?? createRelayError("ALL_CLOUD_NODES_FAILED", "Failed to send social envelope");
    }
  }

  sendSocialStateTrack(stateUpdate, { fanoutAllNodes = true } = {}) {
    const list = this.getV2AuthenticatedConnections();
    const sent = [];
    for (const c of list) {
      try {
        c.conn.sendStateUpdate(stateUpdate);
        sent.push(c.nodeId);
        if (!fanoutAllNodes) break;
      } catch {
        // best effort
      }
    }
    return sent;
  }

  getActiveCloudRelayDescriptors() {
    const effective = this.getEffectiveCloudNodes();
    const out = [];
    for (const node of effective) {
      if (!node || (node.state !== NODE_STATES.ACTIVE && node.state !== "ACTIVE")) continue;
      const eps = selectOrderedEndpoints(node);
      const ep = eps[0];
      if (!ep?.host || !ep?.port || !node.cert_sha256) continue;
      out.push({
        node_id: node.node_id,
        host: ep.host,
        port: Number(ep.port),
        cert_sha256: String(node.cert_sha256).toLowerCase(),
        sni: ep.servername || "catrelay-v1.internal",
      });
    }
    return out;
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
    this.#emitMachinePresenceDiffs(
      this.#presenceTracker.setSelfIdentity({ subscribedEntities: this.#subscribedEntities })
    );
    if (accessTokens && typeof accessTokens === "object") {
      Object.assign(this.#accessTokens, accessTokens);
    }
    if (this.#started && this.#manifest) {
      const closePromises = [];
      for (const [nodeId, entry] of [...this.#entries.entries()]) {
        this.#clearReconnectTimer(entry);
        entry.connectAttemptId += 1;
        entry.connecting = false;
        entry.presenceAuthoritative = false;
        this.#entries.delete(nodeId);
        this.#emitMachinePresenceDiffs(this.#presenceTracker.clearNode(nodeId));
        if (entry.probingConn) {
          const pConn = entry.probingConn;
          entry.probingConn = null;
          pConn.removeAllListeners?.();
          closePromises.push(pConn.close().catch(() => {}));
        }
        if (entry.conn) {
          const c = entry.conn;
          entry.conn = null;
          c.removeAllListeners?.();
          closePromises.push(c.close().catch(() => {}));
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

  storeLocalMessage({
    targetEntity,
    payload,
    originKind = ORIGIN_KINDS.AGENT_PEER,
    dedupeKey = null,
    msgId = null,
    fromMachine = null,
    logicalEntity = null,
    createdAtMs = Date.now(),
  }) {
    const resolvedMsgId = msgId || `msg_${createdAtMs}_${crypto.randomBytes(6).toString("hex")}`;
    const resolvedDedupeKey = dedupeKey || `dedupe_${resolvedMsgId}`;
    const encrypted = this.#encryptPayloadHelper({
      msg_id: resolvedMsgId,
      from_peer: this.#peerId,
      target_entity: targetEntity,
      origin_kind: originKind,
      created_at_ms: createdAtMs,
      payload,
    });
    const envelope = {
      msg_id: resolvedMsgId,
      dedupe_key: resolvedDedupeKey,
      from_peer: encrypted.from_peer || this.#peerId,
      from_machine: fromMachine || this.#machineId,
      target_entity: targetEntity,
      origin_kind: originKind,
      created_at_ms: createdAtMs,
      compression: encrypted.compression,
      nonce_hex: encrypted.nonce_hex,
      ciphertext_b64: encrypted.ciphertext_b64,
      plain_sha256: encrypted.plain_sha256,
      ...(encrypted.enc_scheme ? { enc_scheme: encrypted.enc_scheme } : {}),
      ...(encrypted.msg_salt_hex ? { msg_salt_hex: encrypted.msg_salt_hex } : {}),
      ...(encrypted.from_uid ? { from_uid: encrypted.from_uid } : {}),
      ...(encrypted.sender_device_cert ? { sender_device_cert: encrypted.sender_device_cert } : {}),
      ...(encrypted.sender_sig_hex ? { sender_sig_hex: encrypted.sender_sig_hex } : {}),
    };
    const resolvedLogicalEntity =
      typeof logicalEntity === "string" && logicalEntity.trim()
        ? logicalEntity.trim()
        : resolveOwnerLogicalEntity(payload);
    const stored = this.#ringStore.putEnvelope(envelope, createdAtMs, { logicalEntity: resolvedLogicalEntity });
    return {
      msg_id: resolvedMsgId,
      dedupe_key: resolvedDedupeKey,
      plain_sha256: encrypted.plain_sha256,
      local_cursor_seq: stored.localCursorSeq ?? null,
      status: stored.status,
      inserted: stored.inserted,
      envelope,
      node_id: null,
      ack: null,
    };
  }

  queryMessages({
    targetEntity = null,
    matchLogicalEntity = false,
    unassignedOnly = false,
    excludeSystemControl = false,
    includeStates = true,
    sinceCursor = 0,
    beforeCursor = null,
    limit = 50,
    order = "asc",
    latest = false,
  } = {}) {
    const rows = this.#ringStore.listEnvelopes({
      targetEntity,
      matchLogicalEntity,
      unassignedOnly,
      excludeSystemControl,
      sinceCursor,
      beforeCursor,
      limit,
      order,
      latest,
    });
    const out = [];
    for (const row of rows) {
      const env = row.envelope;
      let payload = null;
      let decryptError = null;
      let historicalReadOnly = false;
      let externalUntrusted = env.origin_kind === ORIGIN_KINDS.EXTERNAL_EVENT;
      try {
        const dec = this.#decryptEnvelopeHelper(env, { parseJson: true });
        payload = dec.payload;
        historicalReadOnly = Boolean(dec.historicalReadOnly);
        externalUntrusted = Boolean(dec.externalUntrusted);
      } catch (err) {
        decryptError = err.code ?? "DECRYPT_ERROR";
      }
      const states = includeStates ? this.#ringStore.getStatesForMessage(env.msg_id) : [];
      out.push({
        msg_id: env.msg_id,
        dedupe_key: env.dedupe_key,
        from_peer: env.from_peer,
        from_machine: env.from_machine,
        target_entity: env.target_entity,
        logical_entity: row.logicalEntity || payload?.meta?.conversation_entity || env.target_entity,
        origin_kind: env.origin_kind,
        external_event_id: env.external_event_id ?? null,
        created_at_ms: env.created_at_ms,
        local_cursor_seq: row.localCursorSeq,
        plain_sha256: env.plain_sha256,
        enc_scheme: env.enc_scheme ?? "v1",
        historical_read_only: historicalReadOnly,
        external_untrusted: externalUntrusted,
        payload,
        decrypt_error: decryptError,
        states,
      });
    }
    return out;
  }

  hasOlderMessages({
    targetEntity = null,
    matchLogicalEntity = false,
    unassignedOnly = false,
    excludeSystemControl = false,
    beforeCursor = 0,
  } = {}) {
    return this.#ringStore.hasOlderEnvelopes({
      targetEntity,
      matchLogicalEntity,
      unassignedOnly,
      excludeSystemControl,
      beforeCursor,
    });
  }

  getOwnerProfileSync() {
    return this.#ringStore.getOwnerProfileSync();
  }

  listOwnerProfileHistory() {
    return this.#ringStore.listOwnerProfileHistory();
  }

  saveOwnerProfileSync(input) {
    return this.#ringStore.saveOwnerProfileSync(input);
  }

  seedOwnerEntityAvatarsFromMap(entityAvatarsMap, fallbackUpdatedAtMs, opts) {
    return this.#ringStore.seedOwnerEntityAvatarsFromMap(entityAvatarsMap, fallbackUpdatedAtMs, opts);
  }

  getOwnerEntityAvatarStats() {
    return this.#ringStore.getOwnerEntityAvatarStats();
  }

  getOwnerEntityAvatarManifest(opts) {
    return this.#ringStore.getOwnerEntityAvatarManifest(opts);
  }

  getOwnerEntityAvatarsByKeys(keys, opts) {
    return this.#ringStore.getOwnerEntityAvatarsByKeys(keys, opts);
  }

  getLegacyFallbackEntityAvatars(opts) {
    return this.#ringStore.getLegacyFallbackEntityAvatars(opts);
  }

  upsertOwnerEntityAvatars(items, opts) {
    return this.#ringStore.upsertOwnerEntityAvatars(items, opts);
  }

  deleteOwnerEntityAvatars(items, opts) {
    return this.#ringStore.deleteOwnerEntityAvatars(items, opts);
  }

  applyInboundOwnerEntityAvatarSync(items, opts) {
    return this.#ringStore.applyInboundOwnerEntityAvatarSync(items, opts);
  }

  getMessageById(msgId) {
    if (!msgId) return null;
    const row = this.#ringStore.getEnvelope(String(msgId));
    if (!row?.envelope) return null;
    const env = row.envelope;
    let payload = null;
    let encScheme = env.enc_scheme ?? "v1";
    let historicalReadOnly = false;
    let externalUntrusted = false;
    try {
      const dec = this.#decryptEnvelopeHelper(env, { parseJson: true });
      payload = dec.payload;
      encScheme = dec.encScheme ?? encScheme;
      historicalReadOnly = Boolean(dec.historicalReadOnly);
      externalUntrusted = Boolean(dec.externalUntrusted);
    } catch {
      payload = null;
    }
    return {
      msg_id: env.msg_id,
      from_peer: env.from_peer,
      from_machine: env.from_machine,
      target_entity: env.target_entity,
      logical_entity: externalUntrusted ? "owner:inbox" : row.logicalEntity || resolveOwnerLogicalEntity(payload) || env.target_entity,
      origin_kind: externalUntrusted ? ORIGIN_KINDS.EXTERNAL_EVENT : env.origin_kind,
      created_at_ms: env.created_at_ms,
      local_cursor_seq: row.localCursorSeq,
      payload,
      enc_scheme: encScheme,
      historical_read_only: historicalReadOnly,
      external_untrusted: externalUntrusted,
    };
  }

  backfillOwnerLogicalEntities(ownerEntity = "P_owner") {
    const rows = this.#ringStore.listUnbackfilledOwnerEnvelopes(ownerEntity, 2000);
    let updated = 0;
    for (const row of rows) {
      try {
        const dec = this.#decryptEnvelopeHelper(row.envelope, { parseJson: true });
        const convEntity = resolveOwnerLogicalEntity(dec.payload) ?? "owner:inbox";
        this.#ringStore.setLogicalEntity(row.msg_id, convEntity);
        updated += 1;
      } catch {
        // Ignore undecryptable legacy envelopes
      }
    }
    return updated;
  }

  searchLocalMessages({ query, limit = 30, scanLimit = 300 } = {}) {
    const tokens = String(query ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return [];
    const rows = this.queryMessages({
      excludeSystemControl: true,
      includeStates: false,
      limit: scanLimit,
      order: "desc",
      latest: true,
    });
    const hitsByEntity = new Map();
    for (const r of rows) {
      const body = typeof r.payload?.body === "string" ? r.payload.body : "";
      const title = typeof r.payload?.sender_display?.title === "string" ? r.payload.sender_display.title : "";
      const haystack = `${title}\n${body}`.toLowerCase();
      if (!tokens.every((tok) => haystack.includes(tok))) continue;
      const entityId = r.logical_entity || r.target_entity;
      if (!entityId || hitsByEntity.has(entityId)) continue;
      const idx = body.toLowerCase().indexOf(tokens[0]);
      const start = Math.max(0, idx - 24);
      const snippet = idx >= 0 ? body.slice(start, start + 120).replace(/\s+/g, " ").trim() : body.slice(0, 120);
      hitsByEntity.set(entityId, {
        entity_id: entityId,
        last_active_at: r.created_at_ms,
        match_snippet: snippet,
        sender_display: r.payload?.sender_display ?? null,
      });
      if (hitsByEntity.size >= limit) break;
    }
    return [...hitsByEntity.values()];
  }

  listConversationPrefs() {
    return this.#ringStore.listConversationPrefs();
  }

  getConversationPref(entityId) {
    return this.#ringStore.getConversationPref(entityId);
  }

  updateConversationPref(entityId, patch = {}) {
    return this.#ringStore.upsertConversationPref(entityId, patch);
  }

  getLatestEnvelopeAnchorForEntity(options = {}) {
    return this.#ringStore.getLatestEnvelopeAnchorForEntity(options);
  }

  resolveLocalCursorForReadSync(options = {}) {
    return this.#ringStore.resolveLocalCursorForReadSync(options);
  }

  upsertTransferTombstone(fileId, deletedAtMs = Date.now(), deletedByMachine = this.#machineId) {
    return this.#ringStore.upsertTransferTombstone(fileId, deletedAtMs, deletedByMachine);
  }

  isTransferFileTombstoned(fileId) {
    return this.#ringStore.isTransferFileTombstoned(fileId);
  }

  listTransferTombstones(options = {}) {
    return this.#ringStore.listTransferTombstones(options);
  }

  mergeTransferTombstones(items = []) {
    return this.#ringStore.mergeTransferTombstones(items);
  }

  listEntitySummaries(options = {}) {
    const rawSummaries = this.#ringStore.listEntitySummaries(options);
    return rawSummaries.map((item) => {
      let lastMessage = null;
      if (item.last_envelope) {
        const env = item.last_envelope;
        let payload = null;
        try {
          payload = this.#decryptEnvelopeHelper(env, { parseJson: true }).payload;
        } catch {
          payload = null;
        }
        const bodyStr = typeof payload?.body === "string" ? payload.body : "";
        const hasBundle = Boolean(payload?.bundle_ref);
        const rawAtts = Array.isArray(payload?.meta?.attachments) ? payload.meta.attachments : [];
        const liveAtts = rawAtts.filter((a) => {
          const fid = typeof a?.file_id === "string" ? a.file_id.trim() : "";
          return !fid || !this.isTransferFileTombstoned(fid);
        });
        const attachmentCount = liveAtts.length;
        let mediaKind = null;
        if (attachmentCount > 0) {
          const mimes = liveAtts.map((a) => String(a?.mime_type || "").toLowerCase());
          if (mimes.every((m) => m.startsWith("image/"))) mediaKind = "image";
          else if (mimes.every((m) => m.startsWith("audio/"))) mediaKind = "voice";
          else if (mimes.every((m) => m.startsWith("video/"))) mediaKind = "video";
          else mediaKind = "file";
        }
        let lastPreview = null;
        if (!bodyStr.trim()) {
          if (attachmentCount > 0) {
            if (mediaKind === "image") {
              lastPreview = attachmentCount === 1 ? "[图片]" : `[${attachmentCount} 张图片]`;
            } else if (mediaKind === "voice") {
              lastPreview = attachmentCount === 1 ? "[语音]" : `[${attachmentCount} 条语音]`;
            } else if (mediaKind === "video") {
              lastPreview = attachmentCount === 1 ? "[视频]" : `[${attachmentCount} 个视频]`;
            } else {
              const firstName = typeof liveAtts[0]?.name === "string" ? liveAtts[0].name.trim() : "";
              lastPreview =
                attachmentCount === 1 && firstName ? `[文件] ${firstName.slice(0, 64)}` : `[${attachmentCount} 个文件]`;
            }
          } else if (hasBundle) {
            lastPreview = "[附件]";
          }
        }
        lastMessage = {
          msg_id: env.msg_id,
          from_peer: env.from_peer,
          from_machine: env.from_machine,
          origin_kind: env.origin_kind,
          created_at_ms: env.created_at_ms,
          local_cursor_seq: item.max_cursor_seq,
          body: bodyStr,
          sender_display: payload?.sender_display ?? null,
          has_bundle: hasBundle,
          ...(attachmentCount > 0 ? { attachment_count: attachmentCount, media_kind: mediaKind } : {}),
          ...(lastPreview ? { last_preview: lastPreview } : {}),
        };
      }
      return {
        entity_id: item.entity_id,
        total_count: item.total_count,
        max_cursor_seq: item.max_cursor_seq,
        last_created_at_ms: item.last_created_at_ms,
        read_cursor_seq: item.read_cursor_seq,
        muted: item.muted,
        pinned: item.pinned,
        unread_count: item.unread_count,
        last_message: lastMessage,
      };
    });
  }

  getEffectiveCloudNodes() {
    const out = [];
    const sourceDescs =
      this.#entries.size > 0
        ? [...this.#entries.values()].map((e) => e.desc)
        : Array.isArray(this.#manifest?.nodes)
          ? this.#manifest.nodes
          : [];
    for (const desc of sourceDescs) {
      if (!desc?.node_id) continue;
      const merged = this.#mergeEndpointOverrides(desc);
      out.push({
        node_id: merged.node_id,
        state: merged.state,
        cert_sha256: merged.cert_sha256,
        priority: merged.priority ?? 100,
        endpoints: merged.endpoints ?? [],
        ...(merged.remote_relay && typeof merged.remote_relay === "object"
          ? { remote_relay: { ...merged.remote_relay } }
          : {}),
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
    const statusNow = Date.now();
    const nodes = [];
    for (const [nodeId, entry] of this.#entries.entries()) {
      const metrics = entry.conn ? entry.conn.getMetrics() : {
        node_id: nodeId,
        state: entry.desc.state,
        connected: false,
        authenticated: false,
      };
      const bundleCooldownActive =
        (entry.bundleFailures ?? 0) > 0 &&
        entry.lastBundleFailureAtMs > 0 &&
        statusNow - entry.lastBundleFailureAtMs < CloudRelayPool.#BUNDLE_FAILURE_COOLDOWN_MS;
      nodes.push({
        ...metrics,
        failures: entry.failures,
        bundle_failures: bundleCooldownActive ? entry.bundleFailures : 0,
        bundle_cooldown_active: bundleCooldownActive,
        success_count: entry.successCount,
        connecting: Boolean(entry.connecting),
        reconnect_scheduled: Boolean(entry.reconnectTimer),
        next_reconnect_at_ms: entry.nextReconnectAtMs || null,
        last_failure_at_ms: entry.lastFailureAtMs || null,
        last_bundle_failure_at_ms: entry.lastBundleFailureAtMs || null,
        last_error_code: entry.lastErrorCode ?? null,
        last_error_message: entry.lastErrorMessage ?? null,
        on_fallback_endpoint: entry.activeEndpointIndex > 0,
        probing_primary: Boolean(entry.probingPrimary),
        primary_probe_failures: entry.primaryProbeFailures ?? 0,
        next_primary_probe_at_ms: entry.nextPrimaryProbeAtMs || null,
        last_primary_probe_at_ms: entry.lastPrimaryProbeAtMs || null,
        last_primary_probe_error_code: entry.lastPrimaryProbeErrorCode ?? null,
        last_primary_probe_error_message: entry.lastPrimaryProbeErrorMessage ?? null,
      });
    }
    const ringStats = this.#ringStore.getStats();
    const lanInfo = typeof this.lanStatusProvider === "function" ? this.lanStatusProvider() : null;
    const presenceSnap = this.#presenceTracker.getSnapshot();
    return {
      peer_id: this.#peerId,
      machine_id: this.#machineId,
      role: this.#role,
      epoch: this.epoch,
      subscribed_entities: [...this.#subscribedEntities],
      online_machines: presenceSnap.online_machines,
      online_peers: presenceSnap.online_peers,
      nodes,
      manifest_nodes: this.#manifest?.nodes ?? [],
      ring_store: ringStats,
      ring_stats: ringStats,
      lan_mesh: lanInfo?.lan_mesh ?? { enabled: false, connected_peers: [], port: 0, rtt_ms: null },
      lan_peers: Array.isArray(lanInfo?.lan_peers) ? lanInfo.lan_peers : [],
    };
  }

  async close({ closeRingStore = this.#ownsRingStore } = {}) {
    if (this.#closingPromise) return await this.#closingPromise;
    if (this.#closed) return;
    this.#closed = true;
    this.#started = false;
    this.#stopWatchdog();
    this.#inflightThumbSyncIds.clear();

    this.#closingPromise = (async () => {
      const closePromises = [];
      for (const [nodeId, entry] of this.#entries.entries()) {
        this.#clearReconnectTimer(entry);
        if (entry.probingConn) {
          const pConn = entry.probingConn;
          entry.probingConn = null;
          pConn.removeAllListeners?.();
          closePromises.push(pConn.close().catch(() => {}));
        }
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
