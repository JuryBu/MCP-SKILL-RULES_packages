import crypto from "node:crypto";
import { ORIGIN_KINDS } from "../protocol.mjs";
import { CATLINK_OWNER_ENTITY, computeSyncProofV2 } from "../catlink-rpc.mjs";
import { RemoteTunnelClient } from "../remote-tunnel.mjs";
import {
  ADB_PAIR_CODE_RE,
  DEFAULT_ADB_CONNECT_TIMEOUT_MS,
  DEFAULT_ADB_PAIR_TIMEOUT_MS,
  redactPairCode,
  resolveAdbBinary,
  runAdbConnectProbe,
  runAdbDisconnectBestEffort,
  runAdbPairAndConnect,
} from "./adb-host-exec.mjs";

export const MAX_ACTIVE_ADB_SESSIONS = 4;
export const MAX_RETAINED_SESSIONS = 24;
export const DEFAULT_DURATION_SEC = 900; // 15 minutes
export const MIN_DURATION_SEC = 60;
export const MAX_DURATION_SEC = 3600;
export const APPROVAL_TICKET_TTL_SEC = 180;
export const CATLINK_OP_ADB_AUTH_REQUEST = "catlink_adb_auth_request";
export const CATLINK_OP_ADB_REVOKED = "catlink_adb_revoked";

const DEFAULT_APPROVAL_TIMEOUT_MS = 180_000;
const MAX_APPROVAL_TIMEOUT_MS = 300_000; // 5 minutes
const DEFAULT_PAIR_TIMEOUT_MS = 20_000;
const MAX_REMOTE_SESSION_ROUTES = 64;
const DEFAULT_REMOTE_ROUTE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_REMOTE_ROUTE_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 10_000;
const REQUEST_RATE_LIMIT_MAX = 20;
const RESPOND_RATE_LIMIT_MAX = 40;
const REVOKE_RATE_LIMIT_MAX = 30;
const UPGRADE_RATE_LIMIT_MAX = 20;
const UPGRADE_CLOSED_GRACE_MS = 180_000;

const ACTIVE_STATUSES = new Set(["pending_approval", "approved_connecting", "active"]);
const TERMINAL_STATUSES = new Set(["denied", "expired", "revoked", "failed", "closed"]);
const ALLOWED_ADB_MODES = new Set(["connect", "pair"]);
const ALLOWED_DECISIONS = new Set(["approved", "denied"]);
const ADB_SESSION_ID_RE = /^adb_[a-z0-9_]{6,64}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const STRICT_DIGITS_RE = /^\d+$/;
const NOTIFY_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ALLOWED_NOTIFY_HOSTS = new Set(["antigravity", "codex", "windsurf"]);
const PHONE_TICKET_SOURCES = new Set(["lan_tls", "remote_rpc"]);

function clampedFiniteInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeShortToken(raw, maxLen = 64) {
  return String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._:-]+/g, "_")
    .slice(0, maxLen);
}

function sanitizeFreeText(raw, maxLen = 160) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function parseOptionalPort(raw) {
  if (raw === undefined || raw === null) {
    return { present: false, valid: true, port: null };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return { present: false, valid: true, port: null };
    }
    if (!STRICT_DIGITS_RE.test(trimmed)) {
      return { present: true, valid: false, port: null };
    }
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      return { present: true, valid: false, port: null };
    }
    return { present: true, valid: true, port: n };
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 1024 || raw > 65535) {
      return { present: true, valid: false, port: null };
    }
    return { present: true, valid: true, port: raw };
  }
  return { present: true, valid: false, port: null };
}

function parseOptionalPositiveInt(raw) {
  if (raw === undefined || raw === null) {
    return { present: false, valid: true, value: null };
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      return { present: true, valid: false, value: null };
    }
    return { present: true, valid: true, value: raw };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!STRICT_DIGITS_RE.test(trimmed)) {
      return { present: true, valid: false, value: null };
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { present: true, valid: false, value: null };
    }
    return { present: true, valid: true, value: n };
  }
  return { present: true, valid: false, value: null };
}

function parseOptionalNotifyTarget(raw, defaultMachineId) {
  if (raw === undefined || raw === null) {
    return { present: false, valid: true, target: null, error: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { present: true, valid: false, target: null, error: "notify_target must be an object" };
  }
  const rawConvId = raw.conversation_id;
  if (typeof rawConvId !== "string") {
    return { present: true, valid: false, target: null, error: "notify_target.conversation_id must be a non-empty string" };
  }
  const convId = rawConvId.trim();
  if (!convId || convId === "*" || convId.length > 256 || /[\u0000-\u001f\u007f]/.test(convId)) {
    return { present: true, valid: false, target: null, error: "notify_target.conversation_id is invalid" };
  }

  let host = "antigravity";
  if (raw.host !== undefined && raw.host !== null && raw.host !== "") {
    if (typeof raw.host !== "string") {
      return { present: true, valid: false, target: null, error: "notify_target.host must be a string" };
    }
    const cleanHost = raw.host.trim().toLowerCase();
    if (!ALLOWED_NOTIFY_HOSTS.has(cleanHost)) {
      return {
        present: true,
        valid: false,
        target: null,
        error: "notify_target.host must be one of 'antigravity', 'codex', or 'windsurf'",
      };
    }
    host = cleanHost;
  }

  let surface = "desktop";
  if (raw.surface !== undefined && raw.surface !== null && raw.surface !== "") {
    if (typeof raw.surface !== "string") {
      return { present: true, valid: false, target: null, error: "notify_target.surface must be a string" };
    }
    const cleanSurface = raw.surface.trim().toLowerCase();
    if (!NOTIFY_TOKEN_RE.test(cleanSurface)) {
      return { present: true, valid: false, target: null, error: "notify_target.surface is invalid" };
    }
    surface = cleanSurface;
  }

  let machineId = sanitizeShortToken(defaultMachineId, 64) || "development";
  if (raw.machine_id !== undefined && raw.machine_id !== null && raw.machine_id !== "") {
    if (typeof raw.machine_id !== "string") {
      return { present: true, valid: false, target: null, error: "notify_target.machine_id must be a string" };
    }
    const cleanMachine = sanitizeShortToken(raw.machine_id, 64);
    if (!cleanMachine) {
      return { present: true, valid: false, target: null, error: "notify_target.machine_id is invalid" };
    }
    machineId = cleanMachine;
  }

  return {
    present: true,
    valid: true,
    target: {
      machine_id: machineId,
      host,
      surface,
      conversation_id: convId,
    },
    error: null,
  };
}

function normalizeAutoPairResult(raw, secret = "") {
  if (!raw || typeof raw !== "object") return null;
  const serial =
    typeof raw.device_serial === "string" && raw.device_serial.trim()
      ? redactPairCode(raw.device_serial, secret).slice(0, 64)
      : null;
  const err =
    typeof raw.error === "string" && raw.error.trim() ? redactPairCode(raw.error, secret) : null;
  const paired = Boolean(raw.paired);
  const connected = paired && Boolean(raw.connected);
  return {
    attempted: Boolean(raw.attempted),
    paired,
    connected,
    device_serial: connected ? serial : null,
    error: connected ? null : err,
  };
}

function normalizeAutoConnectResult(raw) {
  if (!raw || typeof raw !== "object") return null;
  const serial =
    typeof raw.device_serial === "string" && raw.device_serial.trim()
      ? sanitizeFreeText(raw.device_serial, 64)
      : null;
  const err =
    typeof raw.error === "string" && raw.error.trim() ? sanitizeFreeText(raw.error, 240) : null;
  const connected = Boolean(raw.connected);
  return {
    attempted: Boolean(raw.attempted),
    connected,
    likely_key_expired: !connected && Boolean(raw.likely_key_expired),
    device_serial: connected ? serial : null,
    error: connected ? null : err,
  };
}

/**
 * Isolated control-plane & loopback tunnel manager for CatLink Remote ADB.
 * Coordinates phone-approved reverse ADB sessions over pinned TLS 1.3 relay nodes
 * without coupling to LocalAppGateway or RemoteControl internals.
 */
export class CatLinkRemoteAdb {
  #pool;
  #peerSync;
  #coreBridge;
  #bundleWorkDir;
  #adbPath;
  #adbRunner;
  #autoAdbProbe;
  #adbPairTimeoutMs;
  #adbConnectTimeoutMs;
  #authToken;
  #ownerSyncEntity;
  #machineId;
  #deviceId;
  #signSessionTicket;
  #buildRelayEndpoints;
  #relaySni;
  #broadcastWs;
  #rateLimitDisabled;
  #tunnelClientFactory;
  #approvalTimeoutMs;

  #sessions = new Map(); // sessionId -> internal session record
  #remoteSessionRoutes = new Map(); // sessionId -> { session_id, machine_id, expires_at_ms, recorded_at_ms }
  #rateBuckets = new Map(); // bucketKey -> { windowStartMs, count }
  #onProcessExitBound;
  #exitHookRegistered = false;
  #closed = false;

  constructor({
    pool,
    peerSync = null,
    coreBridge = null,
    bundleWorkDir = "",
    adbPath = "",
    adbRunner = null,
    autoAdbProbe = true,
    adbPairTimeoutMs = DEFAULT_ADB_PAIR_TIMEOUT_MS,
    adbConnectTimeoutMs = DEFAULT_ADB_CONNECT_TIMEOUT_MS,
    authToken,
    ownerSyncEntity = null,
    machineId = null,
    deviceId = null,
    signSessionTicket,
    buildRelayEndpoints,
    relaySni = "catremote-v1.internal",
    broadcastWs = () => {},
    rateLimitDisabled = false,
    tunnelClientFactory = null,
    approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  } = {}) {
    this.#pool = pool ?? null;
    this.#peerSync = peerSync ?? null;
    this.#coreBridge = coreBridge ?? null;
    this.#bundleWorkDir = typeof bundleWorkDir === "string" ? bundleWorkDir.trim() : "";
    this.#adbPath = typeof adbPath === "string" ? adbPath.trim() : "";
    this.#adbRunner = adbRunner && typeof adbRunner === "object" ? adbRunner : null;
    this.#autoAdbProbe = autoAdbProbe !== false;
    this.#adbPairTimeoutMs = clampedFiniteInt(adbPairTimeoutMs, DEFAULT_ADB_PAIR_TIMEOUT_MS, 500, 15_000);
    this.#adbConnectTimeoutMs = clampedFiniteInt(adbConnectTimeoutMs, DEFAULT_ADB_CONNECT_TIMEOUT_MS, 500, 15_000);
    this.#authToken = String(authToken ?? "");
    const cleanOwner = typeof ownerSyncEntity === "string" ? ownerSyncEntity.trim() : "";
    this.#ownerSyncEntity = cleanOwner || CATLINK_OWNER_ENTITY;
    const cleanMachine = sanitizeShortToken(machineId || pool?.machineId || "", 64);
    this.#machineId = cleanMachine || null;
    this.#deviceId = sanitizeShortToken(deviceId || `dev_${cleanMachine || "local"}`, 48) || "dev_local";
    this.#signSessionTicket = typeof signSessionTicket === "function" ? signSessionTicket : null;
    this.#buildRelayEndpoints = typeof buildRelayEndpoints === "function" ? buildRelayEndpoints : () => [];
    this.#relaySni = String(relaySni || "catremote-v1.internal").trim() || "catremote-v1.internal";
    this.#broadcastWs = typeof broadcastWs === "function" ? broadcastWs : () => {};
    this.#rateLimitDisabled = rateLimitDisabled === true;
    this.#tunnelClientFactory = typeof tunnelClientFactory === "function" ? tunnelClientFactory : null;
    this.#approvalTimeoutMs = clampedFiniteInt(approvalTimeoutMs, DEFAULT_APPROVAL_TIMEOUT_MS, 10, MAX_APPROVAL_TIMEOUT_MS);

    this.#onProcessExitBound = () => {
      this.#cleanupAllSessions();
    };
    process.once("exit", this.#onProcessExitBound);
    this.#exitHookRegistered = true;
  }

  setPeerSync(peerSync) {
    this.#peerSync = peerSync ?? null;
  }

  recordRemoteSessionRoute(sessionId, machineId, expiresAtMs = null) {
    if (this.#closed) return false;
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!ADB_SESSION_ID_RE.test(sid)) return false;
    const cleanMachine = sanitizeShortToken(machineId, 64);
    if (!cleanMachine) return false;
    const localMachine = this.#machineId || sanitizeShortToken(this.#pool?.machineId || "", 64);
    if (localMachine && cleanMachine === localMachine) return false;
    if (this.#sessions.has(sid)) return false;

    const nowMs = Date.now();
    this.#pruneRemoteSessionRoutes(nowMs);

    let normalizedExpiresAtMs = nowMs + DEFAULT_REMOTE_ROUTE_TTL_MS;
    if (expiresAtMs !== undefined && expiresAtMs !== null) {
      const parsedExp = Number(expiresAtMs);
      if (Number.isFinite(parsedExp) && parsedExp > 0) {
        if (parsedExp <= nowMs) {
          this.#remoteSessionRoutes.delete(sid);
          return false;
        }
        normalizedExpiresAtMs = Math.min(Math.floor(parsedExp), nowMs + MAX_REMOTE_ROUTE_TTL_MS);
      }
    }

    if (this.#remoteSessionRoutes.has(sid)) {
      this.#remoteSessionRoutes.delete(sid);
    }
    this.#remoteSessionRoutes.set(sid, {
      session_id: sid,
      machine_id: cleanMachine,
      expires_at_ms: normalizedExpiresAtMs,
      recorded_at_ms: nowMs,
    });
    while (this.#remoteSessionRoutes.size > MAX_REMOTE_SESSION_ROUTES) {
      const oldestKey = this.#remoteSessionRoutes.keys().next().value;
      if (oldestKey === undefined) break;
      this.#remoteSessionRoutes.delete(oldestKey);
    }
    return true;
  }

  clearRemoteSessionRoute(sessionId) {
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!sid) return false;
    return this.#remoteSessionRoutes.delete(sid);
  }

  #pruneRemoteSessionRoutes(nowMs = Date.now()) {
    for (const [sid, route] of this.#remoteSessionRoutes.entries()) {
      if (!route || nowMs > Number(route.expires_at_ms ?? 0)) {
        this.#remoteSessionRoutes.delete(sid);
      }
    }
  }

  #isKnownPeerOffline(machineId) {
    if (!this.#peerSync || typeof this.#peerSync.getRemotePeer !== "function") return false;
    const peer = this.#peerSync.getRemotePeer(machineId);
    if (!peer) return false;
    if (typeof this.#peerSync.isPeerOnline === "function") {
      return !this.#peerSync.isPeerOnline(peer);
    }
    return peer.online === false;
  }

  #formatPeerRpcError(err, machineId, redactSecret = "") {
    const code = err?.code;
    const safeMsg = (fallback) => {
      const cleaned = redactPairCode(err?.message || "", redactSecret);
      return sanitizeFreeText(cleaned, 200) || fallback;
    };
    if (code === "SOURCE_MACHINE_OFFLINE") {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "SOURCE_MACHINE_OFFLINE",
          error_message: safeMsg(`Remote ADB machine '${machineId}' is offline`),
          source_machine: machineId,
        },
      };
    }
    if (code === "PEER_RPC_TIMEOUT" || code === "RPC_TIMEOUT") {
      return {
        status: 504,
        body: {
          ok: false,
          error_code: "PEER_RPC_TIMEOUT",
          error_message: safeMsg(`Remote ADB machine '${machineId}' timed out`),
          source_machine: machineId,
        },
      };
    }
    return {
      status: 502,
      body: {
        ok: false,
        error_code: "REMOTE_PROXY_FAILED",
        error_message: safeMsg("Failed to proxy ADB request to remote machine"),
        source_machine: machineId,
      },
    };
  }

  get activeSessionCount() {
    this.#pruneExpiredSessions();
    let count = 0;
    for (const s of this.#sessions.values()) {
      if (ACTIVE_STATUSES.has(s.status)) count += 1;
    }
    return count;
  }

  resetForStart() {
    this.#closed = false;
    if (!this.#exitHookRegistered) {
      process.once("exit", this.#onProcessExitBound);
      this.#exitHookRegistered = true;
    }
  }

  close() {
    this.#closed = true;
    if (this.#exitHookRegistered) {
      process.off("exit", this.#onProcessExitBound);
      this.#exitHookRegistered = false;
    }
    this.#cleanupAllSessions();
    this.#sessions.clear();
    this.#remoteSessionRoutes.clear();
    this.#rateBuckets.clear();
  }

  #cleanupAllSessions() {
    for (const s of this.#sessions.values()) {
      this.#abortSessionProbe(s);
      this.#clearApprovalTimer(s);
      this.#clearDurationTimer(s);
      s._clientTicket = null;
      this.#closeSessionClient(s);
    }
  }

  #abortSessionProbe(session) {
    const ac = session?._probeAbortController;
    if (!ac) return;
    session._probeAbortController = null;
    try {
      ac.abort();
    } catch {}
  }

  #disconnectAdbLoopbackBestEffort(session) {
    if (this.#adbRunner) return; // Skip touching host adb daemon under unit-test runners.
    const localPort = session?.local_port;
    if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) return;
    const probed = Boolean(session?.auto_connect?.attempted || session?.auto_pair?.attempted);
    if (!probed) return;
    const adbBin = resolveAdbBinary({
      explicitPath: this.#adbPath,
      bundleWorkDir: this.#bundleWorkDir,
    });
    if (!adbBin) return;
    void runAdbDisconnectBestEffort({ adbBin, localPort }).catch(() => {});
  }

  #safeBroadcastWs(eventObj, opts = null) {
    if (this.#closed) return;
    try {
      this.#broadcastWs(eventObj, null, opts);
    } catch {
      // Never let WebSocket subscriber errors break ADB session state transitions.
    }
  }

  #checkRateLimit(bucket, maxPerWindow, windowMs = RATE_LIMIT_WINDOW_MS) {
    if (this.#rateLimitDisabled) return true;
    const now = Date.now();
    let entry = this.#rateBuckets.get(bucket);
    if (!entry || now - entry.windowStartMs >= windowMs) {
      entry = { windowStartMs: now, count: 0 };
      this.#rateBuckets.set(bucket, entry);
    }
    if (entry.count >= maxPerWindow) return false;
    entry.count += 1;
    return true;
  }

  #clearApprovalTimer(session) {
    if (session?._approvalTimer) {
      clearTimeout(session._approvalTimer);
      session._approvalTimer = null;
    }
  }

  #clearDurationTimer(session) {
    if (session?._durationTimer) {
      clearTimeout(session._durationTimer);
      session._durationTimer = null;
    }
  }

  #closeSessionClient(session) {
    const client = session?._client;
    if (!client) return;
    session._client = null;
    const onClose = session._onClientClose;
    session._onClientClose = null;
    if (onClose && typeof client.off === "function") {
      try {
        client.off("close", onClose);
      } catch {}
    }
    try {
      client.close?.();
    } catch {}
  }

  #hasAuthenticatedCloudNodes() {
    if (!this.#pool || typeof this.#pool.sendMessage !== "function") return false;
    if (typeof this.#pool.getAuthenticatedNodeIds === "function") {
      const ids = this.#pool.getAuthenticatedNodeIds();
      return Array.isArray(ids) && ids.length > 0;
    }
    return true;
  }

  #extractPinnedRelayNodes() {
    let rawNodes;
    try {
      rawNodes = this.#buildRelayEndpoints();
    } catch {
      return [];
    }
    if (!Array.isArray(rawNodes)) return [];
    const seen = new Set();
    const pinned = [];
    for (const raw of rawNodes) {
      if (!raw || typeof raw !== "object") continue;
      const nodeId = typeof raw.node_id === "string" ? raw.node_id.trim() : "";
      const host = typeof raw.host === "string" ? raw.host.trim() : "";
      const certSha256 = typeof raw.cert_sha256 === "string" ? raw.cert_sha256.trim().toLowerCase() : "";
      if (!nodeId || !host || !SHA256_HEX_RE.test(certSha256) || seen.has(nodeId)) continue;
      seen.add(nodeId);
      const port = clampedFiniteInt(raw.port, 443, 1, 65535);
      const sni = typeof raw.sni === "string" && raw.sni.trim() ? raw.sni.trim() : this.#relaySni;
      const normalized = {
        node_id: nodeId,
        host,
        port,
        sni,
        cert_sha256: certSha256,
      };
      if (raw.priority !== undefined && Number.isFinite(Number(raw.priority))) {
        normalized.priority = Number(raw.priority);
      }
      pinned.push(normalized);
    }
    return pinned;
  }

  #toPublicSession(session) {
    const isActive = session.status === "active";
    const localPort = session.local_port ?? null;
    const pairLocalPort = session.pair_local_port ?? null;
    return {
      session_id: session.session_id,
      device_id: session.device_id,
      requester_machine: session.requester_machine,
      purpose: session.purpose,
      mode: session.mode,
      duration_sec: session.duration_sec,
      status: session.status,
      requested_at_ms: session.requested_at_ms,
      approval_expires_at_ms: session.approval_expires_at_ms,
      decided_at_ms: session.decided_at_ms,
      connected_at_ms: session.connected_at_ms,
      expires_at_ms: session.expires_at_ms,
      revoked_at_ms: session.revoked_at_ms,
      closed_at_ms: session.closed_at_ms,
      relay_node_id: session.relay_node_id,
      adb_port: session.adb_port,
      adb_pair_port: session.adb_pair_port,
      local_port: localPort,
      pair_local_port: pairLocalPort,
      adb_connect_cmd: isActive && localPort ? `adb connect 127.0.0.1:${localPort}` : null,
      adb_pair_cmd: isActive && pairLocalPort ? `adb pair 127.0.0.1:${pairLocalPort}` : null,
      auto_pair: session.auto_pair ?? null,
      auto_connect: session.auto_connect ?? null,
      upgraded_from_session_id: session.upgraded_from_session_id ?? null,
      upgraded_to_session_id: session.upgraded_to_session_id ?? null,
      notify_target_configured: Boolean(session._notifyTarget),
      reason: session.reason,
      revoke_reason: session.revoke_reason,
      error_message: session.error_message,
    };
  }

  #buildSessionNotificationText(session, eventKind, extra = {}) {
    const sid = session.session_id;
    const purpose = session.purpose || "-";
    const mode = session.mode || "connect";
    const relay = session.relay_node_id || "-";
    const remainMin =
      session.expires_at_ms && session.expires_at_ms > Date.now()
        ? Math.max(1, Math.round((session.expires_at_ms - Date.now()) / 60_000))
        : null;
    const connectCmd = session.local_port ? `adb connect 127.0.0.1:${session.local_port}` : null;
    const pairCmd = session.pair_local_port ? `adb pair 127.0.0.1:${session.pair_local_port}` : null;

    if (eventKind === "active") {
      if (mode === "pair" && session.auto_pair) {
        const ap = session.auto_pair;
        if (ap.paired && ap.connected) {
          return [
            "【CatLink 无线 ADB 已自动配对并连通】",
            `session_id: ${sid}（用途：${purpose}）`,
            `已自动完成 adb pair + adb connect，设备序列号：${ap.device_serial}（中继：${relay}${remainMin ? `，剩余约 ${remainMin} 分钟` : ""}）`,
            `可直接执行：adb -s ${ap.device_serial} <command>`,
          ].join("\n");
        }
        if (ap.paired && !ap.connected) {
          return [
            "【CatLink 无线 ADB 自动配对成功，待连接】",
            `session_id: ${sid}（用途：${purpose}）`,
            connectCmd
              ? `adb pair 已成功，但自动连接未就绪（${ap.error || "connect_pending"}）；可手动尝试：${connectCmd}`
              : "adb pair 已成功（本次手机未附带无线调试连接端口，可随后发起 connect 会话）。",
          ].join("\n");
        }
        if (ap.attempted && !ap.paired) {
          return [
            "【CatLink 无线 ADB 自动配对未通过】",
            `session_id: ${sid}（用途：${purpose}）`,
            `错误：${ap.error || "adb_pair_failed"}`,
            pairCmd ? `隧道仍在线，可核对配对码后重试：${pairCmd}` : "请重新发起配对请求。",
          ].join("\n");
        }
      }

      if (mode === "connect" && session.auto_connect) {
        const ac = session.auto_connect;
        if (ac.connected) {
          return [
            "【CatLink 无线 ADB 已批准并连通】",
            `session_id: ${sid}（用途：${purpose}）`,
            `已自动实测连通设备：${ac.device_serial}（中继：${relay}${remainMin ? `，剩余约 ${remainMin} 分钟` : ""}）`,
            `可直接执行：adb -s ${ac.device_serial} <command>`,
          ].join("\n");
        }
        if (ac.likely_key_expired) {
          return [
            "【CatLink 无线 ADB 隧道已通，但疑似 7 天密钥已过期】",
            `session_id: ${sid}（用途：${purpose}）`,
            `自动探测 ${connectCmd || "-"} 未连通：${ac.error || "adb_connect_failed"}`,
            "手机端已收到密钥过期提示，主人可在手机原地点击一键重新配对（upgrade-to-pair）；完成后将自动再次通知本对话。",
          ].join("\n");
        }
      }

      const cmds = [pairCmd ? `pair: ${pairCmd}` : null, connectCmd ? `connect: ${connectCmd}` : null]
        .filter(Boolean)
        .join(" | ");
      return [
        "【CatLink 无线 ADB 已批准并就绪】",
        `session_id: ${sid}（模式：${mode}，用途：${purpose}，中继：${relay}${remainMin ? `，剩余约 ${remainMin} 分钟` : ""}）`,
        cmds || "隧道已建立。",
      ].join("\n");
    }

    if (eventKind === "upgraded_to_pair") {
      const fromSid = extra.upgradedFromSessionId || session.upgraded_from_session_id || "-";
      return [
        "【CatLink 无线 ADB 已原地切换为重新配对】",
        `原会话 ${fromSid} 已安全回收，新配对会话 session_id: ${sid}（用途：${purpose}）已下发手机端，等待主人输入 6 位配对码完成自动配对与连接。`,
      ].join("\n");
    }

    if (eventKind === "denied") {
      return [
        "【CatLink 无线 ADB 请求已被拒绝】",
        `session_id: ${sid}（模式：${mode}，用途：${purpose}）`,
        `原因：${session.reason || "user_denied"}`,
      ].join("\n");
    }

    if (eventKind === "expired") {
      return [
        "【CatLink 无线 ADB 请求已过期】",
        `session_id: ${sid}（模式：${mode}，用途：${purpose}）`,
        `原因：${session.reason || "approval_timeout"}`,
      ].join("\n");
    }

    if (eventKind === "failed") {
      return [
        "【CatLink 无线 ADB 会话建立失败】",
        `session_id: ${sid}（模式：${mode}，用途：${purpose}）`,
        `错误：${session.error_message || session.reason || "tunnel_failed"}`,
      ].join("\n");
    }

    if (eventKind === "revoked") {
      return [
        "【CatLink 无线 ADB 会话已撤销/断开】",
        `session_id: ${sid}（模式：${mode}，用途：${purpose}）`,
        `原因：${session.revoke_reason || session.reason || "revoked_by_user"}`,
      ].join("\n");
    }

    return [
      "【CatLink 无线 ADB 隧道已断开】",
      `session_id: ${sid}（模式：${mode}，用途：${purpose}）`,
      `原因：${session.reason || "tunnel_closed"}`,
    ].join("\n");
  }

  #notifySessionEvent(session, eventKind, extra = {}) {
    if (this.#closed || !session?._notifyTarget) return;
    if (!this.#coreBridge || typeof this.#coreBridge.sendToConversation !== "function") return;
    if (!session._notifiedEvents) {
      session._notifiedEvents = new Set();
    }
    if (session._notifiedEvents.has(eventKind)) return;
    session._notifiedEvents.add(eventKind);

    const text = this.#buildSessionNotificationText(session, eventKind, extra);
    try {
      const p = this.#coreBridge.sendToConversation({
        target: { ...session._notifyTarget },
        text,
        dedupeKey: `adb-notify:${session.session_id}:${eventKind}`,
        originKind: "agent_message",
        channel: "catlink",
        sourceRef: "catlink-adb",
        restartRetryBudgetMs: 5_000,
      });
      if (p && typeof p.catch === "function") {
        p.catch((err) => {
          // Best-effort agent callback; log non-sensitive error code for diagnosis without breaking ADB state transitions.
          try {
            process.stderr.write(
              `${JSON.stringify({
                event: "adb_notify_failed",
                session_id: session.session_id,
                event_kind: eventKind,
                error_code: sanitizeShortToken(err?.code || "SEND_FAILED", 64),
              })}\n`
            );
          } catch {}
        });
      }
    } catch {
      // Best-effort agent callback.
    }
  }

  async #runHostAutoPair({ pairLocalPort, pairCode, connectLocalPort, signal = null }) {
    if (this.#adbRunner && typeof this.#adbRunner.pairAndConnect === "function") {
      const raw = await this.#adbRunner.pairAndConnect({
        pairLocalPort,
        pairCode,
        connectLocalPort,
        pairTimeoutMs: this.#adbPairTimeoutMs,
        connectTimeoutMs: this.#adbConnectTimeoutMs,
        signal,
      });
      return normalizeAutoPairResult(raw, pairCode);
    }
    const adbBin = resolveAdbBinary({
      explicitPath: this.#adbPath,
      bundleWorkDir: this.#bundleWorkDir,
    });
    const raw = await runAdbPairAndConnect({
      adbBin,
      pairLocalPort,
      pairCode,
      connectLocalPort,
      pairTimeoutMs: this.#adbPairTimeoutMs,
      connectTimeoutMs: this.#adbConnectTimeoutMs,
      signal,
    });
    return normalizeAutoPairResult(raw, pairCode);
  }

  async #runHostAutoConnect({ localPort, signal = null }) {
    if (this.#adbRunner && typeof this.#adbRunner.connectProbe === "function") {
      const raw = await this.#adbRunner.connectProbe({
        localPort,
        timeoutMs: this.#adbConnectTimeoutMs,
        signal,
      });
      return normalizeAutoConnectResult(raw);
    }
    const adbBin = resolveAdbBinary({
      explicitPath: this.#adbPath,
      bundleWorkDir: this.#bundleWorkDir,
    });
    const raw = await runAdbConnectProbe({
      adbBin,
      localPort,
      timeoutMs: this.#adbConnectTimeoutMs,
      signal,
    });
    return normalizeAutoConnectResult(raw);
  }

  #expirePendingSession(session, nowMs = Date.now()) {
    if (!session || session.status !== "pending_approval") return false;
    this.#clearApprovalTimer(session);
    session._clientTicket = null;
    session.status = "expired";
    session.reason = "approval_timeout";
    session.closed_at_ms = nowMs;
    this.#safeBroadcastWs({
      type: "adb_session_updated",
      data: this.#toPublicSession(session),
    });
    this.#notifySessionEvent(session, "expired");
    return true;
  }

  #pruneExpiredSessions(nowMs = Date.now()) {
    for (const s of this.#sessions.values()) {
      if (s.status === "pending_approval" && nowMs > s.approval_expires_at_ms) {
        this.#expirePendingSession(s, nowMs);
      } else if (s.status === "active" && s.expires_at_ms !== null && nowMs >= s.expires_at_ms) {
        void this.#revokeSessionInternal(s, {
          reason: "duration_expired",
          notifyPhone: true,
        }).catch(() => {});
      }
    }
  }

  #evictRetainedSessionsIfNeeded() {
    if (this.#sessions.size <= MAX_RETAINED_SESSIONS) return;
    for (const [sid, sess] of this.#sessions.entries()) {
      if (this.#sessions.size <= MAX_RETAINED_SESSIONS) break;
      if (!ACTIVE_STATUSES.has(sess.status)) {
        this.#clearApprovalTimer(sess);
        this.#clearDurationTimer(sess);
        sess._clientTicket = null;
        this.#closeSessionClient(sess);
        this.#sessions.delete(sid);
      }
    }
  }

  async #revokeSessionInternal(session, { reason = "revoked_by_user", notifyPhone = true, suppressNotify = false } = {}) {
    if (!session || !ACTIVE_STATUSES.has(session.status)) {
      return false;
    }

    const revokedAtMs = Date.now();
    this.#abortSessionProbe(session);
    this.#clearApprovalTimer(session);
    this.#clearDurationTimer(session);
    session._clientTicket = null;
    session.status = "revoked";
    session.revoked_at_ms = revokedAtMs;
    session.closed_at_ms = revokedAtMs;
    session.revoke_reason = reason;
    session.reason = reason;
    this.#closeSessionClient(session);
    this.#disconnectAdbLoopbackBestEffort(session);

    this.#safeBroadcastWs({
      type: "adb_session_updated",
      data: this.#toPublicSession(session),
    });
    if (!suppressNotify) {
      this.#notifySessionEvent(session, "revoked");
    }

    if (notifyPhone) {
      this.#safeBroadcastWs(
        {
          type: "adb_revoked",
          data: {
            session_id: session.session_id,
            reason,
            revoked_at_ms: revokedAtMs,
          },
        },
        { onlySources: ["lan_tls"] }
      );
    }

    if (notifyPhone && !this.#closed && this.#ownerSyncEntity && this.#hasAuthenticatedCloudNodes()) {
      const syncProofV2 = computeSyncProofV2(
        this.#authToken,
        CATLINK_OP_ADB_REVOKED,
        "adb",
        session.session_id,
        {
          reason,
          revoked_at_ms: revokedAtMs,
        }
      );
      try {
        await this.#pool.sendMessage({
          targetEntity: this.#ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `adb-revoked:${session.session_id}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_ADB_REVOKED,
            source: this.#pool.peerId,
            recipients: [this.#ownerSyncEntity],
            body: "",
            meta: {
              session_id: session.session_id,
              reason,
              revoked_at_ms: revokedAtMs,
              sync_proof: syncProofV2,
              sync_proof_v2: syncProofV2,
            },
          },
        });
      } catch {
        // Best-effort cloud notification; local session & tunnel are already torn down.
      }
    }

    return true;
  }

  /**
   * POST /api/v1/adb/request
   * Creates a pending ADB authorization request and pushes a dual-channel approval prompt
   * (LAN WS + 5G all-cloud fanout) to the owner's phone without dialing the relay yet.
   */
  async handleRequest({ body, isLocalHttp = true } = {}) {
    if (!isLocalHttp) {
      return {
        status: 403,
        body: {
          ok: false,
          error_code: "LOOPBACK_ONLY",
          error_message: "ADB session requests are restricted to local loopback",
        },
      };
    }
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote ADB manager is shutting down" },
      };
    }
    if (!this.#checkRateLimit("adb_request", REQUEST_RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS)) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote ADB requests" },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const purpose = sanitizeFreeText(payload.purpose, 160);
    if (!purpose) {
      return {
        status: 400,
        body: { ok: false, error_code: "ADB_INVALID", error_message: "purpose must be a non-empty string" },
      };
    }

    let mode = "connect";
    if (payload.mode !== undefined && payload.mode !== null && payload.mode !== "") {
      if (typeof payload.mode !== "string") {
        return {
          status: 400,
          body: { ok: false, error_code: "ADB_INVALID", error_message: "mode must be 'connect' or 'pair'" },
        };
      }
      mode = payload.mode.trim().toLowerCase();
      if (!ALLOWED_ADB_MODES.has(mode)) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "ADB_INVALID",
            error_message: `Unsupported ADB mode: ${sanitizeShortToken(mode, 32)} (expected 'connect' or 'pair')`,
          },
        };
      }
    }

    const durationSec = clampedFiniteInt(
      payload.duration_sec,
      DEFAULT_DURATION_SEC,
      MIN_DURATION_SEC,
      MAX_DURATION_SEC
    );

    const defaultMachine = this.#machineId || sanitizeShortToken(this.#pool?.machineId || "", 64) || "development";
    let requesterMachine = defaultMachine;
    if (payload.requester_machine !== undefined && payload.requester_machine !== null && payload.requester_machine !== "") {
      if (typeof payload.requester_machine !== "string") {
        return {
          status: 400,
          body: { ok: false, error_code: "ADB_INVALID", error_message: "requester_machine must be a string" },
        };
      }
      const cleanedMachine = sanitizeShortToken(payload.requester_machine, 64);
      if (cleanedMachine) requesterMachine = cleanedMachine;
    }

    let preferredRelayNodeId = "";
    if (payload.relay_node_id !== undefined && payload.relay_node_id !== null && payload.relay_node_id !== "") {
      if (typeof payload.relay_node_id !== "string") {
        return {
          status: 400,
          body: { ok: false, error_code: "ADB_INVALID", error_message: "relay_node_id must be a string" },
        };
      }
      preferredRelayNodeId = payload.relay_node_id.trim();
    }

    const parsedNotifyTarget = parseOptionalNotifyTarget(payload.notify_target, defaultMachine);
    if (!parsedNotifyTarget.valid) {
      return {
        status: 400,
        body: { ok: false, error_code: "ADB_INVALID", error_message: parsedNotifyTarget.error || "Invalid notify_target" },
      };
    }

    const nowMs = Date.now();
    this.#pruneExpiredSessions(nowMs);

    let activeCount = 0;
    for (const s of this.#sessions.values()) {
      if (ACTIVE_STATUSES.has(s.status)) activeCount += 1;
    }
    if (activeCount >= MAX_ACTIVE_ADB_SESSIONS) {
      return {
        status: 429,
        body: {
          ok: false,
          error_code: "ADB_BUSY",
          error_message: `Max active remote ADB sessions (${MAX_ACTIVE_ADB_SESSIONS}) reached; revoke an existing session first`,
          data: {
            active_session_count: activeCount,
            max_sessions: MAX_ACTIVE_ADB_SESSIONS,
          },
        },
      };
    }

    if (!this.#signSessionTicket) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "ADB_UNAVAILABLE",
          error_message: "Session ticket signer is not configured",
        },
      };
    }

    const relayNodes = this.#extractPinnedRelayNodes();
    if (relayNodes.length === 0) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "ADB_RELAY_UNAVAILABLE",
          error_message: "No pinned remote relay nodes available for ADB tunnel",
        },
      };
    }

    if (preferredRelayNodeId) {
      const idx = relayNodes.findIndex((n) => n.node_id === preferredRelayNodeId);
      if (idx === -1) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "ADB_INVALID",
            error_message: `Requested relay_node_id '${sanitizeShortToken(preferredRelayNodeId, 64)}' was not found among pinned relay nodes`,
          },
        };
      }
      if (idx > 0) {
        const [preferred] = relayNodes.splice(idx, 1);
        relayNodes.unshift(preferred);
      }
    }

    const sessionId = `adb_${nowMs.toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
    const iatSec = Math.floor(nowMs / 1000);
    const ticketTtlSec = Math.max(APPROVAL_TICKET_TTL_SEC, Math.ceil(this.#approvalTimeoutMs / 1000) + 30);
    const approvalDeadlineMs = nowMs + this.#approvalTimeoutMs;

    const baseClaims = {
      sid: sessionId,
      dev: this.#deviceId,
      m: requesterMachine,
      iat: iatSec,
      exp: iatSec + ticketTtlSec,
      mode: "adb",
    };

    let hostTicket;
    let clientTicket;
    try {
      hostTicket = this.#signSessionTicket({ ...baseClaims, role: "host" });
      clientTicket = this.#signSessionTicket({ ...baseClaims, role: "client" });
    } catch {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "ADB_UNAVAILABLE",
          error_message: "Failed to sign remote ADB session tickets",
        },
      };
    }
    if (typeof hostTicket !== "string" || !hostTicket || typeof clientTicket !== "string" || !clientTicket) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "ADB_UNAVAILABLE",
          error_message: "Session ticket signer returned an invalid ticket",
        },
      };
    }

    const relayNodesCopy = relayNodes.map((n) => ({ ...n }));
    const syncProofV2 = computeSyncProofV2(
      this.#authToken,
      CATLINK_OP_ADB_AUTH_REQUEST,
      "adb",
      sessionId,
      {
        requester_machine: requesterMachine,
        purpose,
        mode,
        duration_sec: durationSec,
        requested_at_ms: nowMs,
      }
    );
    const syncProofV3 = computeSyncProofV2(
      this.#authToken,
      CATLINK_OP_ADB_AUTH_REQUEST,
      "adb",
      sessionId,
      {
        requester_machine: requesterMachine,
        purpose,
        mode,
        duration_sec: durationSec,
        requested_at_ms: nowMs,
        expires_at_ms: approvalDeadlineMs,
        ticket_sha256: crypto.createHash("sha256").update(hostTicket).digest("hex"),
        relay: {
          sni: this.#relaySni,
          nodes: relayNodesCopy,
        },
      }
    );

    const session = {
      session_id: sessionId,
      device_id: this.#deviceId,
      requester_machine: requesterMachine,
      purpose,
      mode,
      duration_sec: durationSec,
      status: "pending_approval",
      requested_at_ms: nowMs,
      approval_expires_at_ms: approvalDeadlineMs,
      decided_at_ms: null,
      connected_at_ms: null,
      expires_at_ms: null,
      revoked_at_ms: null,
      closed_at_ms: null,
      relay_node_id: null,
      adb_port: null,
      adb_pair_port: null,
      local_port: null,
      pair_local_port: null,
      auto_pair: null,
      auto_connect: null,
      upgraded_from_session_id: null,
      upgraded_to_session_id: null,
      reason: null,
      revoke_reason: null,
      error_message: null,
      // Internal-only fields (strictly excluded from #toPublicSession)
      _clientTicket: clientTicket,
      _client: null,
      _onClientClose: null,
      _tunnelClosedEarly: false,
      _approvalTimer: null,
      _durationTimer: null,
      _relayNodes: relayNodes.map((n) => ({ ...n })),
      _notifyTarget: parsedNotifyTarget.target,
      _notifiedEvents: new Set(),
      _upgrading: false,
      _upgradeRevoked: false,
      _probeAbortController: null,
    };

    this.#sessions.set(sessionId, session);
    this.#evictRetainedSessionsIfNeeded();

    const approvalTimer = setTimeout(() => {
      session._approvalTimer = null;
      if (this.#closed || this.#sessions.get(sessionId) !== session) return;
      if (session.status !== "pending_approval") return;
      this.#expirePendingSession(session, Date.now());
    }, this.#approvalTimeoutMs);
    approvalTimer.unref?.();
    session._approvalTimer = approvalTimer;

    const mobilePayload = {
      session_id: sessionId,
      requester_machine: requesterMachine,
      purpose,
      mode,
      duration_sec: durationSec,
      requested_at_ms: nowMs,
      expires_at_ms: approvalDeadlineMs,
      ticket: hostTicket,
      relay: {
        sni: this.#relaySni,
        nodes: relayNodesCopy.map((n) => ({ ...n })),
      },
    };

    // Dual-channel push to phone: LAN TLS WS only (never expose hostTicket to desktop local_http WS)
    // + 5G all-cloud fanout (never dial relay here). Desktop UI gets sanitized session update only.
    this.#safeBroadcastWs(
      {
        type: "adb_auth_request",
        data: mobilePayload,
      },
      { onlySources: ["lan_tls"] }
    );
    this.#safeBroadcastWs(
      {
        type: "adb_session_updated",
        data: this.#toPublicSession(session),
      },
      { onlySources: ["local_http"] }
    );

    let cloudNodesNotified = [];
    if (this.#pool && typeof this.#pool.sendMessage === "function" && this.#ownerSyncEntity) {
      try {
        const sendRes = await this.#pool.sendMessage({
          targetEntity: this.#ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `adb-auth:${sessionId}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_ADB_AUTH_REQUEST,
            source: this.#pool.peerId,
            recipients: [this.#ownerSyncEntity],
            body: "",
            meta: {
              ...mobilePayload,
              sync_proof: syncProofV2,
              sync_proof_v2: syncProofV2,
              sync_proof_v3: syncProofV3,
            },
          },
        });
        cloudNodesNotified = Array.isArray(sendRes?.fanout_node_ids)
          ? sendRes.fanout_node_ids.filter((id) => typeof id === "string" && id.trim().length > 0)
          : typeof sendRes?.node_id === "string" && sendRes.node_id.trim()
            ? [sendRes.node_id.trim()]
            : [];
      } catch {
        // LAN WS push was already dispatched; tolerate cloud unavailability cleanly.
        cloudNodesNotified = [];
      }
    }

    if (this.#closed) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "GATEWAY_CLOSED",
          error_message: "Remote ADB manager closed while dispatching authorization request",
        },
      };
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          ...this.#toPublicSession(session),
          relay: {
            sni: this.#relaySni,
            nodes: relayNodesCopy.map((n) => ({ ...n })),
          },
          cloud_nodes_notified: cloudNodesNotified,
        },
      },
    };
  }

  /**
   * POST /api/v1/adb/respond
   * Called by the phone (via LAN or 5G RPC) to approve or deny a pending ADB request.
   * On approval, dials the selected pinned relay node using RemoteTunnelClient and binds local loopback port(s).
   */
  async handleRespond({ body } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote ADB manager is shutting down" },
      };
    }
    if (!this.#checkRateLimit("adb_respond", RESPOND_RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS)) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote ADB responses" },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const sessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
    if (!ADB_SESSION_ID_RE.test(sessionId)) {
      return {
        status: 400,
        body: { ok: false, error_code: "ADB_INVALID", error_message: "Invalid or missing session_id" },
      };
    }

    const decision = typeof payload.decision === "string" ? payload.decision.trim().toLowerCase() : "";
    if (!ALLOWED_DECISIONS.has(decision)) {
      return {
        status: 400,
        body: { ok: false, error_code: "ADB_INVALID", error_message: "decision must be 'approved' or 'denied'" },
      };
    }

    // Validate optional pair_code early so malformed values never cross peer RPC boundaries.
    let validatedPairCode = "";
    if (decision === "approved" && payload.pair_code !== undefined && payload.pair_code !== null && payload.pair_code !== "") {
      if (typeof payload.pair_code !== "string") {
        return {
          status: 400,
          body: { ok: false, error_code: "ADB_INVALID", error_message: "pair_code must be a 6-digit string" },
        };
      }
      const trimmedPairCode = payload.pair_code.trim();
      if (!ADB_PAIR_CODE_RE.test(trimmedPairCode)) {
        return {
          status: 400,
          body: { ok: false, error_code: "ADB_INVALID", error_message: "pair_code must be exactly 6 numeric digits" },
        };
      }
      validatedPairCode = trimmedPairCode;
    }

    const session = this.#sessions.get(sessionId);
    if (!session) {
      if (!payload._proxied && this.#peerSync && typeof this.#peerSync.callPeerRpc === "function") {
        this.#pruneRemoteSessionRoutes();
        const route = this.#remoteSessionRoutes.get(sessionId);
        if (route) {
          if (this.#isKnownPeerOffline(route.machine_id)) {
            return {
              status: 503,
              body: {
                ok: false,
                error_code: "SOURCE_MACHINE_OFFLINE",
                error_message: `Remote ADB machine '${route.machine_id}' is offline`,
                source_machine: route.machine_id,
              },
            };
          }
          // Strict allowlisted proxy payload: never forward pair_code on denied requests or arbitrary extra keys.
          const proxiedBody = {
            session_id: sessionId,
            decision,
            _proxied: true,
          };
          if (payload.reason !== undefined) proxiedBody.reason = payload.reason;
          if (decision === "approved") {
            if (payload.adb_port !== undefined) proxiedBody.adb_port = payload.adb_port;
            if (payload.adb_pair_port !== undefined) proxiedBody.adb_pair_port = payload.adb_pair_port;
            if (payload.relay_node_id !== undefined) proxiedBody.relay_node_id = payload.relay_node_id;
            if (payload.expires_at_ms !== undefined) proxiedBody.expires_at_ms = payload.expires_at_ms;
            if (validatedPairCode) proxiedBody.pair_code = validatedPairCode;
          }
          try {
            const rpcRes = await this.#peerSync.callPeerRpc(route.machine_id, {
              method: "POST",
              path: "/api/v1/adb/respond",
              body: proxiedBody,
              timeoutMs: 45_000,
              skipUnseenCap: true,
            });
            const remoteStatus = rpcRes?.body?.data?.status;
            const remoteErrCode = rpcRes?.body?.error_code;
            if (rpcRes?.status === 404 || remoteErrCode === "ADB_SESSION_NOT_FOUND") {
              this.#remoteSessionRoutes.delete(sessionId);
            } else if (typeof remoteStatus === "string" && remoteStatus !== "pending_approval") {
              if (remoteStatus === "active" || remoteStatus === "approved_connecting") {
                const nextExp = Number(rpcRes?.body?.data?.expires_at_ms);
                const nowAfter = Date.now();
                if (Number.isFinite(nextExp) && nextExp > nowAfter) {
                  route.expires_at_ms = Math.min(Math.floor(nextExp) + 60_000, nowAfter + MAX_REMOTE_ROUTE_TTL_MS);
                } else {
                  route.expires_at_ms = nowAfter + MAX_DURATION_SEC * 1000;
                }
              } else if (TERMINAL_STATUSES.has(remoteStatus)) {
                this.#remoteSessionRoutes.delete(sessionId);
              }
            } else if (
              !remoteStatus &&
              (remoteErrCode === "ADB_SESSION_EXPIRED" || remoteErrCode === "ADB_SESSION_REVOKED")
            ) {
              this.#remoteSessionRoutes.delete(sessionId);
            }
            return rpcRes;
          } catch (err) {
            return this.#formatPeerRpcError(err, route.machine_id, validatedPairCode);
          } finally {
            validatedPairCode = "";
          }
        }
      }
      validatedPairCode = "";
      return {
        status: 404,
        body: { ok: false, error_code: "ADB_SESSION_NOT_FOUND", error_message: "ADB session not found" },
      };
    }

    const nowMs = Date.now();
    if (session.status === "expired") {
      return {
        status: 410,
        body: {
          ok: false,
          error_code: "ADB_SESSION_EXPIRED",
          error_message: "ADB approval request has expired",
          data: this.#toPublicSession(session),
        },
      };
    }
    if (session.status === "pending_approval" && nowMs > session.approval_expires_at_ms) {
      this.#expirePendingSession(session, nowMs);
      return {
        status: 410,
        body: {
          ok: false,
          error_code: "ADB_SESSION_EXPIRED",
          error_message: "ADB approval request has expired",
          data: this.#toPublicSession(session),
        },
      };
    }
    if (session.status !== "pending_approval") {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "ADB_SESSION_ALREADY_DECIDED",
          error_message: `ADB session is already in state '${session.status}'`,
          data: this.#toPublicSession(session),
        },
      };
    }

    if (decision === "denied") {
      this.#clearApprovalTimer(session);
      session._clientTicket = null;
      session.status = "denied";
      session.decided_at_ms = nowMs;
      session.closed_at_ms = nowMs;
      session.reason = sanitizeFreeText(payload.reason, 160) || "user_denied";
      const publicView = this.#toPublicSession(session);
      this.#safeBroadcastWs({
        type: "adb_session_updated",
        data: publicView,
      });
      this.#notifySessionEvent(session, "denied");
      return {
        status: 200,
        body: { ok: true, data: publicView },
      };
    }

    // Validate all approval arguments BEFORE mutating session state or clearing approvalTimer.
    let pairCode = validatedPairCode;
    validatedPairCode = "";
    if (pairCode && session.mode !== "pair") {
      pairCode = "";
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "ADB_INVALID",
          error_message: "pair_code is only allowed when session mode is 'pair'",
        },
      };
    }

    const parsedAdbPort = parseOptionalPort(payload.adb_port);
    const parsedPairPort = parseOptionalPort(payload.adb_pair_port);
    if (!parsedAdbPort.valid || !parsedPairPort.valid) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "ADB_INVALID",
          error_message: "adb_port and adb_pair_port must be integers in 1024..65535",
        },
      };
    }

    const adbPort = parsedAdbPort.port;
    const pairPort = parsedPairPort.port;
    if (session.mode === "connect") {
      if (parsedPairPort.present) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "ADB_INVALID",
            error_message: "adb_pair_port is not allowed when session mode is 'connect'",
          },
        };
      }
      if (adbPort === null) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "ADB_INVALID",
            error_message: "adb_port is required when session mode is 'connect'",
          },
        };
      }
    } else if (session.mode === "pair") {
      if (pairPort === null) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "ADB_INVALID",
            error_message: "adb_pair_port is required when session mode is 'pair'",
          },
        };
      }
      if (adbPort !== null && adbPort === pairPort) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "ADB_INVALID",
            error_message: "adb_port and adb_pair_port must be different when both are provided",
          },
        };
      }
    }

    const parsedExpiresAtMs = parseOptionalPositiveInt(payload.expires_at_ms);
    if (!parsedExpiresAtMs.valid) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "ADB_INVALID",
          error_message: "expires_at_ms must be a positive finite integer",
        },
      };
    }
    if (parsedExpiresAtMs.present && parsedExpiresAtMs.value <= Date.now()) {
      return {
        status: 410,
        body: {
          ok: false,
          error_code: "ADB_SESSION_EXPIRED",
          error_message: "ADB authorization expires_at_ms is already in the past",
          data: this.#toPublicSession(session),
        },
      };
    }

    let requestedRelayNodeId = "";
    if (payload.relay_node_id !== undefined && payload.relay_node_id !== null && payload.relay_node_id !== "") {
      if (typeof payload.relay_node_id !== "string") {
        return {
          status: 400,
          body: { ok: false, error_code: "ADB_INVALID", error_message: "relay_node_id must be a string" },
        };
      }
      requestedRelayNodeId = payload.relay_node_id.trim();
    }

    const pinnedNodes = Array.isArray(session._relayNodes) ? session._relayNodes : [];
    let targetNode = null;
    if (requestedRelayNodeId) {
      targetNode = pinnedNodes.find((n) => n && n.node_id === requestedRelayNodeId) ?? null;
      if (!targetNode) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "ADB_INVALID",
            error_message: `Requested relay_node_id '${sanitizeShortToken(requestedRelayNodeId, 64)}' was not found among pinned relay nodes`,
          },
        };
      }
    } else {
      targetNode = pinnedNodes[0] ?? null;
    }
    if (!targetNode || !targetNode.host || !SHA256_HEX_RE.test(String(targetNode.cert_sha256 || ""))) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "ADB_RELAY_UNAVAILABLE",
          error_message: "No pinned relay node available for this ADB session",
        },
      };
    }

    const clientTicket = session._clientTicket;
    if (typeof clientTicket !== "string" || !clientTicket) {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "ADB_SESSION_ALREADY_DECIDED",
          error_message: "ADB session ticket has already been consumed",
        },
      };
    }

    // Synchronous state transition & ticket destruction to prevent concurrent re-entry.
    this.#clearApprovalTimer(session);
    session._clientTicket = null;
    const effectivePairPort = pairPort;
    session.status = "approved_connecting";
    session.decided_at_ms = nowMs;
    session.adb_port = adbPort;
    session.adb_pair_port = effectivePairPort;
    session.relay_node_id = targetNode.node_id;

    const targetPorts = [];
    if (adbPort !== null) targetPorts.push(adbPort);
    if (effectivePairPort !== null && effectivePairPort !== adbPort) {
      targetPorts.push(effectivePairPort);
    }
    const tcpMappings = targetPorts.map((targetPort) => ({ localPort: 0, targetPort }));

    const clientOpts = {
      host: targetNode.host,
      port: targetNode.port,
      sni: targetNode.sni || this.#relaySni,
      certSha256: targetNode.cert_sha256,
      ticket: clientTicket,
      tcpMappings,
      udpMappings: [],
      pairTimeoutMs: DEFAULT_PAIR_TIMEOUT_MS,
    };

    let client;
    try {
      client = this.#tunnelClientFactory ? this.#tunnelClientFactory(clientOpts) : new RemoteTunnelClient(clientOpts);
    } catch (err) {
      pairCode = "";
      session.status = "failed";
      session.error_message = sanitizeFreeText(err?.message || String(err), 200) || "Failed to initialize ADB tunnel";
      session.closed_at_ms = Date.now();
      const publicView = this.#toPublicSession(session);
      this.#safeBroadcastWs({ type: "adb_session_updated", data: publicView });
      this.#notifySessionEvent(session, "failed");
      return {
        status: 502,
        body: {
          ok: false,
          error_code: "ADB_TUNNEL_FAILED",
          error_message: session.error_message,
          data: publicView,
        },
      };
    }

    session._client = client;
    session._tunnelClosedEarly = false;

    // Register close listener BEFORE client.start() so fast EOF/close during startup is never missed.
    const onTunnelClose = () => {
      if (session._client === client) {
        session._client = null;
      }
      if (session._onClientClose === onTunnelClose) {
        session._onClientClose = null;
      }
      if (this.#closed) return;
      if (session.status === "active") {
        this.#abortSessionProbe(session);
        this.#clearDurationTimer(session);
        session.status = "closed";
        session.closed_at_ms = Date.now();
        session.reason = session.reason || "tunnel_closed";
        this.#disconnectAdbLoopbackBestEffort(session);
        this.#safeBroadcastWs({
          type: "adb_session_updated",
          data: this.#toPublicSession(session),
        });
        this.#notifySessionEvent(session, "closed");
      } else if (session.status === "approved_connecting") {
        session._tunnelClosedEarly = true;
        this.#abortSessionProbe(session);
      }
    };
    session._onClientClose = onTunnelClose;
    if (typeof client.once === "function") {
      client.once("close", onTunnelClose);
    }

    let startRes;
    try {
      startRes = await client.start();
    } catch (err) {
      pairCode = "";
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      if (this.#closed) {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "GATEWAY_CLOSED",
            error_message: "Remote ADB manager closed while establishing tunnel",
          },
        };
      }
      if (session.status === "revoked") {
        return {
          status: 409,
          body: {
            ok: false,
            error_code: "ADB_SESSION_REVOKED",
            error_message: "ADB session was revoked while connecting",
            data: this.#toPublicSession(session),
          },
        };
      }
      session.status = "failed";
      session.error_message = sanitizeFreeText(err?.message || String(err), 200) || "Failed to establish ADB tunnel";
      session.closed_at_ms = Date.now();
      const publicView = this.#toPublicSession(session);
      this.#safeBroadcastWs({ type: "adb_session_updated", data: publicView });
      this.#notifySessionEvent(session, "failed");
      return {
        status: 502,
        body: {
          ok: false,
          error_code: "ADB_TUNNEL_FAILED",
          error_message: session.error_message,
          data: publicView,
        },
      };
    }

    if (this.#closed) {
      pairCode = "";
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "GATEWAY_CLOSED",
          error_message: "Remote ADB manager closed while establishing tunnel",
        },
      };
    }
    if (session.status !== "approved_connecting") {
      pairCode = "";
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      return {
        status: 409,
        body: {
          ok: false,
          error_code: session.status === "revoked" ? "ADB_SESSION_REVOKED" : "ADB_SESSION_ALREADY_DECIDED",
          error_message: `ADB session transitioned to '${session.status}' while connecting`,
          data: this.#toPublicSession(session),
        },
      };
    }
    if (client.isClosed === true || session._tunnelClosedEarly) {
      pairCode = "";
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      session.status = "failed";
      session.error_message = "ADB tunnel closed prematurely during startup";
      session.closed_at_ms = Date.now();
      const publicView = this.#toPublicSession(session);
      this.#safeBroadcastWs({ type: "adb_session_updated", data: publicView });
      this.#notifySessionEvent(session, "failed");
      return {
        status: 502,
        body: {
          ok: false,
          error_code: "ADB_TUNNEL_FAILED",
          error_message: session.error_message,
          data: publicView,
        },
      };
    }

    const boundTcp = startRes?.boundTcp && typeof startRes.boundTcp === "object" ? startRes.boundTcp : {};
    const boundLocalPort =
      adbPort !== null && Number.isInteger(Number(boundTcp[adbPort])) && Number(boundTcp[adbPort]) > 0
        ? Number(boundTcp[adbPort])
        : null;
    const boundPairLocalPort =
      effectivePairPort !== null &&
      Number.isInteger(Number(boundTcp[effectivePairPort])) &&
      Number(boundTcp[effectivePairPort]) > 0
        ? Number(boundTcp[effectivePairPort])
        : null;

    if (
      (adbPort !== null && boundLocalPort === null) ||
      (effectivePairPort !== null && boundPairLocalPort === null)
    ) {
      pairCode = "";
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      session.status = "failed";
      session.error_message = "ADB tunnel started without binding requested loopback TCP port(s)";
      session.closed_at_ms = Date.now();
      const publicView = this.#toPublicSession(session);
      this.#safeBroadcastWs({ type: "adb_session_updated", data: publicView });
      this.#notifySessionEvent(session, "failed");
      return {
        status: 502,
        body: {
          ok: false,
          error_code: "ADB_TUNNEL_FAILED",
          error_message: session.error_message,
          data: publicView,
        },
      };
    }

    const preProbeNowMs = Date.now();
    if (parsedExpiresAtMs.present && parsedExpiresAtMs.value <= preProbeNowMs) {
      pairCode = "";
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      session.status = "expired";
      session.reason = "session_expired";
      session.closed_at_ms = preProbeNowMs;
      const publicView = this.#toPublicSession(session);
      this.#safeBroadcastWs({ type: "adb_session_updated", data: publicView });
      this.#notifySessionEvent(session, "expired");
      return {
        status: 410,
        body: {
          ok: false,
          error_code: "ADB_SESSION_EXPIRED",
          error_message: "ADB authorization expired while establishing tunnel",
          data: publicView,
        },
      };
    }

    // Keep status = 'approved_connecting' while running host-side ADB auto-pair or auto-connect probe
    // so CLI --wait does not exit prematurely and concurrent upgrade-to-pair cannot race an in-flight probe.
    session.local_port = boundLocalPort;
    session.pair_local_port = boundPairLocalPort;
    session.relay_node_id = targetNode.node_id;

    const probeAc = new AbortController();
    session._probeAbortController = probeAc;
    let probeAutoPair = null;
    let probeAutoConnect = null;

    try {
      if (session.mode === "pair" && pairCode) {
        const secret = pairCode;
        pairCode = "";
        try {
          probeAutoPair = await this.#runHostAutoPair({
            pairLocalPort: boundPairLocalPort,
            pairCode: secret,
            connectLocalPort: boundLocalPort,
            signal: probeAc.signal,
          });
        } catch (err) {
          probeAutoPair = normalizeAutoPairResult(
            {
              attempted: true,
              paired: false,
              connected: false,
              device_serial: null,
              error: err?.message || "adb_pair_failed",
            },
            secret
          );
        }
      } else if (session.mode === "connect" && boundLocalPort !== null && this.#autoAdbProbe) {
        try {
          probeAutoConnect = await this.#runHostAutoConnect({
            localPort: boundLocalPort,
            signal: probeAc.signal,
          });
        } catch (err) {
          probeAutoConnect = normalizeAutoConnectResult({
            attempted: true,
            connected: false,
            likely_key_expired: false,
            device_serial: null,
            error: err?.message || "adb_connect_probe_failed",
          });
        }
      }
    } finally {
      pairCode = "";
      if (session._probeAbortController === probeAc) {
        session._probeAbortController = null;
      }
    }

    if (this.#closed) {
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "GATEWAY_CLOSED",
          error_message: "Remote ADB manager closed while probing ADB tunnel",
        },
      };
    }
    if (session.status !== "approved_connecting") {
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      return {
        status: session.status === "revoked" ? 409 : 502,
        body: {
          ok: false,
          error_code: session.status === "revoked" ? "ADB_SESSION_REVOKED" : "ADB_TUNNEL_CLOSED",
          error_message: `ADB session transitioned to '${session.status}' while probing tunnel`,
          data: this.#toPublicSession(session),
        },
      };
    }
    if (client.isClosed === true || session._tunnelClosedEarly) {
      this.#closeSessionClient(session);
      try {
        client.close?.();
      } catch {}
      session.status = "closed";
      session.reason = session.reason || "tunnel_closed";
      session.closed_at_ms = Date.now();
      const publicView = this.#toPublicSession(session);
      this.#safeBroadcastWs({ type: "adb_session_updated", data: publicView });
      this.#notifySessionEvent(session, "closed");
      return {
        status: 502,
        body: {
          ok: false,
          error_code: "ADB_TUNNEL_CLOSED",
          error_message: "ADB tunnel closed while probing device",
          data: publicView,
        },
      };
    }

    const activatedAtMs = Date.now();
    const maxAllowedExpiresAtMs = activatedAtMs + session.duration_sec * 1000;
    let effectiveExpiresAtMs = maxAllowedExpiresAtMs;
    if (parsedExpiresAtMs.present) {
      const phoneExpiresAtMs = parsedExpiresAtMs.value;
      if (phoneExpiresAtMs <= activatedAtMs) {
        this.#closeSessionClient(session);
        try {
          client.close?.();
        } catch {}
        session.status = "expired";
        session.reason = "session_expired";
        session.closed_at_ms = activatedAtMs;
        const publicView = this.#toPublicSession(session);
        this.#safeBroadcastWs({ type: "adb_session_updated", data: publicView });
        this.#notifySessionEvent(session, "expired");
        return {
          status: 410,
          body: {
            ok: false,
            error_code: "ADB_SESSION_EXPIRED",
            error_message: "ADB authorization expired while probing tunnel",
            data: publicView,
          },
        };
      }
      effectiveExpiresAtMs = Math.min(maxAllowedExpiresAtMs, phoneExpiresAtMs);
    }
    const activeDurationMs = Math.max(1, effectiveExpiresAtMs - activatedAtMs);

    session.auto_pair = probeAutoPair;
    session.auto_connect = probeAutoConnect;
    session.status = "active";
    session.connected_at_ms = activatedAtMs;
    session.expires_at_ms = effectiveExpiresAtMs;

    const durationTimer = setTimeout(() => {
      session._durationTimer = null;
      if (this.#closed || this.#sessions.get(sessionId) !== session) return;
      if (session.status !== "active") return;
      void this.#revokeSessionInternal(session, {
        reason: "duration_expired",
        notifyPhone: true,
      }).catch(() => {});
    }, activeDurationMs);
    durationTimer.unref?.();
    session._durationTimer = durationTimer;

    const publicView = this.#toPublicSession(session);
    this.#safeBroadcastWs({
      type: "adb_session_updated",
      data: publicView,
    });
    this.#notifySessionEvent(session, "active");

    return {
      status: 200,
      body: { ok: true, data: publicView },
    };
  }

  /**
   * POST /api/v1/adb/upgrade-to-pair
   * Atomically upgrades an already-authorized 'connect' session (e.g. after 7-day key expiry)
   * into a fresh one-shot 'pair' session inheriting purpose, remaining duration, requester_machine, and notify_target.
   * Strictly restricted to authenticated phone channels ('lan_tls' / 'remote_rpc') so local_http can neither
   * extract hostTickets nor tear down active tunnels into orphaned phone-unaware pair sessions.
   */
  async handleUpgradeToPair({ body, source = "local_http" } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote ADB manager is shutting down" },
      };
    }
    if (!PHONE_TICKET_SOURCES.has(source)) {
      return {
        status: 403,
        body: {
          ok: false,
          error_code: "PHONE_CHANNEL_ONLY",
          error_message: "ADB upgrade-to-pair is restricted to authenticated phone channels ('lan_tls' or 'remote_rpc')",
        },
      };
    }
    if (!this.#checkRateLimit("adb_upgrade", UPGRADE_RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS)) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote ADB upgrade requests" },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const sessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
    if (!ADB_SESSION_ID_RE.test(sessionId)) {
      return {
        status: 400,
        body: { ok: false, error_code: "ADB_INVALID", error_message: "Invalid or missing session_id" },
      };
    }
    const upgradeReason = sanitizeFreeText(payload.reason, 160) || "key_expired_upgrade";

    const session = this.#sessions.get(sessionId);
    if (!session) {
      if (!payload._proxied && this.#peerSync && typeof this.#peerSync.callPeerRpc === "function") {
        this.#pruneRemoteSessionRoutes();
        const route = this.#remoteSessionRoutes.get(sessionId);
        if (route) {
          if (this.#isKnownPeerOffline(route.machine_id)) {
            return {
              status: 503,
              body: {
                ok: false,
                error_code: "SOURCE_MACHINE_OFFLINE",
                error_message: `Remote ADB machine '${route.machine_id}' is offline`,
                source_machine: route.machine_id,
              },
            };
          }
          try {
            const rpcRes = await this.#peerSync.callPeerRpc(route.machine_id, {
              method: "POST",
              path: "/api/v1/adb/upgrade-to-pair",
              body: { session_id: sessionId, reason: upgradeReason, _proxied: true },
              timeoutMs: 15_000,
              skipUnseenCap: true,
            });
            const nowAfter = Date.now();
            if (rpcRes?.status === 200 && rpcRes?.body?.ok && rpcRes?.body?.data) {
              const newSid = typeof rpcRes.body.data.session_id === "string" ? rpcRes.body.data.session_id.trim() : "";
              const approvalExp = Number(rpcRes.body.data.approval_expires_at_ms ?? 0) || 0;
              // Keep old route briefly (60s) so short-lived status queries still resolve upgraded_to_session_id.
              route.expires_at_ms = Math.min(route.expires_at_ms, nowAfter + 60_000);
              if (newSid) {
                // Guard against cross-machine clock skew so a slightly faster local clock never drops the new route.
                const safeExp = Math.max(nowAfter + this.#approvalTimeoutMs + 30_000, approvalExp);
                this.recordRemoteSessionRoute(newSid, route.machine_id, safeExp);
              }
            } else if (
              rpcRes?.status === 409 &&
              rpcRes?.body?.error_code === "ADB_ALREADY_UPGRADED" &&
              typeof rpcRes?.body?.data?.upgraded_to_session_id === "string"
            ) {
              const existingNewSid = rpcRes.body.data.upgraded_to_session_id.trim();
              if (existingNewSid) {
                this.recordRemoteSessionRoute(
                  existingNewSid,
                  route.machine_id,
                  nowAfter + this.#approvalTimeoutMs + 30_000
                );
              }
            } else if (rpcRes?.status === 404 || rpcRes?.body?.error_code === "ADB_SESSION_NOT_FOUND") {
              this.#remoteSessionRoutes.delete(sessionId);
            }
            return rpcRes;
          } catch (err) {
            return this.#formatPeerRpcError(err, route.machine_id);
          }
        }
      }
      return {
        status: 404,
        body: { ok: false, error_code: "ADB_SESSION_NOT_FOUND", error_message: "ADB session not found" },
      };
    }

    const nowMs = Date.now();
    this.#pruneExpiredSessions(nowMs);

    if (session.mode !== "connect") {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "ADB_INVALID",
          error_message: "Only 'connect' mode ADB sessions can be upgraded to 'pair'",
          data: this.#toPublicSession(session),
        },
      };
    }
    if (session.upgraded_to_session_id) {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "ADB_ALREADY_UPGRADED",
          error_message: "ADB session has already been upgraded to a pair session",
          data: {
            ...this.#toPublicSession(session),
            upgraded_to_session_id: session.upgraded_to_session_id,
          },
        },
      };
    }
    if (session._upgrading) {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "ADB_UPGRADE_IN_PROGRESS",
          error_message: "ADB session upgrade is already in progress",
        },
      };
    }
    if (session._upgradeRevoked || session.revoked_at_ms !== null) {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "ADB_SESSION_REVOKED",
          error_message: "Revoked ADB session cannot be upgraded to pair",
          data: this.#toPublicSession(session),
        },
      };
    }
    if (session.decided_at_ms === null || session.connected_at_ms === null) {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "ADB_SESSION_NOT_AUTHORIZED",
          error_message: "Only an already-authorized ADB connect session can be upgraded to pair",
          data: this.#toPublicSession(session),
        },
      };
    }
    if (session.expires_at_ms !== null && nowMs > session.expires_at_ms) {
      return {
        status: 410,
        body: {
          ok: false,
          error_code: "ADB_SESSION_EXPIRED",
          error_message: "ADB session has expired and can no longer be upgraded",
          data: this.#toPublicSession(session),
        },
      };
    }
    const withinClosedGrace =
      session.status === "closed" && nowMs - (session.closed_at_ms ?? nowMs) <= UPGRADE_CLOSED_GRACE_MS;
    if (session.status !== "active" && !withinClosedGrace) {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "ADB_SESSION_NOT_UPGRADEABLE",
          error_message: `ADB session in state '${session.status}' cannot be upgraded to pair`,
          data: this.#toPublicSession(session),
        },
      };
    }

    let otherActiveCount = 0;
    for (const s of this.#sessions.values()) {
      if (s !== session && ACTIVE_STATUSES.has(s.status)) otherActiveCount += 1;
    }
    if (otherActiveCount >= MAX_ACTIVE_ADB_SESSIONS) {
      return {
        status: 429,
        body: {
          ok: false,
          error_code: "ADB_BUSY",
          error_message: `Max active remote ADB sessions (${MAX_ACTIVE_ADB_SESSIONS}) reached; revoke an existing session first`,
        },
      };
    }
    if (!this.#signSessionTicket) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "ADB_UNAVAILABLE",
          error_message: "Session ticket signer is not configured",
        },
      };
    }

    const relayNodes = this.#extractPinnedRelayNodes();
    if (relayNodes.length === 0) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "ADB_RELAY_UNAVAILABLE",
          error_message: "No pinned remote relay nodes available for ADB tunnel",
        },
      };
    }
    if (session.relay_node_id) {
      const idx = relayNodes.findIndex((n) => n.node_id === session.relay_node_id);
      if (idx > 0) {
        const [preferred] = relayNodes.splice(idx, 1);
        relayNodes.unshift(preferred);
      }
    }

    // Synchronous claim before any await to eliminate concurrent double-upgrade races.
    session._upgrading = true;
    try {
      const remainingSec =
        session.expires_at_ms !== null
          ? Math.max(MIN_DURATION_SEC, Math.min(session.duration_sec, Math.ceil((session.expires_at_ms - nowMs) / 1000)))
          : session.duration_sec;

      const newSessionId = `adb_${nowMs.toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
      const iatSec = Math.floor(nowMs / 1000);
      const ticketTtlSec = Math.max(APPROVAL_TICKET_TTL_SEC, Math.ceil(this.#approvalTimeoutMs / 1000) + 30);
      const approvalDeadlineMs = nowMs + this.#approvalTimeoutMs;
      const baseClaims = {
        sid: newSessionId,
        dev: this.#deviceId,
        m: session.requester_machine,
        iat: iatSec,
        exp: iatSec + ticketTtlSec,
        mode: "adb",
      };

      let hostTicket;
      let clientTicket;
      try {
        hostTicket = this.#signSessionTicket({ ...baseClaims, role: "host" });
        clientTicket = this.#signSessionTicket({ ...baseClaims, role: "client" });
      } catch {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "ADB_UNAVAILABLE",
            error_message: "Failed to sign upgraded ADB pair session tickets",
          },
        };
      }
      if (typeof hostTicket !== "string" || !hostTicket || typeof clientTicket !== "string" || !clientTicket) {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "ADB_UNAVAILABLE",
            error_message: "Session ticket signer returned an invalid ticket",
          },
        };
      }

      const relayNodesCopy = relayNodes.map((n) => ({ ...n }));
      const syncProofV2 = computeSyncProofV2(
        this.#authToken,
        CATLINK_OP_ADB_AUTH_REQUEST,
        "adb",
        newSessionId,
        {
          requester_machine: session.requester_machine,
          purpose: session.purpose,
          mode: "pair",
          duration_sec: remainingSec,
          requested_at_ms: nowMs,
        }
      );
      const syncProofV3 = computeSyncProofV2(
        this.#authToken,
        CATLINK_OP_ADB_AUTH_REQUEST,
        "adb",
        newSessionId,
        {
          requester_machine: session.requester_machine,
          purpose: session.purpose,
          mode: "pair",
          duration_sec: remainingSec,
          requested_at_ms: nowMs,
          expires_at_ms: approvalDeadlineMs,
          ticket_sha256: crypto.createHash("sha256").update(hostTicket).digest("hex"),
          relay: {
            sni: this.#relaySni,
            nodes: relayNodesCopy,
          },
        }
      );

      // Tear down old connect tunnel BEFORE inserting newSession into #sessions so a concurrent
      // global handleRevoke during the await window cannot revoke newSession prematurely.
      session.upgraded_to_session_id = newSessionId;
      if (ACTIVE_STATUSES.has(session.status)) {
        await this.#revokeSessionInternal(session, {
          reason: "upgraded_to_pair",
          notifyPhone: false,
          suppressNotify: true,
        });
      } else {
        this.#safeBroadcastWs({
          type: "adb_session_updated",
          data: this.#toPublicSession(session),
        });
      }

      if (this.#closed) {
        session.upgraded_to_session_id = null;
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "GATEWAY_CLOSED",
            error_message: "Remote ADB manager closed while upgrading session",
          },
        };
      }
      if (session._upgradeRevoked) {
        session.upgraded_to_session_id = null;
        return {
          status: 409,
          body: {
            ok: false,
            error_code: "ADB_SESSION_REVOKED",
            error_message: "ADB session was revoked while upgrading",
            data: this.#toPublicSession(session),
          },
        };
      }

      const newSession = {
        session_id: newSessionId,
        device_id: this.#deviceId,
        requester_machine: session.requester_machine,
        purpose: session.purpose,
        mode: "pair",
        duration_sec: remainingSec,
        status: "pending_approval",
        requested_at_ms: nowMs,
        approval_expires_at_ms: approvalDeadlineMs,
        decided_at_ms: null,
        connected_at_ms: null,
        expires_at_ms: null,
        revoked_at_ms: null,
        closed_at_ms: null,
        relay_node_id: null,
        adb_port: null,
        adb_pair_port: null,
        local_port: null,
        pair_local_port: null,
        auto_pair: null,
        auto_connect: null,
        upgraded_from_session_id: session.session_id,
        upgraded_to_session_id: null,
        reason: upgradeReason,
        revoke_reason: null,
        error_message: null,
        _clientTicket: clientTicket,
        _client: null,
        _onClientClose: null,
        _tunnelClosedEarly: false,
        _approvalTimer: null,
        _durationTimer: null,
        _relayNodes: relayNodes.map((n) => ({ ...n })),
        _notifyTarget: session._notifyTarget ? { ...session._notifyTarget } : null,
        _notifiedEvents: new Set(),
        _upgrading: false,
        _upgradeRevoked: false,
        _probeAbortController: null,
      };

      this.#sessions.set(newSessionId, newSession);
      this.#evictRetainedSessionsIfNeeded();

      const approvalTimer = setTimeout(() => {
        newSession._approvalTimer = null;
        if (this.#closed || this.#sessions.get(newSessionId) !== newSession) return;
        if (newSession.status !== "pending_approval") return;
        this.#expirePendingSession(newSession, Date.now());
      }, this.#approvalTimeoutMs);
      approvalTimer.unref?.();
      newSession._approvalTimer = approvalTimer;

      const publicNew = this.#toPublicSession(newSession);
      this.#safeBroadcastWs(
        {
          type: "adb_session_updated",
          data: publicNew,
        },
        { onlySources: ["local_http"] }
      );
      this.#notifySessionEvent(newSession, "upgraded_to_pair", {
        upgradedFromSessionId: session.session_id,
      });

      const relayObj = {
        sni: this.#relaySni,
        nodes: relayNodesCopy.map((n) => ({ ...n })),
      };
      const mobilePayload = {
        session_id: newSessionId,
        requester_machine: newSession.requester_machine,
        purpose: newSession.purpose,
        mode: "pair",
        duration_sec: newSession.duration_sec,
        requested_at_ms: nowMs,
        expires_at_ms: approvalDeadlineMs,
        upgraded_from_session_id: session.session_id,
        ticket: hostTicket,
        relay: {
          sni: this.#relaySni,
          nodes: relayNodesCopy.map((n) => ({ ...n })),
        },
        sync_proof: syncProofV2,
        sync_proof_v2: syncProofV2,
        sync_proof_v3: syncProofV3,
      };

      return {
        status: 200,
        body: {
          ok: true,
          data: {
            ...publicNew,
            upgraded_from_session_id: session.session_id,
            relay: relayObj,
            ticket: hostTicket,
            auth_request: mobilePayload,
          },
        },
      };
    } finally {
      session._upgrading = false;
    }
  }

  /**
   * POST /api/v1/adb/revoke
   * Revokes a single ADB session by session_id or all active/pending sessions when omitted.
   * Tears down local tunnels, cancels timers, destroys tickets, and fans out catlink_adb_revoked.
   */
  async handleRevoke({ body } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote ADB manager is shutting down" },
      };
    }
    if (!this.#checkRateLimit("adb_revoke", REVOKE_RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS)) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote ADB revoke requests" },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const hasSessionId =
      payload.session_id !== undefined && payload.session_id !== null && String(payload.session_id).trim() !== "";
    const reason = sanitizeFreeText(payload.reason, 160) || "revoked_by_user";
    const notifyPhone = payload.notify_phone !== false;

    let targets = [];
    if (hasSessionId) {
      if (typeof payload.session_id !== "string") {
        return {
          status: 400,
          body: { ok: false, error_code: "ADB_INVALID", error_message: "Invalid session_id" },
        };
      }
      const sessionId = payload.session_id.trim();
      if (!ADB_SESSION_ID_RE.test(sessionId)) {
        return {
          status: 400,
          body: { ok: false, error_code: "ADB_INVALID", error_message: "Invalid session_id format" },
        };
      }
      const session = this.#sessions.get(sessionId);
      if (!session) {
        if (!payload._proxied && this.#peerSync && typeof this.#peerSync.callPeerRpc === "function") {
          this.#pruneRemoteSessionRoutes();
          const route = this.#remoteSessionRoutes.get(sessionId);
          if (route) {
            if (this.#isKnownPeerOffline(route.machine_id)) {
              return {
                status: 503,
                body: {
                  ok: false,
                  error_code: "SOURCE_MACHINE_OFFLINE",
                  error_message: `Remote ADB machine '${route.machine_id}' is offline`,
                  source_machine: route.machine_id,
                },
              };
            }
            try {
              const rpcRes = await this.#peerSync.callPeerRpc(route.machine_id, {
                method: "POST",
                path: "/api/v1/adb/revoke",
                body: { ...payload, _proxied: true },
                timeoutMs: 15_000,
              });
              this.#remoteSessionRoutes.delete(sessionId);
              return rpcRes;
            } catch (err) {
              return this.#formatPeerRpcError(err, route.machine_id);
            }
          }
        }
        return {
          status: 404,
          body: { ok: false, error_code: "ADB_SESSION_NOT_FOUND", error_message: "ADB session not found" },
        };
      }
      targets = [session];
    } else {
      for (const s of this.#sessions.values()) {
        if (ACTIVE_STATUSES.has(s.status)) {
          targets.push(s);
        } else if (s.status === "closed") {
          s._upgradeRevoked = true;
          if (s.revoked_at_ms === null) s.revoked_at_ms = Date.now();
        }
      }
    }

    let revokedCount = 0;
    const publicSessions = [];
    for (const s of targets) {
      s._upgradeRevoked = true;
      const revoked = await this.#revokeSessionInternal(s, { reason, notifyPhone });
      if (!revoked && s.status === "closed") {
        if (s.revoked_at_ms === null) s.revoked_at_ms = Date.now();
        s.revoke_reason = s.revoke_reason || reason;
      }
      if (revoked) revokedCount += 1;
      publicSessions.push(this.#toPublicSession(s));
    }

    if (!hasSessionId && !payload._proxied && this.#peerSync && typeof this.#peerSync.callPeerRpc === "function") {
      this.#pruneRemoteSessionRoutes();
      const targetMachines = new Set();
      for (const route of this.#remoteSessionRoutes.values()) {
        if (route?.machine_id && !this.#isKnownPeerOffline(route.machine_id)) {
          targetMachines.add(route.machine_id);
        }
      }
      if (targetMachines.size > 0) {
        const results = await Promise.allSettled(
          [...targetMachines].map(async (machineId) => {
            const rpcRes = await this.#peerSync.callPeerRpc(machineId, {
              method: "POST",
              path: "/api/v1/adb/revoke",
              body: { reason, notify_phone: notifyPhone, _proxied: true },
              timeoutMs: 15_000,
            });
            return { machineId, rpcRes };
          })
        );
        for (const r of results) {
          if (r.status !== "fulfilled") continue;
          const { machineId, rpcRes } = r.value;
          if (rpcRes?.status === 200) {
            const rCount = Number(rpcRes?.body?.data?.revoked_count ?? 0);
            if (Number.isFinite(rCount) && rCount > 0) {
              revokedCount += rCount;
            }
            if (Array.isArray(rpcRes?.body?.data?.sessions)) {
              publicSessions.push(...rpcRes.body.data.sessions);
            }
            for (const [sid, route] of this.#remoteSessionRoutes.entries()) {
              if (route?.machine_id === machineId) {
                this.#remoteSessionRoutes.delete(sid);
              }
            }
          }
        }
      }
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          revoked_count: revokedCount,
          sessions: publicSessions,
        },
      },
    };
  }

  /**
   * GET /api/v1/adb/sessions
   * Returns a single sanitized session when ?session_id=... is provided,
   * or all retained sessions ordered newest-first alongside active_session_count.
   */
  async handleListSessions({ getParam } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote ADB manager is shutting down" },
      };
    }

    this.#pruneExpiredSessions();

    const readParam = typeof getParam === "function" ? getParam : () => null;
    const rawSessionId = readParam("session_id");
    const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
    const directOnly = readParam("direct_only") === "1" || readParam("direct_only") === "true";

    if (sessionId) {
      const session = this.#sessions.get(sessionId);
      if (!session) {
        if (!directOnly && this.#peerSync && typeof this.#peerSync.callPeerRpc === "function") {
          this.#pruneRemoteSessionRoutes();
          const route = this.#remoteSessionRoutes.get(sessionId);
          if (route) {
            if (this.#isKnownPeerOffline(route.machine_id)) {
              return {
                status: 503,
                body: {
                  ok: false,
                  error_code: "SOURCE_MACHINE_OFFLINE",
                  error_message: `Remote ADB machine '${route.machine_id}' is offline`,
                  source_machine: route.machine_id,
                },
              };
            }
            try {
              const rpcRes = await this.#peerSync.callPeerRpc(route.machine_id, {
                method: "GET",
                path: "/api/v1/adb/sessions",
                query: { session_id: sessionId, direct_only: "1" },
                timeoutMs: 10_000,
              });
              const remoteStatus = rpcRes?.body?.data?.status;
              if (rpcRes?.status === 404 || (typeof remoteStatus === "string" && TERMINAL_STATUSES.has(remoteStatus))) {
                this.#remoteSessionRoutes.delete(sessionId);
              } else if (remoteStatus === "active") {
                const nextExp = Number(rpcRes?.body?.data?.expires_at_ms);
                const nowAfter = Date.now();
                if (Number.isFinite(nextExp) && nextExp > nowAfter) {
                  route.expires_at_ms = Math.min(Math.floor(nextExp) + 60_000, nowAfter + MAX_REMOTE_ROUTE_TTL_MS);
                }
              }
              return rpcRes;
            } catch (err) {
              return this.#formatPeerRpcError(err, route.machine_id);
            }
          }
        }
        return {
          status: 404,
          body: { ok: false, error_code: "ADB_SESSION_NOT_FOUND", error_message: "ADB session not found" },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          data: this.#toPublicSession(session),
        },
      };
    }

    const ordered = [...this.#sessions.values()].reverse();
    ordered.sort((a, b) => b.requested_at_ms - a.requested_at_ms);
    let activeCount = 0;
    const sessions = ordered.map((s) => {
      if (ACTIVE_STATUSES.has(s.status)) activeCount += 1;
      return this.#toPublicSession(s);
    });

    const responseData = {
      active_session_count: activeCount,
      sessions,
    };
    if (!directOnly) {
      this.#pruneRemoteSessionRoutes();
      if (this.#remoteSessionRoutes.size > 0) {
        responseData.remote_session_routes = [...this.#remoteSessionRoutes.values()].map((r) => ({
          session_id: r.session_id,
          machine_id: r.machine_id,
          expires_at_ms: r.expires_at_ms,
        }));
      }
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: responseData,
      },
    };
  }
}
