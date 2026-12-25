import { spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_SSH_SESSIONS = 8;
export const DEFAULT_SSH_SESSION_TTL_SEC = 1_800; // 30 minutes
export const MIN_SSH_SESSION_TTL_SEC = 60;
export const MAX_SSH_SESSION_TTL_SEC = 14_400; // 4 hours
export const DEFAULT_SSH_TICKET_TTL_SEC = 60;
export const MIN_SSH_TICKET_TTL_SEC = 15;
export const MAX_SSH_TICKET_TTL_SEC = 300;

const SSH_PROBE_CACHE_TTL_MS = 30_000;
const SSH_PROBE_TIMEOUT_MS = 600;
const MAX_PROXIED_SSH_SESSIONS = 64;
const PROXIED_SSH_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;
const PROXIED_SSH_INFER_WINDOW_MS = 4 * 60 * 60 * 1000;
const RATE_LIMIT_MAX_PER_WINDOW = 20;
const RATE_LIMIT_WINDOW_MS = 10_000;
const ALLOWED_SSH_TRANSPORTS = new Set(["auto", "lan", "relay"]);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MINIMAL_CHILD_ENV_KEYS = [
  "PATH",
  "Path",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "ComSpec",
  "TEMP",
  "TMP",
  "HOME",
];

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

function probeLoopbackTcpPort(port, timeoutMs = SSH_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock?.destroy(); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    try {
      sock = net.createConnection({ host: "127.0.0.1", port });
    } catch {
      done(false);
      return;
    }
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.once("close", () => done(false));
  });
}

function buildMinimalChildEnv() {
  const env = {};
  for (const key of MINIMAL_CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  return env;
}

/**
 * Isolated SSH control-plane & ephemeral loopback-only relay tunnel manager for CatLink.
 * Decoupled from RemoteControl / LocalAppGateway via pure callbacks (zero circular dependencies).
 */
export class CatLinkRemoteSsh {
  #pool;
  #peerSync;
  #deviceId;
  #matchesLocalDeviceFn;
  #signSessionTicket;
  #buildRelayEndpoints;
  #getLanIps;
  #relaySni;
  #sshPort;
  #sshUser;
  #sshEnabled;
  #rateLimitDisabled;

  #sessions = new Map(); // sessionId -> session metadata (never stores tickets)
  #tunnelProcs = new Map(); // sessionId -> ChildProcess
  #sessionTimers = new Map(); // sessionId -> Timeout
  #proxiedSshSessions = new Map(); // sessionId -> { machine_id, device_id, created_at_ms }
  #rateBuckets = new Map(); // bucketKey -> { windowStartMs, count }
  #probeCache = null; // { checkedAtMs, result }
  #inflightProbe = null;
  #onProcessExitBound;
  #exitHookRegistered = false;
  #closed = false;

  constructor({
    pool,
    peerSync = null,
    deviceId,
    matchesLocalDevice,
    signSessionTicket,
    buildRelayEndpoints,
    getLanIps,
    relaySni = "catremote-v1.internal",
    sshPort = 22,
    sshUser = "",
    sshEnabled = true,
    rateLimitDisabled = false,
  } = {}) {
    this.#pool = pool ?? null;
    this.#peerSync = peerSync ?? null;
    this.#deviceId = sanitizeShortToken(deviceId || `dev_${pool?.machineId || "local"}`, 48) || "dev_local";
    this.#matchesLocalDeviceFn =
      typeof matchesLocalDevice === "function"
        ? matchesLocalDevice
        : (id) => id === this.#deviceId || id === this.#pool?.machineId || id === this.#pool?.peerId;
    this.#signSessionTicket = typeof signSessionTicket === "function" ? signSessionTicket : null;
    this.#buildRelayEndpoints = typeof buildRelayEndpoints === "function" ? buildRelayEndpoints : () => [];
    this.#getLanIps = typeof getLanIps === "function" ? getLanIps : () => [];
    this.#relaySni = String(relaySni || "catremote-v1.internal").trim() || "catremote-v1.internal";
    this.#sshPort = clampedFiniteInt(sshPort, 22, 1, 65535);
    this.#sshUser = typeof sshUser === "string" ? sshUser.trim() : "";
    this.#sshEnabled = sshEnabled !== false;
    this.#rateLimitDisabled = rateLimitDisabled === true;

    this.#onProcessExitBound = () => {
      this.#clearAllSessionTimers();
      this.#stopAllTunnels();
    };
    process.once("exit", this.#onProcessExitBound);
    this.#exitHookRegistered = true;
  }

  get deviceId() {
    return this.#deviceId;
  }

  get sshPort() {
    return this.#sshPort;
  }

  get sshEnabled() {
    return this.#sshEnabled;
  }

  get activeSessionCount() {
    this.#pruneExpiredSessions();
    return this.#sessions.size;
  }

  setPeerSync(peerSync) {
    this.#peerSync = peerSync ?? null;
  }

  resetForStart() {
    this.#closed = false;
    this.#probeCache = null;
    if (!this.#exitHookRegistered) {
      process.once("exit", this.#onProcessExitBound);
      this.#exitHookRegistered = true;
    }
  }

  #matchesLocalDevice(id) {
    const clean = String(id ?? "").trim();
    if (!clean) return true;
    return Boolean(this.#matchesLocalDeviceFn(clean));
  }

  #resolveSshUser() {
    if (this.#sshUser) return this.#sshUser;
    try {
      return String(os.userInfo().username || "").trim();
    } catch {
      return "";
    }
  }

  #checkRateLimit(bucket, maxPerWindow = RATE_LIMIT_MAX_PER_WINDOW, windowMs = RATE_LIMIT_WINDOW_MS) {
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

  async probeLocalSsh({ forceRefresh = false } = {}) {
    if (!this.#sshEnabled) {
      return {
        ssh_supported: false,
        ssh_port: this.#sshPort,
        ssh_user: this.#sshUser || "",
      };
    }
    const sshUser = this.#resolveSshUser();

    const nowMs = Date.now();
    if (!forceRefresh && this.#probeCache && nowMs - this.#probeCache.checkedAtMs < SSH_PROBE_CACHE_TTL_MS) {
      return { ...this.#probeCache.result };
    }
    if (!forceRefresh && this.#inflightProbe) {
      const shared = await this.#inflightProbe;
      return { ...shared };
    }

    const runProbe = async () => {
      const listening = await probeLoopbackTcpPort(this.#sshPort, SSH_PROBE_TIMEOUT_MS);
      const result = {
        ssh_supported: Boolean(listening),
        ssh_port: this.#sshPort,
        ssh_user: this.#resolveSshUser(),
      };
      this.#probeCache = { checkedAtMs: Date.now(), result };
      return result;
    };

    const promise = runProbe();
    if (!forceRefresh) {
      this.#inflightProbe = promise;
    }
    try {
      const res = await promise;
      return { ...res };
    } finally {
      if (this.#inflightProbe === promise) {
        this.#inflightProbe = null;
      }
    }
  }

  #clearSessionTimer(sessionId) {
    const timer = this.#sessionTimers.get(sessionId);
    if (!timer) return;
    this.#sessionTimers.delete(sessionId);
    clearTimeout(timer);
  }

  #clearAllSessionTimers() {
    for (const [sid, timer] of this.#sessionTimers.entries()) {
      this.#sessionTimers.delete(sid);
      clearTimeout(timer);
    }
  }

  #stopTunnelForSession(sessionId) {
    const child = this.#tunnelProcs.get(sessionId);
    if (!child) return false;
    this.#tunnelProcs.delete(sessionId);
    try { child.stdin?.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch {}
    }
    return true;
  }

  #stopAllTunnels() {
    for (const [sid, child] of this.#tunnelProcs.entries()) {
      this.#tunnelProcs.delete(sid);
      try { child.stdin?.end(); } catch {}
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch {}
      }
    }
  }

  #terminateLocalSession(sessionId) {
    const existed = this.#sessions.delete(sessionId);
    this.#clearSessionTimer(sessionId);
    this.#stopTunnelForSession(sessionId);
    return existed;
  }

  #pruneExpiredSessions(nowMs = Date.now()) {
    let pruned = 0;
    for (const [sid, sess] of this.#sessions.entries()) {
      if (nowMs >= Number(sess.session_expires_at_ms ?? 0)) {
        this.#terminateLocalSession(sid);
        pruned += 1;
      }
    }
    return pruned;
  }

  #isTunnelProcAlive(sessionId) {
    const child = this.#tunnelProcs.get(sessionId);
    return Boolean(child && child.exitCode === null && child.signalCode === null);
  }

  #reclaimIdleSessionsIfFull() {
    while (this.#sessions.size >= MAX_SSH_SESSIONS) {
      let victimId = null;
      // Priority 1: sessions whose relay tunnel child has already exited
      for (const [sid, sess] of this.#sessions.entries()) {
        if (!this.#isTunnelProcAlive(sid) && (sess.tunnel_exited_at_ms !== null || this.#tunnelProcs.has(sid))) {
          victimId = sid;
          break;
        }
      }
      // Priority 2: LAN-only or non-tunneled sessions that do not own an active local tunnel process
      if (!victimId) {
        for (const [sid, sess] of this.#sessions.entries()) {
          if (!this.#isTunnelProcAlive(sid) && (sess.transport === "lan" || !sess.relay_tunnel_spawned)) {
            victimId = sid;
            break;
          }
        }
      }
      if (!victimId) {
        return false;
      }
      this.#terminateLocalSession(victimId);
    }
    return true;
  }

  #recordProxiedSshSession(sessionId, { machineId, deviceId }) {
    const sid = String(sessionId ?? "").trim();
    if (!sid || !machineId) return;
    const nowMs = Date.now();
    for (const [k, v] of this.#proxiedSshSessions.entries()) {
      if (nowMs - Number(v?.created_at_ms ?? 0) > PROXIED_SSH_SESSION_RETENTION_MS) {
        this.#proxiedSshSessions.delete(k);
      }
    }
    this.#proxiedSshSessions.delete(sid);
    this.#proxiedSshSessions.set(sid, {
      machine_id: machineId,
      device_id: deviceId || `dev_${machineId}`,
      created_at_ms: nowMs,
    });
    while (this.#proxiedSshSessions.size > MAX_PROXIED_SSH_SESSIONS) {
      const oldest = this.#proxiedSshSessions.keys().next().value;
      if (oldest === undefined) break;
      this.#proxiedSshSessions.delete(oldest);
    }
  }

  #clearProxiedSshSessions({ machineId = "", sessionId = "" } = {}) {
    if (sessionId) {
      this.#proxiedSshSessions.delete(sessionId);
      return;
    }
    if (!machineId) return;
    for (const [k, v] of this.#proxiedSshSessions.entries()) {
      if (v?.machine_id === machineId) {
        this.#proxiedSshSessions.delete(k);
      }
    }
  }

  #resolveProxiedTargetForNoDevice({ sessionId = "" } = {}) {
    if (sessionId) {
      if (this.#sessions.has(sessionId)) return null;
      const hit = this.#proxiedSshSessions.get(sessionId);
      if (hit) return hit;
    }
    if (this.#sessions.size > 0) return null;
    const nowMs = Date.now();
    const recentMachines = new Map();
    for (const [sid, rec] of this.#proxiedSshSessions.entries()) {
      if (nowMs - Number(rec?.created_at_ms ?? 0) > PROXIED_SSH_INFER_WINDOW_MS) {
        this.#proxiedSshSessions.delete(sid);
        continue;
      }
      recentMachines.set(rec.machine_id, rec);
    }
    if (recentMachines.size === 1) {
      return [...recentMachines.values()][0];
    }
    return null;
  }

  #spawnSshRelayTunnel({ sessionId, hostTicket, relayNodes, relayNodeId = "", transport = "auto", autoSpawn = true }) {
    if (this.#closed || !this.#sessions.has(sessionId)) {
      return { spawned: false, reason: "session_inactive" };
    }
    if (transport === "lan") {
      return { spawned: false, reason: "lan_transport" };
    }
    if (!autoSpawn) {
      return { spawned: false, reason: "auto_spawn_disabled" };
    }
    if (!Array.isArray(relayNodes) || relayNodes.length === 0) {
      return { spawned: false, reason: "no_relay_nodes" };
    }

    let targetNode = null;
    if (relayNodeId) {
      targetNode = relayNodes.find((n) => n && n.node_id === relayNodeId) ?? null;
      if (!targetNode) {
        return { spawned: false, reason: "relay_node_not_found" };
      }
    } else {
      targetNode =
        relayNodes.find((n) => n && n.host && typeof n.cert_sha256 === "string" && SHA256_HEX_RE.test(n.cert_sha256)) ??
        null;
    }
    if (!targetNode || !targetNode.host || !SHA256_HEX_RE.test(String(targetNode.cert_sha256 || ""))) {
      return { spawned: false, reason: "no_pinned_relay_node" };
    }

    const tunnelScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../remote-tunnel.mjs");
    this.#stopTunnelForSession(sessionId);

    const nodePort = clampedFiniteInt(targetNode.port, 443, 1, 65535);
    const nodeSni = String(targetNode.sni || this.#relaySni).trim() || this.#relaySni;

    // Strictly pin loopback forwarding to the single SSH TCP port with zero UDP ports exposed.
    let child;
    try {
      child = spawn(
        process.execPath,
        [
          tunnelScript,
          "--host",
          String(targetNode.host),
          "--port",
          String(nodePort),
          "--sni",
          nodeSni,
          "--cert-sha256",
          String(targetNode.cert_sha256).toLowerCase(),
          "--allowed-tcp-ports",
          String(this.#sshPort),
          "--allowed-udp-ports",
          "",
        ],
        {
          stdio: ["pipe", "ignore", "pipe"],
          windowsHide: true,
          env: buildMinimalChildEnv(),
        }
      );
    } catch {
      return { spawned: false, reason: "spawn_failed" };
    }

    // Continuously drain stderr and discard excess bytes without pausing so child never blocks on >4 KiB pipe writes.
    let stderrBytes = 0;
    let stderrDiscarding = false;
    child.stderr?.on("data", (chunk) => {
      if (stderrDiscarding) return;
      stderrBytes += chunk.length;
      if (stderrBytes > 4096) {
        stderrDiscarding = true;
      }
    });
    child.stderr?.on("error", () => {});
    child.stdin?.on("error", () => {});

    // Deliver host ticket once over stdin and keep pipe open as parent-death guard until stop/close.
    try {
      child.stdin?.write(`${hostTicket}\n`, "utf8");
    } catch {}

    const markExited = () => {
      if (this.#tunnelProcs.get(sessionId) === child) {
        this.#tunnelProcs.delete(sessionId);
        const sess = this.#sessions.get(sessionId);
        if (sess && !sess.tunnel_exited_at_ms) {
          sess.tunnel_exited_at_ms = Date.now();
        }
      }
    };
    child.once("error", markExited);
    child.once("exit", markExited);

    this.#tunnelProcs.set(sessionId, child);
    const activeSess = this.#sessions.get(sessionId);
    if (activeSess) {
      activeSess.relay_node_id = targetNode.node_id;
      activeSess.relay_tunnel_spawned = true;
      activeSess.tunnel_exited_at_ms = null;
    }

    return {
      spawned: true,
      node_id: targetNode.node_id,
      host: targetNode.host,
      port: nodePort,
      sni: nodeSni,
    };
  }

  async handleSshPrepare({ body } = {}) {
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote SSH manager is shutting down" },
      };
    }
    if (!this.#checkRateLimit("ssh_prepare", RATE_LIMIT_MAX_PER_WINDOW, RATE_LIMIT_WINDOW_MS)) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote SSH prepare requests" },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const hasTransport =
      payload.transport !== undefined && payload.transport !== null && String(payload.transport).trim() !== "";
    const transport = hasTransport ? String(payload.transport).trim().toLowerCase() : "auto";
    if (!ALLOWED_SSH_TRANSPORTS.has(transport)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "REMOTE_INVALID",
          error_message: `Unsupported SSH transport: ${sanitizeShortToken(transport, 32)} (expected auto, lan, or relay)`,
        },
      };
    }

    const targetDevice =
      String(payload.device_id ?? "").trim() || String(payload.host_id ?? "").trim() || this.#deviceId;
    if (!this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload._proxied && this.#peerSync?.callPeerRpc) {
        const rpcRes = await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/ssh/prepare",
          body: { ...payload, transport, _proxied: true },
          timeoutMs: 20_000,
        });
        const proxiedSid = rpcRes?.body?.data?.session_id;
        if (rpcRes?.status === 200 && proxiedSid) {
          this.#recordProxiedSshSession(proxiedSid, {
            machineId: remotePeer.machine_id,
            deviceId: remotePeer.device_id,
          });
        }
        return rpcRes;
      }
      return {
        status: 404,
        body: {
          ok: false,
          error_code: "DEVICE_NOT_FOUND",
          error_message: `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}`,
        },
      };
    }

    const probe = await this.probeLocalSsh({ forceRefresh: true });
    if (this.#closed) {
      return {
        status: 503,
        body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote SSH manager is shutting down" },
      };
    }
    if (!probe.ssh_supported) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "SSH_UNAVAILABLE",
          error_message: this.#sshEnabled
            ? `Local OpenSSH server is not listening on 127.0.0.1:${this.#sshPort}`
            : "Remote SSH access is disabled on this host",
          data: {
            device_id: this.#deviceId,
            ssh_supported: false,
            ssh_port: probe.ssh_port,
            ssh_user: probe.ssh_user,
          },
        },
      };
    }
    if (!this.#signSessionTicket) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "SSH_UNAVAILABLE",
          error_message: "Session ticket signer is not configured",
        },
      };
    }

    const ticketTtlSec = clampedFiniteInt(
      payload.ticket_ttl_sec,
      DEFAULT_SSH_TICKET_TTL_SEC,
      MIN_SSH_TICKET_TTL_SEC,
      MAX_SSH_TICKET_TTL_SEC
    );
    const sessionTtlSec = clampedFiniteInt(
      payload.session_ttl_sec,
      DEFAULT_SSH_SESSION_TTL_SEC,
      MIN_SSH_SESSION_TTL_SEC,
      MAX_SSH_SESSION_TTL_SEC
    );
    const relayNodeId = typeof payload.relay_node_id === "string" ? payload.relay_node_id.trim() : "";
    const clientName =
      String(payload.client_name ?? "CatLink-SSH")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 64) || "CatLink-SSH";

    const nowMs = Date.now();
    this.#pruneExpiredSessions(nowMs);
    if (!this.#reclaimIdleSessionsIfFull()) {
      return {
        status: 429,
        body: {
          ok: false,
          error_code: "SSH_BUSY",
          error_message: `Max active SSH tunnel sessions (${MAX_SSH_SESSIONS}) reached; stop an existing session first`,
          data: {
            device_id: this.#deviceId,
            active_session_count: this.#sessions.size,
            max_sessions: MAX_SSH_SESSIONS,
          },
        },
      };
    }

    const sessionId = `rssh_${nowMs.toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
    const iatSec = Math.floor(nowMs / 1000);
    const expSec = iatSec + ticketTtlSec;
    const expiresAtMs = expSec * 1000;
    const sessionExpiresAtMs = nowMs + sessionTtlSec * 1000;

    const baseClaims = {
      sid: sessionId,
      dev: this.#deviceId,
      m: this.#pool?.machineId || "local",
      iat: iatSec,
      exp: expSec,
      mode: "ssh",
      port: this.#sshPort,
    };
    const clientTicket = this.#signSessionTicket({ ...baseClaims, role: "client" });
    const hostTicket = this.#signSessionTicket({ ...baseClaims, role: "host" });

    const sessionObj = {
      session_id: sessionId,
      device_id: this.#deviceId,
      client_name: clientName,
      transport,
      ssh_port: probe.ssh_port,
      ssh_user: probe.ssh_user,
      relay_node_id: null,
      relay_tunnel_spawned: false,
      tunnel_exited_at_ms: null,
      created_at_ms: nowMs,
      expires_at_ms: expiresAtMs,
      session_expires_at_ms: sessionExpiresAtMs,
      session_ttl_sec: sessionTtlSec,
    };
    this.#sessions.set(sessionId, sessionObj);

    const ttlTimer = setTimeout(() => {
      this.#terminateLocalSession(sessionId);
    }, sessionTtlSec * 1000);
    ttlTimer.unref?.();
    this.#sessionTimers.set(sessionId, ttlTimer);

    const rawLanIps = this.#getLanIps();
    const lanIps = Array.isArray(rawLanIps) ? rawLanIps.filter((ip) => typeof ip === "string" && ip.trim().length > 0) : [];
    const rawRelayNodes = this.#buildRelayEndpoints();
    const relayNodes = Array.isArray(rawRelayNodes) ? rawRelayNodes : [];

    const autoSpawn = payload.auto_spawn_relay_tunnel !== false;
    const relayTunnel = this.#spawnSshRelayTunnel({
      sessionId,
      hostTicket,
      relayNodes,
      relayNodeId,
      transport,
      autoSpawn,
    });

    if (transport === "relay" && autoSpawn && !relayTunnel.spawned) {
      this.#terminateLocalSession(sessionId);
      const reason = relayTunnel.reason || "spawn_failed";
      if (reason === "relay_node_not_found") {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "REMOTE_INVALID",
            error_message: `Requested relay_node_id '${sanitizeShortToken(relayNodeId, 64)}' was not found`,
            data: {
              device_id: this.#deviceId,
              reason,
              relay_node_id: relayNodeId || null,
            },
          },
        };
      }
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "SSH_UNAVAILABLE",
          error_message: `Failed to spawn SSH relay tunnel (${reason})`,
          data: {
            device_id: this.#deviceId,
            reason,
          },
        },
      };
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          session_id: sessionId,
          device_id: this.#deviceId,
          ssh_supported: true,
          ssh_port: probe.ssh_port,
          ssh_user: probe.ssh_user,
          ticket: clientTicket,
          expires_at_ms: expiresAtMs,
          session_expires_at_ms: sessionExpiresAtMs,
          lan_ips: lanIps,
          relay: {
            sni: this.#relaySni,
            nodes: relayNodes,
          },
          relay_tunnel: relayTunnel,
          proxy_command_hint: `node src/catlink-remote-cli.mjs ssh-proxy --device ${this.#deviceId}`,
        },
      },
    };
  }

  async handleSshStop({ body } = {}) {
    if (!this.#checkRateLimit("ssh_stop", RATE_LIMIT_MAX_PER_WINDOW, RATE_LIMIT_WINDOW_MS)) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote SSH stop requests" },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const targetDevice = String(payload.device_id ?? "").trim() || String(payload.host_id ?? "").trim();
    const sessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";

    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload._proxied && this.#peerSync?.callPeerRpc) {
        const rpcRes = await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/ssh/stop",
          body: { ...payload, _proxied: true },
          timeoutMs: 15_000,
        });
        this.#clearProxiedSshSessions({ machineId: remotePeer.machine_id, sessionId });
        return rpcRes;
      }
      return {
        status: 404,
        body: {
          ok: false,
          error_code: "DEVICE_NOT_FOUND",
          error_message: `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}`,
        },
      };
    }

    if (!targetDevice && !payload._proxied && this.#peerSync?.callPeerRpc) {
      const inferred = this.#resolveProxiedTargetForNoDevice({ sessionId });
      if (inferred) {
        const rpcRes = await this.#peerSync.callPeerRpc(inferred.machine_id, {
          method: "POST",
          path: "/api/v1/remote/ssh/stop",
          body: { ...payload, device_id: inferred.device_id, _proxied: true },
          timeoutMs: 15_000,
        });
        this.#clearProxiedSshSessions({ machineId: inferred.machine_id, sessionId });
        return rpcRes;
      }
    }

    this.#pruneExpiredSessions();
    let stoppedSessions = 0;
    if (sessionId) {
      if (this.#terminateLocalSession(sessionId)) {
        stoppedSessions = 1;
      }
    } else {
      stoppedSessions = this.#sessions.size;
      for (const sid of [...this.#sessions.keys()]) {
        this.#terminateLocalSession(sid);
      }
      this.#clearAllSessionTimers();
      this.#stopAllTunnels();
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          device_id: this.#deviceId,
          stopped_sessions: stoppedSessions,
          active_session_count: this.#sessions.size,
        },
      },
    };
  }

  async handleListSshSessions({ getParam } = {}) {
    const readParam = typeof getParam === "function" ? getParam : () => "";
    const targetDevice = String(readParam("device_id") ?? "").trim() || String(readParam("host_id") ?? "").trim();
    const directOnly = readParam("direct_only") === "1" || readParam("direct_only") === "true";

    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !directOnly && this.#peerSync?.callPeerRpc) {
        return await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "GET",
          path: "/api/v1/remote/ssh/sessions",
          query: { device_id: remotePeer.device_id, direct_only: "1" },
          timeoutMs: 10_000,
        });
      }
      return {
        status: 404,
        body: {
          ok: false,
          error_code: "DEVICE_NOT_FOUND",
          error_message: `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}`,
        },
      };
    }

    this.#pruneExpiredSessions();
    const sessions = [...this.#sessions.values()].map((s) => ({
      session_id: s.session_id,
      device_id: s.device_id,
      client_name: s.client_name,
      transport: s.transport,
      ssh_port: s.ssh_port,
      ssh_user: s.ssh_user,
      relay_node_id: s.relay_node_id,
      relay_tunnel_spawned: s.relay_tunnel_spawned,
      tunnel_alive: this.#tunnelProcs.has(s.session_id),
      tunnel_exited_at_ms: s.tunnel_exited_at_ms,
      created_at_ms: s.created_at_ms,
      expires_at_ms: s.expires_at_ms,
      session_expires_at_ms: s.session_expires_at_ms,
    }));

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          device_id: this.#deviceId,
          ssh_port: this.#sshPort,
          active_session_count: sessions.length,
          sessions,
        },
      },
    };
  }

  close() {
    this.#closed = true;
    if (this.#exitHookRegistered) {
      process.off("exit", this.#onProcessExitBound);
      this.#exitHookRegistered = false;
    }
    this.#clearAllSessionTimers();
    this.#stopAllTunnels();
    this.#sessions.clear();
    this.#proxiedSshSessions.clear();
    this.#rateBuckets.clear();
    this.#probeCache = null;
    this.#inflightProbe = null;
  }
}
