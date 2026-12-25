import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import tls from "node:tls";
import {
  BUNDLE_CHUNK_BYTES,
  BUNDLE_UPLOAD_CHUNK_BYTES,
  FRAME_TYPES,
  NODE_STATES,
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_V2,
  WIRE_PREFACE,
  WIRE_PREFACE_V2,
  WireFrameDecoder,
  computeDynamicBundleTimeoutMs,
  createRelayError,
  decodeHybridFramePayload,
  decodeJsonFramePayload,
  encodeHybridFrame,
  encodeJsonFrame,
} from "./protocol.mjs";
import { computeAuthHmac, sha256Hex, timingSafeEqualHex } from "./crypto.mjs";
import { computeAuthV2ClusterHmac } from "./social/identity-crypto.mjs";
import { runRangeSync } from "./range-sync.mjs";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_PING_INTERVAL_MS = 25_000;

function makeReqId(prefix = "req") {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
}

async function writeChunkWithBackpressure(socket, buf, signal) {
  signal?.throwIfAborted();
  if (socket.destroyed || !socket.writable) {
    throw createRelayError("CONNECTION_CLOSED", "TLS socket is not writable");
  }
  const ok = socket.write(buf);
  if (ok) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off("drain", onDrain);
      socket.off("close", onClose);
      socket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(createRelayError("CONNECTION_CLOSED", "Socket closed while waiting for drain"));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? createRelayError("ABORT_ERR", "Write aborted"));
    };
    socket.once("drain", onDrain);
    socket.once("close", onClose);
    socket.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class CloudNodeConnection extends EventEmitter {
  #nodeId;
  #host;
  #port;
  #highBandwidth;
  #priority;
  #expectedCertSha256;
  #clusterSecret;
  #peerId;
  #machineId;
  #role;
  #subscribedEntities;
  #accessTokens;
  #knownEpoch;
  #ringStore;
  #autoRangeSync;
  #connectTimeoutMs;
  #handshakeTimeoutMs;
  #requestTimeoutMs;
  #pingIntervalMs;
  #pingTimeoutMs;
  #servername;
  #alpnProtocols;
  #socialAuthProvider;
  #envelopeCryptoProvider;
  #allowV1Fallback;

  #rawSocket = null;
  #tlsSocket = null;
  #decoder = new WireFrameDecoder();
  #pendingRequests = new Map();
  #activeDownloads = new Map();
  #downloadPendingBytes = 0;
  #downloadSocketPaused = false;
  #pingTimer = null;
  #pingSeq = 0;
  #closeController = new AbortController();
  #activeSyncPromise = null;

  #connected = false;
  #authenticated = false;
  #closed = false;
  #disconnectedEmitted = false;
  #closingPromise = null;
  #bufferPresenceUntilDrained = false;
  #bufferedPresence = [];

  #nodeState = NODE_STATES.ACTIVE;
  #epoch = 0;
  #negotiatedProtocol = PROTOCOL_VERSION;
  #negotiatedAuthMode = null;
  #topologyEd25519Pk = null;
  #nodeEd25519Pk = null;
  #domainId = null;
  #domainRootPk = null;
  #domainEpoch = null;
  #capabilities = [];
  #lastManifest = null;
  #lastPublicTopology = null;
  #lastSocialContext = null;
  #lastDomainContext = null;
  #lastLimits = null;
  #ewmaRttMs = null;
  #lastRttMs = null;
  #freeBytes = null;
  #ewmaUploadBps = null;
  #lastPongAtMs = 0;
  #connectedAtMs = 0;
  #peerCertSha256 = null;

  constructor(options) {
    super();
    const hasSocialAuth = typeof options?.socialAuthProvider === "function";
    if (!options || !options.host || !options.port || !options.expectedCertSha256 || (!options.clusterSecret && !hasSocialAuth)) {
      throw createRelayError(
        "CONNECTION_CONFIG_INVALID",
        "CloudNodeConnection requires host, port, expectedCertSha256, and clusterSecret or socialAuthProvider"
      );
    }
    this.#nodeId = options.nodeId ?? `${options.host}:${options.port}`;
    this.#host = String(options.host);
    this.#port = Number(options.port);
    this.#highBandwidth = Boolean(options.highBandwidth ?? false);
    this.#priority = Number(options.priority ?? 100);
    this.#expectedCertSha256 = String(options.expectedCertSha256).toLowerCase();
    this.#clusterSecret = options.clusterSecret ? String(options.clusterSecret) : "";
    this.#socialAuthProvider = hasSocialAuth ? options.socialAuthProvider : null;
    this.#envelopeCryptoProvider = options.envelopeCryptoProvider ?? null;
    this.#allowV1Fallback = options.allowV1Fallback !== false;
    this.#peerId = String(options.peerId ?? "M_local");
    this.#machineId = String(options.machineId ?? "local");
    this.#role = String(options.role ?? "machine");
    this.#subscribedEntities = Array.isArray(options.subscribedEntities) ? [...options.subscribedEntities] : [];
    this.#accessTokens = options.accessTokens && typeof options.accessTokens === "object"
      ? { ...options.accessTokens }
      : {};
    this.#knownEpoch = Number(options.knownEpoch ?? 0);
    this.#nodeState = options.initialState ?? NODE_STATES.ACTIVE;
    this.#ringStore = options.ringStore ?? null;
    this.#autoRangeSync = options.autoRangeSync !== false;
    this.#connectTimeoutMs = Number(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    this.#handshakeTimeoutMs = Number(options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.#requestTimeoutMs = Number(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.#pingIntervalMs = Number(options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    this.#pingTimeoutMs = Math.max(50, Number(options.pingTimeoutMs ?? 6_000));
    const rawSni = typeof options.servername === "string" ? options.servername.trim() : "";
    // RFC 6066 forbids IP literals in TLS SNI extension.
    this.#servername = rawSni && net.isIP(rawSni) === 0 ? rawSni : null;
    this.#alpnProtocols = Array.isArray(options.alpnProtocols) && options.alpnProtocols.length > 0
      ? options.alpnProtocols.map((p) => String(p))
      : null;
  }

  get nodeId() {
    return this.#nodeId;
  }

  get host() {
    return this.#host;
  }

  get port() {
    return this.#port;
  }

  get highBandwidth() {
    return this.#highBandwidth;
  }

  get priority() {
    return this.#priority;
  }

  get expectedCertSha256() {
    return this.#expectedCertSha256;
  }

  get isConnected() {
    return this.#connected;
  }

  get isAuthenticated() {
    return this.#authenticated;
  }

  get isClosed() {
    return this.#closed;
  }

  get pendingRequestCount() {
    return this.#pendingRequests.size;
  }

  get nodeState() {
    return this.#nodeState;
  }

  get epoch() {
    return this.#epoch;
  }

  get ewmaRttMs() {
    return this.#ewmaRttMs;
  }

  get lastRttMs() {
    return this.#lastRttMs;
  }

  get freeBytes() {
    return this.#freeBytes;
  }

  get ewmaUploadBps() {
    return this.#ewmaUploadBps;
  }

  get lastManifest() {
    return this.#lastManifest;
  }

  get negotiatedProtocol() {
    return this.#negotiatedProtocol;
  }

  get isV2() {
    return this.#negotiatedProtocol === PROTOCOL_VERSION_V2;
  }

  get topologyEd25519Pk() {
    return this.#topologyEd25519Pk;
  }

  get lastPublicTopology() {
    return this.#lastPublicTopology;
  }

  get lastSocialContext() {
    return this.#lastSocialContext;
  }

  get lastLimits() {
    return this.#lastLimits;
  }

  get nodeEd25519Pk() {
    return this.#nodeEd25519Pk;
  }

  get domainId() {
    return this.#domainId;
  }

  get domainRootPk() {
    return this.#domainRootPk;
  }

  get domainEpoch() {
    return this.#domainEpoch;
  }

  get capabilities() {
    return [...this.#capabilities];
  }

  get lastDomainContext() {
    return this.#lastDomainContext;
  }

  get negotiatedAuthMode() {
    return this.#negotiatedAuthMode;
  }

  get isTenantV3() {
    return this.#negotiatedAuthMode === "tenant_ed25519_v3";
  }

  setNodeMetadata({ state, priority, highBandwidth } = {}) {
    if (state) this.#nodeState = state;
    if (priority !== undefined) this.#priority = Number(priority);
    if (highBandwidth !== undefined) this.#highBandwidth = Boolean(highBandwidth);
  }

  applyVerifiedDomainTopology(topology) {
    if (!topology || typeof topology !== "object") return;
    if (topology.domain_id) this.#domainId = String(topology.domain_id);
    if (topology.domain_root_pk) this.#domainRootPk = String(topology.domain_root_pk);
    if (Number.isSafeInteger(topology.epoch)) this.#domainEpoch = topology.epoch;
    if (this.#lastDomainContext && typeof this.#lastDomainContext === "object") {
      this.#lastDomainContext = { ...this.#lastDomainContext, domain_topology: topology };
    }
  }

  getMetrics() {
    return {
      node_id: this.#nodeId,
      host: this.#host,
      port: this.#port,
      state: this.#nodeState,
      epoch: this.#epoch,
      connected: this.#connected,
      authenticated: this.#authenticated,
      protocol: this.#negotiatedProtocol,
      auth_mode: this.#negotiatedAuthMode,
      high_bandwidth: this.#highBandwidth,
      priority: this.#priority,
      ewma_rtt_ms: this.#ewmaRttMs === null ? null : Math.round(this.#ewmaRttMs * 100) / 100,
      last_rtt_ms: this.#lastRttMs === null ? null : Math.round(this.#lastRttMs * 100) / 100,
      ewma_upload_bps: this.#ewmaUploadBps === null ? null : Math.round(this.#ewmaUploadBps),
      free_bytes: this.#freeBytes,
      last_pong_at_ms: this.#lastPongAtMs || null,
      connected_at_ms: this.#connectedAtMs || null,
      cert_sha256: this.#peerCertSha256,
      node_ed25519_pk: this.#nodeEd25519Pk,
      domain_id: this.#domainId,
      domain_root_pk: this.#domainRootPk,
      domain_epoch: this.#domainEpoch,
      capabilities: [...this.#capabilities],
    };
  }

  async connect({ deferAutoRangeSync = false, deferPresenceDrain = false } = {}) {
    if (this.#closed) {
      throw createRelayError("CONNECTION_CLOSED", "Cannot connect a closed CloudNodeConnection");
    }
    if (this.#authenticated) {
      return {
        node_id: this.#nodeId,
        node_state: this.#nodeState,
        epoch: this.#epoch,
        manifest: this.#lastManifest,
        public_topology: this.#lastPublicTopology,
        social_context: this.#lastSocialContext,
      };
    }

    const socialAuth = this.#socialAuthProvider ? await this.#socialAuthProvider({ nodeId: this.#nodeId }) : null;
    const tryV2 = Boolean(
      socialAuth?.device_cert &&
        (typeof socialAuth?.signUserAuth === "function" || typeof socialAuth?.signTenantAuthV3 === "function")
    );

    if (tryV2) {
      const handshakeState = { receivedV2ServerHello: false };
      try {
        return await this.#connectWithProtocol({ deferAutoRangeSync, deferPresenceDrain, useV2: true, socialAuth, handshakeState });
      } catch (err) {
        if (err?.code === "OWNER_KEY_MISMATCH") {
          this.emit("social_auth_mismatch", {
            nodeId: this.#nodeId,
            code: err.code,
            message: err.message,
          });
        }
        // Strictly allow v2 -> v1 fallback ONLY when the remote server rejected the v2 preface BEFORE
        // sending a valid SERVER_HELLO(CAT-RELAY-V2). NEVER silently downgrade on OWNER_KEY_MISMATCH
        // or after confirming the peer speaks v2.
        const canFallbackToV1 =
          this.#allowV1Fallback &&
          Boolean(this.#clusterSecret) &&
          !this.#closed &&
          !handshakeState.receivedV2ServerHello &&
          err?.code !== "OWNER_KEY_MISMATCH" &&
          (err?.code === "CONNECTION_CLOSED" ||
            err?.code === "HANDSHAKE_INVALID_HELLO" ||
            err?.code === "UNSUPPORTED_PROTOCOL" ||
            err?.code === "BAD_PREFACE");
        if (!canFallbackToV1) {
          await this.close();
          throw err;
        }
        // Reset socket & decoder state cleanly before falling back to legacy v1 preamble
        this.#resetTransportForRetry();
      }
    }

    if (!this.#clusterSecret) {
      await this.close();
      throw createRelayError("AUTH_CONFIG_MISSING", "No clusterSecret available for v1 fallback");
    }
    try {
      return await this.#connectWithProtocol({ deferAutoRangeSync, deferPresenceDrain, useV2: false, socialAuth: null });
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  #resetTransportForRetry() {
    this.#stopHeartbeat();
    this.#rejectAllPending(createRelayError("HANDSHAKE_RETRY", "Retrying handshake with v1 fallback"));
    this.#connected = false;
    this.#authenticated = false;
    this.#disconnectedEmitted = false;
    this.#bufferedPresence = [];
    try { this.#tlsSocket?.removeAllListeners?.(); } catch {}
    try { this.#tlsSocket?.destroy?.(); } catch {}
    try { this.#rawSocket?.removeAllListeners?.(); } catch {}
    try { this.#rawSocket?.destroy?.(); } catch {}
    this.#tlsSocket = null;
    this.#rawSocket = null;
    this.#decoder.reset();
  }

  /**
   * Drains any `0x08 PEER_PRESENCE` frames that arrived in the same TLS/TCP chunk as `0x03 AUTH_OK`
   * before callers finished attaching listeners and seeding `AUTH_OK.online_peers`.
   */
  drainBufferedPresence() {
    this.#bufferPresenceUntilDrained = false;
    if (this.#bufferedPresence.length === 0) return [];
    const items = this.#bufferedPresence;
    this.#bufferedPresence = [];
    return items;
  }

  async #connectWithProtocol({
    deferAutoRangeSync,
    deferPresenceDrain = false,
    useV2,
    socialAuth,
    handshakeState = null,
  }) {
    // Buffer any 0x08 PEER_PRESENCE coalesced in the same TLS chunk as 0x03 AUTH_OK until
    // RelayPool finishes #bindConnectionEvents + #seedPresenceFromAuthOk (or until connect returns).
    this.#bufferPresenceUntilDrained = true;
    this.#bufferedPresence = [];
    // Bypass all HTTP_PROXY / HTTPS_PROXY environment variables via raw TCP + direct TLS upgrade without third-party SNI.
    await this.#establishPinnedTls();

    const helloPromise = this.#waitForHandshakeFrame(FRAME_TYPES.SERVER_HELLO, this.#handshakeTimeoutMs);
    this.#tlsSocket.write(useV2 ? WIRE_PREFACE_V2 : WIRE_PREFACE);

    const hello = await helloPromise;
    const expectedProto = useV2 ? PROTOCOL_VERSION_V2 : PROTOCOL_VERSION;
    if (hello.protocol !== expectedProto || typeof hello.challenge !== "string" || !hello.challenge) {
      throw createRelayError("HANDSHAKE_INVALID_HELLO", `Invalid SERVER_HELLO (${hello?.protocol}) from ${this.#nodeId}`);
    }
    if (useV2 && handshakeState) {
      handshakeState.receivedV2ServerHello = true;
    }
    if (hello.node_id) this.#nodeId = hello.node_id;
    if (hello.node_state) this.#nodeState = hello.node_state;
    if (Number.isSafeInteger(hello.epoch)) this.#epoch = hello.epoch;
    if (useV2 && hello.topology_ed25519_pk) this.#topologyEd25519Pk = String(hello.topology_ed25519_pk);
    if (useV2 && hello.node_ed25519_pk) this.#nodeEd25519Pk = String(hello.node_ed25519_pk);
    if (useV2 && hello.domain_id) this.#domainId = String(hello.domain_id);
    if (useV2 && hello.domain_root_pk) this.#domainRootPk = String(hello.domain_root_pk);
    if (useV2 && Number.isSafeInteger(hello.domain_epoch)) this.#domainEpoch = hello.domain_epoch;
    if (useV2 && Array.isArray(hello.capabilities)) this.#capabilities = hello.capabilities.map((c) => String(c));
    if (useV2 && hello.limits) this.#lastLimits = hello.limits;

    const timestampMs = Date.now();
    let authPayload;
    let resolvedAuthMode = "cluster_v1";
    if (useV2) {
      const isOwnerDual = Boolean(this.#clusterSecret);
      const isTenantV3 = !isOwnerDual && socialAuth.auth_mode === "tenant_ed25519_v3";
      const authMode = isOwnerDual ? "owner_dual_v2" : isTenantV3 ? "tenant_ed25519_v3" : "user_ed25519_v2";
      resolvedAuthMode = authMode;

      let deviceSigHex;
      let effectiveDomainId = socialAuth.domain_id || hello.domain_id || null;
      if (isTenantV3) {
        if (typeof socialAuth.signTenantAuthV3 !== "function") {
          throw createRelayError("AUTH_CONFIG_MISSING", "tenant_ed25519_v3 requires socialAuth.signTenantAuthV3");
        }
        if (!effectiveDomainId) {
          throw createRelayError("DOMAIN_NOT_INITIALIZED", `Node ${this.#nodeId} has no initialized domain_id`);
        }
        const enrollSha = socialAuth.device_enroll_token
          ? sha256Hex(Buffer.from(String(socialAuth.device_enroll_token), "utf8"))
          : "";
        deviceSigHex = await socialAuth.signTenantAuthV3({
          challenge: hello.challenge,
          nodeId: this.#nodeId,
          certSha256: this.#peerCertSha256,
          domainId: effectiveDomainId,
          uid: socialAuth.uid,
          deviceId: socialAuth.device_id,
          authMode,
          passOrGrantId: socialAuth.pass_or_grant_id || "",
          enrollTokenSha256: enrollSha,
          timestampMs,
        });
      } else {
        deviceSigHex = await socialAuth.signUserAuth({
          challenge: hello.challenge,
          uid: socialAuth.uid,
          device_id: socialAuth.device_id,
          timestamp_ms: timestampMs,
        });
      }

      let recoverySigHex = socialAuth.recovery_sig_hex || null;
      if (socialAuth.recovery_enroll && !recoverySigHex && typeof socialAuth.signRecoveryEnroll === "function") {
        recoverySigHex = await socialAuth.signRecoveryEnroll({
          challenge: hello.challenge,
          uid: socialAuth.uid,
          device_id: socialAuth.device_id,
          timestamp_ms: timestampMs,
        });
      }
      authPayload = {
        protocol: PROTOCOL_VERSION_V2,
        auth_mode: authMode,
        ...(isTenantV3 ? { auth_sig_version: 3, domain_id: effectiveDomainId } : {}),
        ...(isOwnerDual
          ? {
              peer_id: this.#peerId,
              machine_id: this.#machineId,
              role: this.#role,
              cluster_hmac: computeAuthV2ClusterHmac(this.#clusterSecret, {
                challenge: hello.challenge,
                peer_id: this.#peerId,
                machine_id: this.#machineId,
                role: this.#role,
                timestamp_ms: timestampMs,
              }),
              subscribed_entities: this.#subscribedEntities,
              access_tokens: this.#accessTokens,
            }
          : isTenantV3
            ? {
                machine_id: this.#machineId,
                role: this.#role,
                subscribed_entities: this.#subscribedEntities,
                access_tokens: {},
              }
            : {
                subscribed_entities: [],
                access_tokens: {},
              }),
        timestamp_ms: timestampMs,
        device_cert: socialAuth.device_cert,
        device_sig_hex: deviceSigHex,
        ...(socialAuth.admission_card_b64 ? { admission_card_b64: socialAuth.admission_card_b64 } : {}),
        ...(socialAuth.account_cert ? { account_cert: socialAuth.account_cert } : {}),
        ...(socialAuth.access_pass_a1 ? { access_pass_a1: socialAuth.access_pass_a1 } : {}),
        ...(socialAuth.tenant_grant_cert ? { tenant_grant_cert: socialAuth.tenant_grant_cert } : {}),
        ...(socialAuth.operator_delegation_cert ? { operator_delegation_cert: socialAuth.operator_delegation_cert } : {}),
        ...(socialAuth.device_enroll_token ? { device_enroll_token: socialAuth.device_enroll_token } : {}),
        ...(socialAuth.recovery_enroll ? { recovery_enroll: true } : {}),
        ...(recoverySigHex ? { recovery_sig_hex: recoverySigHex } : {}),
        auto_subscribe_authorized: true,
        known_epoch: this.#knownEpoch,
      };
    } else {
      const hmac = computeAuthHmac(this.#clusterSecret, {
        challenge: hello.challenge,
        peer_id: this.#peerId,
        machine_id: this.#machineId,
        role: this.#role,
        timestamp_ms: timestampMs,
      });
      authPayload = {
        protocol: PROTOCOL_VERSION,
        peer_id: this.#peerId,
        machine_id: this.#machineId,
        role: this.#role,
        timestamp_ms: timestampMs,
        hmac,
        subscribed_entities: this.#subscribedEntities,
        access_tokens: this.#accessTokens,
        known_epoch: this.#knownEpoch,
      };
    }

    const authFrame = encodeJsonFrame(FRAME_TYPES.CLIENT_AUTH, authPayload);
    const authOkPromise = this.#waitForHandshakeFrame(FRAME_TYPES.AUTH_OK, this.#handshakeTimeoutMs);
    this.#tlsSocket.write(authFrame);

    const authOk = await authOkPromise;
    if (!authOk?.ok) {
      throw createRelayError("AUTH_REJECTED", `Authentication rejected by ${this.#nodeId}`);
    }

    this.#negotiatedProtocol = useV2 ? PROTOCOL_VERSION_V2 : PROTOCOL_VERSION;
    this.#negotiatedAuthMode = resolvedAuthMode;
    this.#authenticated = true;
    this.#connectedAtMs = Date.now();
    if (authOk.node_id) this.#nodeId = authOk.node_id;
    if (authOk.node_state) this.#nodeState = authOk.node_state;
    if (Number.isSafeInteger(authOk.epoch)) this.#epoch = authOk.epoch;
    if (authOk.manifest) {
      this.#lastManifest = authOk.manifest;
      this.#knownEpoch = Math.max(this.#knownEpoch, Number(authOk.manifest.epoch ?? 0));
    }
    if (authOk.public_topology) this.#lastPublicTopology = authOk.public_topology;
    if (authOk.social_context) this.#lastSocialContext = authOk.social_context;
    if (authOk.domain_context) {
      this.#lastDomainContext = authOk.domain_context;
      const topo = authOk.domain_context.domain_topology;
      if (topo?.domain_id) this.#domainId = String(topo.domain_id);
      if (topo?.domain_root_pk) this.#domainRootPk = String(topo.domain_root_pk);
      if (Number.isSafeInteger(topo?.epoch)) this.#domainEpoch = topo.epoch;
    }
    if (authOk.limits) this.#lastLimits = authOk.limits;

    this.#startHeartbeat();
    // Immediate initial ping populates real RTT & free_bytes without 25s cold-start delay.
    this.ping().catch(() => {});
    this.emit("authenticated", authOk);

    if (!deferPresenceDrain) {
      for (const p of this.drainBufferedPresence()) {
        this.emit("peer_presence", p);
      }
    }

    if (!deferAutoRangeSync && this.#autoRangeSync && this.#ringStore && (this.#clusterSecret || this.isTenantV3)) {
      this.startBackgroundRangeSync();
    }

    return authOk;
  }

  startBackgroundRangeSync() {
    if (!this.#authenticated || !this.#ringStore || this.#closed) return null;
    this.#activeSyncPromise = this.runRangeSync().catch((err) => {
      if (!this.#closed) {
        this.emit("range_sync_error", err);
      }
    });
    return this.#activeSyncPromise;
  }

  #establishPinnedTls() {
    return new Promise((resolve, reject) => {
      let settled = false;
      let rawSocket = null;
      let tlsSocket = null;

      const onAbort = () => {
        finishReject(createRelayError("CONNECTION_CLOSED", "Connection closed during TLS handshake"));
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#closeController.signal.removeEventListener("abort", onAbort);
        if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
        if (rawSocket && !rawSocket.destroyed) rawSocket.destroy();
        reject(err);
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#closeController.signal.removeEventListener("abort", onAbort);
        resolve();
      };

      const timer = setTimeout(() => {
        finishReject(createRelayError("CONNECT_TIMEOUT", `TLS connect timeout to ${this.#host}:${this.#port}`));
      }, this.#connectTimeoutMs);
      timer.unref?.();

      this.#closeController.signal.addEventListener("abort", onAbort, { once: true });

      rawSocket = net.connect({
        host: this.#host,
        port: this.#port,
        noDelay: true,
        keepAlive: true,
        keepAliveInitialDelay: 15_000,
      });
      this.#rawSocket = rawSocket;

      rawSocket.once("error", (err) => {
        this.#closeController.signal.removeEventListener("abort", onAbort);
        finishReject(createRelayError("TCP_CONNECT_ERROR", `TCP connect failed: ${err.message}`, { cause: err }));
      });

      rawSocket.once("close", () => {
        if (!settled && !tlsSocket) {
          this.#closeController.signal.removeEventListener("abort", onAbort);
          finishReject(createRelayError("CONNECTION_CLOSED", "TCP socket closed before connect"));
        }
      });

      rawSocket.once("connect", () => {
        if (settled || this.#closed) {
          if (!rawSocket.destroyed) rawSocket.destroy();
          return;
        }
        rawSocket.setNoDelay(true);
        // Direct TLS 1.3 upgrade with optional non-IP SNI/ALPN and mandatory strict leaf-DER SHA-256 pinning.
        tlsSocket = tls.connect({
          socket: rawSocket,
          minVersion: "TLSv1.3",
          rejectUnauthorized: false,
          checkServerIdentity: () => undefined,
          ...(this.#servername ? { servername: this.#servername } : {}),
          ...(this.#alpnProtocols ? { ALPNProtocols: this.#alpnProtocols } : {}),
        });
        tlsSocket.setNoDelay?.(true);
        this.#tlsSocket = tlsSocket;

        tlsSocket.once("error", (err) => {
          this.#closeController.signal.removeEventListener("abort", onAbort);
          finishReject(createRelayError("TLS_CONNECT_ERROR", `TLS connect failed: ${err.message}`, { cause: err }));
        });

        tlsSocket.once("close", () => {
          this.#closeController.signal.removeEventListener("abort", onAbort);
          if (!settled) {
            finishReject(createRelayError("CONNECTION_CLOSED", "TLS socket closed before secureConnect"));
          }
        });

        tlsSocket.once("secureConnect", () => {
          this.#closeController.signal.removeEventListener("abort", onAbort);
          if (settled || this.#closed || tlsSocket.destroyed || !rawSocket || rawSocket.destroyed) {
            finishReject(createRelayError("CONNECTION_CLOSED", `TLS socket closed during secureConnect for ${this.#nodeId}`));
            return;
          }
          const peerCert = tlsSocket.getPeerCertificate(false);
          if (!peerCert || !Buffer.isBuffer(peerCert.raw) || peerCert.raw.length === 0) {
            finishReject(createRelayError("CERT_PIN_MISSING", `Peer ${this.#nodeId} presented no leaf certificate`));
            return;
          }
          const actualSha256 = sha256Hex(peerCert.raw);
          this.#peerCertSha256 = actualSha256;
          if (!timingSafeEqualHex(actualSha256, this.#expectedCertSha256)) {
            finishReject(
              createRelayError(
                "CERT_PIN_MISMATCH",
                `Certificate SHA-256 mismatch for ${this.#nodeId}: expected ${this.#expectedCertSha256}, got ${actualSha256}`,
                {
                  nodeId: this.#nodeId,
                  expected: this.#expectedCertSha256,
                  actual: actualSha256,
                }
              )
            );
            return;
          }

          this.#connected = true;
          this.#attachSocketHandlers(tlsSocket);
          finishResolve();
        });
      });
    });
  }

  #emitDisconnectedOnce({ closed, reason = null } = {}) {
    if (this.#disconnectedEmitted) return;
    this.#disconnectedEmitted = true;
    this.emit("disconnected", { nodeId: this.#nodeId, closed, reason });
  }

  #attachSocketHandlers(tlsSocket) {
    tlsSocket.on("data", (chunk) => {
      let frames;
      try {
        frames = this.#decoder.push(chunk);
      } catch (err) {
        this.emit("protocol_error", err);
        this.close({ emitDisconnected: true, reason: "protocol_error" }).catch(() => {});
        return;
      }
      for (const frame of frames) {
        this.#handleFrame(frame);
      }
    });

    tlsSocket.on("error", (err) => {
      if (!this.#closed) {
        this.emit("socket_error", err);
      }
    });

    tlsSocket.on("close", () => {
      const wasConnected = this.#connected || this.#authenticated;
      this.#connected = false;
      this.#authenticated = false;
      this.#stopHeartbeat();
      this.#rejectAllPending(createRelayError("CONNECTION_CLOSED", `Connection closed for ${this.#nodeId}`));
      this.#abortAllDownloads(createRelayError("CONNECTION_CLOSED", `Connection closed for ${this.#nodeId}`));
      if (wasConnected) {
        this.#emitDisconnectedOnce({ closed: this.#closed, reason: "socket_close" });
      }
    });
  }

  #waitForHandshakeFrame(expectedType, timeoutMs) {
    return new Promise((resolve, reject) => {
      const key = `__handshake_${expectedType}`;
      const timer = setTimeout(() => {
        this.#pendingRequests.delete(key);
        reject(createRelayError("HANDSHAKE_TIMEOUT", `Timed out waiting for frame 0x${expectedType.toString(16)}`));
      }, timeoutMs);
      timer.unref?.();
      this.#pendingRequests.set(key, { resolve, reject, timer, expectedType });
    });
  }

  #handleFrame({ frameType, payload }) {
    // Check handshake waiters first.
    const handshakeKey = `__handshake_${frameType}`;
    if (this.#pendingRequests.has(handshakeKey)) {
      const waiter = this.#pendingRequests.get(handshakeKey);
      this.#pendingRequests.delete(handshakeKey);
      clearTimeout(waiter.timer);
      try {
        waiter.resolve(decodeJsonFramePayload(payload));
      } catch (err) {
        waiter.reject(err);
      }
      return;
    }

    if (frameType === FRAME_TYPES.BUNDLE_DOWNLOAD_RES) {
      let decoded;
      try {
        decoded = decodeHybridFramePayload(payload);
      } catch (err) {
        this.emit("protocol_error", err);
        return;
      }
      this.#handleBundleDownloadChunk(decoded.header, decoded.data);
      return;
    }

    if (frameType === FRAME_TYPES.BUNDLE_CHUNK) {
      let decoded;
      try {
        decoded = decodeHybridFramePayload(payload);
      } catch (err) {
        this.emit("protocol_error", err);
        return;
      }
      this.emit("bundle_chunk", decoded);
      return;
    }

    let msg;
    try {
      msg = decodeJsonFramePayload(payload);
    } catch (err) {
      this.emit("protocol_error", err);
      return;
    }

    switch (frameType) {
      case FRAME_TYPES.PONG: {
        const key = `ping_${msg.seq}`;
        this.#resolvePending(key, msg);
        break;
      }
      case FRAME_TYPES.ENVELOPE_ACK:
      case FRAME_TYPES.RANGE_SYNC_RES:
      case FRAME_TYPES.BUNDLE_COMPLETE:
      case FRAME_TYPES.ADMIN_RESULT:
      case FRAME_TYPES.SOCIAL_RESULT:
      case FRAME_TYPES.SUBSCRIPTIONS_ACK:
      case FRAME_TYPES.DOMAIN_RESULT: {
        if (msg.req_id && this.#pendingRequests.has(msg.req_id)) {
          this.#resolvePending(msg.req_id, msg);
        } else {
          this.emit("unsolicited_response", { frameType, msg });
        }
        break;
      }
      case FRAME_TYPES.DOMAIN_TOPOLOGY_UPDATE: {
        // NEVER overwrite local domain metadata before DomainService verifies the signature & anchored root_pk!
        this.emit("domain_topology_update", msg);
        break;
      }
      case FRAME_TYPES.DOMAIN_EVENT: {
        this.emit("domain_event", msg);
        break;
      }
      case FRAME_TYPES.PUBLIC_TOPOLOGY_UPDATE: {
        this.#lastPublicTopology = msg;
        if (Number.isSafeInteger(msg.epoch)) {
          this.#epoch = Math.max(this.#epoch, msg.epoch);
        }
        this.emit("public_topology_update", msg);
        break;
      }
      case FRAME_TYPES.SOCIAL_EVENT: {
        this.emit("social_event", msg);
        break;
      }
      case FRAME_TYPES.ERROR_FRAME: {
        const err = createRelayError(msg.code ?? "REMOTE_ERROR", msg.message ?? "Remote server error", {
          nodeId: this.#nodeId,
          reqId: msg.req_id,
        });
        if (msg.req_id && this.#pendingRequests.has(msg.req_id)) {
          this.#rejectPending(msg.req_id, err);
        } else if (this.#pendingRequests.has(`__handshake_${FRAME_TYPES.AUTH_OK}`)) {
          this.#rejectPending(`__handshake_${FRAME_TYPES.AUTH_OK}`, err);
        } else if (msg.req_id && this.#activeDownloads.has(msg.req_id)) {
          const dl = this.#activeDownloads.get(msg.req_id);
          dl.fail(err);
        } else {
          this.emit("remote_error", err);
        }
        break;
      }
      case FRAME_TYPES.TOPOLOGY_UPDATE: {
        if (Number.isSafeInteger(msg.epoch)) {
          this.#epoch = Math.max(this.#epoch, msg.epoch);
          this.#knownEpoch = Math.max(this.#knownEpoch, msg.epoch);
        }
        this.#lastManifest = msg;
        this.emit("topology_update", msg);
        break;
      }
      case FRAME_TYPES.DRAIN_NOTICE: {
        if (msg.node_state) {
          this.#nodeState = msg.node_state;
        } else {
          this.#nodeState = NODE_STATES.DRAINING;
        }
        if (Number.isSafeInteger(msg.epoch)) {
          this.#epoch = Math.max(this.#epoch, msg.epoch);
        }
        this.emit("drain_notice", msg);
        break;
      }
      case FRAME_TYPES.PEER_PRESENCE: {
        if (this.#bufferPresenceUntilDrained) {
          if (this.#bufferedPresence.length < 512) {
            this.#bufferedPresence.push(msg);
          }
          break;
        }
        this.emit("peer_presence", msg);
        break;
      }
      case FRAME_TYPES.RELAY_ENVELOPE: {
        this.emit("envelope", msg);
        break;
      }
      case FRAME_TYPES.STATE_TRACK_UPDATE: {
        this.emit("state_track", msg);
        break;
      }
      case FRAME_TYPES.PING: {
        // Respond to server-initiated ping if ever received.
        this.#writeFrameSafe(FRAME_TYPES.PONG, {
          seq: msg.seq,
          client_ts_ms: msg.client_ts_ms,
          server_ts_ms: Date.now(),
          node_state: this.#nodeState,
          free_bytes: 0,
        });
        break;
      }
      default: {
        this.emit("unknown_frame", { frameType, msg });
      }
    }
  }

  #resolvePending(key, value) {
    const entry = this.#pendingRequests.get(key);
    if (!entry) return;
    this.#pendingRequests.delete(key);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    entry.resolve(value);
    if (this.#pendingRequests.size === 0) {
      this.emit("pending_drained");
    }
  }

  #rejectPending(key, err) {
    const entry = this.#pendingRequests.get(key);
    if (!entry) return;
    this.#pendingRequests.delete(key);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    entry.reject(err);
    if (this.#pendingRequests.size === 0) {
      this.emit("pending_drained");
    }
  }

  #rejectAllPending(err) {
    for (const [key, entry] of this.#pendingRequests.entries()) {
      this.#pendingRequests.delete(key);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.reject(err);
    }
  }

  #abortAllDownloads(err) {
    for (const dl of [...this.#activeDownloads.values()]) {
      dl.fail(err);
    }
  }

  #registerRequest(key, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (!this.#connected || !this.#tlsSocket || this.#tlsSocket.destroyed) {
        reject(createRelayError("CONNECTION_CLOSED", `Node ${this.#nodeId} is not connected`));
        return;
      }
      if (signal?.aborted) {
        reject(signal.reason ?? createRelayError("ABORT_ERR", "Request aborted"));
        return;
      }
      const timer = setTimeout(() => {
        this.#rejectPending(
          key,
          createRelayError("REQUEST_TIMEOUT", `Request ${key} to ${this.#nodeId} timed out after ${timeoutMs}ms`, {
            nodeId: this.#nodeId,
            reqId: key,
          })
        );
      }, timeoutMs);

      let onAbort = null;
      if (signal) {
        onAbort = () => {
          this.#rejectPending(key, signal.reason ?? createRelayError("ABORT_ERR", "Request aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.#pendingRequests.set(key, { resolve, reject, timer, signal, onAbort });
    });
  }

  #writeFrameSafe(frameType, payloadObj) {
    if (!this.#tlsSocket || this.#tlsSocket.destroyed || !this.#tlsSocket.writable) {
      throw createRelayError("CONNECTION_CLOSED", `Node ${this.#nodeId} socket is closed`);
    }
    const frame = encodeJsonFrame(frameType, payloadObj);
    this.#tlsSocket.write(frame);
  }

  #sendJsonRequest(key, frameType, payloadObj, timeoutMs, signal) {
    let encoded;
    try {
      if (!this.#tlsSocket || this.#tlsSocket.destroyed || !this.#tlsSocket.writable) {
        return Promise.reject(createRelayError("CONNECTION_CLOSED", `Node ${this.#nodeId} socket is closed`));
      }
      encoded = encodeJsonFrame(frameType, payloadObj);
    } catch (err) {
      return Promise.reject(err);
    }
    const pending = this.#registerRequest(key, timeoutMs, signal);
    try {
      this.#tlsSocket.write(encoded);
    } catch (err) {
      this.#rejectPending(key, err);
    }
    return pending;
  }

  #startHeartbeat() {
    this.#stopHeartbeat();
    if (!Number.isFinite(this.#pingIntervalMs) || this.#pingIntervalMs <= 0) return;
    let consecutivePingFailures = 0;
    this.#pingTimer = setInterval(() => {
      if (!this.#authenticated || this.#closed) return;
      this.ping({ timeoutMs: this.#pingTimeoutMs })
        .then(() => {
          consecutivePingFailures = 0;
        })
        .catch(() => {
          consecutivePingFailures += 1;
          if (consecutivePingFailures >= 2 && !this.#closed) {
            this.close({ emitDisconnected: true, reason: "heartbeat_timeout" }).catch(() => {});
          }
        });
    }, this.#pingIntervalMs);
    this.#pingTimer.unref?.();
  }

  #stopHeartbeat() {
    if (this.#pingTimer) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
  }

  #recordRtt(rttMs) {
    const sample = Math.max(0.1, Number(rttMs));
    this.#lastRttMs = sample;
    this.#ewmaRttMs = this.#ewmaRttMs === null ? sample : this.#ewmaRttMs * 0.7 + sample * 0.3;
  }

  #recordUploadBps(bytes, durationMs) {
    if (bytes <= 0 || durationMs <= 0) return;
    const bps = (bytes / durationMs) * 1000;
    this.#ewmaUploadBps = this.#ewmaUploadBps === null ? bps : this.#ewmaUploadBps * 0.6 + bps * 0.4;
  }

  async ping({ timeoutMs = this.#pingTimeoutMs, signal } = {}) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    const seq = ++this.#pingSeq;
    const sentAt = Date.now();
    const key = `ping_${seq}`;
    const pong = await this.#sendJsonRequest(key, FRAME_TYPES.PING, { seq, client_ts_ms: sentAt }, timeoutMs, signal);
    const rttMs = Math.max(0.1, Date.now() - sentAt);
    this.#recordRtt(rttMs);
    this.#lastPongAtMs = Date.now();
    if (pong.node_state) this.#nodeState = pong.node_state;
    if (Number.isFinite(Number(pong.free_bytes))) {
      this.#freeBytes = Number(pong.free_bytes);
    }
    this.emit("pong", { nodeId: this.#nodeId, rttMs, pong });
    return { rttMs, pong };
  }

  async sendEnvelope(envelope, { timeoutMs = this.#requestTimeoutMs, signal } = {}) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    const reqId = envelope.req_id ?? makeReqId("env");
    const wireEnvelope = { ...envelope, req_id: reqId };
    const startedAt = Date.now();
    const ack = await this.#sendJsonRequest(reqId, FRAME_TYPES.RELAY_ENVELOPE, wireEnvelope, timeoutMs, signal);
    this.#recordRtt(Date.now() - startedAt);
    if (ack.status === "REJECTED") {
      const code = ack.error_code ?? "ENVELOPE_REJECTED";
      if (code === "NODE_DRAINING") {
        this.#nodeState = NODE_STATES.DRAINING;
      }
      throw createRelayError(code, ack.error_message ?? `Envelope rejected by ${this.#nodeId}: ${code}`, {
        nodeId: this.#nodeId,
        ack,
      });
    }
    return ack;
  }

  sendStateUpdate(stateUpdate) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    this.#writeFrameSafe(FRAME_TYPES.STATE_TRACK_UPDATE, stateUpdate);
  }

  async sendRangeSyncReq(reqPayload, { timeoutMs = 15_000, signal } = {}) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    const reqId = reqPayload.req_id ?? makeReqId("rsync");
    const wireReq = { ...reqPayload, req_id: reqId };
    return await this.#sendJsonRequest(reqId, FRAME_TYPES.RANGE_SYNC_REQ, wireReq, timeoutMs, signal);
  }

  async runRangeSync({
    entities = this.#subscribedEntities,
    includeOutboundBackfill = true,
    namespace = null,
    timeoutMs = 15_000,
    signal,
  } = {}) {
    if (!this.#ringStore) {
      throw createRelayError("RING_STORE_REQUIRED", "Range sync requires a ringStore instance");
    }
    const combinedSignal = signal
      ? AbortSignal.any([this.#closeController.signal, signal])
      : this.#closeController.signal;

    const effectiveNamespace = namespace ?? (this.isTenantV3 ? "tenant" : null);
    const result = await runRangeSync({
      connection: this,
      ringStore: this.#ringStore,
      entities,
      selfPeerId: this.#peerId,
      clusterSecret: this.#clusterSecret,
      envelopeCryptoProvider: this.#envelopeCryptoProvider,
      namespace: effectiveNamespace,
      includeOutboundBackfill,
      timeoutMs,
      signal: combinedSignal,
      onEnvelopeFetched: (env, stored) => this.emit("envelope", env, stored),
      onStateFetched: (st, stateRes) => this.emit("state_track", st, stateRes),
    });
    this.emit("range_sync_complete", { nodeId: this.#nodeId, ...result });
    return result;
  }

  async sendAdminControl(action, params = {}, { timeoutMs = 30_000, signal } = {}) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    const reqId = makeReqId("adm");
    const payload = {
      req_id: reqId,
      action,
      ...params,
      params,
    };
    const res = await this.#sendJsonRequest(reqId, FRAME_TYPES.ADMIN_CONTROL, payload, timeoutMs, signal);
    if (!res.ok) {
      throw createRelayError(
        res.error_code ?? "ADMIN_CONTROL_FAILED",
        res.error_message ?? `Admin control ${action} failed on ${this.#nodeId}`,
        { nodeId: this.#nodeId, response: res }
      );
    }
    const data = res.data ?? res.result ?? null;
    if (res.manifest) {
      this.#lastManifest = res.manifest;
      if (Number.isSafeInteger(res.manifest.epoch)) {
        this.#epoch = Math.max(this.#epoch, res.manifest.epoch);
      }
      this.emit("topology_update", res.manifest);
    }
    return { ...res, data };
  }

  async sendSocialControl(action, params = {}, { timeoutMs = 15_000, signal } = {}) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    if (!this.isV2) {
      throw createRelayError("SOCIAL_V2_UNSUPPORTED", `Node ${this.#nodeId} is connected on ${this.#negotiatedProtocol}`);
    }
    const reqId = makeReqId("soc");
    const res = await this.#sendJsonRequest(
      reqId,
      FRAME_TYPES.SOCIAL_CONTROL,
      { req_id: reqId, action, params },
      timeoutMs,
      signal
    );
    if (!res?.ok) {
      throw createRelayError(
        res?.error_code ?? "SOCIAL_CONTROL_FAILED",
        res?.error_message ?? `Social control ${action} failed on ${this.#nodeId}`,
        { nodeId: this.#nodeId, response: res }
      );
    }
    return { ...res, node_id: this.#nodeId, data: res.data ?? null };
  }

  async sendDomainControl(action, params = {}, { timeoutMs = 15_000, signal } = {}) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    if (!this.isV2) {
      throw createRelayError("DOMAIN_V3_UNSUPPORTED", `Node ${this.#nodeId} is connected on ${this.#negotiatedProtocol}`);
    }
    const reqId = makeReqId("dctl");
    const res = await this.#sendJsonRequest(
      reqId,
      FRAME_TYPES.DOMAIN_CONTROL,
      { req_id: reqId, action, params },
      timeoutMs,
      signal
    );
    if (!res?.ok) {
      throw createRelayError(
        res?.error_code ?? "DOMAIN_CONTROL_FAILED",
        res?.error_message ?? `Domain control ${action} failed on ${this.#nodeId}`,
        { nodeId: this.#nodeId, response: res, data: res?.data ?? null }
      );
    }
    return { ...res, node_id: this.#nodeId, data: res.data ?? null };
  }

  async updateSocialSubscriptions({ add = [], remove = [] } = {}, { timeoutMs = 10_000, signal } = {}) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    if (!this.isV2) {
      throw createRelayError("SOCIAL_V2_UNSUPPORTED", `Node ${this.#nodeId} is connected on ${this.#negotiatedProtocol}`);
    }
    const reqId = makeReqId("sub");
    return await this.#sendJsonRequest(
      reqId,
      FRAME_TYPES.SUBSCRIPTIONS_UPDATE,
      { req_id: reqId, add, remove },
      timeoutMs,
      signal
    );
  }

  async uploadBundleFile({
    bundleId,
    bundlePath,
    bundleSha256,
    totalBytes,
    targetEntity,
    expectedReceivers = [],
    accessToken = undefined,
    namespace = null,
    ttlSec = 172_800,
    timeoutMs = undefined,
    idleTimeoutMs = 45_000,
    initTimeoutMs = undefined,
    finishTimeoutMs = undefined,
    chunkBytes = BUNDLE_UPLOAD_CHUNK_BYTES,
    signal,
  }) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    const effectiveTotalTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Number(timeoutMs)
      : computeDynamicBundleTimeoutMs(totalBytes);
    const effectiveIdleTimeoutMs = Math.max(
      1_000,
      Math.min(
        effectiveTotalTimeoutMs,
        Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? Number(idleTimeoutMs) : 45_000
      )
    );
    const effectiveChunkBytes = Math.max(
      BUNDLE_CHUNK_BYTES,
      Math.min(1024 * 1024, Number.isSafeInteger(chunkBytes) ? chunkBytes : BUNDLE_UPLOAD_CHUNK_BYTES)
    );
    const effectiveInitTimeoutMs = Number.isFinite(initTimeoutMs) && initTimeoutMs > 0
      ? Math.max(1_000, Math.min(effectiveTotalTimeoutMs, Number(initTimeoutMs)))
      : Math.max(1_000, Math.min(effectiveTotalTimeoutMs, 60_000));
    const effectiveFinishTimeoutMs = Number.isFinite(finishTimeoutMs) && finishTimeoutMs > 0
      ? Math.max(1_000, Math.min(effectiveTotalTimeoutMs, Number(finishTimeoutMs)))
      : Math.max(1_000, Math.min(effectiveTotalTimeoutMs, Math.max(60_000, effectiveIdleTimeoutMs, Math.min(effectiveTotalTimeoutMs, 180_000))));

    const idleController = new AbortController();
    const totalController = new AbortController();
    const signalParts = [this.#closeController.signal, idleController.signal, totalController.signal];
    if (signal) signalParts.push(signal);
    const combinedSignal = AbortSignal.any(signalParts);
    combinedSignal.throwIfAborted();

    let totalTimer = setTimeout(() => {
      totalController.abort(
        createRelayError("BUNDLE_UPLOAD_TIMEOUT", `Bundle upload ${bundleId} exceeded ${effectiveTotalTimeoutMs}ms`)
      );
      if (!signal?.aborted) {
        // Tear down zombie/blackholed TLS socket even if totalTimer fired before finish/init timers.
        void this.close({ emitDisconnected: true, reason: "upload_total_timeout" }).catch(() => {});
      }
    }, effectiveTotalTimeoutMs);
    totalTimer.unref?.();

    let idleTimer = null;
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdleTimer = () => {
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        const stallErr = createRelayError(
          "BUNDLE_UPLOAD_STALLED",
          `Bundle upload ${bundleId} made no socket progress for ${effectiveIdleTimeoutMs}ms`
        );
        idleController.abort(stallErr);
        // Proactively tear down stalled/blackholed TLS socket so pool reconnects cleanly.
        void this.close({ emitDisconnected: true, reason: "upload_stalled" }).catch(() => {});
      }, effectiveIdleTimeoutMs);
      idleTimer.unref?.();
    };

    try {
      const initReqId = makeReqId("binit");
      let initRes;
      try {
        initRes = await this.#sendJsonRequest(
          initReqId,
          FRAME_TYPES.BUNDLE_UPLOAD_INIT,
          {
            req_id: initReqId,
            bundle_id: bundleId,
            bundle_sha256: bundleSha256,
            total_bytes: totalBytes,
            target_entity: targetEntity,
            expected_receivers: expectedReceivers,
            ttl_sec: ttlSec,
            ...(accessToken ? { access_token: accessToken } : {}),
            ...(namespace ? { namespace } : {}),
          },
          effectiveInitTimeoutMs,
          combinedSignal,
        );
      } catch (err) {
        if (err?.code === "REQUEST_TIMEOUT" && !signal?.aborted) {
          void this.close({ emitDisconnected: true, reason: "upload_init_timeout" }).catch(() => {});
        }
        throw err;
      }

      if (initRes.status === "ALREADY_EXISTS") {
        return { ...initRes, node_id: this.#nodeId, skippedUpload: true };
      }
      if (initRes.status !== "READY_TO_STREAM") {
        throw createRelayError(
          initRes.error_code ?? "BUNDLE_INIT_REJECTED",
          initRes.error_message ?? `Unexpected bundle init status: ${initRes.status}`
        );
      }

      const startedAt = Date.now();
      const handle = await fs.open(bundlePath, "r");
      const chunkBuf = Buffer.allocUnsafe(effectiveChunkBytes);
      let offset = 0;

      try {
        resetIdleTimer();
        while (offset < totalBytes) {
          combinedSignal.throwIfAborted();
          const toRead = Math.min(effectiveChunkBytes, totalBytes - offset);
          const { bytesRead } = await handle.read(chunkBuf, 0, toRead, offset);
          if (bytesRead <= 0) {
            throw createRelayError("BUNDLE_READ_EOF", `Unexpected EOF reading ${bundlePath} at ${offset}`);
          }
          const frame = encodeHybridFrame(
            FRAME_TYPES.BUNDLE_CHUNK,
            { bundle_id: bundleId, offset, ...(namespace ? { namespace } : {}) },
            chunkBuf.subarray(0, bytesRead)
          );
          await writeChunkWithBackpressure(this.#tlsSocket, frame, combinedSignal);
          offset += bytesRead;
          resetIdleTimer();
        }
      } finally {
        clearIdleTimer();
        await handle.close();
      }

      const finishReqId = makeReqId("bfin");
      let finishRes;
      try {
        finishRes = await this.#sendJsonRequest(
          finishReqId,
          FRAME_TYPES.BUNDLE_COMPLETE,
          {
            req_id: finishReqId,
            bundle_id: bundleId,
            finish: true,
            ...(namespace ? { namespace } : {}),
          },
          effectiveFinishTimeoutMs,
          combinedSignal,
        );
      } catch (err) {
        if (err?.code === "REQUEST_TIMEOUT" && !signal?.aborted) {
          // Blackholed TCP buffers can accept a small bundle without triggering idle backpressure,
          // then hang waiting for BUNDLE_COMPLETE; tear down the dead socket so the pool reconnects cleanly.
          void this.close({ emitDisconnected: true, reason: "upload_finish_timeout" }).catch(() => {});
        }
        throw err;
      }
      if (finishRes.status !== "STORED" && finishRes.status !== "ALREADY_EXISTS") {
        throw createRelayError(
          finishRes.error_code ?? "BUNDLE_FINISH_FAILED",
          finishRes.error_message ?? `Unexpected bundle finish status: ${finishRes.status}`
        );
      }

      this.#recordUploadBps(totalBytes, Math.max(1, Date.now() - startedAt));
      return { ...finishRes, node_id: this.#nodeId, skippedUpload: false };
    } finally {
      clearIdleTimer();
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
    }
  }

  #updateDownloadBackpressure(deltaBytes) {
    const DOWNLOAD_HIGH_WATER_BYTES = 2 * 1024 * 1024;
    const DOWNLOAD_LOW_WATER_BYTES = 512 * 1024;
    this.#downloadPendingBytes = Math.max(0, this.#downloadPendingBytes + deltaBytes);
    if (
      !this.#downloadSocketPaused &&
      this.#downloadPendingBytes >= DOWNLOAD_HIGH_WATER_BYTES &&
      this.#tlsSocket &&
      typeof this.#tlsSocket.pause === "function"
    ) {
      this.#downloadSocketPaused = true;
      try {
        this.#tlsSocket.pause();
      } catch {}
    } else if (this.#downloadSocketPaused && this.#downloadPendingBytes <= DOWNLOAD_LOW_WATER_BYTES) {
      this.#downloadSocketPaused = false;
      try {
        this.#tlsSocket?.resume?.();
      } catch {}
    }
  }

  async downloadBundleFile({
    bundleId,
    outFilePath,
    offset = 0,
    expectedSha256 = null,
    namespace = null,
    timeoutMs = 30_000,
    signal,
  }) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    const combinedSignal = signal
      ? AbortSignal.any([this.#closeController.signal, signal])
      : this.#closeController.signal;
    combinedSignal.throwIfAborted();

    const reqId = makeReqId("bdl");
    const partPath = `${outFilePath}.${reqId}.part`;
    const handle = await fs.open(partPath, "wx", 0o600);
    const hasher = crypto.createHash("sha256");

    return await new Promise((resolve, reject) => {
      let finished = false;
      let expectedOffset = offset;
      let receivedBytes = 0;
      let localPendingBytes = 0;
      let handleClosed = false;
      let writeChain = Promise.resolve();
      let idleTimer = null;

      const releaseLocalPending = () => {
        if (localPendingBytes > 0) {
          const delta = -localPendingBytes;
          localPendingBytes = 0;
          this.#updateDownloadBackpressure(delta);
        }
      };

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          fail(createRelayError("BUNDLE_DOWNLOAD_TIMEOUT", `Bundle download ${bundleId} stalled`));
        }, timeoutMs);
        idleTimer.unref?.();
      };

      const cleanupListeners = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        this.#activeDownloads.delete(reqId);
        combinedSignal.removeEventListener("abort", onAbort);
        releaseLocalPending();
      };

      const fail = (err) => {
        if (finished) return;
        finished = true;
        cleanupListeners();
        writeChain
          .catch(() => {})
          .finally(async () => {
            if (!handleClosed) {
              handleClosed = true;
              await handle.close().catch(() => {});
            }
            await fs.unlink(partPath).catch(() => {});
            reject(err);
          });
      };

      const onAbort = () => {
        fail(combinedSignal.reason ?? createRelayError("ABORT_ERR", "Bundle download aborted"));
      };
      combinedSignal.addEventListener("abort", onAbort, { once: true });

      const onChunk = (header, data) => {
        if (finished) return;
        resetIdleTimer();
        const chunkLen = data?.length ?? 0;
        if (chunkLen > 0) {
          localPendingBytes += chunkLen;
          this.#updateDownloadBackpressure(chunkLen);
        }
        writeChain = writeChain.then(async () => {
          try {
            if (finished) return;
            if (header.offset !== expectedOffset) {
              throw createRelayError(
                "BUNDLE_OFFSET_MISMATCH",
                `Expected bundle offset ${expectedOffset}, got ${header.offset}`
              );
            }
            if (chunkLen > 0) {
              let written = 0;
              while (written < chunkLen) {
                const { bytesWritten } = await handle.write(data, written, chunkLen - written, null);
                if (!bytesWritten) throw createRelayError("BUNDLE_WRITE_FAILED", "No progress writing bundle chunk");
                written += bytesWritten;
              }
              hasher.update(data);
              expectedOffset += chunkLen;
              receivedBytes += chunkLen;
            }
            if (header.eof) {
              if (Number.isSafeInteger(header.total_bytes) && expectedOffset !== header.total_bytes) {
                throw createRelayError(
                  "BUNDLE_SIZE_MISMATCH",
                  `Downloaded bundle size ${expectedOffset} !== declared ${header.total_bytes}`
                );
              }
              const actualSha256 = hasher.digest("hex");
              if (expectedSha256 && !timingSafeEqualHex(actualSha256, expectedSha256)) {
                throw createRelayError(
                  "BUNDLE_SHA256_MISMATCH",
                  `Downloaded bundle SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`
                );
              }
              if (finished) return;
              await handle.sync();
              handleClosed = true;
              await handle.close();
              if (finished) {
                await fs.unlink(partPath).catch(() => {});
                return;
              }
              finished = true;
              cleanupListeners();
              try {
                await fs.rename(partPath, outFilePath);
              } catch (renameErr) {
                await fs.unlink(partPath).catch(() => {});
                reject(renameErr);
                return;
              }
              resolve({
                bundleId,
                outFilePath,
                totalBytes: receivedBytes,
                sha256: actualSha256,
                nodeId: this.#nodeId,
              });
            }
          } finally {
            if (chunkLen > 0 && localPendingBytes > 0) {
              const dec = Math.min(chunkLen, localPendingBytes);
              localPendingBytes -= dec;
              this.#updateDownloadBackpressure(-dec);
            }
          }
        });
        writeChain.catch(fail);
      };

      this.#activeDownloads.set(reqId, { onChunk, fail });
      resetIdleTimer();

      try {
        this.#writeFrameSafe(FRAME_TYPES.BUNDLE_DOWNLOAD_REQ, {
          req_id: reqId,
          bundle_id: bundleId,
          offset,
          ...(namespace ? { namespace } : {}),
        });
      } catch (err) {
        fail(err);
      }
    });
  }

  #handleBundleDownloadChunk(header, data) {
    const dl = this.#activeDownloads.get(header?.req_id);
    if (!dl) return;
    dl.onChunk(header, data);
  }

  sendBundleReleaseAck({ bundleId, receiverPeer = this.#peerId, namespace = null }) {
    if (!this.#authenticated) {
      throw createRelayError("NOT_AUTHENTICATED", `Node ${this.#nodeId} is not authenticated`);
    }
    this.#writeFrameSafe(FRAME_TYPES.BUNDLE_RELEASE_ACK, {
      bundle_id: bundleId,
      receiver_peer: receiverPeer,
      ...(namespace ? { namespace } : {}),
    });
  }

  async drainAndClose({ graceMs = 1_500 } = {}) {
    if (this.#closed || this.#closingPromise) return this.close();
    this.#stopHeartbeat();
    if (this.#pendingRequests.size > 0 && this.#connected) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.off("pending_drained", finish);
          this.off("disconnected", finish);
          this.#closeController.signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, graceMs);
        this.once("pending_drained", finish);
        this.once("disconnected", finish);
        this.#closeController.signal.addEventListener("abort", finish, { once: true });
      });
    }
    return this.close();
  }

  async close({ emitDisconnected = false, reason = null } = {}) {
    if (this.#closingPromise) return this.#closingPromise;
    const wasConnected = this.#connected || this.#authenticated;
    this.#closed = true;
    this.#connected = false;
    this.#authenticated = false;
    if (emitDisconnected && wasConnected) {
      this.#emitDisconnectedOnce({ closed: false, reason: reason ?? "internal_drop" });
    }

    this.#closingPromise = (async () => {
      this.#stopHeartbeat();
      this.#closeController.abort(createRelayError("CONNECTION_CLOSED", `Closed connection to ${this.#nodeId}`));
      this.#rejectAllPending(createRelayError("CONNECTION_CLOSED", `Closed connection to ${this.#nodeId}`));
      this.#abortAllDownloads(createRelayError("CONNECTION_CLOSED", `Closed connection to ${this.#nodeId}`));

      const sockets = [this.#tlsSocket, this.#rawSocket].filter(Boolean);
      const waitClosed = sockets.map((sock) => {
        if (sock.destroyed) return Promise.resolve();
        return new Promise((resolve) => {
          const fallback = setTimeout(resolve, 200);
          sock.once("close", () => {
            clearTimeout(fallback);
            resolve();
          });
          sock.destroy();
        });
      });

      await Promise.allSettled(waitClosed);
      if (this.#activeSyncPromise) {
        await this.#activeSyncPromise.catch(() => {});
        this.#activeSyncPromise = null;
      }
      this.#tlsSocket = null;
      this.#rawSocket = null;
      this.#decoder.reset();
    })();

    return this.#closingPromise;
  }
}
