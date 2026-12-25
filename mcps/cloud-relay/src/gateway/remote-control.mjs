import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ORIGIN_KINDS, createRelayError } from "../protocol.mjs";
import {
  CATLINK_OP_REMOTE_CLIPBOARD,
  CATLINK_OP_REMOTE_PRIVACY_STATE,
  CATLINK_OP_REMOTE_SIGNAL,
  computeSyncProofV2,
  getMachineRpcEntity,
  mapGatewayErrorToStatus,
} from "../catlink-rpc.mjs";
import { formatFriendlyMachineLabel } from "./peer-sync.mjs";
import { streamFileWithRange, truncateUtf8Bytes, writeJson } from "./http-utils.mjs";
import {
  MAX_INLINE_CLIPBOARD_IMAGE_BYTES,
  MAX_REMOTE_CLIPBOARD_BYTES,
  MAX_REMOTE_CLIPBOARD_IMAGE_BYTES,
  MAX_WALLPAPER_THUMB_BYTES,
  RemoteHostAdapter,
  clampedFiniteInt,
} from "./remote-host-adapter.mjs";
import { detectImageFormat, normalizeClipboardImageMime } from "./remote-clipboard-win32.mjs";
import { AeroDeskHandoffCoordinator } from "./aerodesk-handoff.mjs";

const MAX_ACTIVE_SESSIONS = 8;
const MAX_CLIPBOARD_WRITE_QUEUE = 4;
const DEFAULT_TICKET_TTL_SEC = 60;
const MAX_TICKET_TTL_SEC = 300;
const DEFAULT_IDLE_SHUTDOWN_SEC = 45;
const MAX_IDLE_SHUTDOWN_SEC = 1_800;
const DEFAULT_WARMUP_TTL_SEC = 60;
const MIN_WARMUP_TTL_SEC = 1;
const MAX_WARMUP_TTL_SEC = 180;
const DEFAULT_CLIPBOARD_POLL_MS = 600;
const DEFAULT_SESSION_MAX_IDLE_MS = 4 * 60 * 1000; // 4 minutes without heartbeat/activity
const DEFAULT_TUNNEL_EXIT_GRACE_MS = 60 * 1000; // 60s reconnect window after 443 tunnel exits
const DEFAULT_TUNNEL_ACTIVE_MAX_IDLE_MS = 4 * 60 * 60 * 1000; // Hard safety cap even while tunnel is alive
const MAX_SIGNAL_PAYLOAD_BYTES = 16 * 1024;
const ALLOWED_DISPLAY_MODES = new Set(["primary", "virtual_20_9", "virtual_custom"]);
const ALLOWED_TRANSPORTS = new Set(["auto", "lan", "p2p", "relay"]);
const ALLOWED_PRIVACY_MODES = new Set(["none", "auto", "virtual_exclusive", "capture_exempt_curtain"]);
const DEFAULT_PRIVACY_TOPO_FIRST_CHECK_MS = 1_500;
const DEFAULT_PRIVACY_TOPO_INTERVAL_MS = 5_000;
const DEFAULT_PRIVACY_TOPO_WARMUP_INTERVAL_MS = 1_500;
const DEFAULT_PRIVACY_TOPO_GRACE_MS = 10_000;
const MAX_PRIVACY_VIRTUAL_ENFORCE_ATTEMPTS = 3;
const DEFAULT_INLINE_REMOTE_WALLPAPER_BUDGET_MS = 1_800;

function sha256Hex(input) {
  return crypto.createHash("sha256").update(Buffer.from(String(input ?? ""), "utf8")).digest("hex");
}

function sanitizeShortToken(raw, maxLen = 64) {
  return String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._:-]+/g, "_")
    .slice(0, maxLen);
}

/**
 * Control-plane & signaling coordinator for CatLink Phase 2 Remote Control.
 * Strictly isolated from video/audio data planes so CatLink-Bridge stays inside its 96 MiB memory cap.
 */
export class CatLinkRemoteControl {
  #pool;
  #authToken;
  #ownerSyncEntity;
  #broadcastWs;
  #hostAdapter;
  #deviceId;
  #displayName;
  #relaySni;
  #preferredRelayNodeId;
  #remoteRelayCerts;
  #remoteRelayPorts;
  #ticketSecret;
  #defaultIdleShutdownSec;
  #defaultRelayMaxKbps;
  #clipboardPollMs;
  #sessionMaxIdleMs;
  #tunnelExitGraceMs;
  #stunServers;
  #rateLimitDisabled;
  #inlineRemoteWallpaperBudgetMs;
  #explicitRemoteReady = null;
  #peerSync = null;
  #extraCapabilitiesProvider = null;
  #aerodeskHandoff = null;

  #sessions = new Map(); // sessionId -> sessionObj
  #proxiedRemoteSessions = new Map(); // sessionId -> { machine_id, device_id, created_at_ms }
  #tunnelProcs = new Map(); // sessionId -> { child, stdinClosed }
  #onProcessExitBound;
  #lifecycleChain = Promise.resolve();
  #preparingCount = 0;
  #sessionPreparingCount = 0;
  #idleShutdownTimer = null;
  #warmupTimer = null;
  #warmupCancelled = false;
  #warmupToken = 0;
  #clipboardPollTimer = null;
  #clipboardWatcherStop = null;
  #clipboardBaselineReady = false;
  #clipboardPolling = false;
  #clipboardWritingCount = 0;
  #clipboardWriteGen = 0;
  #clipboardWriteQueued = 0;
  #clipboardWriteChain = Promise.resolve();
  #clipboardSeq = 0;
  #clipboardKind = "empty"; // "empty" | "text" | "image"
  #clipboardMime = "text/plain";
  #clipboardText = "";
  #clipboardImageBuf = null;
  #clipboardImageWidth = null;
  #clipboardImageHeight = null;
  #clipboardSha256 = sha256Hex("");
  #clipboardOrigin = "host";
  #clipboardUpdatedAtMs = 0;
  #lastWrittenClipSeqNum = 0;
  #privacyMode = "none"; // "none" | "virtual_exclusive" | "capture_exempt_curtain"
  #privacyActive = false;
  #privacyWarning = null;
  #privacyLost = false;
  #privacyReason = null;
  #privacyCurtainHandle = null;
  #privacyEpoch = 0;
  #privacyStartAbort = null;
  #apolloDdOptionDirty = false;
  #privacyStateSeq = 0;
  #privacyTopoFirstTimer = null;
  #privacyTopoInterval = null;
  #privacyTopoChecking = false;
  #privacyTopoMonitorEpoch = 0;
  #privacyTopoStartedAtMs = 0;
  #privacyVirtualAchieved = false;
  #privacyVirtualEnforceAttempts = 0;
  #privacyDpiSynced = false;
  #lastPhysicalDpiPercent = 0;
  #privacyTopoFirstCheckMs = DEFAULT_PRIVACY_TOPO_FIRST_CHECK_MS;
  #privacyTopoIntervalMs = DEFAULT_PRIVACY_TOPO_INTERVAL_MS;
  #privacyTopoGraceMs = DEFAULT_PRIVACY_TOPO_GRACE_MS;
  #privacyTransitionChain = Promise.resolve();
  #rateBuckets = new Map(); // bucketKey -> { windowStartMs, count }
  #lockscreenRescue = false;
  #prelogonRescueInstalledProvider = null;
  #handoffDraining = false;
  #onTunnelIdle = null;
  #rescueSweepTimer = null;
  #closeController = new AbortController();
  #closed = false;

  constructor({
    pool,
    authToken,
    ownerSyncEntity = null,
    broadcastWs,
    hostAdapter = null,
    aerodeskHandoff = null,
    workDir = null,
    remoteConfig = {},
    lanIpsProvider = null,
    lockscreenRescue = false,
    prelogonRescueInstalledProvider = null,
  }) {
    this.#pool = pool;
    this.#authToken = String(authToken ?? "");
    this.#ownerSyncEntity = ownerSyncEntity ?? null;
    this.#broadcastWs = typeof broadcastWs === "function" ? broadcastWs : () => {};
    this.#lockscreenRescue = Boolean(lockscreenRescue);
    this.#prelogonRescueInstalledProvider =
      typeof prelogonRescueInstalledProvider === "function" ? prelogonRescueInstalledProvider : null;
    const cfg = remoteConfig && typeof remoteConfig === "object" ? remoteConfig : {};
    this.#deviceId = sanitizeShortToken(cfg.device_id || `dev_${pool.machineId || "local"}`, 48) || "dev_local";
    this.#displayName =
      String(cfg.display_name ?? "").trim() || formatFriendlyMachineLabel(pool.machineId || "local");
    this.#relaySni = String(cfg.remote_relay_sni || "catremote-v1.internal").trim();
    this.#privacyTopoFirstCheckMs = clampedFiniteInt(cfg.privacy_topology_first_check_ms, DEFAULT_PRIVACY_TOPO_FIRST_CHECK_MS, 50, 15_000);
    this.#privacyTopoIntervalMs = clampedFiniteInt(cfg.privacy_topology_interval_ms, DEFAULT_PRIVACY_TOPO_INTERVAL_MS, 100, 30_000);
    this.#privacyTopoGraceMs =
      cfg.privacy_topology_grace_ms !== undefined
        ? clampedFiniteInt(cfg.privacy_topology_grace_ms, DEFAULT_PRIVACY_TOPO_GRACE_MS, 0, 30_000)
        : this.#privacyTopoFirstCheckMs >= 1_000
          ? DEFAULT_PRIVACY_TOPO_GRACE_MS
          : 0;
    this.#preferredRelayNodeId = typeof cfg.preferred_relay_node_id === "string" ? cfg.preferred_relay_node_id.trim() : "";
    this.#remoteRelayCerts =
      cfg.remote_relay_certs && typeof cfg.remote_relay_certs === "object" ? { ...cfg.remote_relay_certs } : {};
    this.#remoteRelayPorts =
      cfg.remote_relay_ports && typeof cfg.remote_relay_ports === "object" ? { ...cfg.remote_relay_ports } : {};
    const explicitSecret = String(cfg.remote_relay_secret || "").trim();
    if (explicitSecret.length >= 16) {
      this.#ticketSecret = explicitSecret;
    } else if (this.#authToken.length >= 8) {
      this.#ticketSecret = crypto
        .createHmac("sha256", Buffer.from(this.#authToken, "utf8"))
        .update("catlink-remote-ticket-v1", "utf8")
        .digest("hex");
    } else {
      // Never fall back to a static secret string
      this.#ticketSecret = crypto.randomBytes(32).toString("hex");
    }
    this.#defaultIdleShutdownSec = clampedFiniteInt(
      cfg.idle_shutdown_sec,
      DEFAULT_IDLE_SHUTDOWN_SEC,
      0,
      MAX_IDLE_SHUTDOWN_SEC
    );
    this.#defaultRelayMaxKbps = clampedFiniteInt(cfg.relay_max_bitrate_kbps, 18_000, 1_000, 40_000);
    this.#clipboardPollMs = clampedFiniteInt(cfg.clipboard_poll_ms, DEFAULT_CLIPBOARD_POLL_MS, 100, 5_000);
    this.#sessionMaxIdleMs = clampedFiniteInt(
      cfg.session_max_idle_ms,
      DEFAULT_SESSION_MAX_IDLE_MS,
      200,
      24 * 60 * 60 * 1000
    );
    this.#tunnelExitGraceMs = clampedFiniteInt(
      cfg.tunnel_exit_grace_ms,
      DEFAULT_TUNNEL_EXIT_GRACE_MS,
      100,
      10 * 60 * 1000
    );
    this.#rateLimitDisabled = cfg.rate_limit_disabled === true;
    this.#inlineRemoteWallpaperBudgetMs = clampedFiniteInt(
      cfg.inline_remote_wallpaper_budget_ms,
      DEFAULT_INLINE_REMOTE_WALLPAPER_BUDGET_MS,
      50,
      10_000
    );
    this.#explicitRemoteReady = typeof cfg.remote_ready === "boolean" ? cfg.remote_ready : null;
    this.#stunServers =
      Array.isArray(cfg.stun_servers) && cfg.stun_servers.length > 0
        ? cfg.stun_servers.map(String)
        : ["stun:stun.miwifi.com:3478", "stun:stun.qq.com:3478"];

    this.#hostAdapter =
      hostAdapter ??
      new RemoteHostAdapter({
        workDir: cfg.work_dir ?? (workDir ? `${workDir}/remote` : undefined),
        cacheDir: cfg.cache_dir,
        apolloDir: cfg.apollo_dir,
        apolloExe: cfg.apollo_exe,
        apolloArgs: cfg.apollo_args,
        apolloManagedFile: cfg.apollo_managed_file,
        apolloApiUrl: cfg.apollo_api_url,
        apolloUsername: cfg.apollo_username,
        apolloPassword: cfg.apollo_password,
        apolloStateFile: cfg.apollo_state_file,
        apolloPorts: cfg.apollo_ports,
        managedStartCmd: cfg.managed_start_cmd,
        managedStopCmd: cfg.managed_stop_cmd,
        apolloServiceName: cfg.apollo_service_name,
        preferWindowsService: cfg.prefer_windows_service,
        startupWaitMs: cfg.startup_wait_ms,
        ffmpegPath: cfg.ffmpeg_path,
        lanIpsProvider: lanIpsProvider ?? cfg.lan_ips_provider,
        lockscreenRescue: this.#lockscreenRescue,
      });

    const runningUnderNodeTest =
      Boolean(process.env.NODE_TEST_CONTEXT) ||
      (Array.isArray(process.execArgv) && process.execArgv.includes("--test"));
    const hasExplicitAeroDeskFlag = typeof cfg.aerodesk_handoff_enabled === "boolean";
    const usingRealHostAdapter = !hostAdapter || hostAdapter instanceof RemoteHostAdapter;
    const aerodeskEnabled = this.#lockscreenRescue
      ? false
      : hasExplicitAeroDeskFlag
        ? cfg.aerodesk_handoff_enabled
        : process.platform === "win32" && usingRealHostAdapter && !runningUnderNodeTest;
    this.#aerodeskHandoff =
      aerodeskHandoff ??
      new AeroDeskHandoffCoordinator({
        enabled: aerodeskEnabled,
        timeoutMs: cfg.aerodesk_handoff_timeout_ms,
        pipePath: cfg.aerodesk_pipe_path,
        sessionId: Number.isInteger(cfg.aerodesk_session_id) ? cfg.aerodesk_session_id : null,
        eventEnabled: cfg.aerodesk_event_enabled !== false,
        eventNames: Array.isArray(cfg.aerodesk_event_names) ? cfg.aerodesk_event_names : undefined,
      });

    this.#onProcessExitBound = () => {
      this.#stopAllTunnels();
      this.#stopPrivacyCurtainSync();
      this.#aerodeskHandoff?.disposeEventHolderSync?.();
    };
    process.once("exit", this.#onProcessExitBound);
  }

  get aerodeskHandoff() {
    return this.#aerodeskHandoff;
  }

  warmupAeroDeskHandoff() {
    if (this.#closed) return;
    this.#aerodeskHandoff?.warmupSessionId?.();
  }

  get deviceId() {
    return this.#deviceId;
  }

  get activeSessionCount() {
    return this.#sessions.size;
  }

  setPeerSync(peerSync) {
    this.#peerSync = peerSync ?? null;
  }

  setExtraCapabilitiesProvider(provider) {
    this.#extraCapabilitiesProvider = typeof provider === "function" ? provider : null;
  }

  get relaySni() {
    return this.#relaySni;
  }

  signSessionTicket(claims) {
    return this.#signSessionTicket(claims);
  }

  buildRelayEndpoints() {
    return this.#buildRelayEndpoints();
  }

  getLanIps() {
    return this.#hostAdapter.getLanIps();
  }

  isRemoteReady() {
    if (this.#explicitRemoteReady === false) return false;
    return Boolean(this.#hostAdapter?.isApolloInstalled?.());
  }

  matchesLocalDevice(id) {
    return this.#matchesLocalDevice(id);
  }

  #matchesLocalDevice(id) {
    return id === this.#deviceId || id === this.#pool.machineId || id === this.#pool.peerId;
  }

  #checkRateLimit(bucket, maxPerWindow, windowMs = 10_000) {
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

  #runLifecycleSerialized(fn) {
    const next = this.#lifecycleChain.then(fn, fn);
    this.#lifecycleChain = next.then(() => {}, () => {});
    return next;
  }

  resetForStart() {
    this.#closed = false;
    this.#closeController = new AbortController();
    this.#warmupCancelled = false;
    this.#hostAdapter?.resetForStart?.();
    this.#aerodeskHandoff?.resetForStart?.();
  }

  #signSessionTicket(payloadObj) {
    const bodyB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
    const mac = crypto
      .createHmac("sha256", Buffer.from(this.#ticketSecret, "utf8"))
      .update(`CRMT-TICKET-V1|${bodyB64}`, "utf8")
      .digest("base64url");
    return `${bodyB64}.${mac}`;
  }

  verifySessionTicket(
    ticket,
    nowSec = Math.floor(Date.now() / 1000),
    { expectedDeviceId = null, expectedRole = null } = {}
  ) {
    const parts = String(ticket ?? "").split(".");
    if (parts.length !== 2) return { valid: false, reason: "FORMAT_INVALID" };
    const [bodyB64, sigB64] = parts;
    const expected = crypto
      .createHmac("sha256", Buffer.from(this.#ticketSecret, "utf8"))
      .update(`CRMT-TICKET-V1|${bodyB64}`, "utf8")
      .digest("base64url");
    const a = Buffer.from(sigB64, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: "SIGNATURE_INVALID" };
    }
    try {
      const payload = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf8"));
      if (
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload) ||
        typeof payload.sid !== "string" ||
        payload.sid.length === 0 ||
        typeof payload.exp !== "number" ||
        !Number.isFinite(payload.exp)
      ) {
        return { valid: false, reason: "PAYLOAD_INVALID" };
      }
      if (expectedRole && payload.role && payload.role !== expectedRole) {
        return { valid: false, reason: "ROLE_MISMATCH" };
      }
      if (typeof payload.iat === "number" && Number.isFinite(payload.iat) && payload.iat > nowSec + 60) {
        return { valid: false, reason: "TICKET_NOT_YET_VALID" };
      }
      if (payload.exp < nowSec) {
        return { valid: false, reason: "TICKET_EXPIRED" };
      }
      if (expectedDeviceId && payload.dev !== expectedDeviceId) {
        return { valid: false, reason: "DEVICE_MISMATCH" };
      }
      return { valid: true, payload };
    } catch {
      return { valid: false, reason: "PAYLOAD_INVALID" };
    }
  }

  #buildRelayEndpoints() {
    const effective = this.#pool.getEffectiveCloudNodes?.() ?? [];
    const nodes = [];
    for (const node of effective) {
      if (!node?.node_id || (node.state && node.state !== "ACTIVE")) continue;
      const ep = Array.isArray(node.endpoints) ? node.endpoints[0] : null;
      if (!ep?.host) continue;
      const manifestRelay = node.remote_relay && typeof node.remote_relay === "object" ? node.remote_relay : null;
      const overrideCert = this.#remoteRelayCerts[node.node_id] || manifestRelay?.cert_sha256 || "";
      const rawPort = this.#remoteRelayPorts[node.node_id] ?? manifestRelay?.port ?? 443;
      const overridePort = clampedFiniteInt(rawPort, 443, 1, 65535);
      const relaySni =
        typeof manifestRelay?.sni === "string" && manifestRelay.sni.trim().length > 0
          ? manifestRelay.sni.trim()
          : this.#relaySni;
      nodes.push({
        node_id: node.node_id,
        host: ep.host,
        port: overridePort,
        sni: relaySni,
        // Never fall back to message-relay cert_sha256; cat-remote-relay has its own pinned cert
        cert_sha256: typeof overrideCert === "string" && /^[a-f0-9]{64}$/i.test(overrideCert) ? overrideCert.toLowerCase() : "",
        priority: Number(node.priority ?? 100),
      });
    }
    nodes.sort((a, b) => {
      const prioDiff = b.priority - a.priority;
      if (prioDiff !== 0) return prioDiff;
      if (this.#preferredRelayNodeId) {
        const aPref = a.node_id === this.#preferredRelayNodeId ? -1 : 0;
        const bPref = b.node_id === this.#preferredRelayNodeId ? -1 : 0;
        if (aPref !== bPref) return aPref - bPref;
      }
      return a.node_id.localeCompare(b.node_id);
    });
    return nodes;
  }

  #cancelIdleShutdown() {
    if (this.#idleShutdownTimer) {
      clearTimeout(this.#idleShutdownTimer);
      this.#idleShutdownTimer = null;
    }
  }

  #cancelWarmupTimer() {
    if (this.#warmupTimer) {
      clearTimeout(this.#warmupTimer);
      this.#warmupTimer = null;
    }
  }

  getActiveSessionCount() {
    return this.#sessions.size;
  }

  getActiveRelayTunnelCount() {
    return this.#tunnelProcs.size + this.#preparingCount;
  }

  hasActiveRelayTunnels() {
    return this.#tunnelProcs.size > 0 || this.#preparingCount > 0;
  }

  #ensureRescueSessionSweep() {
    if (!this.#lockscreenRescue || this.#closed || this.#rescueSweepTimer || this.#sessions.size === 0) return;
    const sweepMs = Math.min(30_000, Math.max(500, Math.floor(Math.min(this.#sessionMaxIdleMs, this.#tunnelExitGraceMs) / 3)));
    this.#rescueSweepTimer = setInterval(() => {
      if (this.#closed) return;
      this.#pruneStaleSessions();
      if (this.#sessions.size === 0 && this.#rescueSweepTimer) {
        clearInterval(this.#rescueSweepTimer);
        this.#rescueSweepTimer = null;
      }
    }, sweepMs);
    this.#rescueSweepTimer.unref?.();
  }

  setOnTunnelIdleCallback(fn) {
    this.#onTunnelIdle = typeof fn === "function" ? fn : null;
  }

  enterHandoffDrainMode() {
    this.#handoffDraining = true;
    this.#cancelIdleShutdown();
    this.#cancelWarmupTimer();
  }

  #notifyTunnelIdleIfReady() {
    if (this.#tunnelProcs.size === 0 && this.#preparingCount === 0 && this.#onTunnelIdle) {
      try {
        this.#onTunnelIdle();
      } catch {}
    }
  }

  #scheduleWarmupExpiry(ttlSec, expectedToken) {
    this.#cancelWarmupTimer();
    if (this.#closed || this.#handoffDraining || this.#sessions.size > 0 || this.#preparingCount > 0) return;
    this.#warmupTimer = setTimeout(() => {
      this.#warmupTimer = null;
      if (this.#closed || this.#warmupToken !== expectedToken) return;
      if (this.#sessions.size > 0 || this.#preparingCount > 0) return;
      this.#warmupCancelled = true;
      this.#hostAdapter?.stopInputFocusProbe?.();
      this.#scheduleIdleShutdown(0);
    }, ttlSec * 1000);
    this.#warmupTimer.unref?.();
  }

  async #seedClipboardBaselineAsync(seedTimeMs) {
    const baseGen = this.#clipboardWriteGen;
    try {
      const curClip = await this.#hostAdapter.readClipboardText();
      if (
        !this.#closed &&
        this.#sessions.size > 0 &&
        !this.#clipboardBaselineReady &&
        this.#clipboardWritingCount === 0 &&
        baseGen === this.#clipboardWriteGen
      ) {
        this.#clipboardText = curClip;
        this.#clipboardSha256 = sha256Hex(curClip);
        this.#clipboardOrigin = this.#deviceId;
        this.#clipboardUpdatedAtMs = seedTimeMs;
        this.#clipboardBaselineReady = true;
      }
    } catch {
      // Leave baseline unseeded; watcher or next explicit GET/POST will seed safely
    }
  }

  async #hasActiveApolloStreamSafe() {
    if (this.#closed) return false;
    if (typeof this.#hostAdapter?.hasActiveApolloStream !== "function") return false;
    try {
      return Boolean(await this.#hostAdapter.hasActiveApolloStream());
    } catch {
      return false;
    }
  }

  #notifyPeerPresenceChanged() {
    if (this.#closed || !this.#peerSync?.broadcastLocalPresence) return;
    void this.#peerSync.broadcastLocalPresence({ forceRefresh: false, requestReply: false }).catch(() => {});
  }

  async #acquireAeroDeskRemoteHold({ reason = "catlink_remote_session" } = {}) {
    if (this.#closed || !this.#aerodeskHandoff?.enabled) return null;
    try {
      return await this.#aerodeskHandoff.hold({ reason });
    } catch {
      return null;
    }
  }

  async #maybeReleaseAeroDeskHoldUnderLifecycle({ reason = "catlink_remote_idle" } = {}) {
    if (this.#closed || !this.#aerodeskHandoff?.enabled || !this.#aerodeskHandoff.isHeld) return false;
    if (this.#sessions.size > 0 || this.#sessionPreparingCount > 0) return false;
    if (await this.#hasActiveApolloStreamSafe()) return false;
    // Re-check synchronously after async stream check in case a new prepare entered
    if (this.#closed || this.#sessions.size > 0 || this.#sessionPreparingCount > 0) return false;
    await this.#aerodeskHandoff.release({ reason }).catch(() => {});
    return true;
  }

  #scheduleAeroDeskReleaseCheck({ reason = "catlink_remote_idle" } = {}) {
    if (this.#closed || !this.#aerodeskHandoff?.enabled || !this.#aerodeskHandoff.isHeld) return;
    void this.#runLifecycleSerialized(async () => {
      await this.#maybeReleaseAeroDeskHoldUnderLifecycle({ reason });
    });
  }

  #scheduleIdleShutdown(delaySec, { force = false } = {}) {
    this.#cancelIdleShutdown();
    if (this.#closed || this.#handoffDraining || this.#sessions.size > 0 || this.#preparingCount > 0) return;
    const execStop = () => {
      void this.#runLifecycleSerialized(async () => {
        if (this.#closed || this.#handoffDraining || this.#sessions.size > 0 || this.#preparingCount > 0) return;
        if (!force && (await this.#hasActiveApolloStreamSafe())) {
          // Never kill a live Moonlight/CatLink streaming session due to expired warmup or missing heartbeat!
          const recheckSec = Math.max(this.#defaultIdleShutdownSec, 60);
          this.#scheduleIdleShutdown(recheckSec, { force: false });
          return;
        }
        const wasVirtualOrDirty = this.#privacyMode === "virtual_exclusive" || this.#apolloDdOptionDirty;
        await this.#deactivatePrivacyAndRecoverDisplays({ reason: "idle_reclaimed" });
        const stopRes = await this.#hostAdapter.stopApollo().catch(() => null);
        if (this.#closed) return;
        await this.#ensurePhysicalDisplayLit({ allowDuringActiveSession: false, wasVirtualOrDirty });
        await this.#maybeReleaseAeroDeskHoldUnderLifecycle({ reason: "idle_reclaimed" });
        const apolloRunningAfter = stopRes?.stopped
          ? false
          : Boolean((await this.#hostAdapter.getApolloStatus().catch(() => ({ running: false }))).running);
        this.#broadcastWs(
          {
            type: "remote_session_state",
            data: {
              state: "stopped",
              session_id: null,
              device_id: this.#deviceId,
              apollo_running: apolloRunningAfter,
              active_session_count: this.#sessions.size,
              apollo_stop_action: "idle_reclaimed",
              updated_at_ms: Date.now(),
            },
          },
          null
        );
        this.#notifyPeerPresenceChanged();
      });
    };
    if (delaySec <= 0) {
      execStop();
      return;
    }
    this.#idleShutdownTimer = setTimeout(() => {
      this.#idleShutdownTimer = null;
      execStop();
    }, delaySec * 1000);
    this.#idleShutdownTimer.unref?.();
  }

  #ingestHostClipboardSample(sampleOrText, { fromWatcher = false } = {}) {
    if (this.#closed || this.#sessions.size === 0 || this.#clipboardWritingCount > 0) return;
    const sample =
      typeof sampleOrText === "string"
        ? {
            kind: sampleOrText.length > 0 ? "text" : "empty",
            mime: "text/plain",
            text: sampleOrText,
            imageBuf: null,
            width: null,
            height: null,
            seqNum: 0,
          }
        : sampleOrText && typeof sampleOrText === "object"
          ? sampleOrText
          : null;
    if (!sample) return;
    const seqNum = Number(sample.seqNum ?? 0) || 0;
    if (seqNum > 0 && seqNum === this.#lastWrittenClipSeqNum) {
      // Exact Win32 GetClipboardSequenceNumber() match for our own write -> zero echo/GDI+ re-encode loop!
      return;
    }

    if (sample.kind === "image" && Buffer.isBuffer(sample.imageBuf) && sample.imageBuf.length > 0) {
      if (sample.imageBuf.length > MAX_REMOTE_CLIPBOARD_IMAGE_BYTES) return;
      const digest = sample.sha256 || crypto.createHash("sha256").update(sample.imageBuf).digest("hex");
      const mime = normalizeClipboardImageMime(sample.mime || "image/png");
      if (!this.#clipboardBaselineReady) {
        this.#clipboardKind = "image";
        this.#clipboardMime = mime;
        this.#clipboardText = "";
        this.#clipboardImageBuf = sample.imageBuf;
        this.#clipboardImageWidth = sample.width ?? null;
        this.#clipboardImageHeight = sample.height ?? null;
        this.#clipboardSha256 = digest;
        this.#clipboardOrigin = this.#deviceId;
        this.#clipboardUpdatedAtMs = Date.now();
        this.#clipboardBaselineReady = true;
        return;
      }
      if (this.#clipboardKind === "image" && digest === this.#clipboardSha256) return;
      this.#clipboardKind = "image";
      this.#clipboardMime = mime;
      this.#clipboardText = "";
      this.#clipboardImageBuf = sample.imageBuf;
      this.#clipboardImageWidth = sample.width ?? null;
      this.#clipboardImageHeight = sample.height ?? null;
      this.#clipboardSha256 = digest;
      this.#clipboardSeq += 1;
      this.#clipboardOrigin = this.#deviceId;
      this.#clipboardUpdatedAtMs = Date.now();
      this.#fanoutClipboardEvent({ includeCloud: true, fromWatcher });
      return;
    }

    const normalized = truncateUtf8Bytes(String(sample.text ?? ""), MAX_REMOTE_CLIPBOARD_BYTES);
    const digest = sha256Hex(normalized);
    const nextKind = normalized.length > 0 ? "text" : "empty";
    if (!this.#clipboardBaselineReady) {
      // First observation after prepare only aligns baseline without broadcasting stale host secret
      this.#clipboardKind = nextKind;
      this.#clipboardMime = "text/plain";
      this.#clipboardText = normalized;
      this.#clipboardImageBuf = null;
      this.#clipboardImageWidth = null;
      this.#clipboardImageHeight = null;
      this.#clipboardSha256 = digest;
      this.#clipboardOrigin = this.#deviceId;
      this.#clipboardUpdatedAtMs = Date.now();
      this.#clipboardBaselineReady = true;
      return;
    }
    if (this.#clipboardKind !== "image" && digest === this.#clipboardSha256) return;
    this.#clipboardKind = nextKind;
    this.#clipboardMime = "text/plain";
    this.#clipboardText = normalized;
    this.#clipboardImageBuf = null;
    this.#clipboardImageWidth = null;
    this.#clipboardImageHeight = null;
    this.#clipboardSha256 = digest;
    this.#clipboardSeq += 1;
    this.#clipboardOrigin = this.#deviceId;
    this.#clipboardUpdatedAtMs = Date.now();
    this.#fanoutClipboardEvent({ includeCloud: true, fromWatcher });
  }

  #ensureClipboardMonitor() {
    if (this.#closed || this.#sessions.size === 0) return;
    // Asynchronously prewarm the Win32/UIA3 input-focus probe so the first mobile tap hits ~1-2 ms warm path
    this.#hostAdapter?.warmupInputFocus?.();
    // Prefer single long-lived OS sequence watcher (zero repeated PowerShell cold-starts)
    if (!this.#clipboardWatcherStop && typeof this.#hostAdapter.startClipboardWatcher === "function") {
      let watcherStopRef = null;
      const stopFn = this.#hostAdapter.startClipboardWatcher(
        (sample) => this.#ingestHostClipboardSample(sample, { fromWatcher: true }),
        {
          pollMs: this.#clipboardPollMs,
          multimodal: true,
          onExit: () => {
            if (watcherStopRef && this.#clipboardWatcherStop === watcherStopRef) {
              this.#clipboardWatcherStop = null;
            }
          },
        }
      );
      if (typeof stopFn === "function") {
        watcherStopRef = stopFn;
        this.#clipboardWatcherStop = stopFn;
      }
    }
    if (!this.#clipboardPollTimer) {
      // When watcher is active, timer only runs lightweight orphan-session sweep (auto-tightens for short idle budgets)
      const sweepCap = Math.min(1_000, Math.max(80, Math.floor(Math.min(this.#sessionMaxIdleMs, this.#tunnelExitGraceMs) / 3)));
      const timerInterval = this.#clipboardWatcherStop ? sweepCap : Math.min(this.#clipboardPollMs, sweepCap);
      this.#clipboardPollTimer = setInterval(() => {
        void this.#pollHostClipboardOnce();
      }, timerInterval);
      this.#clipboardPollTimer.unref?.();
    }
  }

  #stopClipboardMonitorIfIdle() {
    if (this.#sessions.size > 0) return;
    if (this.#rescueSweepTimer) {
      clearInterval(this.#rescueSweepTimer);
      this.#rescueSweepTimer = null;
    }
    if (this.#clipboardWatcherStop) {
      try { this.#clipboardWatcherStop(); } catch {}
      this.#clipboardWatcherStop = null;
    }
    if (this.#clipboardPollTimer) {
      clearInterval(this.#clipboardPollTimer);
      this.#clipboardPollTimer = null;
    }
    this.#hostAdapter?.stopInputFocusProbe?.();
    this.#clipboardBaselineReady = false;
  }

  #stopTunnelForSession(sessionId) {
    const child = this.#tunnelProcs.get(sessionId);
    if (!child) return;
    this.#tunnelProcs.delete(sessionId);
    try { child.stdin?.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch {}
    }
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

  #buildMinimalChildEnv() {
    const allow = ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "ComSpec", "TEMP", "TMP", "HOME"];
    const env = {};
    for (const k of allow) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    return env;
  }

  #spawnRelayTunnelIfRequested({ sessionId, hostTicket, relayNodes, relayNodeId = "", transport = "auto", autoSpawn = false }) {
    if (this.#closed || !this.#sessions.has(sessionId) || (!autoSpawn && transport !== "relay")) {
      return { spawned: false, reason: "not_requested" };
    }
    let targetNode = null;
    if (relayNodeId) {
      targetNode = relayNodes.find((n) => n.node_id === relayNodeId) ?? null;
      if (!targetNode) {
        return { spawned: false, reason: "relay_node_not_found" };
      }
    } else {
      targetNode = relayNodes.find((n) => typeof n.cert_sha256 === "string" && /^[a-f0-9]{64}$/i.test(n.cert_sha256)) ?? null;
    }
    if (!targetNode || !targetNode.host || !/^[a-f0-9]{64}$/i.test(String(targetNode.cert_sha256 || ""))) {
      return { spawned: false, reason: "no_pinned_relay_node" };
    }
    const ports = this.#hostAdapter.apolloPorts;
    const allowedTcp = [ports.https, ports.http, ports.rtsp].filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535);
    const allowedUdp = [
      ...new Set(
        [ports.video_udp, ports.control_udp, ports.audio_udp, ports.mic_udp ?? 48002, ports.rtsp ?? 48010].filter(
          (p) => Number.isInteger(p) && p >= 1 && p <= 65535
        )
      ),
    ];
    const videoPort = Number.isInteger(ports.video_udp) ? ports.video_udp : 47998;

    const tunnelScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../remote-tunnel.mjs");
    this.#stopTunnelForSession(sessionId);

    // Isolated short-lived child process with minimal env whitelist & stdin-only ticket delivery
    const child = spawn(
      process.execPath,
      [
        tunnelScript,
        "--host",
        String(targetNode.host),
        "--port",
        String(targetNode.port || 443),
        "--sni",
        String(targetNode.sni || this.#relaySni),
        "--cert-sha256",
        String(targetNode.cert_sha256),
        "--allowed-tcp-ports",
        allowedTcp.join(","),
        "--allowed-udp-ports",
        allowedUdp.join(","),
        "--video-udp-port",
        String(videoPort),
      ],
      {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
        env: this.#buildMinimalChildEnv(),
      }
    );
    // Continuously drain stderr without pausing so periodic telemetry never deadlocks child pipe on Windows
    let stderrTail = "";
    child.stderr?.on("error", () => {});
    child.stderr?.on("data", (d) => {
      const s = d.toString("utf8");
      stderrTail = s.length >= 1024 ? s.slice(-1024) : (stderrTail + s).slice(-1024);
    });
    child.stdin?.on("error", () => {});
    // Write single-line host ticket to stdin (keep pipe open as parent-death signal until stop/close)
    try { child.stdin?.write(`${hostTicket}\n`, "utf8"); } catch {}

    child.once("error", () => {
      if (this.#tunnelProcs.get(sessionId) === child) {
        this.#tunnelProcs.delete(sessionId);
        const sess = this.#sessions.get(sessionId);
        if (sess && !sess.tunnel_exited_at_ms) sess.tunnel_exited_at_ms = Date.now();
        this.#notifyTunnelIdleIfReady();
      }
    });
    child.once("exit", () => {
      if (this.#tunnelProcs.get(sessionId) === child) {
        this.#tunnelProcs.delete(sessionId);
        const sess = this.#sessions.get(sessionId);
        if (sess && !sess.tunnel_exited_at_ms) sess.tunnel_exited_at_ms = Date.now();
        this.#notifyTunnelIdleIfReady();
      }
    });
    child.once("close", (code) => {
      const compact = stderrTail.replace(/\s+/g, " ").trim().slice(-512);
      if (compact) {
        console.warn(`[remote-tunnel] sid=${sessionId} node=${targetNode.node_id} exit=${code ?? "null"} ${compact}`);
      }
    });
    this.#tunnelProcs.set(sessionId, child);
    const activeSess = this.#sessions.get(sessionId);
    if (activeSess) activeSess.tunnel_exited_at_ms = null;
    return {
      spawned: true,
      node_id: targetNode.node_id,
      port: targetNode.port || 443,
      sni: targetNode.sni || this.#relaySni,
    };
  }

  #pruneStaleSessions(nowMs = Date.now()) {
    let pruned = 0;
    for (const [sid, s] of this.#sessions.entries()) {
      const lastAct = Number(s.last_activity_ms ?? s.created_at_ms ?? 0);
      const hasActiveTunnel = this.#tunnelProcs.has(sid);
      const tunnelExitedAt = Number(s.tunnel_exited_at_ms ?? 0);
      let stale = false;
      if (hasActiveTunnel) {
        // Keep legacy 5G streaming clients alive while the tunnel process is healthy, bounded by a 4h safety cap
        stale = nowMs - lastAct > DEFAULT_TUNNEL_ACTIVE_MAX_IDLE_MS;
      } else if (tunnelExitedAt > 0 && nowMs - tunnelExitedAt >= this.#tunnelExitGraceMs && lastAct <= tunnelExitedAt) {
        // 443 tunnel exited and no reconnect/heartbeat arrived within grace window (default 60s)
        stale = true;
      } else if (nowMs - lastAct > this.#sessionMaxIdleMs) {
        // No heartbeat/activity and no active tunnel past idle timeout (default 4 minutes)
        stale = true;
      }
      if (stale) {
        this.#sessions.delete(sid);
        this.#stopTunnelForSession(sid);
        pruned += 1;
      }
    }
    if (pruned > 0 && this.#sessions.size === 0) {
      this.#stopClipboardMonitorIfIdle();
      if (this.#preparingCount === 0 && (this.#privacyActive || this.#privacyMode !== "none" || this.#privacyCurtainHandle || this.#apolloDdOptionDirty)) {
        void this.#deactivatePrivacyOnIdle("session_pruned").catch(() => {});
      }
      if (this.#sessionPreparingCount === 0 && this.#aerodeskHandoff?.isHeld) {
        this.#scheduleAeroDeskReleaseCheck({ reason: "session_pruned" });
      }
      this.#scheduleIdleShutdown(this.#defaultIdleShutdownSec);
    }
    return pruned;
  }

  async #pollHostClipboardOnce() {
    if (this.#closed) return;
    this.#pruneStaleSessions();
    if (this.#sessions.size === 0 || this.#clipboardWatcherStop) return;
    if (this.#clipboardPolling || this.#clipboardWritingCount > 0) return;
    this.#clipboardPolling = true;
    const readGen = this.#clipboardWriteGen;
    try {
      const text = await this.#hostAdapter.readClipboardText();
      // Discard stale read if any write started or finished while read was in-flight
      if (this.#closed || this.#clipboardWritingCount > 0 || readGen !== this.#clipboardWriteGen) return;
      this.#ingestHostClipboardSample(text, { fromWatcher: false });
    } catch {
      // Ignore transient clipboard lock while another app holds OpenClipboard
    } finally {
      this.#clipboardPolling = false;
    }
  }

  #buildClipboardMetaPayload({ includeImageB64 = false } = {}) {
    const isImage = this.#clipboardKind === "image" && Buffer.isBuffer(this.#clipboardImageBuf) && this.#clipboardImageBuf.length > 0;
    const bytes = isImage ? this.#clipboardImageBuf.length : Buffer.byteLength(this.#clipboardText, "utf8");
    const base = {
      device_id: this.#deviceId,
      origin_device_id: this.#clipboardOrigin,
      seq: this.#clipboardSeq,
      kind: isImage ? "image" : this.#clipboardText.length > 0 ? "text" : "empty",
      mime: isImage ? this.#clipboardMime || "image/png" : "text/plain",
      sha256: this.#clipboardSha256,
      text: isImage ? "" : this.#clipboardText,
      bytes,
      width: isImage ? this.#clipboardImageWidth : null,
      height: isImage ? this.#clipboardImageHeight : null,
      image_url: isImage
        ? `/api/v1/remote/clipboard/image?device_id=${encodeURIComponent(this.#deviceId)}&seq=${this.#clipboardSeq}`
        : null,
      updated_at_ms: this.#clipboardUpdatedAtMs,
    };
    if (includeImageB64 && isImage && this.#clipboardImageBuf.length <= MAX_INLINE_CLIPBOARD_IMAGE_BYTES) {
      base.image_b64 = this.#clipboardImageBuf.toString("base64");
    }
    return base;
  }

  #fanoutClipboardEvent({ includeCloud = true } = {}) {
    const eventData = this.#buildClipboardMetaPayload({ includeImageB64: false });
    this.#broadcastWs({ type: "remote_clipboard", data: eventData }, null);
    if (includeCloud && this.#ownerSyncEntity && this.#pool.getAuthenticatedNodeIds().length > 0) {
      const isImage = eventData.kind === "image";
      const proofFields = isImage
        ? {
            origin_device_id: this.#clipboardOrigin,
            kind: "image",
            mime: eventData.mime,
            bytes: eventData.bytes,
            sha256: this.#clipboardSha256,
            updated_at_ms: this.#clipboardUpdatedAtMs,
          }
        : {
            origin_device_id: this.#clipboardOrigin,
            sha256: this.#clipboardSha256,
            updated_at_ms: this.#clipboardUpdatedAtMs,
          };
      const syncProofV2 = computeSyncProofV2(
        this.#authToken,
        CATLINK_OP_REMOTE_CLIPBOARD,
        this.#deviceId,
        String(this.#clipboardSeq),
        proofFields
      );
      void this.#pool
        .sendMessage({
          targetEntity: this.#ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `remote-clip:${this.#deviceId}:${this.#clipboardSeq}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_REMOTE_CLIPBOARD,
            source: this.#pool.peerId,
            recipients: [this.#ownerSyncEntity],
            // Never bloat cloud ringStore with multi-MB screenshot bytes; send lightweight image metadata only!
            body: isImage ? "" : this.#clipboardText,
            meta: {
              device_id: this.#deviceId,
              origin_device_id: this.#clipboardOrigin,
              seq: this.#clipboardSeq,
              kind: eventData.kind,
              mime: eventData.mime,
              bytes: eventData.bytes,
              ...(isImage ? { width: eventData.width, height: eventData.height } : {}),
              sha256: this.#clipboardSha256,
              updated_at_ms: this.#clipboardUpdatedAtMs,
              sync_proof: syncProofV2,
              sync_proof_v2: syncProofV2,
            },
          },
        })
        .catch(() => {});
    }
  }

  /**
   * Forwards an authenticated peer desktop Bridge's `remote_clipboard` cloud notification to local
   * WS clients WITHOUT mutating this machine's OS clipboard (active desktop_remote windows decide
   * whether to pull & apply based on their currently focused target device_id).
   */
  forwardPeerClipboardToWs(peerEvent) {
    if (this.#closed || !peerEvent || typeof peerEvent !== "object") return false;
    const devId = sanitizeShortToken(peerEvent.device_id || "", 48);
    if (!devId) return false;
    const isImage = peerEvent.kind === "image";
    const seq = Number(peerEvent.seq ?? 0) || 0;
    this.#broadcastWs(
      {
        type: "remote_clipboard",
        data: {
          device_id: devId,
          origin_device_id: sanitizeShortToken(peerEvent.origin_device_id || devId, 48) || devId,
          seq,
          kind: isImage ? "image" : peerEvent.text ? "text" : "empty",
          mime: isImage ? normalizeClipboardImageMime(peerEvent.mime || "image/png") : "text/plain",
          sha256: String(peerEvent.sha256 || ""),
          text: isImage ? "" : String(peerEvent.text ?? ""),
          bytes: Number(peerEvent.bytes ?? 0) || 0,
          width: isImage ? (peerEvent.width ?? null) : null,
          height: isImage ? (peerEvent.height ?? null) : null,
          image_url: isImage
            ? `/api/v1/remote/clipboard/image?device_id=${encodeURIComponent(devId)}&seq=${seq}`
            : null,
          updated_at_ms: Number(peerEvent.updated_at_ms ?? Date.now()),
        },
      },
      null
    );
    return true;
  }

  async buildLocalDeviceSnapshot({ forceRefresh = false, includeWallpaperB64 = false } = {}) {
    // Refresh hardware capabilities first so wallpaper thumbnail always sees the fresh path on ?refresh=1
    const [caps, apollo, extraCaps] = await Promise.all([
      this.#hostAdapter.getHostCapabilities({ forceRefresh }),
      this.#hostAdapter.getApolloStatus(),
      this.#extraCapabilitiesProvider
        ? Promise.resolve(this.#extraCapabilitiesProvider({ forceRefresh })).catch(() => ({}))
        : Promise.resolve({}),
    ]);
    const thumb = this.#lockscreenRescue ? null : await this.#hostAdapter.getWallpaperThumbnail({ caps });

    let wallpaperB64 = null;
    if (includeWallpaperB64 && thumb?.filePath) {
      try {
        const fsMod = await import("node:fs/promises");
        const buf = await fsMod.readFile(thumb.filePath);
        if (buf.length > 0 && buf.length <= MAX_WALLPAPER_THUMB_BYTES) {
          wallpaperB64 = buf.toString("base64");
        }
      } catch {
        wallpaperB64 = null;
      }
    }

    const activeSessions = [...this.#sessions.values()].map((s) => ({
      session_id: s.session_id,
      client_name: s.client_name,
      display_mode: s.display_mode,
      width: s.width,
      height: s.height,
      fps: s.fps,
      created_at_ms: s.created_at_ms,
    }));

    const privacyModes = this.#lockscreenRescue ? [] : this.#computeSupportedPrivacyModes(caps);
    const prelogonRescueInstalled = this.#prelogonRescueInstalledProvider
      ? Boolean(this.#prelogonRescueInstalledProvider({ forceRefresh }))
      : false;
    return {
      device_id: this.#deviceId,
      machine_id: this.#pool.machineId,
      peer_id: this.#pool.peerId,
      display_name: this.#displayName,
      rpc_entity: getMachineRpcEntity(this.#pool.machineId),
      hostname: caps.hostname,
      os: caps.os,
      online: true,
      lockscreen_rescue: Boolean(this.#lockscreenRescue),
      prelogon_rescue_installed: prelogonRescueInstalled,
      remote_ready:
        this.#explicitRemoteReady === false
          ? false
          : this.#lockscreenRescue
            ? Boolean(apollo.installed && caps.uac_service_installed)
            : apollo.installed,
      apollo_installed: apollo.installed,
      apollo_running: apollo.running,
      apollo_ports: apollo.ports,
      uac_service_installed: Boolean(caps.uac_service_installed),
      sudovda_installed: Boolean(caps.sudovda_installed),
      privacy_supported: privacyModes.length > 0,
      privacy_modes: privacyModes,
      privacy_active: Boolean(this.#privacyActive),
      privacy_mode: this.#privacyMode,
      privacy_warning: this.#privacyWarning,
      privacy_lost: Boolean(this.#privacyLost),
      privacy_reason: this.#privacyReason,
      exec_supported: Boolean(extraCaps?.exec_supported),
      terminal_supported: Boolean(extraCaps?.terminal_supported),
      os_shell: String(extraCaps?.os_shell || (process.platform === "win32" ? "powershell" : "bash")),
      ssh_supported: Boolean(extraCaps?.ssh_supported),
      ssh_port: Number(extraCaps?.ssh_port ?? 22) || 22,
      ssh_user: String(extraCaps?.ssh_user ?? ""),
      gpus: caps.gpus,
      gpu_encoders: caps.gpu_encoders,
      displays: caps.displays,
      lan_ips: this.#hostAdapter.getLanIps(),
      relay_nodes: this.#buildRelayEndpoints(),
      active_session_count: activeSessions.length,
      active_sessions: activeSessions,
      wallpaper_etag: thumb?.etag ?? null,
      wallpaper_mime: thumb?.mime ?? null,
      wallpaper_bytes: thumb?.bytes ?? 0,
      wallpaper_url: thumb ? `/api/v1/remote/devices/${encodeURIComponent(this.#deviceId)}/wallpaper` : null,
      ...(includeWallpaperB64 ? { wallpaper_thumb_b64: wallpaperB64 } : {}),
    };
  }

  async handleGetDevices({ getParam }) {
    const forceRefresh = getParam("refresh") === "1" || getParam("refresh") === "true";
    const includeWallpaperB64 = getParam("include_wallpaper_b64") === "1" || getParam("include_wallpaper_b64") === "true";
    const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true";

    const [localDevice] = await Promise.all([
      this.buildLocalDeviceSnapshot({ forceRefresh, includeWallpaperB64 }),
      forceRefresh && !directOnly && this.#peerSync?.refreshRemoteDeviceSnapshots
        ? this.#peerSync.refreshRemoteDeviceSnapshots({ timeoutMs: 2_500 }).catch(() => {})
        : Promise.resolve(),
    ]);
    const devices = [localDevice];
    if (!directOnly && this.#peerSync?.listRemoteDevices) {
      const remotes = this.#peerSync
        .listRemoteDevices()
        .filter((rd) => rd && rd.device_id !== localDevice.device_id && rd.machine_id !== localDevice.machine_id);
      if (includeWallpaperB64 && remotes.length > 0 && this.#peerSync.fetchRemoteDeviceWallpaper) {
        const wpBudgetMs = this.#inlineRemoteWallpaperBudgetMs;
        await Promise.allSettled(
          remotes.map(async (rd) => {
            if (!rd.online || !rd.wallpaper_etag) return;
            let timer = null;
            try {
              const wp = await Promise.race([
                this.#peerSync.fetchRemoteDeviceWallpaper(rd.device_id).catch(() => null),
                new Promise((resolve) => {
                  timer = setTimeout(() => resolve(null), wpBudgetMs);
                  timer.unref?.();
                }),
              ]);
              if (wp?.buf && wp.buf.length > 0) {
                rd.wallpaper_thumb_b64 = wp.buf.toString("base64");
                rd.wallpaper_mime = wp.mime || rd.wallpaper_mime || "image/webp";
                rd.wallpaper_etag = wp.etag || rd.wallpaper_etag;
              }
            } finally {
              if (timer) clearTimeout(timer);
            }
          })
        );
      }
      devices.push(...remotes);
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          devices,
          updated_at_ms: Date.now(),
        },
      },
    };
  }

  async handleHttpWallpaperGet(req, res, deviceId, { usedQueryToken = false, directOnly = false } = {}) {
    if (!this.#matchesLocalDevice(deviceId)) {
      if (!directOnly && this.#peerSync?.getRemotePeer) {
        const peer = this.#peerSync.getRemotePeer(deviceId);
        if (peer && this.#peerSync.isPeerOnline(peer)) {
          const rawInm = typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"].trim() : "";
          const normInm = rawInm ? rawInm.replace(/^W\//, "").replace(/^"|"$/g, "") : "";
          if (normInm && peer.wallpaper_etag && normInm === peer.wallpaper_etag) {
            res.writeHead(304, { ETag: `"${peer.wallpaper_etag}"`, "Referrer-Policy": "no-referrer" });
            res.end();
            return;
          }
          const remoteWp = await this.#peerSync.fetchRemoteDeviceWallpaper(deviceId);
          if (remoteWp?.buf && remoteWp.buf.length > 0) {
            const etag = `"${remoteWp.etag}"`;
            if (normInm && normInm === remoteWp.etag) {
              res.writeHead(304, { ETag: etag, "Referrer-Policy": "no-referrer" });
              res.end();
              return;
            }
            res.writeHead(200, {
              "Content-Type": remoteWp.mime || "image/webp",
              "Content-Length": String(remoteWp.buf.length),
              ETag: etag,
              "Cache-Control": usedQueryToken ? "private, no-store" : "private, max-age=300",
              "X-Content-Type-Options": "nosniff",
              "Referrer-Policy": "no-referrer",
            });
            res.end(remoteWp.buf);
            return;
          }
          writeJson(res, 404, {
            ok: false,
            error_code: "WALLPAPER_UNAVAILABLE",
            error_message: `Remote wallpaper unavailable for ${sanitizeShortToken(deviceId, 64)}`,
          });
          return;
        }
      }
      const safeId = sanitizeShortToken(deviceId, 64);
      writeJson(res, 404, { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${safeId}` });
      return;
    }
    if (this.#lockscreenRescue) {
      writeJson(res, 404, {
        ok: false,
        error_code: "WALLPAPER_UNAVAILABLE",
        error_message: "Desktop wallpaper is unavailable in pre-logon lockscreen rescue mode",
      });
      return;
    }
    const thumb = await this.#hostAdapter.getWallpaperThumbnail();
    if (!thumb?.filePath) {
      writeJson(res, 404, { ok: false, error_code: "WALLPAPER_UNAVAILABLE", error_message: "Desktop wallpaper thumbnail unavailable" });
      return;
    }
    const thumbMime = thumb.mime || "image/webp";
    const thumbExt = thumbMime === "image/jpeg" ? "jpg" : thumbMime === "image/png" ? "png" : "webp";
    await streamFileWithRange(req, res, thumb.filePath, `wallpaper_${thumb.etag}.${thumbExt}`, thumbMime, {
      etagOverride: `"${thumb.etag}"`,
      cacheControlOverride: usedQueryToken ? "private, no-store" : "private, max-age=300",
    });
  }

  async handleSessionWarmup({ body }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
    }
    if (!this.#checkRateLimit("warmup", 12, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote warmup requests" } };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const targetDevice = String(payload.device_id ?? payload.host_id ?? "").trim();
    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload._proxied) {
        const rpcRes = await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/session/warmup",
          body: { ...payload, _proxied: true },
          timeoutMs: 18_000,
        });
        if (rpcRes?.status === 200 && rpcRes.body?.data?.apollo_running === true) {
          this.#peerSync?.patchRemoteDeviceState?.(remotePeer.machine_id, { apollo_running: true });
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

    const cancel = payload.cancel === true;
    const ttlSec = clampedFiniteInt(payload.ttl_sec, DEFAULT_WARMUP_TTL_SEC, MIN_WARMUP_TTL_SEC, MAX_WARMUP_TTL_SEC);

    if (cancel) {
      this.#warmupToken += 1;
      this.#cancelWarmupTimer();
      this.#warmupCancelled = true;
      if (this.#sessions.size > 0 || this.#preparingCount > 0) {
        const data = {
          warmed: false,
          cancelled: true,
          action: "kept_active_session",
          device_id: this.#deviceId,
          active_session_count: this.#sessions.size,
        };
        return { status: 200, body: { ok: true, ...data, data } };
      }
      if (await this.#hasActiveApolloStreamSafe()) {
        // Desktop/Moonlight client is actively streaming even without a registered session lease: do not kill!
        this.#scheduleIdleShutdown(Math.max(this.#defaultIdleShutdownSec, 60), { force: false });
        const data = {
          warmed: false,
          cancelled: true,
          action: "kept_active_stream",
          device_id: this.#deviceId,
          active_session_count: 0,
        };
        return { status: 200, body: { ok: true, ...data, data } };
      }
      this.#hostAdapter?.stopInputFocusProbe?.();
      this.#scheduleIdleShutdown(0, { force: false });
      const data = {
        warmed: false,
        cancelled: true,
        action: "cancelled_and_reclaimed",
        device_id: this.#deviceId,
        active_session_count: 0,
      };
      return { status: 200, body: { ok: true, ...data, data } };
    }

    if (!this.#hostAdapter.isApolloInstalled()) {
      const data = {
        warmed: false,
        reason: "apollo_not_installed",
        apollo_installed: false,
        apollo_running: false,
        device_id: this.#deviceId,
        ttl_sec: ttlSec,
      };
      return { status: 200, body: { ok: true, ...data, data } };
    }

    const myToken = ++this.#warmupToken;
    this.#warmupCancelled = false;
    this.#cancelIdleShutdown();
    if (!this.#lockscreenRescue) {
      this.#hostAdapter?.warmupInputFocus?.();
    }

    const expiresAtMs = Date.now() + ttlSec * 1000;
    if (this.#sessions.size === 0 && this.#preparingCount === 0) {
      this.#scheduleWarmupExpiry(ttlSec, myToken);
    } else {
      this.#cancelWarmupTimer();
    }

    const st = await this.#hostAdapter.getApolloStatus();
    if (st.http_ready && st.web_ready) {
      const data = {
        warmed: true,
        already_running: true,
        launching: false,
        apollo_installed: true,
        apollo_running: true,
        device_id: this.#deviceId,
        active_session_count: this.#sessions.size,
        ttl_sec: ttlSec,
        expires_at_ms: expiresAtMs,
      };
      return { status: 200, body: { ok: true, ...data, data } };
    }

    // Launch Apollo asynchronously (reused seamlessly by any incoming /prepare via single-flight #inflightApolloStart)
    void this.#runLifecycleSerialized(async () => {
      if (this.#closed || this.#warmupCancelled || this.#warmupToken !== myToken) return;
      if (this.#sessions.size > 0) return;
      this.#cancelIdleShutdown();
      await this.#hostAdapter.ensureApolloRunning({ displayMode: "primary" }).catch(() => {});
      this.#notifyPeerPresenceChanged();
      // Re-check after cold-start completes: if user left device page or warmup expired mid-launch, reclaim immediately!
      // Note: a newer non-cancelled warmup re-arms #warmupTimer and keeps #warmupCancelled=false, so it is never disrupted.
      if (
        !this.#closed &&
        !this.#handoffDraining &&
        this.#sessions.size === 0 &&
        this.#preparingCount === 0 &&
        (this.#warmupCancelled || !this.#warmupTimer)
      ) {
        if (await this.#hasActiveApolloStreamSafe()) {
          this.#scheduleIdleShutdown(Math.max(this.#defaultIdleShutdownSec, 60), { force: false });
          return;
        }
        this.#hostAdapter?.stopInputFocusProbe?.();
        const wasVirtualOrDirty = this.#privacyMode === "virtual_exclusive" || this.#apolloDdOptionDirty;
        await this.#deactivatePrivacyAndRecoverDisplays({ reason: "warmup_reclaimed" });
        await this.#hostAdapter.stopApollo().catch(() => {});
        await this.#ensurePhysicalDisplayLit({ allowDuringActiveSession: false, wasVirtualOrDirty });
        this.#notifyPeerPresenceChanged();
      }
    });

    const data = {
      warmed: true,
      already_running: false,
      launching: true,
      apollo_installed: true,
      apollo_running: Boolean(st.running),
      device_id: this.#deviceId,
      active_session_count: this.#sessions.size,
      ttl_sec: ttlSec,
      expires_at_ms: expiresAtMs,
    };
    return { status: 200, body: { ok: true, ...data, data } };
  }

  #recordProxiedRemoteSession(sessionId, { machineId, deviceId }) {
    const sid = String(sessionId ?? "").trim();
    if (!sid || !machineId) return;
    const nowMs = Date.now();
    for (const [k, v] of this.#proxiedRemoteSessions.entries()) {
      if (nowMs - Number(v?.created_at_ms ?? 0) > 24 * 60 * 60 * 1000) {
        this.#proxiedRemoteSessions.delete(k);
      }
    }
    this.#proxiedRemoteSessions.delete(sid);
    this.#proxiedRemoteSessions.set(sid, { machine_id: machineId, device_id: deviceId || `dev_${machineId}`, created_at_ms: nowMs });
    while (this.#proxiedRemoteSessions.size > 64) {
      const oldest = this.#proxiedRemoteSessions.keys().next().value;
      if (oldest === undefined) break;
      this.#proxiedRemoteSessions.delete(oldest);
    }
  }

  #resolveProxiedTargetForNoDevice({ sessionId = "" } = {}) {
    if (sessionId) {
      if (this.#sessions.has(sessionId)) return null;
      const hit = this.#proxiedRemoteSessions.get(sessionId);
      if (hit) return hit;
    }
    if (this.#sessions.size > 0 || this.#preparingCount > 0) return null;
    const nowMs = Date.now();
    const recentMachines = new Map();
    for (const [sid, rec] of this.#proxiedRemoteSessions.entries()) {
      if (nowMs - Number(rec?.created_at_ms ?? 0) > 4 * 60 * 60 * 1000) {
        this.#proxiedRemoteSessions.delete(sid);
        continue;
      }
      recentMachines.set(rec.machine_id, rec);
    }
    if (recentMachines.size === 1) {
      return [...recentMachines.values()][0];
    }
    return null;
  }

  async handleSessionPrepare({ body }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
    }
    if (!this.#checkRateLimit("prepare", 12, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote prepare requests" } };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const targetDevice = String(payload.device_id ?? payload.host_id ?? "").trim() || this.#deviceId;
    if (!this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload._proxied) {
        const rpcRes = await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/session/prepare",
          body: { ...payload, _proxied: true },
          timeoutMs: 32_000,
        });
        const proxiedSid = rpcRes?.body?.data?.session_id;
        if (rpcRes?.status === 200) {
          if (proxiedSid) {
            this.#recordProxiedRemoteSession(proxiedSid, {
              machineId: remotePeer.machine_id,
              deviceId: remotePeer.device_id,
            });
          }
          const d = rpcRes?.body?.data ?? {};
          const remoteUpdatedAtMs = Number(d.updated_at_ms);
          this.#peerSync?.patchRemoteDeviceState?.(remotePeer.machine_id, {
            apollo_running: true,
            active_session_count: Math.max(1, Number(remotePeer.active_session_count ?? 0)),
            ...(typeof d.privacy_active === "boolean" ? { privacy_active: d.privacy_active } : {}),
            ...(typeof d.privacy_mode === "string" ? { privacy_mode: d.privacy_mode } : {}),
            ...(d.privacy_warning !== undefined ? { privacy_warning: d.privacy_warning } : {}),
            ...(Number.isFinite(remoteUpdatedAtMs) && remoteUpdatedAtMs > 0
              ? { remote_updated_at_ms: remoteUpdatedAtMs }
              : {}),
          });
        }
        return rpcRes;
      }
      return {
        status: 404,
        body: { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}` },
      };
    }

    // Pure input validation BEFORE cancelling shutdown timers or waking Apollo
    const hasPin = payload.pin !== undefined && payload.pin !== null && String(payload.pin).trim() !== "";
    const cleanPin = hasPin ? String(payload.pin).trim() : "";
    if (hasPin && !/^\d{4}$/.test(cleanPin)) {
      return {
        status: 400,
        body: { ok: false, error_code: "PIN_INVALID", error_message: "Apollo pairing PIN must be exactly 4 digits" },
      };
    }
    const ttlSec = clampedFiniteInt(payload.ticket_ttl_sec, DEFAULT_TICKET_TTL_SEC, 15, MAX_TICKET_TTL_SEC);

    const displayMode = ALLOWED_DISPLAY_MODES.has(payload.display_mode) ? payload.display_mode : "primary";
    const transport = ALLOWED_TRANSPORTS.has(payload.transport) ? payload.transport : "auto";
    const hasExplicitPrivacyMode =
      payload.privacy_mode !== undefined &&
      payload.privacy_mode !== null &&
      String(payload.privacy_mode).trim() !== "";
    const requestedPrivacyRaw = hasExplicitPrivacyMode ? String(payload.privacy_mode).trim() : "";
    if (hasExplicitPrivacyMode && !ALLOWED_PRIVACY_MODES.has(requestedPrivacyRaw)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "REMOTE_INVALID",
          error_message: `Unsupported privacy_mode: ${sanitizeShortToken(requestedPrivacyRaw, 32)}`,
        },
      };
    }
    // In pre-logon lockscreen rescue mode (Session 0), never block remote login due to privacy_mode requests;
    // gracefully downgrade privacy to "none" and skip Session 1 desktop/display/clipboard/AeroDesk calls.
    const rescuePrivacyDowngraded =
      this.#lockscreenRescue && hasExplicitPrivacyMode && requestedPrivacyRaw !== "none";
    const preserveExistingPrivacy =
      this.#lockscreenRescue || !hasExplicitPrivacyMode || (hasPin && requestedPrivacyRaw === "none" && this.#privacyActive);
    const privacyModeReq = preserveExistingPrivacy ? "none" : requestedPrivacyRaw;
    const capsForPrivacy =
      !preserveExistingPrivacy && privacyModeReq !== "none"
        ? await this.#hostAdapter.getHostCapabilities().catch(() => ({ sudovda_installed: false }))
        : null;
    if (!preserveExistingPrivacy && privacyModeReq === "virtual_exclusive" && !capsForPrivacy?.sudovda_installed) {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "PRIVACY_SUDOVDA_REQUIRED",
          error_message: "SudoVDA virtual display driver is not installed on this host",
        },
      };
    }
    const resolvedPrivacyMode = this.#lockscreenRescue
      ? "none"
      : preserveExistingPrivacy
        ? this.#privacyMode
        : privacyModeReq === "auto"
          ? capsForPrivacy?.sudovda_installed
            ? "virtual_exclusive"
            : "capture_exempt_curtain"
          : privacyModeReq;
    const rawW = Number(payload.width);
    const width =
      payload.width !== null && payload.width !== undefined && Number.isInteger(rawW) && rawW >= 640 && rawW <= 7680
        ? rawW
        : displayMode === "virtual_20_9"
          ? 2480
          : null;
    const rawH = Number(payload.height);
    const height =
      payload.height !== null && payload.height !== undefined && Number.isInteger(rawH) && rawH >= 480 && rawH <= 4320
        ? rawH
        : displayMode === "virtual_20_9"
          ? 1116
          : null;
    const fps = clampedFiniteInt(payload.fps, 60, 15, 240);
    const bitrateKbps = clampedFiniteInt(payload.bitrate_kbps, 12_000, 500, 100_000);
    const clientUuid = sanitizeShortToken(payload.client_uuid || "", 64);
    const clientName =
      String(payload.client_name ?? "CatLink-Mobile")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 64) || "CatLink-Mobile";

    this.#preparingCount += 1;
    this.#sessionPreparingCount += 1;
    let launchedByThisCall = false;
    let sessionCreated = false;
    let apolloFailedToReady = false;
    let ddConfigFailed = false;
    let ddConfigReconnectRequired = false;
    try {
      this.#warmupToken += 1;
      this.#warmupCancelled = false;
      this.#cancelWarmupTimer();
      this.#cancelIdleShutdown();

      // Serialize Apollo wake-up against any in-flight stopApollo() so newly started Apollo is never killed
      const apollo = await this.#runLifecycleSerialized(async () => {
        if (this.#closed) return { installed: false, running: false, error_code: "GATEWAY_CLOSED" };
        this.#cancelIdleShutdown();
        if (!preserveExistingPrivacy && typeof this.#hostAdapter.setApolloDisplayDeviceOption === "function") {
          const desiredDdOpt = resolvedPrivacyMode === "virtual_exclusive" ? "ensure_only_display" : "disabled";
          if (desiredDdOpt === "ensure_only_display") {
            this.#apolloDdOptionDirty = true;
          }
          const ddRes = await this.#hostAdapter.setApolloDisplayDeviceOption(desiredDdOpt).catch((err) => ({
            ok: false,
            error_code: "PRIVACY_CONFIG_FAILED",
            error_message: err?.message ?? String(err),
          }));
          if (desiredDdOpt === "disabled" && ddRes?.ok !== false) {
            this.#apolloDdOptionDirty = false;
          }
          if (desiredDdOpt === "ensure_only_display" && ddRes?.ok === false) {
            ddConfigFailed = true;
          } else if (ddRes?.changed === true) {
            // Apollo v0.4.6 only reads `dd_configuration_option` from `sunshine.conf` at startup;
            // if Apollo was already warmed up with no live stream, cleanly bounce it so the new setting loads!
            const preStatus = await this.#hostAdapter.getApolloStatus().catch(() => ({ running: false }));
            if (preStatus?.running) {
              const liveStream = await this.#hasActiveApolloStreamSafe();
              if (!liveStream) {
                await this.#hostAdapter.stopApollo().catch(() => {});
              } else if (desiredDdOpt === "ensure_only_display") {
                ddConfigReconnectRequired = true;
              }
            }
          }
        }
        return await this.#hostAdapter.ensureApolloRunning({ displayMode, width, height, fps });
      });

      if (this.#closed || apollo.error_code === "GATEWAY_CLOSED") {
        return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
      }
      launchedByThisCall = Boolean(apollo.launched);

      if (apollo.error_code === "APOLLO_NOT_INSTALLED") {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "APOLLO_NOT_INSTALLED",
            error_message: "Managed portable Apollo is not installed yet on this host",
            data: { apollo },
          },
        };
      }
      if (!apollo.running || apollo.web_ready === false) {
        apolloFailedToReady = true;
        return {
          status: 503,
          body: {
            ok: false,
            error_code: apollo.error_code || "APOLLO_START_FAILED",
            error_message: "Failed to wake Apollo within startup timeout",
            data: { apollo },
          },
        };
      }

      const [apolloApps, alreadyPaired] = await Promise.all([
        typeof this.#hostAdapter.listApolloApps === "function"
          ? this.#hostAdapter.listApolloApps().catch(() => [])
          : Promise.resolve([]),
        this.#hostAdapter.isClientPaired({ clientUuid, clientName }).catch(() => false),
        typeof this.#hostAdapter.ensureCatLinkClientsFullPerm === "function"
          ? this.#hostAdapter.ensureCatLinkClientsFullPerm({ clientUuid, clientName, retries: 0 }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (this.#closed) {
        return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
      }

      let pairing = { paired: Boolean(alreadyPaired), auto_paired: false };
      if (hasPin) {
        const pairRes = await this.#hostAdapter.pairApolloPin({ pin: cleanPin, clientName });
        pairing = {
          paired: Boolean(pairRes.accepted),
          auto_paired: Boolean(pairRes.accepted),
          status_code: pairRes.status_code,
          message: pairRes.message,
        };
      }
      if (this.#closed) {
        return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
      }

      while (this.#sessions.size >= MAX_ACTIVE_SESSIONS) {
        const oldestKey = this.#sessions.keys().next().value;
        this.#sessions.delete(oldestKey);
        this.#stopTunnelForSession(oldestKey);
      }

      const nowMs = Date.now();
      const sessionId = `rsess_${nowMs.toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
      const iatSec = Math.floor(nowMs / 1000);
      const expSec = iatSec + ttlSec;
      const baseTicketClaims = {
        sid: sessionId,
        dev: this.#deviceId,
        m: this.#pool.machineId,
        iat: iatSec,
        exp: expSec,
        mode: displayMode,
        cap_kbps: Math.min(bitrateKbps, this.#defaultRelayMaxKbps),
      };
      // Issue role-bound tickets so a client ticket can NEVER impersonate host (and vice versa)
      const clientTicket = this.#signSessionTicket({ ...baseTicketClaims, role: "client" });
      const hostTicket = this.#signSessionTicket({ ...baseTicketClaims, role: "host" });

      const sessionObj = {
        session_id: sessionId,
        device_id: this.#deviceId,
        client_uuid: clientUuid || null,
        client_name: clientName,
        display_mode: displayMode,
        width,
        height,
        fps,
        bitrate_kbps: bitrateKbps,
        transport,
        created_at_ms: nowMs,
        expires_at_ms: expSec * 1000,
        last_activity_ms: nowMs,
        last_heartbeat_ms: 0,
        tunnel_exited_at_ms: null,
      };
      this.#sessions.set(sessionId, sessionObj);
      sessionCreated = true;

      if (!this.#lockscreenRescue) {
        // Notify local desktop automation (AeroDesk) to yield immediately before privacy switch / 200 reply.
        // Strictly non-blocking & failure-tolerant: timeouts or offline AeroDesk NEVER block remote control.
        await this.#acquireAeroDeskRemoteHold({ reason: `catlink_remote_session:${sessionId}` });
        if (this.#closed) {
          return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
        }

        // Seed host clipboard baseline asynchronously so PowerShell cold-start (~1.2s) never blocks /prepare
        void this.#seedClipboardBaselineAsync(nowMs);

        this.#ensureClipboardMonitor();
      } else {
        this.#ensureRescueSessionSweep();
      }

      if (!preserveExistingPrivacy) {
        if (resolvedPrivacyMode !== "none") {
          if (resolvedPrivacyMode === "virtual_exclusive" && ddConfigFailed) {
            this.#privacyActive = false;
            this.#privacyMode = "none";
            this.#privacyWarning = "privacy_config_failed";
            this.#broadcastPrivacyState({ privacyLost: true, reason: "privacy_config_failed" });
          } else {
            const privRes = await this.#applyLocalPrivacySerialized({
              enabled: true,
              mode: resolvedPrivacyMode,
              reason: "session_prepare",
              skipApolloConfig: resolvedPrivacyMode === "virtual_exclusive",
              initialWarning: ddConfigReconnectRequired ? "reconnect_required" : null,
            }).catch((err) => ({
              status: 503,
              body: { ok: false, error_code: err?.code || "privacy_apply_failed" },
            }));
            if (privRes && privRes.status !== 200) {
              const failCode = String(privRes.body?.error_code || "privacy_apply_failed");
              this.#privacyWarning = failCode;
              this.#broadcastPrivacyState({ privacyLost: true, reason: failCode });
            }
          }
        } else if (this.#privacyActive) {
          await this.#applyLocalPrivacySerialized({
            enabled: false,
            mode: "none",
            reason: "session_prepare_none",
            skipApolloConfig: true,
          }).catch(() => {});
        }
      }

      const lanIps = this.#hostAdapter.getLanIps();
      const ports = this.#hostAdapter.apolloPorts;
      const relayNodes = this.#buildRelayEndpoints();
      const relayTunnel = this.#spawnRelayTunnelIfRequested({
        sessionId,
        hostTicket,
        relayNodes,
        relayNodeId: typeof payload.relay_node_id === "string" ? payload.relay_node_id.trim() : "",
        transport,
        autoSpawn: payload.auto_spawn_relay_tunnel === true,
      });

      const responseUpdatedAtMs = Date.now();
      const responseData = {
        session_id: sessionId,
        device_id: this.#deviceId,
        ticket: clientTicket,
        expires_at_ms: sessionObj.expires_at_ms,
        display_mode: displayMode,
        width,
        height,
        fps,
        bitrate_kbps: bitrateKbps,
        relay_max_bitrate_kbps: this.#defaultRelayMaxKbps,
        lockscreen_rescue: Boolean(this.#lockscreenRescue),
        privacy_active: Boolean(this.#privacyActive),
        privacy_mode: this.#privacyMode,
        privacy_warning: rescuePrivacyDowngraded
          ? "lockscreen_rescue_privacy_unsupported"
          : this.#privacyWarning,
        recommended_app_name:
          this.#privacyMode === "virtual_exclusive"
            ? apolloApps.find((a) => a.virtual_display)?.name || "Virtual Desktop (20:9)"
            : null,
        updated_at_ms: responseUpdatedAtMs,
        apollo: { ...apollo, apps: apolloApps },
        pairing,
        relay_tunnel: relayTunnel,
        endpoints: {
          lan: lanIps.map((ip) => ({ host: ip, ports })),
          p2p_stun: this.#stunServers,
          relay: {
            sni: this.#relaySni,
            nodes: relayNodes,
          },
        },
      };
      this.#broadcastWs(
        {
          type: "remote_session_state",
          data: {
            state: "prepared",
            session_id: sessionId,
            device_id: this.#deviceId,
            display_mode: displayMode,
            apollo_running: true,
            active_session_count: this.#sessions.size,
            updated_at_ms: responseUpdatedAtMs,
          },
        },
        null
      );
      this.#notifyPeerPresenceChanged();
      return { status: 200, body: { ok: true, data: responseData } };
    } finally {
      this.#preparingCount = Math.max(0, this.#preparingCount - 1);
      this.#sessionPreparingCount = Math.max(0, this.#sessionPreparingCount - 1);
      this.#notifyTunnelIdleIfReady();
      if (this.#sessions.size === 0 && this.#sessionPreparingCount === 0 && !this.#closed && this.#aerodeskHandoff?.isHeld) {
        this.#scheduleAeroDeskReleaseCheck({ reason: "prepare_aborted" });
      }
      if (!sessionCreated && this.#sessions.size === 0 && this.#preparingCount === 0 && !this.#closed) {
        if (this.#apolloDdOptionDirty && this.#privacyMode !== "virtual_exclusive") {
          void this.#runLifecycleSerialized(async () => {
            if (this.#closed || this.#sessions.size > 0 || this.#preparingCount > 0) return;
            if (this.#apolloDdOptionDirty && this.#privacyMode !== "virtual_exclusive") {
              if (typeof this.#hostAdapter?.setApolloDisplayDeviceOption === "function") {
                const resetRes = await this.#hostAdapter.setApolloDisplayDeviceOption("disabled").catch(() => null);
                if (resetRes?.ok !== false) this.#apolloDdOptionDirty = false;
              } else {
                this.#apolloDdOptionDirty = false;
              }
              await this.#ensurePhysicalDisplayLit({ allowDuringActiveSession: false, wasVirtualOrDirty: true });
            }
          });
        }
        if (launchedByThisCall) {
          this.#scheduleIdleShutdown(apolloFailedToReady ? 0 : this.#defaultIdleShutdownSec);
        }
      }
    }
  }

  async handlePair({ body }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
    }
    if (!this.#checkRateLimit("pair", 12, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote pairing requests" } };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const cleanPin = String(payload.pin ?? "").trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      return {
        status: 400,
        body: { ok: false, error_code: "PIN_INVALID", error_message: "Apollo pairing PIN must be exactly 4 digits" },
      };
    }
    const targetDevice = String(payload.device_id ?? payload.host_id ?? "").trim() || this.#deviceId;
    if (!this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload._proxied) {
        return await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/pair",
          body: { ...payload, pin: cleanPin, _proxied: true },
          timeoutMs: 32_000,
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

    const clientName =
      String(payload.client_name ?? "CatLink-Desktop")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 64) || "CatLink-Desktop";

    this.#preparingCount += 1;
    let launchedByThisCall = false;
    let apolloFailedToReady = false;
    try {
      this.#cancelIdleShutdown();
      const apollo = await this.#runLifecycleSerialized(async () => {
        if (this.#closed) return { installed: false, running: false, error_code: "GATEWAY_CLOSED" };
        this.#cancelIdleShutdown();
        return await this.#hostAdapter.ensureApolloRunning({ displayMode: "primary" });
      });
      if (this.#closed || apollo.error_code === "GATEWAY_CLOSED") {
        return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
      }
      launchedByThisCall = Boolean(apollo.launched);
      if (apollo.error_code === "APOLLO_NOT_INSTALLED") {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "APOLLO_NOT_INSTALLED",
            error_message: "Managed portable Apollo is not installed yet on this host",
            data: { apollo },
          },
        };
      }
      if (!apollo.running || apollo.web_ready === false) {
        apolloFailedToReady = true;
        return {
          status: 503,
          body: {
            ok: false,
            error_code: apollo.error_code || "APOLLO_START_FAILED",
            error_message: "Failed to wake Apollo within startup timeout",
            data: { apollo },
          },
        };
      }

      let pairRes;
      try {
        pairRes = await this.#hostAdapter.pairApolloPin({ pin: cleanPin, clientName });
      } catch (err) {
        return {
          status: mapGatewayErrorToStatus(err),
          body: {
            ok: false,
            error_code: err?.code || "APOLLO_API_UNREACHABLE",
            error_message: err?.message || "Failed to submit PIN to Apollo loopback API",
          },
        };
      }

      if (pairRes?.accepted) {
        // Cancel an expiring short warmup timer so newly paired client gets a clean full idle window to connect
        this.#cancelWarmupTimer();
      }
      this.#notifyPeerPresenceChanged();

      return {
        status: 200,
        body: {
          ok: true,
          data: {
            device_id: this.#deviceId,
            paired: Boolean(pairRes?.accepted),
            auto_paired: Boolean(pairRes?.accepted),
            status_code: pairRes?.status_code ?? 200,
            message: pairRes?.message ?? (pairRes?.accepted ? "paired" : "rejected"),
          },
        },
      };
    } finally {
      this.#preparingCount = Math.max(0, this.#preparingCount - 1);
      this.#notifyTunnelIdleIfReady();
      // Never leave Apollo burning VRAM if startup failed or no streaming session follows /pair
      if (apolloFailedToReady && launchedByThisCall && this.#sessions.size === 0 && this.#preparingCount === 0 && !this.#warmupTimer && !this.#closed && !this.#handoffDraining) {
        this.#scheduleIdleShutdown(0);
      } else if (this.#sessions.size === 0 && this.#preparingCount === 0 && !this.#warmupTimer && !this.#closed && !this.#handoffDraining) {
        const shouldStop =
          launchedByThisCall || (await this.#hostAdapter.getApolloStatus().catch(() => ({ running: false }))).running;
        if (shouldStop && this.#sessions.size === 0 && this.#preparingCount === 0 && !this.#warmupTimer && !this.#closed && !this.#handoffDraining) {
          this.#scheduleIdleShutdown(this.#defaultIdleShutdownSec);
        }
      }
    }
  }

  #handleProxiedStopResponse(rpcRes, { machineId, deviceId, sessionId }) {
    if (sessionId) {
      this.#proxiedRemoteSessions.delete(sessionId);
    } else {
      for (const [k, v] of this.#proxiedRemoteSessions.entries()) {
        if (v.machine_id === machineId) this.#proxiedRemoteSessions.delete(k);
      }
    }
    if (rpcRes?.status !== 200) return;
    const stopData = rpcRes.body?.data && typeof rpcRes.body.data === "object" ? rpcRes.body.data : {};
    const action = String(stopData.apollo_stop_action ?? "");
    const activeCount = Number.isFinite(Number(stopData.active_session_count))
      ? Math.max(0, Math.floor(Number(stopData.active_session_count)))
      : 0;
    const apolloRunningAfter =
      typeof stopData.apollo_running === "boolean"
        ? stopData.apollo_running
        : activeCount === 0 && (action === "stopped_immediately" || action === "stop_attempted")
          ? false
          : undefined;
    const remoteUpdatedAtMs = Number(stopData.updated_at_ms);
    this.#peerSync?.patchRemoteDeviceState?.(machineId, {
      ...(typeof apolloRunningAfter === "boolean" ? { apollo_running: apolloRunningAfter } : {}),
      active_session_count: activeCount,
      ...(activeCount === 0 ? { active_sessions: [] } : {}),
      ...(typeof stopData.privacy_active === "boolean" ? { privacy_active: stopData.privacy_active } : {}),
      ...(typeof stopData.privacy_mode === "string" ? { privacy_mode: stopData.privacy_mode } : {}),
      ...(stopData.privacy_warning !== undefined ? { privacy_warning: stopData.privacy_warning } : {}),
      ...(Number.isFinite(remoteUpdatedAtMs) && remoteUpdatedAtMs > 0
        ? { remote_updated_at_ms: remoteUpdatedAtMs }
        : {}),
    });
    this.#broadcastWs(
      {
        type: "remote_session_state",
        data: {
          state: "stopped",
          session_id: sessionId || null,
          device_id: deviceId || `dev_${machineId}`,
          ...(typeof apolloRunningAfter === "boolean" ? { apollo_running: apolloRunningAfter } : {}),
          active_session_count: activeCount,
          apollo_stop_action: action || "stopped_immediately",
          updated_at_ms: Date.now(),
        },
      },
      null
    );
  }

  async handleSessionStop({ body }) {
    if (!this.#checkRateLimit("stop", 12, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote stop requests" } };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const targetDevice = String(payload.device_id ?? payload.host_id ?? "").trim();
    const sessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload._proxied) {
        const rpcRes = await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/session/stop",
          body: { ...payload, _proxied: true },
          timeoutMs: 38_000,
        });
        this.#handleProxiedStopResponse(rpcRes, {
          machineId: remotePeer.machine_id,
          deviceId: remotePeer.device_id,
          sessionId,
        });
        return rpcRes;
      }
      return {
        status: 404,
        body: { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${targetDevice}` },
      };
    }
    // Backwards-compatibility fallback for mobile v0.4.5 clients omitting device_id on /session/stop:
    // route by recorded proxied session_id (or sole active proxied remote session when local host is idle).
    if (!targetDevice && !payload._proxied && this.#peerSync?.callPeerRpc) {
      const inferred = this.#resolveProxiedTargetForNoDevice({ sessionId });
      if (inferred) {
        const rpcRes = await this.#peerSync.callPeerRpc(inferred.machine_id, {
          method: "POST",
          path: "/api/v1/remote/session/stop",
          body: { ...payload, device_id: inferred.device_id, _proxied: true },
          timeoutMs: 38_000,
        });
        this.#handleProxiedStopResponse(rpcRes, {
          machineId: inferred.machine_id,
          deviceId: inferred.device_id,
          sessionId,
        });
        return rpcRes;
      }
    }
    const immediate = payload.immediate === true;
    const idleShutdownSec = clampedFiniteInt(
      payload.idle_shutdown_sec,
      this.#defaultIdleShutdownSec,
      0,
      MAX_IDLE_SHUTDOWN_SEC
    );

    let removedCount = 0;
    if (sessionId) {
      if (this.#sessions.delete(sessionId)) removedCount = 1;
      this.#stopTunnelForSession(sessionId);
    } else {
      removedCount = this.#sessions.size;
      this.#sessions.clear();
      this.#stopAllTunnels();
    }

    this.#stopClipboardMonitorIfIdle();

    let apolloStopAction = "kept_running";
    let apolloRunningAfter = null;
    let releaseCheckedInStop = false;
    if (this.#sessions.size === 0 && (immediate || idleShutdownSec === 0)) {
      // Explicitly cancel any armed/in-flight warmup so auto-warmup never revives Apollo after manual stop
      this.#warmupToken += 1;
      this.#warmupCancelled = true;
      this.#cancelWarmupTimer();
    }
    if (this.#sessions.size === 0 && this.#preparingCount === 0 && !this.#handoffDraining) {
      if (immediate || idleShutdownSec === 0) {
        this.#cancelIdleShutdown();
        const stopRes = await this.#runLifecycleSerialized(async () => {
          if (this.#handoffDraining || this.#sessions.size > 0 || this.#preparingCount > 0) {
            return { skipped: true };
          }
          const wasVirtualOrDirty = this.#privacyMode === "virtual_exclusive" || this.#apolloDdOptionDirty;
          await this.#deactivatePrivacyAndRecoverDisplays({ reason: "session_stopped" });
          const r = await this.#hostAdapter.stopApollo();
          await this.#ensurePhysicalDisplayLit({ allowDuringActiveSession: false, wasVirtualOrDirty });
          await this.#maybeReleaseAeroDeskHoldUnderLifecycle({ reason: "session_stopped" });
          return r;
        });
        releaseCheckedInStop = !stopRes?.skipped;
        if (stopRes?.skipped) {
          apolloStopAction = "kept_running";
        } else {
          apolloStopAction = stopRes?.stopped ? "stopped_immediately" : "stop_attempted";
          if (stopRes?.stopped) apolloRunningAfter = false;
        }
      } else {
        // Immediately lift privacy curtain / recover display when last session ends (never hold screen black for 45s~30m!)
        await this.#deactivatePrivacyOnIdle("session_stopped");
        await this.#runLifecycleSerialized(async () => {
          await this.#maybeReleaseAeroDeskHoldUnderLifecycle({ reason: "session_stopped" });
        });
        releaseCheckedInStop = true;
        this.#scheduleIdleShutdown(idleShutdownSec);
        apolloStopAction = `scheduled_in_${idleShutdownSec}s`;
      }
    }
    if (!releaseCheckedInStop && this.#sessions.size === 0 && this.#sessionPreparingCount === 0 && this.#aerodeskHandoff?.isHeld) {
      await this.#runLifecycleSerialized(async () => {
        await this.#maybeReleaseAeroDeskHoldUnderLifecycle({ reason: "session_stopped" });
      });
    }

    if (apolloRunningAfter === null) {
      apolloRunningAfter = Boolean((await this.#hostAdapter.getApolloStatus().catch(() => ({ running: false }))).running);
    }
    const stopUpdatedAtMs = Date.now();

    this.#broadcastWs(
      {
        type: "remote_session_state",
        data: {
          state: "stopped",
          session_id: sessionId || null,
          device_id: this.#deviceId,
          apollo_running: apolloRunningAfter,
          active_session_count: this.#sessions.size,
          apollo_stop_action: apolloStopAction,
          updated_at_ms: stopUpdatedAtMs,
        },
      },
      null
    );
    this.#notifyPeerPresenceChanged();

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          stopped_sessions: removedCount,
          active_session_count: this.#sessions.size,
          apollo_running: apolloRunningAfter,
          apollo_stop_action: apolloStopAction,
          idle_shutdown_sec: immediate ? 0 : idleShutdownSec,
          privacy_active: Boolean(this.#privacyActive),
          privacy_mode: this.#privacyMode,
          privacy_warning: this.#privacyWarning,
          updated_at_ms: stopUpdatedAtMs,
        },
      },
    };
  }

  async handleGetClipboard({ getParam } = {}) {
    const targetDevice = typeof getParam === "function" ? String(getParam("device_id") ?? getParam("host_id") ?? "").trim() : "";
    const directOnly = typeof getParam === "function" && (getParam("direct_only") === "1" || getParam("direct_only") === "true");
    const includeImage = typeof getParam === "function" && (getParam("include_image") === "1" || getParam("include_image") === "true");
    const forceRefresh = typeof getParam === "function" && (getParam("refresh") === "1" || getParam("refresh") === "true");
    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !directOnly) {
        return await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "GET",
          path: "/api/v1/remote/clipboard",
          query: {
            device_id: remotePeer.device_id,
            direct_only: "1",
            ...(includeImage ? { include_image: "1" } : {}),
            ...(forceRefresh ? { refresh: "1" } : {}),
          },
          timeoutMs: 8_000,
        });
      }
      return {
        status: 404,
        body: { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${targetDevice}` },
      };
    }
    if (!targetDevice && !directOnly && this.#peerSync?.callPeerRpc) {
      const inferred = this.#resolveProxiedTargetForNoDevice({});
      if (inferred) {
        return await this.#peerSync.callPeerRpc(inferred.machine_id, {
          method: "GET",
          path: "/api/v1/remote/clipboard",
          query: {
            device_id: inferred.device_id,
            direct_only: "1",
            ...(includeImage ? { include_image: "1" } : {}),
            ...(forceRefresh ? { refresh: "1" } : {}),
          },
          timeoutMs: 8_000,
        });
      }
    }
    if (this.#lockscreenRescue) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "LOCKSCREEN_RESCUE_UNSUPPORTED",
          error_message: "Clipboard sync is unavailable in pre-logon lockscreen rescue mode and will resume after Windows sign-in",
        },
      };
    }
    // Fast path: when long-lived STA clipboard watcher is active and baseline is seeded,
    // serve directly from memory with ZERO PowerShell/csc.exe cold-starts (unless ?refresh=1).
    const canUseWatcherCache =
      !forceRefresh &&
      Boolean(this.#clipboardWatcherStop) &&
      this.#clipboardBaselineReady &&
      this.#clipboardUpdatedAtMs > 0;
    const readGen = this.#clipboardWriteGen;
    if (!canUseWatcherCache) {
      try {
        if (typeof this.#hostAdapter?.readClipboardSnapshot === "function") {
          const snap = await this.#hostAdapter.readClipboardSnapshot();
          if (!this.#closed && this.#clipboardWritingCount === 0 && readGen === this.#clipboardWriteGen && snap) {
            const isOwnEcho =
              Number(snap.seqNum) > 0 &&
              this.#lastWrittenClipSeqNum > 0 &&
              Number(snap.seqNum) === this.#lastWrittenClipSeqNum &&
              this.#clipboardUpdatedAtMs > 0;
            if (!isOwnEcho) {
              if (snap.kind === "image" && Buffer.isBuffer(snap.imageBuf) && snap.imageBuf.length > 0) {
                const digest = snap.sha256 || crypto.createHash("sha256").update(snap.imageBuf).digest("hex");
                if (this.#clipboardKind !== "image" || digest !== this.#clipboardSha256 || this.#clipboardUpdatedAtMs === 0) {
                  this.#clipboardKind = "image";
                  this.#clipboardMime = normalizeClipboardImageMime(snap.mime || "image/png");
                  this.#clipboardText = "";
                  this.#clipboardImageBuf = snap.imageBuf;
                  this.#clipboardImageWidth = snap.width ?? null;
                  this.#clipboardImageHeight = snap.height ?? null;
                  this.#clipboardSha256 = digest;
                  this.#clipboardSeq += 1;
                  this.#clipboardOrigin = this.#deviceId;
                  this.#clipboardUpdatedAtMs = Date.now();
                }
              } else {
                const text = truncateUtf8Bytes(String(snap.text ?? ""), MAX_REMOTE_CLIPBOARD_BYTES);
                const digest = sha256Hex(text);
                if (this.#clipboardKind === "image" || digest !== this.#clipboardSha256 || this.#clipboardUpdatedAtMs === 0) {
                  this.#clipboardKind = text.length > 0 ? "text" : "empty";
                  this.#clipboardMime = "text/plain";
                  this.#clipboardText = text;
                  this.#clipboardImageBuf = null;
                  this.#clipboardImageWidth = null;
                  this.#clipboardImageHeight = null;
                  this.#clipboardSha256 = digest;
                  this.#clipboardSeq += 1;
                  this.#clipboardOrigin = this.#deviceId;
                  this.#clipboardUpdatedAtMs = Date.now();
                }
              }
            }
          }
        } else {
          const text = await this.#hostAdapter.readClipboardText();
          if (!this.#closed && this.#clipboardWritingCount === 0 && readGen === this.#clipboardWriteGen) {
            const digest = sha256Hex(text);
            if (this.#clipboardKind === "image" || digest !== this.#clipboardSha256 || this.#clipboardUpdatedAtMs === 0) {
              this.#clipboardKind = text.length > 0 ? "text" : "empty";
              this.#clipboardMime = "text/plain";
              this.#clipboardText = text;
              this.#clipboardImageBuf = null;
              this.#clipboardImageWidth = null;
              this.#clipboardImageHeight = null;
              this.#clipboardSha256 = digest;
              this.#clipboardSeq += 1;
              this.#clipboardOrigin = this.#deviceId;
              this.#clipboardUpdatedAtMs = Date.now();
            }
          }
        }
      } catch {
        // Fall back to last cached clipboard snapshot
      }
    }
    for (const s of this.#sessions.values()) s.last_activity_ms = Date.now();
    return {
      status: 200,
      body: {
        ok: true,
        data: this.#buildClipboardMetaPayload({ includeImageB64: includeImage }),
      },
    };
  }

  async #applyLocalClipboardImage({ imageBuf, mime = "image/png", originDeviceId = "remote_client", includeCloud = true }) {
    if (!Buffer.isBuffer(imageBuf) || imageBuf.length === 0) {
      return { status: 400, body: { ok: false, error_code: "REMOTE_INVALID", error_message: "Clipboard image payload is empty" } };
    }
    if (imageBuf.length > MAX_REMOTE_CLIPBOARD_IMAGE_BYTES) {
      return {
        status: 413,
        body: {
          ok: false,
          error_code: "CLIPBOARD_TOO_LARGE",
          error_message: `Clipboard image (${imageBuf.length} bytes) exceeds ${MAX_REMOTE_CLIPBOARD_IMAGE_BYTES} bytes cap`,
        },
      };
    }
    const detected = detectImageFormat(imageBuf);
    if (!detected) {
      return {
        status: 400,
        body: { ok: false, error_code: "REMOTE_INVALID", error_message: "Unsupported clipboard image format (expected PNG/JPEG/BMP/WebP)" },
      };
    }
    if (this.#clipboardWriteQueued >= MAX_CLIPBOARD_WRITE_QUEUE) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Clipboard write queue is busy" } };
    }
    const normMime = normalizeClipboardImageMime(detected.mime || mime);
    const digest = crypto.createHash("sha256").update(imageBuf).digest("hex");

    this.#clipboardWriteQueued += 1;
    const runWrite = async () => {
      try {
        if (this.#closed) {
          return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
        }
        for (const s of this.#sessions.values()) s.last_activity_ms = Date.now();
        const unchanged = this.#clipboardKind === "image" && this.#clipboardUpdatedAtMs > 0 && digest === this.#clipboardSha256;
        if (!unchanged) {
          this.#clipboardWritingCount += 1;
          this.#clipboardWriteGen += 1;
          let writeMeta = null;
          try {
            if (typeof this.#hostAdapter?.writeClipboardImage === "function") {
              writeMeta = await this.#hostAdapter.writeClipboardImage(imageBuf);
              if (writeMeta?.seqNum > 0) this.#lastWrittenClipSeqNum = writeMeta.seqNum;
            }
          } finally {
            this.#clipboardWriteGen += 1;
            this.#clipboardWritingCount = Math.max(0, this.#clipboardWritingCount - 1);
          }
          if (this.#closed) {
            return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
          }
          this.#clipboardKind = "image";
          this.#clipboardMime = normMime;
          this.#clipboardText = "";
          this.#clipboardImageBuf = imageBuf;
          this.#clipboardImageWidth = writeMeta?.width ?? detected.width ?? null;
          this.#clipboardImageHeight = writeMeta?.height ?? detected.height ?? null;
          this.#clipboardSha256 = digest;
          this.#clipboardSeq += 1;
          this.#clipboardOrigin = originDeviceId;
          this.#clipboardUpdatedAtMs = Date.now();
          this.#clipboardBaselineReady = true;
          this.#fanoutClipboardEvent({ includeCloud });
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              applied: !unchanged,
              ...this.#buildClipboardMetaPayload({ includeImageB64: false }),
            },
          },
        };
      } finally {
        this.#clipboardWriteQueued = Math.max(0, this.#clipboardWriteQueued - 1);
      }
    };
    const next = this.#clipboardWriteChain.then(runWrite, runWrite);
    this.#clipboardWriteChain = next.then(() => {}, () => {});
    return await next;
  }

  async handleHttpClipboardImageGet(req, res, urlObj) {
    const targetDevice = String(urlObj.searchParams.get("device_id") ?? urlObj.searchParams.get("host_id") ?? "").trim();
    const directOnly = urlObj.searchParams.get("direct_only") === "1" || urlObj.searchParams.get("direct_only") === "true";
    const rawInm = typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"].trim() : "";
    const normInm = rawInm ? rawInm.replace(/^W\//, "").replace(/^"|"$/g, "") : "";

    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      if (!directOnly && this.#peerSync?.fetchRemoteClipboardImage) {
        const remoteImg = await this.#peerSync.fetchRemoteClipboardImage(targetDevice).catch(() => null);
        if (remoteImg?.buf && remoteImg.buf.length > 0) {
          const etag = `"${remoteImg.sha256 || remoteImg.etag}"`;
          if (normInm && normInm === (remoteImg.sha256 || remoteImg.etag)) {
            res.writeHead(304, { ETag: etag, "Referrer-Policy": "no-referrer" });
            res.end();
            return;
          }
          res.writeHead(200, {
            "Content-Type": remoteImg.mime || "image/png",
            "Content-Length": String(remoteImg.buf.length),
            ETag: etag,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "X-Clipboard-Seq": String(remoteImg.seq ?? 0),
            "X-Clipboard-Origin": String(remoteImg.origin_device_id || targetDevice),
            "X-Clipboard-Sha256": String(remoteImg.sha256 || ""),
            ...(remoteImg.width ? { "X-Clipboard-Width": String(remoteImg.width) } : {}),
            ...(remoteImg.height ? { "X-Clipboard-Height": String(remoteImg.height) } : {}),
          });
          res.end(remoteImg.buf);
          return;
        }
        writeJson(res, 404, { ok: false, error_code: "CLIPBOARD_IMAGE_UNAVAILABLE", error_message: "Remote clipboard currently has no image" });
        return;
      }
      writeJson(res, 404, { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}` });
      return;
    }

    if (this.#lockscreenRescue) {
      writeJson(res, 503, {
        ok: false,
        error_code: "LOCKSCREEN_RESCUE_UNSUPPORTED",
        error_message: "Clipboard image sync is unavailable in pre-logon lockscreen rescue mode and will resume after Windows sign-in",
      });
      return;
    }

    const forceRefresh = urlObj.searchParams.get("refresh") === "1" || urlObj.searchParams.get("refresh") === "true";
    if (forceRefresh || !this.#clipboardImageBuf || this.#clipboardKind !== "image" || !this.#clipboardWatcherStop || !this.#clipboardBaselineReady) {
      await this.handleGetClipboard({ getParam: (k) => (k === "refresh" && forceRefresh ? "1" : "") });
    }
    if (this.#clipboardKind !== "image" || !Buffer.isBuffer(this.#clipboardImageBuf) || this.#clipboardImageBuf.length === 0) {
      writeJson(res, 404, { ok: false, error_code: "CLIPBOARD_IMAGE_UNAVAILABLE", error_message: "Local clipboard currently has no image" });
      return;
    }
    const etag = `"${this.#clipboardSha256}"`;
    if (normInm && normInm === this.#clipboardSha256) {
      res.writeHead(304, { ETag: etag, "Referrer-Policy": "no-referrer" });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": this.#clipboardMime || "image/png",
      "Content-Length": String(this.#clipboardImageBuf.length),
      ETag: etag,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Clipboard-Seq": String(this.#clipboardSeq),
      "X-Clipboard-Origin": String(this.#clipboardOrigin || this.#deviceId),
      "X-Clipboard-Sha256": String(this.#clipboardSha256 || ""),
      ...(this.#clipboardImageWidth ? { "X-Clipboard-Width": String(this.#clipboardImageWidth) } : {}),
      ...(this.#clipboardImageHeight ? { "X-Clipboard-Height": String(this.#clipboardImageHeight) } : {}),
    });
    res.end(this.#clipboardImageBuf);
  }

  async handleHttpClipboardImagePost(req, res, urlObj) {
    if (this.#closed) {
      writeJson(res, 503, { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" });
      return;
    }
    if (!this.#checkRateLimit("clipboard", 24, 10_000)) {
      writeJson(res, 429, { ok: false, error_code: "RATE_LIMITED", error_message: "Too many clipboard sync requests" });
      return;
    }
    const targetDevice = String(urlObj.searchParams.get("device_id") ?? urlObj.searchParams.get("host_id") ?? "").trim();
    const directOnly = urlObj.searchParams.get("direct_only") === "1" || urlObj.searchParams.get("direct_only") === "true";
    if (this.#lockscreenRescue && (!targetDevice || this.#matchesLocalDevice(targetDevice))) {
      writeJson(res, 503, {
        ok: false,
        error_code: "LOCKSCREEN_RESCUE_UNSUPPORTED",
        error_message: "Clipboard image sync is unavailable in pre-logon lockscreen rescue mode and will resume after Windows sign-in",
      });
      return;
    }
    const originDeviceId =
      sanitizeShortToken(urlObj.searchParams.get("origin_device_id") || req.headers["x-clipboard-origin"] || "remote_client", 48) ||
      "remote_client";
    const mime = normalizeClipboardImageMime(req.headers["content-type"] || "image/png");

    let imageBuf;
    try {
      imageBuf = await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        req.on("data", (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_REMOTE_CLIPBOARD_IMAGE_BYTES) {
            settled = true;
            req.pause();
            reject(createRelayError("CLIPBOARD_TOO_LARGE", `Clipboard image exceeds ${MAX_REMOTE_CLIPBOARD_IMAGE_BYTES} bytes cap`));
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (!settled) {
            settled = true;
            resolve(Buffer.concat(chunks, total));
          }
        });
        req.on("error", (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
    } catch (err) {
      res.setHeader("Connection", "close");
      writeJson(res, mapGatewayErrorToStatus(err), {
        ok: false,
        error_code: err?.code || "REMOTE_INVALID",
        error_message: err?.message || "Failed to read clipboard image body",
      });
      return;
    }

    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      if (!directOnly && this.#peerSync?.pushRemoteClipboardImage) {
        const remoteRes = await this.#peerSync.pushRemoteClipboardImage(targetDevice, {
          buf: imageBuf,
          mime,
          originDeviceId,
          sha256: crypto.createHash("sha256").update(imageBuf).digest("hex"),
        });
        writeJson(res, remoteRes.status, remoteRes.body);
        return;
      }
      writeJson(res, 404, { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}` });
      return;
    }

    const result = await this.#applyLocalClipboardImage({ imageBuf, mime, originDeviceId, includeCloud: true });
    writeJson(res, result.status, result.body);
  }

  async handlePostClipboard({ body, source = "local_http" }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
    }
    if (!this.#checkRateLimit("clipboard", 24, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many clipboard sync requests" } };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!payload) {
      return {
        status: 400,
        body: { ok: false, error_code: "REMOTE_INVALID", error_message: "Clipboard JSON object body is required" },
      };
    }

    const isImageReq = payload.kind === "image" || (typeof payload.image_b64 === "string" && payload.image_b64.length > 0);
    const targetDevice = String(payload.device_id ?? payload.host_id ?? "").trim();
    const originDeviceId = sanitizeShortToken(payload.origin_device_id || "remote_client", 48) || "remote_client";

    if (isImageReq) {
      if (typeof payload.image_b64 !== "string" || !payload.image_b64.trim()) {
        return {
          status: 400,
          body: { ok: false, error_code: "REMOTE_INVALID", error_message: "Clipboard image_b64 string is required for kind='image'" },
        };
      }
      const rawB64 = payload.image_b64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").trim();
      const imageBuf = Buffer.from(rawB64, "base64");
      const mime = normalizeClipboardImageMime(payload.mime || "image/png");
      if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
        if (!payload._proxied && this.#peerSync?.pushRemoteClipboardImage) {
          return await this.#peerSync.pushRemoteClipboardImage(targetDevice, {
            buf: imageBuf,
            mime,
            originDeviceId,
            sha256: crypto.createHash("sha256").update(imageBuf).digest("hex"),
          });
        }
        return {
          status: 404,
          body: { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${targetDevice}` },
        };
      }
      if (this.#lockscreenRescue) {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "LOCKSCREEN_RESCUE_UNSUPPORTED",
            error_message: "Clipboard sync is unavailable in pre-logon lockscreen rescue mode and will resume after Windows sign-in",
          },
        };
      }
      return await this.#applyLocalClipboardImage({
        imageBuf,
        mime,
        originDeviceId,
        includeCloud: source !== "inbound_cloud",
      });
    }

    if (typeof payload.text !== "string") {
      return {
        status: 400,
        body: { ok: false, error_code: "REMOTE_INVALID", error_message: "Clipboard string field 'text' is required" },
      };
    }
    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload._proxied) {
        return await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/clipboard",
          body: { ...payload, _proxied: true },
          timeoutMs: 8_000,
        });
      }
      return {
        status: 404,
        body: { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${targetDevice}` },
      };
    }
    if (!targetDevice && !payload._proxied && source !== "inbound_cloud" && this.#peerSync?.callPeerRpc) {
      const inferred = this.#resolveProxiedTargetForNoDevice({});
      if (inferred) {
        return await this.#peerSync.callPeerRpc(inferred.machine_id, {
          method: "POST",
          path: "/api/v1/remote/clipboard",
          body: { ...payload, device_id: inferred.device_id, _proxied: true },
          timeoutMs: 8_000,
        });
      }
    }
    if (this.#lockscreenRescue) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "LOCKSCREEN_RESCUE_UNSUPPORTED",
          error_message: "Clipboard sync is unavailable in pre-logon lockscreen rescue mode and will resume after Windows sign-in",
        },
      };
    }
    const bytes = Buffer.byteLength(payload.text, "utf8");
    if (bytes > MAX_REMOTE_CLIPBOARD_BYTES) {
      return {
        status: 413,
        body: {
          ok: false,
          error_code: "CLIPBOARD_TOO_LARGE",
          error_message: `Clipboard text (${bytes} bytes) exceeds ${MAX_REMOTE_CLIPBOARD_BYTES} bytes cap`,
        },
      };
    }

    if (this.#clipboardWriteQueued >= MAX_CLIPBOARD_WRITE_QUEUE) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Clipboard write queue is busy" },
      };
    }

    const digest = sha256Hex(payload.text);
    const includeCloud = source !== "inbound_cloud";

    this.#clipboardWriteQueued += 1;
    const runWrite = async () => {
      try {
        if (this.#closed) {
          return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
        }
        for (const s of this.#sessions.values()) s.last_activity_ms = Date.now();

        // Only trust cached sha256 short-circuit when an active session monitor keeps cache fresh
        let unchanged = false;
        if (this.#sessions.size > 0 && this.#clipboardUpdatedAtMs > 0 && this.#clipboardKind !== "image" && digest === this.#clipboardSha256) {
          unchanged = true;
        } else if (this.#sessions.size === 0) {
          try {
            const liveText = await this.#hostAdapter.readClipboardText();
            if (sha256Hex(liveText) === digest) {
              this.#clipboardKind = liveText.length > 0 ? "text" : "empty";
              this.#clipboardMime = "text/plain";
              this.#clipboardText = liveText;
              this.#clipboardImageBuf = null;
              this.#clipboardImageWidth = null;
              this.#clipboardImageHeight = null;
              this.#clipboardSha256 = digest;
              this.#clipboardUpdatedAtMs = Date.now();
              unchanged = true;
            }
          } catch {}
        }

        if (!unchanged) {
          this.#clipboardWritingCount += 1;
          this.#clipboardWriteGen += 1; // Invalidate reads started before write
          try {
            const writeMeta = await this.#hostAdapter.writeClipboardText(payload.text);
            if (writeMeta?.seqNum > 0) this.#lastWrittenClipSeqNum = writeMeta.seqNum;
          } finally {
            this.#clipboardWriteGen += 1; // Invalidate any read started mid-write
            this.#clipboardWritingCount = Math.max(0, this.#clipboardWritingCount - 1);
          }
          if (this.#closed) {
            return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
          }
          this.#clipboardKind = payload.text.length > 0 ? "text" : "empty";
          this.#clipboardMime = "text/plain";
          this.#clipboardText = payload.text;
          this.#clipboardImageBuf = null;
          this.#clipboardImageWidth = null;
          this.#clipboardImageHeight = null;
          this.#clipboardSha256 = digest;
          this.#clipboardSeq += 1;
          this.#clipboardOrigin = originDeviceId;
          this.#clipboardUpdatedAtMs = Date.now();
          this.#clipboardBaselineReady = true;
          this.#fanoutClipboardEvent({ includeCloud });
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              applied: !unchanged,
              ...this.#buildClipboardMetaPayload({ includeImageB64: false }),
            },
          },
        };
      } finally {
        this.#clipboardWriteQueued = Math.max(0, this.#clipboardWriteQueued - 1);
      }
    };

    const next = this.#clipboardWriteChain.then(runWrite, runWrite);
    this.#clipboardWriteChain = next.then(() => {}, () => {});
    return await next;
  }

  /**
   * Consumes authenticated inbound 5G `P_owner` `catlink_remote_clipboard` control frames:
   * writes host clipboard and broadcasts locally to WS without echoing back to cloud nodes.
   */
  async applyInboundCloudClipboard({ text, originDeviceId = "remote_5g" }) {
    if (this.#closed || typeof text !== "string") return { applied: false };
    const res = await this.handlePostClipboard({
      body: { text, origin_device_id: originDeviceId },
      source: "inbound_cloud",
    });
    return { applied: Boolean(res?.body?.data?.applied), seq: res?.body?.data?.seq ?? this.#clipboardSeq };
  }

  /**
   * Consumes authenticated inbound 5G `P_owner` `catlink_remote_signal` control frames
   * and forwards them to local WS listeners without re-fanning out to cloud nodes.
   */
  applyInboundCloudSignal({ signalId, sessionId, fromDeviceId, kind, payload, tsMs }) {
    if (this.#closed) return false;
    const session = this.#sessions.get(String(sessionId || "").trim());
    if (!session) return false;
    session.last_activity_ms = Date.now();
    this.#broadcastWs(
      {
        type: "remote_signal",
        data: {
          signal_id: sanitizeShortToken(signalId || `rsig_in_${Date.now().toString(36)}`, 64),
          session_id: session.session_id,
          device_id: this.#deviceId,
          from_device_id: sanitizeShortToken(fromDeviceId || "remote_5g", 48),
          kind: sanitizeShortToken(kind || "", 32),
          payload: payload && typeof payload === "object" ? payload : {},
          ts_ms: Number.isFinite(Number(tsMs)) ? Number(tsMs) : Date.now(),
        },
      },
      null
    );
    return true;
  }

  async handleSignal({ body }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    const action = sanitizeShortToken(payload?.action || "", 32);
    const kind = sanitizeShortToken(payload?.kind || "", 32);

    // Lightweight synchronous host input-focus probe (for mobile auto-keyboard popup on editable fields)
    if (action === "query_input_focus" || kind === "query_input_focus") {
      if (!this.#checkRateLimit("signal_focus", 60, 10_000)) {
        return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many input focus queries" } };
      }
      const targetHost = String(payload?.host_id ?? payload?.device_id ?? "").trim();
      if (targetHost && !this.#matchesLocalDevice(targetHost)) {
        const remotePeer = this.#peerSync?.getRemotePeer?.(targetHost);
        if (remotePeer && !payload._proxied) {
          return await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
            method: "POST",
            path: "/api/v1/remote/signal",
            body: { ...payload, _proxied: true },
            timeoutMs: 8_000,
          });
        }
        return {
          status: 404,
          body: {
            ok: false,
            error_code: "DEVICE_NOT_FOUND",
            error_message: `Unknown remote device: ${sanitizeShortToken(targetHost, 64)}`,
          },
        };
      }
      const nowMs = Date.now();
      const maybeSid = typeof payload?.session_id === "string" ? payload.session_id.trim() : "";
      if (maybeSid) {
        const s = this.#sessions.get(maybeSid);
        if (s) s.last_activity_ms = nowMs;
      } else {
        for (const s of this.#sessions.values()) s.last_activity_ms = nowMs;
      }
      const requirePointerHit = payload?.require_pointer_hit === true;
      const pointerTolerancePx = clampedFiniteInt(payload?.pointer_tolerance_px, 12, 0, 64);
      const probeRes = this.#lockscreenRescue
        ? {
            editable: true,
            cursor_kind: "ibeam",
            control_type: "LockScreen",
            reason: "lockscreen_rescue",
            has_caret: false,
            caret_blinking: false,
            pointer_in_focus_rect: null,
            point_editable: null,
            focus_rect: null,
            elapsed_ms: 0,
          }
        : typeof this.#hostAdapter?.queryInputFocus === "function"
          ? await this.#hostAdapter.queryInputFocus({ requirePointerHit, pointerTolerancePx })
          : {
              editable: false,
              cursor_kind: "other",
              control_type: "Unknown",
              reason: "unsupported",
              has_caret: false,
              caret_blinking: false,
              pointer_in_focus_rect: null,
              point_editable: null,
              focus_rect: null,
              elapsed_ms: 0,
            };
      const focusData = {
        editable: Boolean(probeRes?.editable),
        cursor_kind:
          probeRes?.cursor_kind === "ibeam" || probeRes?.cursor_kind === "arrow"
            ? probeRes.cursor_kind
            : "other",
        control_type: String(probeRes?.control_type || "Unknown"),
        device_id: this.#deviceId,
        reason: String(probeRes?.reason || "none"),
        has_caret: Boolean(probeRes?.has_caret),
        caret_blinking: Boolean(probeRes?.caret_blinking),
        pointer_in_focus_rect:
          typeof probeRes?.pointer_in_focus_rect === "boolean" ? probeRes.pointer_in_focus_rect : null,
        point_editable: typeof probeRes?.point_editable === "boolean" ? probeRes.point_editable : null,
        focus_rect: probeRes?.focus_rect && typeof probeRes.focus_rect === "object" ? probeRes.focus_rect : null,
        ...(probeRes?.pointer_pos ? { pointer_pos: probeRes.pointer_pos } : {}),
        ...(probeRes?.point_control_type ? { point_control_type: String(probeRes.point_control_type) } : {}),
        elapsed_ms: Number.isFinite(Number(probeRes?.elapsed_ms)) ? Number(probeRes.elapsed_ms) : 0,
        ...(probeRes?.degraded ? { degraded: true } : {}),
      };
      // Expose fields at both top-level and `data` so clients using either convention parse cleanly
      return {
        status: 200,
        body: {
          ok: true,
          ...focusData,
          data: focusData,
        },
      };
    }

    // Lightweight remote session keepalive heartbeat (extends active session lease without WS/cloud fanout)
    if (action === "heartbeat" || kind === "heartbeat") {
      if (!this.#checkRateLimit("signal_heartbeat", 30, 10_000)) {
        return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote heartbeat requests" } };
      }
      const targetHost = String(payload?.host_id ?? payload?.device_id ?? "").trim();
      if (targetHost && !this.#matchesLocalDevice(targetHost)) {
        const remotePeer = this.#peerSync?.getRemotePeer?.(targetHost);
        if (remotePeer && !payload._proxied) {
          return await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
            method: "POST",
            path: "/api/v1/remote/signal",
            body: { ...payload, _proxied: true },
            timeoutMs: 8_000,
          });
        }
        return {
          status: 404,
          body: {
            ok: false,
            error_code: "DEVICE_NOT_FOUND",
            error_message: `Unknown remote device: ${sanitizeShortToken(targetHost, 64)}`,
          },
        };
      }
      const nowMs = Date.now();
      const maybeSid = typeof payload?.session_id === "string" ? payload.session_id.trim() : "";
      let active = false;
      if (maybeSid) {
        const s = this.#sessions.get(maybeSid);
        if (s) {
          s.last_activity_ms = nowMs;
          s.last_heartbeat_ms = nowMs;
          s.tunnel_exited_at_ms = null;
          active = true;
        }
      } else if (this.#sessions.size > 0) {
        for (const s of this.#sessions.values()) {
          s.last_activity_ms = nowMs;
          s.last_heartbeat_ms = nowMs;
          s.tunnel_exited_at_ms = null;
        }
        active = true;
      }
      let handoffAdopted = false;
      if (maybeSid && !active && !this.#lockscreenRescue) {
        // Right after a zero-drop pre-logon -> Session 1 handoff, clients streaming through the draining
        // rescue tunnel may send heartbeats bearing the rescue session_id to Session 1. Adopt while Apollo is streaming!
        if (await this.#hasActiveApolloStreamSafe()) {
          active = true;
          handoffAdopted = true;
        }
      }
      if (active) {
        this.#cancelIdleShutdown();
        this.#cancelWarmupTimer();
      }
      const hbData = {
        active,
        expired: Boolean(maybeSid && !active),
        ...(handoffAdopted ? { handoff_adopted: true } : {}),
        session_id: maybeSid || null,
        device_id: this.#deviceId,
        active_session_count: this.#sessions.size,
        ttl_ms: this.#sessionMaxIdleMs,
        ts_ms: nowMs,
      };
      return {
        status: 200,
        body: {
          ok: true,
          ...hbData,
          data: hbData,
        },
      };
    }

    if (!this.#checkRateLimit("signal", 40, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote signaling requests" } };
    }
    const targetDevice = String(payload?.device_id ?? payload?.host_id ?? "").trim();
    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload?._proxied) {
        return await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/signal",
          body: { ...payload, _proxied: true },
          timeoutMs: 8_000,
        });
      }
      return {
        status: 404,
        body: { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${targetDevice}` },
      };
    }
    const sessionId = typeof payload?.session_id === "string" ? payload.session_id.trim() : "";
    if (!sessionId || !kind) {
      return {
        status: 400,
        body: { ok: false, error_code: "SIGNAL_INVALID", error_message: "session_id and kind are required" },
      };
    }
    const session = this.#sessions.get(sessionId);
    if (!session) {
      return {
        status: 404,
        body: {
          ok: false,
          error_code: "SESSION_NOT_FOUND",
          error_message: `Unknown remote session: ${sanitizeShortToken(sessionId, 64)}`,
        },
      };
    }
    const signalPayload = payload.payload && typeof payload.payload === "object" ? payload.payload : {};
    const serialized = JSON.stringify(signalPayload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_SIGNAL_PAYLOAD_BYTES) {
      return {
        status: 413,
        body: { ok: false, error_code: "SIGNAL_TOO_LARGE", error_message: "Signal payload exceeds 16 KiB limit" },
      };
    }

    const nowMs = Date.now();
    session.last_activity_ms = nowMs;
    const signalId = `rsig_${nowMs.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const fromDeviceId = sanitizeShortToken(payload.from_device_id || "client", 48) || "client";
    const payloadSha256 = sha256Hex(serialized);
    const eventData = {
      signal_id: signalId,
      session_id: sessionId,
      device_id: this.#deviceId,
      from_device_id: fromDeviceId,
      kind,
      payload: signalPayload,
      payload_sha256: payloadSha256,
      ts_ms: nowMs,
    };
    this.#broadcastWs({ type: "remote_signal", data: eventData }, null);
    if (this.#ownerSyncEntity && this.#pool.getAuthenticatedNodeIds().length > 0) {
      const syncProofV2 = computeSyncProofV2(
        this.#authToken,
        CATLINK_OP_REMOTE_SIGNAL,
        sessionId,
        signalId,
        {
          device_id: this.#deviceId,
          from_device_id: fromDeviceId,
          kind,
          payload_sha256: payloadSha256,
          ts_ms: eventData.ts_ms,
        }
      );
      void this.#pool
        .sendMessage({
          targetEntity: this.#ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `remote-sig:${signalId}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_REMOTE_SIGNAL,
            source: this.#pool.peerId,
            recipients: [this.#ownerSyncEntity],
            body: serialized,
            meta: {
              signal_id: signalId,
              session_id: sessionId,
              device_id: this.#deviceId,
              from_device_id: fromDeviceId,
              kind,
              payload_sha256: payloadSha256,
              ts_ms: eventData.ts_ms,
              sync_proof: syncProofV2,
              sync_proof_v2: syncProofV2,
            },
          },
        })
        .catch(() => {});
    }
    return { status: 200, body: { ok: true, data: { signal_id: signalId, session_id: sessionId, kind } } };
  }

  #computeSupportedPrivacyModes(caps = null) {
    const modes = [];
    const hasCurtain =
      typeof this.#hostAdapter?.startPrivacyCurtain === "function" &&
      (process.platform === "win32" || Boolean(caps?.privacy_curtain_supported));
    const hasSudovda = Boolean(caps?.sudovda_installed);
    if (hasSudovda) modes.push("virtual_exclusive");
    if (hasCurtain) modes.push("capture_exempt_curtain");
    return modes;
  }

  #cancelPendingCurtainStart() {
    this.#privacyEpoch += 1;
    const ac = this.#privacyStartAbort;
    this.#privacyStartAbort = null;
    if (ac) {
      try { ac.abort(); } catch {}
    }
  }

  #stopPrivacyCurtainSync() {
    this.#cancelPendingCurtainStart();
    const handle = this.#privacyCurtainHandle;
    this.#privacyCurtainHandle = null;
    if (handle) {
      try { handle.stop?.(); } catch {}
    }
  }

  async #stopPrivacyCurtainAsync() {
    this.#cancelPendingCurtainStart();
    const handle = this.#privacyCurtainHandle;
    this.#privacyCurtainHandle = null;
    if (handle) {
      try { await handle.stop?.(); } catch {}
    }
  }

  #stopPrivacyTopologyMonitor() {
    this.#privacyTopoMonitorEpoch += 1;
    if (this.#privacyTopoFirstTimer) {
      clearTimeout(this.#privacyTopoFirstTimer);
      this.#privacyTopoFirstTimer = null;
    }
    if (this.#privacyTopoInterval) {
      clearTimeout(this.#privacyTopoInterval);
      this.#privacyTopoInterval = null;
    }
    this.#privacyTopoChecking = false;
    this.#privacyVirtualAchieved = false;
    this.#privacyVirtualEnforceAttempts = 0;
    this.#privacyDpiSynced = false;
    this.#privacyTopoStartedAtMs = 0;
  }

  #rememberPhysicalDpiFromTopology(topo) {
    const dpi = Number(topo?.physical_primary_dpi_percent ?? 0);
    if (Number.isFinite(dpi) && dpi >= 100 && dpi <= 500) {
      this.#lastPhysicalDpiPercent = Math.round(dpi);
      return;
    }
    const list = Array.isArray(topo?.displays) ? topo.displays : [];
    const phys =
      list.find((d) => !d?.is_virtual && d?.primary && Number(d?.dpi_scale_percent) >= 100) ||
      list.find((d) => !d?.is_virtual && Number(d?.dpi_scale_percent) >= 100) ||
      null;
    if (phys) {
      const pDpi = Number(phys.dpi_scale_percent);
      if (Number.isFinite(pDpi) && pDpi >= 100 && pDpi <= 500) {
        this.#lastPhysicalDpiPercent = Math.round(pDpi);
      }
    }
  }

  async #maybeSyncVirtualDisplayDpi(topo, { monitorEpoch = null } = {}) {
    if (this.#privacyDpiSynced || this.#lastPhysicalDpiPercent < 100) return;
    if (typeof this.#hostAdapter?.syncVirtualDisplayDpi !== "function") return;
    const curVirtDpi = Number(topo?.virtual_dpi_percent ?? 0);
    if (curVirtDpi === this.#lastPhysicalDpiPercent) {
      this.#privacyDpiSynced = true;
      return;
    }
    const res = await this.#hostAdapter
      .syncVirtualDisplayDpi({
        targetDpiPercent: this.#lastPhysicalDpiPercent,
        signal: this.#closeController.signal,
      })
      .catch(() => null);
    if (monitorEpoch !== null && monitorEpoch !== this.#privacyTopoMonitorEpoch) return;
    if (res?.ok) {
      this.#privacyDpiSynced = true;
    }
  }

  #broadcastPrivacyState({ privacyLost = false, reason = null } = {}) {
    const ts = Date.now();
    const cleanReason = reason ? String(reason) : null;
    this.#privacyLost = Boolean(privacyLost);
    this.#privacyReason = cleanReason;
    const eventData = {
      device_id: this.#deviceId,
      machine_id: this.#pool.machineId,
      privacy_active: Boolean(this.#privacyActive),
      privacy_mode: this.#privacyMode,
      privacy_lost: Boolean(privacyLost),
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(this.#privacyWarning ? { privacy_warning: this.#privacyWarning } : { privacy_warning: null }),
      ts,
    };
    this.#broadcastWs(
      {
        type: "remote_privacy_state",
        data: eventData,
      },
      null
    );
    // Emit V2-authenticated SYSTEM_CONTROL frame over P_owner so pure-5G mobile clients & peer desktops
    // receive real-time privacy alerts (`physical_display_active`, `escaped_by_hotkey`, `watchdog_timeout`).
    if (this.#ownerSyncEntity && this.#authToken && this.#pool.getAuthenticatedNodeIds().length > 0) {
      const bodyStr = JSON.stringify(eventData);
      const bodySha = sha256Hex(bodyStr);
      const seq = ++this.#privacyStateSeq;
      const syncProofV2 = computeSyncProofV2(
        this.#authToken,
        CATLINK_OP_REMOTE_PRIVACY_STATE,
        this.#deviceId,
        String(ts),
        { payload_sha256: bodySha }
      );
      void this.#pool
        .sendMessage({
          targetEntity: this.#ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `remote-privacy:${this.#deviceId}:${ts}:${seq}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_REMOTE_PRIVACY_STATE,
            source: this.#pool.peerId,
            recipients: [this.#ownerSyncEntity],
            body: bodyStr,
            meta: {
              device_id: this.#deviceId,
              machine_id: this.#pool.machineId,
              privacy_active: eventData.privacy_active,
              privacy_mode: eventData.privacy_mode,
              privacy_lost: eventData.privacy_lost,
              reason: cleanReason,
              privacy_warning: eventData.privacy_warning,
              ts,
              payload_sha256: bodySha,
              sync_proof: syncProofV2,
              sync_proof_v2: syncProofV2,
            },
          },
        })
        .catch(() => {});
    }
    this.#notifyPeerPresenceChanged();
  }

  #startPrivacyTopologyMonitor({ alreadyAchieved = false, alreadyDpiSynced = false } = {}) {
    this.#stopPrivacyTopologyMonitor();
    if (this.#closed || this.#privacyMode !== "virtual_exclusive") return;
    const monitorEpoch = this.#privacyTopoMonitorEpoch;
    this.#privacyTopoStartedAtMs = Date.now();
    this.#privacyVirtualAchieved = Boolean(alreadyAchieved);
    this.#privacyVirtualEnforceAttempts = 0;
    this.#privacyDpiSynced = Boolean(alreadyDpiSynced);

    const scheduleNext = () => {
      if (this.#closed || this.#privacyMode !== "virtual_exclusive" || monitorEpoch !== this.#privacyTopoMonitorEpoch) {
        return;
      }
      const inWarmup =
        !this.#privacyVirtualAchieved &&
        this.#privacyTopoGraceMs > 0 &&
        Date.now() - this.#privacyTopoStartedAtMs < this.#privacyTopoGraceMs;
      const delayMs = inWarmup
        ? Math.min(this.#privacyTopoIntervalMs, DEFAULT_PRIVACY_TOPO_WARMUP_INTERVAL_MS)
        : this.#privacyTopoIntervalMs;
      this.#privacyTopoInterval = setTimeout(() => {
        this.#privacyTopoInterval = null;
        void runCheck();
      }, delayMs);
      this.#privacyTopoInterval.unref?.();
    };

    const runCheck = async () => {
      if (
        this.#closed ||
        this.#privacyMode !== "virtual_exclusive" ||
        monitorEpoch !== this.#privacyTopoMonitorEpoch ||
        this.#privacyTopoChecking
      ) {
        return;
      }
      if (typeof this.#hostAdapter?.queryDisplayTopology !== "function") return;
      this.#privacyTopoChecking = true;
      try {
        const topo = await this.#hostAdapter.queryDisplayTopology({ signal: this.#closeController.signal }).catch(() => null);
        if (this.#closed || this.#privacyMode !== "virtual_exclusive" || monitorEpoch !== this.#privacyTopoMonitorEpoch) {
          return;
        }
        if (!topo?.ok) {
          scheduleNext();
          return;
        }
        this.#rememberPhysicalDpiFromTopology(topo);
        let physicalLit = Number(topo.physical_active_count ?? 0) > 0;
        let virtualActive = Number(topo.virtual_active_count ?? 0) > 0 || Boolean(topo.sudovda_active);
        let latestTopo = topo;

        // Hybrid-GPU / Windows 10 Clone-mode self-heal:
        // When SudoVDA virtual display is active alongside a still-lit physical display (e.g. Apollo's
        // GetAddedDisplayName() timed out in Clone mode and skipped EnsureOnlyDisplay), enforce
        // virtual-only via Win32 CCD SetDisplayConfig (up to 3 startup attempts; never fight user after achieved).
        if (
          physicalLit &&
          virtualActive &&
          !this.#privacyVirtualAchieved &&
          this.#privacyVirtualEnforceAttempts < MAX_PRIVACY_VIRTUAL_ENFORCE_ATTEMPTS &&
          typeof this.#hostAdapter?.enforceVirtualExclusiveDisplay === "function"
        ) {
          this.#privacyVirtualEnforceAttempts += 1;
          const enf = await this.#hostAdapter
            .enforceVirtualExclusiveDisplay({
              targetDpiPercent: this.#lastPhysicalDpiPercent || undefined,
              signal: this.#closeController.signal,
            })
            .catch(() => null);
          if (this.#closed || this.#privacyMode !== "virtual_exclusive" || monitorEpoch !== this.#privacyTopoMonitorEpoch) {
            return;
          }
          if (Number(enf?.detected_physical_dpi_percent) >= 100) {
            this.#lastPhysicalDpiPercent = Math.round(Number(enf.detected_physical_dpi_percent));
          }
          if (enf?.ok && Number(enf.physical_active_count ?? 1) === 0) {
            physicalLit = false;
            virtualActive = Number(enf.virtual_active_count ?? 1) > 0 || Boolean(enf.sudovda_active);
            latestTopo = enf;
            if (
              this.#lastPhysicalDpiPercent >= 100 &&
              Number(enf.applied_dpi_percent || enf.virtual_dpi_percent) === this.#lastPhysicalDpiPercent
            ) {
              this.#privacyDpiSynced = true;
            }
          } else if (enf && Number.isFinite(Number(enf.physical_active_count)) && enf.found_virtual) {
            physicalLit = Number(enf.physical_active_count) > 0;
          }
        }

        if (!physicalLit) {
          this.#privacyVirtualAchieved = true;
          if (virtualActive) {
            await this.#maybeSyncVirtualDisplayDpi(latestTopo, { monitorEpoch });
            if (this.#closed || this.#privacyMode !== "virtual_exclusive" || monitorEpoch !== this.#privacyTopoMonitorEpoch) {
              return;
            }
          }
          if (this.#privacyWarning === "physical_display_active" || this.#privacyWarning === "reconnect_required") {
            this.#privacyWarning = null;
            this.#broadcastPrivacyState({ privacyLost: false, reason: "physical_display_dark" });
          }
        } else {
          const inStartupGrace =
            !this.#privacyVirtualAchieved &&
            this.#privacyTopoGraceMs > 0 &&
            Date.now() - this.#privacyTopoStartedAtMs < this.#privacyTopoGraceMs;
          const canRetryEnforce =
            inStartupGrace &&
            virtualActive &&
            this.#privacyVirtualEnforceAttempts < MAX_PRIVACY_VIRTUAL_ENFORCE_ATTEMPTS &&
            typeof this.#hostAdapter?.enforceVirtualExclusiveDisplay === "function";
          if (!(inStartupGrace && (!virtualActive || canRetryEnforce))) {
            if (this.#privacyWarning !== "physical_display_active") {
              this.#privacyWarning = "physical_display_active";
              this.#broadcastPrivacyState({ privacyLost: true, reason: "physical_display_active" });
            }
          }
        }
        scheduleNext();
      } finally {
        this.#privacyTopoChecking = false;
      }
    };
    this.#privacyTopoFirstTimer = setTimeout(() => {
      this.#privacyTopoFirstTimer = null;
      void runCheck();
    }, this.#privacyTopoFirstCheckMs);
    this.#privacyTopoFirstTimer.unref?.();
  }

  async #ensurePhysicalDisplayLit({ allowDuringActiveSession = false, wasVirtualOrDirty = false } = {}) {
    if (this.#lockscreenRescue || this.#closed) return;
    if (!allowDuringActiveSession && (this.#sessions.size > 0 || this.#preparingCount > 0)) return;
    if (typeof this.#hostAdapter?.queryDisplayTopology !== "function") return;
    try {
      const topo = await this.#hostAdapter.queryDisplayTopology({ signal: this.#closeController.signal });
      const shouldRestore =
        topo?.ok &&
        Number(topo.physical_active_count ?? 0) === 0 &&
        (allowDuringActiveSession || wasVirtualOrDirty || Number(topo.virtual_active_count ?? 0) > 0);
      if (shouldRestore && typeof this.#hostAdapter?.restorePhysicalDisplays === "function") {
        await this.#hostAdapter.restorePhysicalDisplays({ signal: this.#closeController.signal }).catch(() => {});
      }
    } catch {}
  }

  async #deactivatePrivacyCore({ reason = "session_stopped" } = {}) {
    const hadPrivacy = this.#privacyActive || this.#privacyMode !== "none" || Boolean(this.#privacyCurtainHandle);
    const wasVirtualOrDirty = this.#privacyMode === "virtual_exclusive" || this.#apolloDdOptionDirty;
    this.#stopPrivacyTopologyMonitor();
    await this.#stopPrivacyCurtainAsync();
    if (wasVirtualOrDirty && typeof this.#hostAdapter?.setApolloDisplayDeviceOption === "function") {
      const resetRes = await this.#hostAdapter.setApolloDisplayDeviceOption("disabled").catch(() => null);
      if (resetRes?.ok !== false) {
        this.#apolloDdOptionDirty = false;
      }
    } else if (!wasVirtualOrDirty) {
      this.#apolloDdOptionDirty = false;
    }
    this.#privacyActive = false;
    this.#privacyMode = "none";
    this.#privacyWarning = null;
    if (hadPrivacy && !this.#closed) {
      this.#broadcastPrivacyState({ privacyLost: false, reason });
    }
    return { hadPrivacy, wasVirtualOrDirty };
  }

  async #deactivatePrivacyAndRecoverDisplays({ reason = "session_stopped" } = {}) {
    // Immediately bump epoch & abort any in-flight curtain compile, then serialize onto #privacyTransitionChain
    // so an in-flight startPrivacyCurtain can NEVER outlive deactivation and mount an orphan black window.
    this.#cancelPendingCurtainStart();
    const run = async () => await this.#deactivatePrivacyCore({ reason });
    const next = this.#privacyTransitionChain.then(run, run);
    this.#privacyTransitionChain = next.then(() => {}, () => {});
    return await next;
  }

  async #deactivatePrivacyOnIdle(reason = "session_stopped") {
    if (this.#closed || this.#sessions.size > 0 || this.#preparingCount > 0) return;
    if (this.#privacyMode === "capture_exempt_curtain" || this.#privacyCurtainHandle || this.#privacyStartAbort) {
      await this.#deactivatePrivacyAndRecoverDisplays({ reason });
      return;
    }
    if (this.#privacyMode === "virtual_exclusive" || this.#apolloDdOptionDirty) {
      const liveStream = await this.#hasActiveApolloStreamSafe();
      if (!liveStream) {
        const res = await this.#deactivatePrivacyAndRecoverDisplays({ reason });
        await this.#ensurePhysicalDisplayLit({
          allowDuringActiveSession: false,
          wasVirtualOrDirty: Boolean(res?.wasVirtualOrDirty),
        });
      }
    }
  }

  /**
   * Startup ironclad display guard: if Bridge restarted after an unexpected crash/kill while
   * virtual_exclusive was active, ensure Apollo config resets to disabled and restore physical displays
   * whenever no active remote stream is running.
   */
  async runStartupPrivacyRecovery() {
    if (this.#lockscreenRescue || this.#closed || !this.isRemoteReady() || this.#sessions.size > 0 || this.#preparingCount > 0) {
      return { checked: false };
    }
    const signal = this.#closeController.signal;
    try {
      const liveStream = await this.#hasActiveApolloStreamSafe();
      if (liveStream || this.#closed || signal.aborted || this.#sessions.size > 0) {
        return { checked: true, active_stream: true, restored: false };
      }
      if (typeof this.#hostAdapter?.setApolloDisplayDeviceOption === "function") {
        const resetRes = await this.#hostAdapter.setApolloDisplayDeviceOption("disabled").catch(() => null);
        if (resetRes?.ok !== false) this.#apolloDdOptionDirty = false;
      }
      if (this.#closed || signal.aborted) return { checked: false };
      if (typeof this.#hostAdapter?.queryDisplayTopology === "function") {
        const topo = await this.#hostAdapter.queryDisplayTopology({ signal }).catch(() => null);
        if (
          !this.#closed &&
          !signal.aborted &&
          topo?.ok &&
          Number(topo.physical_active_count ?? 0) === 0 &&
          Number(topo.virtual_active_count ?? 0) > 0 &&
          typeof this.#hostAdapter?.restorePhysicalDisplays === "function"
        ) {
          const restored = await this.#hostAdapter.restorePhysicalDisplays({ signal }).catch(() => null);
          return { checked: true, active_stream: false, restored: Boolean(restored?.ok) };
        }
      }
      return { checked: true, active_stream: false, restored: false };
    } catch {
      return { checked: false };
    }
  }

  async #applyLocalPrivacySerialized({
    enabled,
    mode = "auto",
    reason = "manual",
    skipApolloConfig = false,
    initialWarning = null,
  }) {
    const run = async () => {
      if (this.#closed) {
        return {
          status: 503,
          body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" },
        };
      }
      const normMode = ALLOWED_PRIVACY_MODES.has(String(mode || "auto")) ? String(mode || "auto") : "auto";
      if (!enabled || normMode === "none") {
        const wasVirtual = this.#privacyMode === "virtual_exclusive" || this.#apolloDdOptionDirty;
        await this.#deactivatePrivacyCore({ reason: reason || "disabled" });
        if (wasVirtual) {
          await this.#ensurePhysicalDisplayLit({ allowDuringActiveSession: true, wasVirtualOrDirty: true });
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              device_id: this.#deviceId,
              privacy_active: false,
              privacy_mode: "none",
              privacy_warning: null,
              updated_at_ms: Date.now(),
            },
          },
        };
      }

      const caps = await this.#hostAdapter.getHostCapabilities().catch(() => ({ sudovda_installed: false }));
      const targetMode =
        normMode === "auto"
          ? caps?.sudovda_installed
            ? "virtual_exclusive"
            : "capture_exempt_curtain"
          : normMode;

      if (targetMode === "virtual_exclusive") {
        if (!caps?.sudovda_installed) {
          return {
            status: 409,
            body: {
              ok: false,
              error_code: "PRIVACY_SUDOVDA_REQUIRED",
              error_message: "SudoVDA virtual display driver is not installed on this host",
            },
          };
        }
        await this.#stopPrivacyCurtainAsync();
        let nextWarning = initialWarning ? String(initialWarning) : null;
        if (!skipApolloConfig && typeof this.#hostAdapter?.setApolloDisplayDeviceOption === "function") {
          this.#apolloDdOptionDirty = true;
          const ddRes = await this.#hostAdapter.setApolloDisplayDeviceOption("ensure_only_display").catch((err) => ({
            ok: false,
            error_code: "PRIVACY_CONFIG_FAILED",
            error_message: err?.message ?? String(err),
          }));
          if (ddRes?.ok === false) {
            return {
              status: 503,
              body: {
                ok: false,
                error_code: ddRes.error_code || "PRIVACY_CONFIG_FAILED",
                error_message: ddRes.error_message || "Failed to update Apollo dd_configuration_option",
              },
            };
          }
          if (ddRes?.changed === true) {
            const st = await this.#hostAdapter.getApolloStatus().catch(() => ({ running: false }));
            if (st?.running) {
              const liveStream = await this.#hasActiveApolloStreamSafe();
              if (!liveStream) {
                await this.#runLifecycleSerialized(async () => {
                  if (this.#closed) return;
                  if (await this.#hasActiveApolloStreamSafe()) {
                    nextWarning = "reconnect_required";
                    return;
                  }
                  await this.#hostAdapter.stopApollo().catch(() => {});
                  await this.#hostAdapter.ensureApolloRunning({ displayMode: "primary" }).catch(() => {});
                });
              } else {
                nextWarning = "reconnect_required";
              }
            }
          }
        }
        let alreadyAchieved = false;
        let alreadyDpiSynced = false;
        // Sample active display topology before/during virtual_exclusive:
        // 1) Cache physical primary display DPI scale (e.g. 150%) while physical display is still lit.
        // 2) If a SudoVDA virtual display is ALREADY live (e.g. Retry during a Virtual Desktop stream),
        //    immediately enforce virtual-only and/or sync DPI so desktop icons never shrink to 100%.
        if (typeof this.#hostAdapter?.queryDisplayTopology === "function") {
          const curTopo = await this.#hostAdapter.queryDisplayTopology({ signal: this.#closeController.signal }).catch(() => null);
          this.#rememberPhysicalDpiFromTopology(curTopo);
          const curVirtual = Boolean(curTopo?.ok && (Number(curTopo.virtual_active_count ?? 0) > 0 || curTopo.sudovda_active));
          const curPhysicalLit = Boolean(curTopo?.ok && Number(curTopo.physical_active_count ?? 0) > 0);
          if (curVirtual && !curPhysicalLit) {
            alreadyAchieved = true;
            if (nextWarning === "reconnect_required") nextWarning = null;
            if (this.#lastPhysicalDpiPercent >= 100 && typeof this.#hostAdapter?.syncVirtualDisplayDpi === "function") {
              if (Number(curTopo?.virtual_dpi_percent ?? 0) === this.#lastPhysicalDpiPercent) {
                alreadyDpiSynced = true;
              } else {
                const syncRes = await this.#hostAdapter
                  .syncVirtualDisplayDpi({
                    targetDpiPercent: this.#lastPhysicalDpiPercent,
                    signal: this.#closeController.signal,
                  })
                  .catch(() => null);
                if (syncRes?.ok) alreadyDpiSynced = true;
              }
            }
          } else if (curVirtual && curPhysicalLit && typeof this.#hostAdapter?.enforceVirtualExclusiveDisplay === "function") {
            const enf = await this.#hostAdapter
              .enforceVirtualExclusiveDisplay({
                targetDpiPercent: this.#lastPhysicalDpiPercent || undefined,
                signal: this.#closeController.signal,
              })
              .catch(() => null);
            if (Number(enf?.detected_physical_dpi_percent) >= 100) {
              this.#lastPhysicalDpiPercent = Math.round(Number(enf.detected_physical_dpi_percent));
            }
            if (enf?.ok && Number(enf.physical_active_count ?? 1) === 0) {
              alreadyAchieved = true;
              if (nextWarning === "reconnect_required") nextWarning = null;
              if (
                this.#lastPhysicalDpiPercent >= 100 &&
                Number(enf.applied_dpi_percent || enf.virtual_dpi_percent) === this.#lastPhysicalDpiPercent
              ) {
                alreadyDpiSynced = true;
              }
            }
          }
        }
        this.#privacyMode = "virtual_exclusive";
        this.#privacyActive = true;
        this.#privacyWarning = nextWarning;
        this.#startPrivacyTopologyMonitor({ alreadyAchieved, alreadyDpiSynced });
        this.#broadcastPrivacyState({
          privacyLost: Boolean(nextWarning),
          reason: nextWarning || reason || "enabled_virtual_exclusive",
        });
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              device_id: this.#deviceId,
              privacy_active: true,
              privacy_mode: "virtual_exclusive",
              privacy_warning: this.#privacyWarning,
              updated_at_ms: Date.now(),
            },
          },
        };
      }

      // Mode B: capture_exempt_curtain (Win10 2004+ WDA_EXCLUDEFROMCAPTURE zero-flicker black curtain)
      if (this.#privacyActive && this.#privacyMode === "capture_exempt_curtain" && this.#privacyCurtainHandle?.isActive?.()) {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              device_id: this.#deviceId,
              privacy_active: true,
              privacy_mode: "capture_exempt_curtain",
              privacy_warning: this.#privacyWarning,
              updated_at_ms: Date.now(),
            },
          },
        };
      }

      const wasVirtual = this.#privacyMode === "virtual_exclusive" || this.#apolloDdOptionDirty;
      this.#stopPrivacyTopologyMonitor();
      if (wasVirtual && typeof this.#hostAdapter?.setApolloDisplayDeviceOption === "function") {
        const resetRes = await this.#hostAdapter.setApolloDisplayDeviceOption("disabled").catch(() => null);
        if (resetRes?.ok !== false) this.#apolloDdOptionDirty = false;
        await this.#ensurePhysicalDisplayLit({ allowDuringActiveSession: true, wasVirtualOrDirty: true });
      }
      await this.#stopPrivacyCurtainAsync();

      if (typeof this.#hostAdapter?.startPrivacyCurtain !== "function") {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "PRIVACY_CURTAIN_UNSUPPORTED",
            error_message: "Host adapter does not support capture-exempt privacy curtain",
          },
        };
      }

      const myEpoch = ++this.#privacyEpoch;
      const startAbort = new AbortController();
      this.#privacyStartAbort = startAbort;
      let myHandle = null;
      let earlyLostReason = null;
      let earlyExited = false;
      let earlyExitReason = null;

      let startRes;
      try {
        startRes = await this.#hostAdapter.startPrivacyCurtain({
          signal: startAbort.signal,
          onEvent: (ev) => {
            if (this.#closed || myEpoch !== this.#privacyEpoch) return;
            if (ev?.event === "escaped_by_hotkey" || ev?.event === "watchdog_timeout") {
              if (!myHandle) {
                earlyLostReason = ev.event;
                return;
              }
              if (this.#privacyCurtainHandle !== myHandle) return;
              this.#privacyCurtainHandle = null;
              this.#privacyActive = false;
              this.#privacyMode = "none";
              this.#privacyWarning = ev.event;
              this.#broadcastPrivacyState({ privacyLost: true, reason: ev.event });
            }
          },
          onExit: (info) => {
            if (this.#closed || myEpoch !== this.#privacyEpoch) return;
            const exitReason = info?.reason || "curtain_exited";
            if (!myHandle) {
              earlyExited = true;
              earlyExitReason = exitReason;
              return;
            }
            if (this.#privacyCurtainHandle !== myHandle) return;
            this.#privacyCurtainHandle = null;
            this.#privacyActive = false;
            this.#privacyMode = "none";
            this.#privacyWarning = exitReason;
            this.#broadcastPrivacyState({ privacyLost: true, reason: exitReason });
          },
        });
      } finally {
        if (this.#privacyStartAbort === startAbort) {
          this.#privacyStartAbort = null;
        }
      }

      // Ironclad race guard: if close(), stop, or a newer transition occurred while curtain was compiling,
      // immediately kill the just-started curtain and NEVER attach it as active!
      if (this.#closed || myEpoch !== this.#privacyEpoch || startAbort.signal.aborted) {
        if (startRes?.ok && typeof startRes.stop === "function") {
          try { await startRes.stop(); } catch {}
        }
        return {
          status: 409,
          body: {
            ok: false,
            error_code: this.#closed ? "GATEWAY_CLOSED" : "PRIVACY_CURTAIN_ABORTED",
            error_message: "Privacy curtain start was superseded or cancelled",
          },
        };
      }

      if (!startRes?.ok) {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: startRes?.error_code || "PRIVACY_CURTAIN_FAILED",
            error_message: startRes?.error_message || "Failed to start capture-exempt privacy curtain",
          },
        };
      }

      if (earlyLostReason || earlyExited || (typeof startRes.isActive === "function" && !startRes.isActive())) {
        try { await startRes.stop?.(); } catch {}
        const failReason = earlyLostReason || earlyExitReason || "curtain_exited";
        this.#privacyCurtainHandle = null;
        this.#privacyActive = false;
        this.#privacyMode = "none";
        this.#privacyWarning = failReason;
        this.#broadcastPrivacyState({ privacyLost: true, reason: failReason });
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "PRIVACY_CURTAIN_FAILED",
            error_message: `Privacy curtain exited immediately: ${failReason}`,
          },
        };
      }

      myHandle = startRes;
      this.#privacyCurtainHandle = myHandle;
      this.#privacyMode = "capture_exempt_curtain";
      this.#privacyActive = true;
      this.#privacyWarning = null;
      this.#broadcastPrivacyState({ privacyLost: false, reason: reason || "enabled_curtain" });
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            device_id: this.#deviceId,
            privacy_active: true,
            privacy_mode: "capture_exempt_curtain",
            privacy_warning: null,
            updated_at_ms: Date.now(),
          },
        },
      };
    };
    const next = this.#privacyTransitionChain.then(run, run);
    this.#privacyTransitionChain = next.then(() => {}, () => {});
    return await next;
  }

  async handlePrivacy({ body }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote control is shutting down" } };
    }
    if (!this.#checkRateLimit("privacy", 24, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote privacy requests" } };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!payload) {
      return {
        status: 400,
        body: { ok: false, error_code: "REMOTE_INVALID", error_message: "Privacy JSON object body is required" },
      };
    }
    if (typeof payload.enabled !== "boolean") {
      return {
        status: 400,
        body: { ok: false, error_code: "REMOTE_INVALID", error_message: "Boolean field 'enabled' is required" },
      };
    }
    const rawModeInput = payload.mode !== undefined && payload.mode !== null ? payload.mode : payload.privacy_mode;
    const mode = typeof rawModeInput === "string" && rawModeInput.trim() ? rawModeInput.trim() : "auto";
    if (!ALLOWED_PRIVACY_MODES.has(mode)) {
      return {
        status: 400,
        body: { ok: false, error_code: "REMOTE_INVALID", error_message: `Unsupported privacy mode: ${sanitizeShortToken(mode, 32)}` },
      };
    }

    const sessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
    const targetDevice = String(payload.device_id ?? payload.host_id ?? "").trim();
    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !payload._proxied) {
        const rpcRes = await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "POST",
          path: "/api/v1/remote/privacy",
          body: { ...payload, mode, _proxied: true },
          timeoutMs: 18_000,
        });
        if (rpcRes?.status === 200 && rpcRes.body?.data) {
          const d = rpcRes.body.data;
          const remoteUpdatedAtMs = Number(d.updated_at_ms);
          this.#peerSync?.patchRemoteDeviceState?.(remotePeer.machine_id, {
            privacy_active: Boolean(d.privacy_active),
            privacy_mode: String(d.privacy_mode || "none"),
            privacy_warning: d.privacy_warning ?? null,
            privacy_lost: Boolean(d.privacy_warning),
            privacy_reason: d.privacy_warning ? String(d.privacy_warning) : payload.enabled ? "manual_enable" : "manual_disable",
            ...(Number.isFinite(remoteUpdatedAtMs) && remoteUpdatedAtMs > 0
              ? { remote_updated_at_ms: remoteUpdatedAtMs }
              : {}),
            emit_privacy_event: true,
            force_privacy_event: true,
          });
        }
        return rpcRes;
      }
      return {
        status: 404,
        body: { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}` },
      };
    }
    if (!targetDevice && !payload._proxied && this.#peerSync?.callPeerRpc) {
      const inferred = this.#resolveProxiedTargetForNoDevice({ sessionId });
      if (inferred) {
        const rpcRes = await this.#peerSync.callPeerRpc(inferred.machine_id, {
          method: "POST",
          path: "/api/v1/remote/privacy",
          body: { ...payload, device_id: inferred.device_id, mode, _proxied: true },
          timeoutMs: 18_000,
        });
        if (rpcRes?.status === 200 && rpcRes.body?.data) {
          const d = rpcRes.body.data;
          const remoteUpdatedAtMs = Number(d.updated_at_ms);
          this.#peerSync?.patchRemoteDeviceState?.(inferred.machine_id, {
            privacy_active: Boolean(d.privacy_active),
            privacy_mode: String(d.privacy_mode || "none"),
            privacy_warning: d.privacy_warning ?? null,
            privacy_lost: Boolean(d.privacy_warning),
            privacy_reason: d.privacy_warning ? String(d.privacy_warning) : payload.enabled ? "manual_enable" : "manual_disable",
            ...(Number.isFinite(remoteUpdatedAtMs) && remoteUpdatedAtMs > 0
              ? { remote_updated_at_ms: remoteUpdatedAtMs }
              : {}),
            emit_privacy_event: true,
            force_privacy_event: true,
          });
        }
        return rpcRes;
      }
    }

    for (const s of this.#sessions.values()) s.last_activity_ms = Date.now();
    if (this.#lockscreenRescue) {
      return {
        status: 409,
        body: {
          ok: false,
          error_code: "LOCKSCREEN_RESCUE_UNSUPPORTED",
          error_message: "Privacy screen modes are unavailable in pre-logon lockscreen rescue mode and will resume after Windows sign-in",
        },
      };
    }
    return await this.#applyLocalPrivacySerialized({
      enabled: payload.enabled,
      mode,
      reason: payload.enabled ? "manual_enable" : "manual_disable",
    });
  }

  close() {
    this.#closed = true;
    try { this.#closeController.abort(); } catch {}
    this.#warmupCancelled = true;
    this.#warmupToken += 1;
    process.off("exit", this.#onProcessExitBound);
    this.#cancelIdleShutdown();
    this.#cancelWarmupTimer();
    if (this.#clipboardWatcherStop) {
      try { this.#clipboardWatcherStop(); } catch {}
      this.#clipboardWatcherStop = null;
    }
    if (this.#clipboardPollTimer) {
      clearInterval(this.#clipboardPollTimer);
      this.#clipboardPollTimer = null;
    }
    if (this.#rescueSweepTimer) {
      clearInterval(this.#rescueSweepTimer);
      this.#rescueSweepTimer = null;
    }
    this.#sessions.clear();
    this.#proxiedRemoteSessions.clear();
    this.#stopAllTunnels();
    this.#stopPrivacyTopologyMonitor();
    this.#stopPrivacyCurtainSync();
    this.#aerodeskHandoff?.closeSync?.({ reason: "catlink_bridge_closed" });
    if (this.#privacyMode === "virtual_exclusive" || this.#apolloDdOptionDirty) {
      if (typeof this.#hostAdapter?.setApolloDisplayDeviceOptionSync === "function") {
        try { this.#hostAdapter.setApolloDisplayDeviceOptionSync("disabled"); } catch {}
      } else if (typeof this.#hostAdapter?.setApolloDisplayDeviceOption === "function") {
        void this.#hostAdapter.setApolloDisplayDeviceOption("disabled").catch(() => {});
      }
      this.#apolloDdOptionDirty = false;
    }
    this.#privacyMode = "none";
    this.#privacyActive = false;
    this.#privacyWarning = null;
    this.#privacyLost = false;
    this.#privacyReason = null;
    this.#clipboardKind = "empty";
    this.#clipboardMime = "text/plain";
    this.#clipboardText = "";
    this.#clipboardImageBuf = null;
    this.#clipboardImageWidth = null;
    this.#clipboardImageHeight = null;
    this.#clipboardSha256 = sha256Hex("");
    this.#clipboardBaselineReady = false;
    this.#lastWrittenClipSeqNum = 0;
    this.#rateBuckets.clear();
    this.#hostAdapter?.close?.();
  }
}
