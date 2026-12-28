import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { CATLINK_PEER_SYNC_ENTITY, ORIGIN_KINDS, TRANSFER_TOMBSTONE_ENTITY_ID, createRelayError } from "./protocol.mjs";
import {
  CATLINK_OP_AVATAR_SYNC,
  CATLINK_OP_DEVICE_PRESENCE,
  CATLINK_OP_PREF_SYNC,
  CATLINK_OP_PROFILE_SYNC,
  CATLINK_OP_READ_SYNC,
  CATLINK_OP_REMOTE_CLIPBOARD,
  CATLINK_OP_REMOTE_PRIVACY_STATE,
  CATLINK_OP_REMOTE_SIGNAL,
  CATLINK_OP_REQUEST_CLIENT_LOGS,
  CATLINK_OP_THUMB_SYNC,
  CATLINK_OP_TRANSFER_DELETE,
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  getMachineRpcEntity,
  mapGatewayErrorToStatus,
} from "./catlink-rpc.mjs";
import {
  DEFAULT_BUNDLE_CACHE_BUDGET_BYTES,
  DEFAULT_CATLINK_BUNDLE_TTL_SEC,
  DEFAULT_CHAT_THUMBS_BUDGET_BYTES,
  DEFAULT_DELIVERY_TRACKER_MAX_LIFETIME_MS,
  DEFAULT_DELIVERY_TRACKER_POLL_MS,
  DEFAULT_DELIVERY_TRACKER_SLOW_POLL_MS,
  DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS,
  DEFAULT_DIR_CACHE_FRESH_MS,
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_TRANSFER_BUDGET_BYTES,
  DEFAULT_UPLOAD_CACHE_BUDGET_BYTES,
  INTERNAL_TOKEN_RE,
  MAX_WS_BACKPRESSURE_BYTES,
  TRANSFER_ENTITY_ID,
  WS_MAGIC_GUID,
  decodeWsFrames,
  encodeWsFrame,
  extractBearerToken,
  formatCleanMessage,
  formatHostForUrl,
  formatStateEntry,
  isAllowedLocalCorsOrigin,
  isLoopbackHost,
  makeQueryParamGetter,
  readJsonBody,
  safeDecodeURIComponent,
  timingSafeTokenEqual,
  writeJson,
} from "./gateway/http-utils.mjs";
import { CatLinkMediaStore } from "./gateway/media-store.mjs";
import { CatLinkMediaRoutes } from "./gateway/media-routes.mjs";
import { CatLinkDiagnosticsStore } from "./gateway/diagnostics-store.mjs";
import { CatLinkDeliveryTracker } from "./gateway/delivery-tracker.mjs";
import { CatLinkDirectoryService } from "./gateway/directory-service.mjs";
import { CatLinkOwnerOutboundBridge } from "./gateway/owner-outbound.mjs";
import { CatLinkRemoteControl } from "./gateway/remote-control.mjs";
import { CatLinkRemoteExec } from "./gateway/remote-exec.mjs";
import { CatLinkRemoteSsh } from "./gateway/remote-ssh.mjs";
import { CatLinkRemoteTerminal } from "./gateway/remote-terminal.mjs";
import { CatLinkRemoteAdb } from "./gateway/remote-adb.mjs";
import { CatLinkPeerSync } from "./gateway/peer-sync.mjs";
import { handleMessageAndBoardRoutes } from "./gateway/routes-messages.mjs";
import { handleSystemAndSyncRoutes } from "./gateway/routes-system.mjs";
import {
  CATLINK_BRIDGE_VERSION,
  CATLINK_PROTOCOL_VERSION,
  handleBootstrapAndSocialRoutes,
  handleInternalSocialContextGet,
  handleSocialMediaGet,
} from "./gateway/routes-social.mjs";
import { handleArrayAndDomainAdminRoutes } from "./gateway/routes-array-admin.mjs";

export { decodeWsFrames, encodeWsFrame, formatCleanMessage };

/**
 * Modular CatLink LocalAppGateway coordinator (v1.6):
 * Delegates media/cache storage, client diagnostics, restart-resilient delivery tracking,
 * directory fusion/search, owner-outbound bridging, Phase 2 remote-control plane, and JSON API routing
 * to cohesive submodules under `src/gateway/`.
 */
export class LocalAppGateway {
  #pool;
  #authToken;
  #internalToken;
  #socialReadToken;
  #socialService;
  #domainService;
  #host;
  #port;
  #bundleWorkDir;
  #catlinkBundleTtlSec;
  #coreBridge;
  #metadataBridge;
  #pairingProvider;
  #ownerSyncEntity;

  #mediaStore;
  #mediaRoutes;
  #diagnosticsStore;
  #deliveryTracker;
  #directoryService;
  #ownerOutboundBridge;
  #remoteControl;
  #remoteExec;
  #remoteSsh;
  #remoteTerminal;
  #remoteAdb;
  #peerSync;

  #server = null;
  #httpSockets = new Set();
  #wsClients = new Set();
  #poolHandlers = [];
  #boundAddress = null;
  #lockscreenRescue = false;
  #prelogonInstanceId = null;
  #prelogonRescueInstalledProvider = null;
  #prelogonHandoffHandler = null;
  #closed = false;
  #closingPromise = null;

  constructor({
    pool,
    authToken,
    internalToken = null,
    socialReadToken = null,
    socialService = null,
    domainService = null,
    host = "127.0.0.1",
    port = 0,
    bundleWorkDir = os.tmpdir(),
    uploadRoot = null,
    transferRoot = null,
    chatThumbsRoot = null,
    diagnosticsRoot = null,
    bundleCacheRoot = null,
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    uploadCacheBudgetBytes = DEFAULT_UPLOAD_CACHE_BUDGET_BYTES,
    oversizedUploadBudgetBytes = null,
    transferBudgetBytes = DEFAULT_TRANSFER_BUDGET_BYTES,
    oversizedTransferBudgetBytes = null,
    chatThumbsBudgetBytes = DEFAULT_CHAT_THUMBS_BUDGET_BYTES,
    bundleCacheBudgetBytes = DEFAULT_BUNDLE_CACHE_BUDGET_BYTES,
    catlinkBundleTtlSec = DEFAULT_CATLINK_BUNDLE_TTL_SEC,
    dirCacheFreshMs = DEFAULT_DIR_CACHE_FRESH_MS,
    coreBridge = null,
    metadataBridge = null,
    deliveryTrackerTimeoutMs = DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS,
    deliveryTrackerPollMs = DEFAULT_DELIVERY_TRACKER_POLL_MS,
    deliveryTrackerSlowPollMs = DEFAULT_DELIVERY_TRACKER_SLOW_POLL_MS,
    deliveryTrackerMaxLifetimeMs = DEFAULT_DELIVERY_TRACKER_MAX_LIFETIME_MS,
    pairingProvider = null,
    ownerSyncEntity = null,
    allowedStagedRoots = null,
    skipTempOriginRefs = true,
    tempOriginRoots = null,
    maxFileOriginRefs = null,
    maxStagedAttachmentBytes = null,
    directOriginThresholdBytes = null,
    remoteControl = null,
    remoteConfig = null,
    remoteHostAdapter = null,
    remoteAdbRunner = null,
    aerodeskHandoff = null,
    lanIpsProvider = null,
    lanTlsInfoProvider = null,
    peerSyncConfig = null,
    localDisplayName = "",
    chunkedUploadOptions = null,
    lockscreenRescue = false,
    prelogonInstanceId = null,
    prelogonRescueInstalledProvider = null,
    prelogonHandoffHandler = null,
  }) {
    if (!pool) {
      throw createRelayError("GATEWAY_CONFIG_INVALID", "LocalAppGateway requires a CloudRelayPool instance");
    }
    if (!isLoopbackHost(host)) {
      throw createRelayError("GATEWAY_NON_LOOPBACK_FORBIDDEN", `LocalAppGateway must bind to loopback only (got ${host})`);
    }
    if (typeof authToken !== "string" || authToken.length < 8) {
      throw createRelayError("GATEWAY_TOKEN_INVALID", "LocalAppGateway requires an authToken (>= 8 chars)");
    }
    if (internalToken !== null && internalToken !== undefined && internalToken !== "") {
      if (
        typeof internalToken !== "string" ||
        internalToken.length < 24 ||
        internalToken.length > 1024 ||
        !INTERNAL_TOKEN_RE.test(internalToken)
      ) {
        throw createRelayError(
          "GATEWAY_INTERNAL_TOKEN_INVALID",
          "internalToken must be 24..1024 chars matching [A-Za-z0-9._~+/-=]"
        );
      }
      if (timingSafeTokenEqual(internalToken, authToken)) {
        throw createRelayError(
          "GATEWAY_INTERNAL_TOKEN_REUSED",
          "internalToken must be strictly separate from client authToken"
        );
      }
      this.#internalToken = internalToken;
    } else {
      this.#internalToken = null;
    }

    if (socialReadToken !== null && socialReadToken !== undefined && socialReadToken !== "") {
      if (
        typeof socialReadToken !== "string" ||
        socialReadToken.length < 24 ||
        socialReadToken.length > 1024 ||
        !INTERNAL_TOKEN_RE.test(socialReadToken)
      ) {
        throw createRelayError(
          "GATEWAY_SOCIAL_READ_TOKEN_INVALID",
          "socialReadToken must be 24..1024 chars matching [A-Za-z0-9._~+/-=]"
        );
      }
      if (
        timingSafeTokenEqual(socialReadToken, authToken) ||
        (this.#internalToken && timingSafeTokenEqual(socialReadToken, this.#internalToken))
      ) {
        throw createRelayError(
          "GATEWAY_SOCIAL_READ_TOKEN_REUSED",
          "socialReadToken must be strictly separate from client authToken and internalToken"
        );
      }
      this.#socialReadToken = socialReadToken;
    } else {
      this.#socialReadToken = null;
    }
    this.#socialService = socialService ?? null;
    this.#domainService = domainService ?? null;

    this.#pool = pool;
    this.#authToken = authToken;
    this.#host = host;
    this.#port = Number(port);
    this.#bundleWorkDir = bundleWorkDir;
    this.#catlinkBundleTtlSec = Math.max(
      60,
      Math.min(172_800, Number(catlinkBundleTtlSec) || DEFAULT_CATLINK_BUNDLE_TTL_SEC)
    );
    this.#coreBridge = coreBridge ?? null;
    this.#metadataBridge = metadataBridge ?? null;
    this.#pairingProvider = typeof pairingProvider === "function" ? pairingProvider : null;
    this.#ownerSyncEntity = ownerSyncEntity ?? null;
    this.#internalToken = typeof internalToken === "string" && internalToken.trim() ? internalToken.trim() : null;
    this.#lockscreenRescue = Boolean(lockscreenRescue);
    this.#prelogonInstanceId = typeof prelogonInstanceId === "string" && prelogonInstanceId.trim() ? prelogonInstanceId.trim() : null;
    this.#prelogonRescueInstalledProvider =
      typeof prelogonRescueInstalledProvider === "function" ? prelogonRescueInstalledProvider : null;
    this.#prelogonHandoffHandler = typeof prelogonHandoffHandler === "function" ? prelogonHandoffHandler : null;

    const resolvedAllowedStagedRoots = Array.isArray(allowedStagedRoots)
      ? allowedStagedRoots.filter((r) => typeof r === "string" && r.length > 0).map((r) => path.resolve(r))
      : null;

    const broadcastWs = (eventObj, targetEntity = null, opts = null) => this.#broadcastWs(eventObj, targetEntity, opts);

    const resolvedDiagnosticsRoot = diagnosticsRoot ? path.resolve(diagnosticsRoot) : path.join(bundleWorkDir, "catlink-diagnostics");
    this.#mediaStore = new CatLinkMediaStore({
      pool,
      bundleWorkDir,
      uploadRoot: uploadRoot ? path.resolve(uploadRoot) : path.join(bundleWorkDir, "catlink-uploads"),
      transferRoot: transferRoot ? path.resolve(transferRoot) : path.join(bundleWorkDir, "catlink-transfer"),
      chatThumbsRoot: chatThumbsRoot ? path.resolve(chatThumbsRoot) : path.join(bundleWorkDir, "catlink-chat-thumbs"),
      bundleCacheRoot: bundleCacheRoot ? path.resolve(bundleCacheRoot) : path.join(bundleWorkDir, "catlink-bundle-cache"),
      maxUploadBytes,
      uploadCacheBudgetBytes,
      oversizedUploadBudgetBytes,
      transferBudgetBytes,
      oversizedTransferBudgetBytes,
      chatThumbsBudgetBytes,
      bundleCacheBudgetBytes,
      allowedStagedRoots: resolvedAllowedStagedRoots,
      extraManagedRoots: [resolvedDiagnosticsRoot],
      skipTempOriginRefs,
      tempOriginRoots,
      maxFileOriginRefs,
      maxStagedAttachmentBytes,
      directOriginThresholdBytes,
    });

    this.#mediaRoutes = new CatLinkMediaRoutes({
      pool,
      mediaStore: this.#mediaStore,
      ownerSyncEntity: this.#ownerSyncEntity,
      catlinkBundleTtlSec: this.#catlinkBundleTtlSec,
      chunkedUploadOptions,
    });

    const rcCfg = remoteConfig && typeof remoteConfig === "object" ? remoteConfig : {};
    this.#diagnosticsStore = new CatLinkDiagnosticsStore({
      diagnosticsRoot: resolvedDiagnosticsRoot,
      rateLimitDisabled: rcCfg.rate_limit_disabled === true,
    });

    this.#deliveryTracker = new CatLinkDeliveryTracker({
      pool,
      coreBridge: this.#coreBridge,
      broadcastWs,
      ownerSyncEntity: this.#ownerSyncEntity,
      timeoutMs: deliveryTrackerTimeoutMs,
      pollMs: deliveryTrackerPollMs,
      slowPollMs: deliveryTrackerSlowPollMs,
      maxLifetimeMs: deliveryTrackerMaxLifetimeMs,
    });

    this.#remoteControl =
      remoteControl ??
      new CatLinkRemoteControl({
        pool,
        authToken: this.#authToken,
        ownerSyncEntity: this.#ownerSyncEntity,
        broadcastWs,
        hostAdapter: remoteHostAdapter,
        aerodeskHandoff,
        workDir: bundleWorkDir,
        remoteConfig: remoteConfig ?? {},
        lanIpsProvider,
        lockscreenRescue: this.#lockscreenRescue,
        prelogonRescueInstalledProvider: this.#prelogonRescueInstalledProvider,
      });

    this.#remoteExec = new CatLinkRemoteExec({
      pool,
      deviceId: this.#remoteControl.deviceId,
      matchesLocalDevice: (id) => this.#remoteControl.matchesLocalDevice(id),
      workDir: path.join(bundleWorkDir, "remote-exec"),
      execEnabled: rcCfg.exec_enabled !== false,
      rateLimitDisabled: rcCfg.rate_limit_disabled === true,
    });

    this.#remoteSsh = new CatLinkRemoteSsh({
      pool,
      deviceId: this.#remoteControl.deviceId,
      matchesLocalDevice: (id) => this.#remoteControl.matchesLocalDevice(id),
      signSessionTicket: (claims) => this.#remoteControl.signSessionTicket(claims),
      buildRelayEndpoints: () => this.#remoteControl.buildRelayEndpoints(),
      getLanIps: () => this.#remoteControl.getLanIps(),
      relaySni: this.#remoteControl.relaySni,
      sshPort: Number(rcCfg.ssh_port ?? 22) || 22,
      sshUser: typeof rcCfg.ssh_user === "string" ? rcCfg.ssh_user : "",
      sshEnabled: rcCfg.ssh_enabled !== false,
      rateLimitDisabled: rcCfg.rate_limit_disabled === true,
    });

    this.#remoteTerminal = new CatLinkRemoteTerminal({
      pool,
      deviceId: this.#remoteControl.deviceId,
      matchesLocalDevice: (id) => this.#remoteControl.matchesLocalDevice(id),
      terminalEnabled: rcCfg.terminal_enabled !== false,
      rateLimitDisabled: rcCfg.rate_limit_disabled === true,
    });

    this.#remoteAdb = new CatLinkRemoteAdb({
      pool,
      coreBridge: this.#coreBridge,
      bundleWorkDir,
      adbPath: this.#lockscreenRescue ? "" : typeof rcCfg.adb_path === "string" ? rcCfg.adb_path : "",
      adbRunner: this.#lockscreenRescue ? null : remoteAdbRunner,
      autoAdbProbe: !this.#lockscreenRescue && rcCfg.adb_auto_probe !== false,
      authToken: this.#authToken,
      ownerSyncEntity: this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY,
      machineId: pool.machineId,
      deviceId: this.#remoteControl.deviceId,
      signSessionTicket: (claims) => this.#remoteControl.signSessionTicket(claims),
      buildRelayEndpoints: () => this.#remoteControl.buildRelayEndpoints(),
      relaySni: this.#remoteControl.relaySni,
      broadcastWs,
      rateLimitDisabled: rcCfg.rate_limit_disabled === true,
      ...(typeof rcCfg.adb_approval_timeout_ms !== "boolean" &&
      Number.isFinite(Number(rcCfg.adb_approval_timeout_ms)) &&
      Number(rcCfg.adb_approval_timeout_ms) > 0
        ? { approvalTimeoutMs: Number(rcCfg.adb_approval_timeout_ms) }
        : {}),
    });

    this.#remoteControl.setExtraCapabilitiesProvider(async ({ forceRefresh = false } = {}) => {
      const sshCaps = await this.#remoteSsh
        .probeLocalSsh({ forceRefresh })
        .catch(() => ({ ssh_supported: false, ssh_port: 22, ssh_user: "" }));
      const termCaps = this.#remoteTerminal.getCapabilities();
      return {
        exec_supported: this.#remoteExec.enabled,
        ...termCaps,
        ...sshCaps,
      };
    });

    const psc = peerSyncConfig && typeof peerSyncConfig === "object" ? peerSyncConfig : {};
    this.#peerSync = new CatLinkPeerSync({
      pool,
      authToken: this.#authToken,
      ownerSyncEntity: this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY,
      mediaStore: this.#mediaStore,
      remoteControl: this.#remoteControl,
      broadcastWs,
      lanTlsInfoProvider,
      peerRpcTimeoutMs: psc.peer_rpc_timeout_ms,
      presenceIntervalMs: psc.presence_interval_ms,
      lanDirIdleTimeoutMs: psc.lan_dir_idle_timeout_ms,
      lanDirTotalTimeoutMs: psc.lan_dir_total_timeout_ms,
      lockscreenRescue: this.#lockscreenRescue,
    });
    this.#mediaRoutes.setPeerSync(this.#peerSync);
    this.#remoteControl.setPeerSync(this.#peerSync);
    this.#remoteExec.setPeerSync(this.#peerSync);
    this.#remoteSsh.setPeerSync(this.#peerSync);
    this.#remoteTerminal.setPeerSync(this.#peerSync);
    this.#remoteAdb.setPeerSync(this.#peerSync);
    this.#diagnosticsStore.setPeerSync(this.#peerSync);

    this.#directoryService = new CatLinkDirectoryService({
      pool,
      coreBridge: this.#coreBridge,
      metadataBridge: this.#metadataBridge,
      ownerSyncEntity: this.#ownerSyncEntity,
      broadcastWs,
      dirCacheFreshMs,
      remoteReadyProvider: () => this.#remoteControl.isRemoteReady(),
      peerSync: this.#peerSync,
      socialService: this.#socialService,
      localDisplayName,
    });
    this.#peerSync.setPeerDirectoryUpdatedCallback(() => {
      if (!this.#closed) {
        void this.#directoryService.refreshInBackground().catch(() => {});
      }
    });

    this.#ownerOutboundBridge = new CatLinkOwnerOutboundBridge({
      pool,
      mediaStore: this.#mediaStore,
      deliveryTracker: this.#deliveryTracker,
      broadcastWs,
      peerSync: this.#peerSync,
      internalToken: this.#internalToken,
      ownerSyncEntity: this.#ownerSyncEntity,
      bundleWorkDir,
      catlinkBundleTtlSec: this.#catlinkBundleTtlSec,
    });
  }

  get remoteControl() {
    return this.#remoteControl;
  }

  get remoteExec() {
    return this.#remoteExec;
  }

  get remoteSsh() {
    return this.#remoteSsh;
  }

  get remoteTerminal() {
    return this.#remoteTerminal;
  }

  get remoteAdb() {
    return this.#remoteAdb;
  }

  get peerSync() {
    return this.#peerSync;
  }

  get mediaRoutes() {
    return this.#mediaRoutes;
  }

  warmupAeroDeskHandoff() {
    this.#remoteControl?.warmupAeroDeskHandoff?.();
  }

  get socialService() {
    return this.#socialService;
  }

  get address() { return this.#boundAddress; }
  get baseUrl() {
    if (!this.#boundAddress) return null;
    return `http://${formatHostForUrl(this.#boundAddress.address)}:${this.#boundAddress.port}`;
  }
  get wsUrl() {
    if (!this.#boundAddress) return null;
    return `ws://${formatHostForUrl(this.#boundAddress.address)}:${this.#boundAddress.port}/api/v1/ws`;
  }
  get uploadRoot() { return this.#mediaStore.uploadRoot; }
  get transferRoot() { return this.#mediaStore.transferRoot; }
  get chatThumbsRoot() { return this.#mediaStore.chatThumbsRoot; }
  get diagnosticsRoot() { return this.#diagnosticsStore.diagnosticsRoot; }

  whenDeliveryRecoveryReady() {
    return this.#deliveryTracker.whenRecovered();
  }

  broadcastExternalEvent(type, data, targetEntity = null, opts = null) {
    this.#broadcastWs({ type, data }, targetEntity, opts);
  }

  #writeHttpError(res, err, { internalOutbound = false } = {}) {
    if (res.headersSent) return;
    const status = mapGatewayErrorToStatus(err, { internalOutbound });
    writeJson(res, status, {
      ok: false,
      error_code: err?.code ?? "INTERNAL_ERROR",
      error_message: err?.message ?? "Internal gateway error",
      ...(typeof err?.source_machine === "string" && err.source_machine ? { source_machine: err.source_machine } : {}),
    });
  }

  #unbindPoolEvents() {
    for (const { eventName, handler } of this.#poolHandlers) {
      this.#pool.off(eventName, handler);
    }
    this.#poolHandlers = [];
  }

  #bindPoolEvents() {
    this.#unbindPoolEvents();
    const bind = (eventName, handler) => {
      this.#pool.on(eventName, handler);
      this.#poolHandlers.push({ eventName, handler });
    };

    bind("message", (record) => {
      const op = record?.payload?.op;
      if (
        record?.origin_kind === ORIGIN_KINDS.SYSTEM_CONTROL ||
        (typeof op === "string" && op.startsWith("catlink_")) ||
        op === "catlink_rpc" ||
        op === "catlink_rpc_reply" ||
        op === CATLINK_OP_READ_SYNC ||
        op === CATLINK_OP_PREF_SYNC ||
        op === CATLINK_OP_PROFILE_SYNC ||
        op === CATLINK_OP_AVATAR_SYNC ||
        op === CATLINK_OP_REQUEST_CLIENT_LOGS ||
        op === CATLINK_OP_REMOTE_CLIPBOARD ||
        op === CATLINK_OP_REMOTE_PRIVACY_STATE ||
        op === CATLINK_OP_REMOTE_SIGNAL ||
        op === CATLINK_OP_DEVICE_PRESENCE ||
        op === CATLINK_OP_THUMB_SYNC ||
        op === CATLINK_OP_TRANSFER_DELETE ||
        record?.payload?.meta?.conversation_entity === TRANSFER_TOMBSTONE_ENTITY_ID
      ) {
        return;
      }
      const isExternalUntrusted = Boolean(record.external_untrusted);
      const isHistoricalReadOnly = Boolean(record.historical_read_only);
      const states = this.#pool.ringStore.getStatesForMessage(record.msg_id);
      const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
      const metaLogical =
        !isExternalUntrusted &&
        typeof record?.payload?.meta?.conversation_entity === "string" &&
        record.payload.meta.conversation_entity.trim()
          ? record.payload.meta.conversation_entity.trim()
          : "";
      let logicalTarget = isExternalUntrusted
        ? "owner:inbox"
        : ((op === "owner_outbound" || op === "owner_transfer" || op === "owner_sent" || op === "message") && metaLogical) ||
            metaLogical === TRANSFER_ENTITY_ID
          ? metaLogical
          : record.target_entity;
      if (logicalTarget === ownerEntity) logicalTarget = "owner:inbox";
      const clean = formatCleanMessage({ ...record, target_entity: logicalTarget, states });
      if (logicalTarget === "owner:inbox") {
        this.#broadcastWs({ type: "owner_notification", data: clean }, "owner:inbox");
      } else {
        this.#broadcastWs({ type: "message", data: clean }, clean.target_entity);
        // Complete any local delivery trackers on peer Bridges when an assistant reply arrives over P_owner
        // (NEVER allow external_untrusted or historical_read_only envelopes to trigger state transitions!)
        if (!isExternalUntrusted && !isHistoricalReadOnly && op === "owner_outbound" && logicalTarget.startsWith("conv:")) {
          this.#deliveryTracker.completeForEntity(logicalTarget, {
            replyCreatedAtMs: Math.max(Number(record.created_at_ms ?? 0), Date.now()),
            note: "对方已回复",
          });
        }
      }
    });

    bind("state_update", (state) => {
      const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
      let resolvedTarget = state?.meta?.conversation_entity || state?.target_entity || "";
      if ((resolvedTarget === ownerEntity || resolvedTarget === CATLINK_PEER_SYNC_ENTITY) && state?.msg_id) {
        const envRow = this.#pool.ringStore.getEnvelope(state.msg_id);
        if (envRow?.logicalEntity && envRow.logicalEntity !== ownerEntity && envRow.logicalEntity !== CATLINK_PEER_SYNC_ENTITY) {
          resolvedTarget = envRow.logicalEntity;
        }
      }
      if (resolvedTarget === TRANSFER_TOMBSTONE_ENTITY_ID || resolvedTarget === CATLINK_PEER_SYNC_ENTITY) {
        return;
      }
      const formatted = formatStateEntry({ ...state, target_entity: resolvedTarget });
      this.#broadcastWs({ type: "state_update", data: formatted }, formatted.target_entity);
      if (
        state?.reporter_peer !== this.#pool.peerId &&
        state?.stage === 5 &&
        (state?.result === "done" || state?.result === "failed")
      ) {
        this.#deliveryTracker.markExternalState(state.msg_id, {
          stage: state.stage,
          result: state.result,
          note: state.note ?? null,
          targetEntity: resolvedTarget || null,
          ackSeq: state.ack_seq ?? 0,
        });
      }
    });

    bind("topology_updated", (manifest) => {
      this.#broadcastWs({
        type: "topology_updated",
        data: { epoch: manifest.epoch, nodes: manifest.nodes, updated_at_ms: manifest.updated_at_ms },
      });
    });

    bind("drain_notice", ({ nodeId, notice }) => {
      this.#broadcastWs({ type: "drain_notice", data: { node_id: nodeId, ...notice } });
    });

    bind("peer_presence", (presence) => {
      this.#broadcastWs({ type: "peer_presence", data: presence });
    });

    bind("machine_presence", (event) => {
      this.#broadcastWs({ type: "machine_presence", data: event });
    });

    bind("range_sync_complete", (summary) => {
      this.#broadcastWs({ type: "range_sync_complete", data: summary });
    });
  }

  #broadcastWs(eventObj, targetEntity = null, opts = null) {
    if (this.#wsClients.size === 0) return;
    const onlySources = Array.isArray(opts?.onlySources) ? opts.onlySources : null;
    const frame = encodeWsFrame(0x1, JSON.stringify(eventObj));
    for (const client of this.#wsClients) {
      if (client.socket.destroyed || !client.socket.writable) continue;
      if (onlySources && !onlySources.includes(client.source)) continue;
      if (client.socket.writableLength > MAX_WS_BACKPRESSURE_BYTES) {
        try { client.socket.destroy(); } catch {}
        this.#wsClients.delete(client);
        continue;
      }
      if (targetEntity && client.entities && client.entities.size > 0 && !client.entities.has(targetEntity)) {
        continue;
      }
      try { client.socket.write(frame); } catch {}
    }
  }

  async start() {
    if (this.#server && this.#boundAddress) return this.#boundAddress;
    this.#closed = false;
    this.#closingPromise = null;
    this.#ownerOutboundBridge?.resetForStart?.();
    this.#deliveryTracker.resetForStart();
    this.#directoryService.resetForStart();
    this.#remoteControl.resetForStart();
    this.#remoteExec.resetForStart();
    this.#remoteSsh.resetForStart();
    this.#remoteTerminal.resetForStart();
    this.#remoteAdb.resetForStart();
    this.#mediaRoutes.resetForStart();

    try {
      this.#pool.backfillOwnerLogicalEntities(this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY);
    } catch {}
    await this.#mediaStore.reconcileOnStartup();

    const resolveHttpSource = (remoteAddr) => {
      const s = String(remoteAddr || "").trim().toLowerCase();
      if (s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1" || s.startsWith("127.")) {
        return "local_http";
      }
      return "remote_http";
    };

    const srv = http.createServer((req, res) => {
      const src = resolveHttpSource(req.socket?.remoteAddress);
      this.handleClientHttpRequest(req, res, { source: src }).catch((err) => {
        this.#writeHttpError(res, err);
      });
    });
    srv.keepAliveTimeout = 65_000;
    srv.headersTimeout = 70_000;
    srv.requestTimeout = 330_000;

    srv.on("connection", (socket) => {
      this.#httpSockets.add(socket);
      socket.once("close", () => this.#httpSockets.delete(socket));
    });
    srv.on("upgrade", (req, socket, head) => {
      const src = resolveHttpSource(req.socket?.remoteAddress);
      this.handleClientWsUpgrade(req, socket, head, { source: src });
    });

    this.#bindPoolEvents();

    try {
      await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(this.#port, this.#host, () => {
          srv.off("error", reject);
          this.#server = srv;
          this.#boundAddress = srv.address();
          resolve();
        });
      });
    } catch (err) {
      this.#unbindPoolEvents();
      this.#server = null;
      this.#boundAddress = null;
      try { srv.close(); } catch {}
      throw err;
    }

    if (this.#coreBridge || this.#metadataBridge) {
      void this.#directoryService.refreshInBackground().catch(() => {});
    }
    if (this.#coreBridge) {
      void this.#deliveryTracker.recoverOnStartup().catch(() => {});
    }
    if (this.#remoteControl?.runStartupPrivacyRecovery) {
      void this.#remoteControl.runStartupPrivacyRecovery().catch(() => {});
    }

    return this.#boundAddress;
  }

  handleClientWsUpgrade(req, socket, head, { source = "local_http" } = {}) {
    socket.on("error", () => {});
    if (req.headers.origin) {
      const originAllowed =
        source === "local_http"
          ? isAllowedLocalCorsOrigin(req.headers.origin)
          : isAllowedLocalCorsOrigin(req.headers.origin) ||
            req.headers.origin === "https://appassets.androidplatform.net";
      if (!originAllowed) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    let urlObj;
    try {
      urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const isMainWs = urlObj.pathname === "/api/v1/ws";
    const isTerminalWs = !this.#lockscreenRescue && (urlObj.pathname === "/ws/terminal" || urlObj.pathname === "/api/v1/terminal/ws");
    if (!isMainWs && !isTerminalWs) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const token = extractBearerToken(req, urlObj, { allowQueryToken: true });
    if (!timingSafeTokenEqual(token, this.#authToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (isTerminalWs) {
      this.#remoteTerminal.handleWsUpgrade(req, socket, {
        sessionId: urlObj.searchParams.get("session_id") ?? "",
        deviceId:
          String(urlObj.searchParams.get("device_id") ?? "").trim() ||
          String(urlObj.searchParams.get("host_id") ?? "").trim(),
        afterSeq: Number(urlObj.searchParams.get("after_seq") ?? 0) || 0,
        head,
      });
      return;
    }
    const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
    const wsKey = req.headers["sec-websocket-key"];
    if (upgrade !== "websocket" || typeof wsKey !== "string" || !wsKey) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto.createHash("sha1").update(wsKey + WS_MAGIC_GUID).digest("base64");
    try {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    } catch {
      socket.destroy();
      return;
    }

    const client = { socket, source, entities: null, decoderState: { buffer: Buffer.alloc(0) } };
    this.#wsClients.add(client);

    const safeWrite = (buf) => {
      if (socket.destroyed || !socket.writable) return;
      try { socket.write(buf); } catch {}
    };
    const removeClient = () => this.#wsClients.delete(client);
    socket.once("close", removeClient);
    socket.once("error", removeClient);

    const processChunk = (chunk) => {
      if (!chunk || chunk.length === 0) return;
      let frames;
      try {
        frames = decodeWsFrames(client.decoderState, chunk);
      } catch {
        safeWrite(encodeWsFrame(0x8, Buffer.alloc(0)));
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          safeWrite(encodeWsFrame(0x8, Buffer.alloc(0)));
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          safeWrite(encodeWsFrame(0xa, frame.payload));
          continue;
        }
        if (frame.opcode === 0x1) {
          let cmd;
          try { cmd = JSON.parse(frame.payload.toString("utf8")); } catch { continue; }
          if (cmd?.type === "ping") {
            safeWrite(encodeWsFrame(0x1, JSON.stringify({ type: "pong", ts_ms: Date.now() })));
          } else if (cmd?.type === "subscribe") {
            const list = Array.isArray(cmd.entities) ? cmd.entities.filter((x) => typeof x === "string") : [];
            client.entities = list.length > 0 ? new Set(list) : null;
            safeWrite(encodeWsFrame(0x1, JSON.stringify({ type: "subscribed", entities: list })));
          }
        }
      }
    };

    socket.on("data", processChunk);
    if (head && head.length > 0) processChunk(head);
    safeWrite(encodeWsFrame(0x1, JSON.stringify({ type: "hello", data: this.#pool.getPoolStatus() })));
  }

  /**
   * Unified JSON API router shared by local HTTP, optional LAN TLS, and remote 5G CatLinkRpcResponder.
   */
  async dispatchInternal({
    method = "GET",
    path: reqPath = "/",
    query = {},
    body = null,
    authToken = "",
    context = { source: "local_http" },
  } = {}) {
    const source = context?.source ?? "local_http";
    const isLocalHttp = source === "local_http";
    const upperMethod = String(method).toUpperCase();
    const pathname = String(reqPath).split("?")[0];
    const getParam = makeQueryParamGetter(query);

    if (upperMethod === "GET" && pathname === "/api/v1/health") {
      return {
        status: 200,
        body: {
          ok: true,
          service: "cloud-relay-app-gateway",
          version: CATLINK_PROTOCOL_VERSION,
          bridge_version: CATLINK_BRIDGE_VERSION,
          peer_id: this.#pool.peerId,
          machine_id: this.#pool.machineId,
          epoch: this.#pool.epoch,
          lockscreen_rescue: Boolean(this.#lockscreenRescue),
          ...(this.#prelogonInstanceId ? { instance_id: this.#prelogonInstanceId } : {}),
        },
      };
    }

    if (!timingSafeTokenEqual(authToken, this.#authToken)) {
      return {
        status: 401,
        body: { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" },
      };
    }

    // Strict pre-logon lockscreen rescue route gate: permit only health/bootstrap/status/nodes & remote-control routes.
    // All chat/message/file/profile/avatar/board/sync/ADB/exec/terminal/SSH/social routes fail fast with 503 so
    // an isolated :memory: rescue daemon NEVER swallows messages, drops uploads, pollutes cloud state, or OOMs.
    if (this.#lockscreenRescue && !this.#isAllowedLockscreenRescueRoute(upperMethod, pathname)) {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "LOCKSCREEN_RESCUE_UNSUPPORTED",
          error_message:
            "This operation is unavailable in pre-logon lockscreen rescue mode and will automatically resume after Windows sign-in",
        },
      };
    }

    // 0. Bootstrap capabilities & Social v2 management routes
    const socialRouteRes = await handleBootstrapAndSocialRoutes({
      upperMethod,
      pathname,
      getParam,
      body,
      isLocalHttp,
      pool: this.#pool,
      socialService: this.#socialService,
      domainService: this.#domainService,
      coreBridge: this.#coreBridge,
      remoteControl: this.#remoteControl,
      remoteTerminal: this.#remoteTerminal,
      remoteAdb: this.#remoteAdb,
      mediaStore: this.#mediaStore,
      lockscreenRescue: this.#lockscreenRescue,
      prelogonRescueInstalled: Boolean(this.#prelogonRescueInstalledProvider?.()),
    });
    if (socialRouteRes) return socialRouteRes;

    // 0b. Logical Array v3 tenant & loopback-only domain admin routes
    const arrayAdminRes = await handleArrayAndDomainAdminRoutes({
      upperMethod,
      pathname,
      body,
      isLocalHttp,
      domainService: this.#domainService,
    });
    if (arrayAdminRes) return arrayAdminRes;

    // 1. Directory & search
    if (upperMethod === "GET" && pathname === "/api/v1/directory") {
      const forceRefresh = getParam("refresh") === "1" || getParam("refresh") === "true";
      const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true";
      return await this.#directoryService.handleGetDirectory({ forceRefresh, directOnly });
    }
    if (upperMethod === "GET" && pathname === "/api/v1/conversations/search") {
      return await this.#directoryService.handleSearchConversations(getParam);
    }

    // 2. Storage, transfer assistant, CBIN-V1 import/export, and thumbnails
    if (upperMethod === "GET" && pathname === "/api/v1/storage/stats") {
      return { status: 200, body: { ok: true, data: await this.#mediaStore.getStorageStats() } };
    }
    if (upperMethod === "POST" && pathname === "/api/v1/storage/clear-cache") {
      const clearUploads =
        body?.clear_uploads === true || getParam("clear_uploads") === "1" || getParam("clear_uploads") === "true";
      const hasQueryKey = (k) =>
        query instanceof URLSearchParams
          ? query.has(k)
          : Boolean(query && typeof query === "object" && Object.prototype.hasOwnProperty.call(query, k));
      const hasBodyMode = body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "clear_uploads_mode");
      const clearUploadsMode = hasBodyMode
        ? body.clear_uploads_mode
        : hasQueryKey("clear_uploads_mode")
          ? (getParam("clear_uploads_mode") ?? "")
          : null;
      const hasBodyMinAge = body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "min_age_ms");
      const minAgeMs = hasBodyMinAge
        ? body.min_age_ms
        : hasQueryKey("min_age_ms")
          ? (getParam("min_age_ms") ?? "")
          : null;
      return {
        status: 200,
        body: {
          ok: true,
          data: await this.#mediaStore.clearCache({ clearUploads, clearUploadsMode, minAgeMs }),
        },
      };
    }
    if (upperMethod === "GET" && pathname === "/api/v1/transfer/items") {
      const limit = Number(getParam("limit") ?? 50);
      const includeTombstones = getParam("include_tombstones") === "1" || getParam("include_tombstones") === "true";
      const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true";
      return {
        status: 200,
        body: { ok: true, data: this.#mediaRoutes.listTransferItems({ limit, includeTombstones, directOnly }) },
      };
    }
    const deleteTransferMatch = /^\/api\/v1\/transfer\/files\/([a-zA-Z0-9_-]{8,64})$/.exec(pathname);
    if (upperMethod === "DELETE" && deleteTransferMatch) {
      return await this.#mediaRoutes.deleteTransferFile(deleteTransferMatch[1]);
    }
    if (upperMethod === "POST" && pathname === "/api/v1/files/import-bundle") {
      return await this.#mediaRoutes.handleImportBundle(body);
    }
    if (upperMethod === "POST" && pathname === "/api/v1/files/uploads/init") {
      return await this.#mediaRoutes.handleChunkedInit(body);
    }
    const chunkImportMatch = /^\/api\/v1\/files\/uploads\/([a-zA-Z0-9_-]{8,64})\/import-part$/.exec(pathname);
    if (upperMethod === "POST" && chunkImportMatch) {
      return await this.#mediaRoutes.handleChunkedImportPart(chunkImportMatch[1], body);
    }
    const chunkCompleteMatch = /^\/api\/v1\/files\/uploads\/([a-zA-Z0-9_-]{8,64})\/complete$/.exec(pathname);
    if (upperMethod === "POST" && chunkCompleteMatch) {
      return await this.#mediaRoutes.handleChunkedComplete(chunkCompleteMatch[1]);
    }
    const chunkCancelMatch = /^\/api\/v1\/files\/uploads\/([a-zA-Z0-9_-]{8,64})$/.exec(pathname);
    if (upperMethod === "DELETE" && chunkCancelMatch) {
      return await this.#mediaRoutes.handleChunkedCancel(chunkCancelMatch[1]);
    }
    const thumbPutMatch = /^\/api\/v1\/files\/([a-zA-Z0-9_-]{8,64})\/thumb$/.exec(pathname);
    if (upperMethod === "PUT" && thumbPutMatch) {
      return await this.#mediaRoutes.handleJsonThumbPut({ fileId: thumbPutMatch[1], body, getParam });
    }
    const exportBundleMatch = /^\/api\/v1\/files\/([a-zA-Z0-9_-]{8,64})\/export-bundle$/.exec(pathname);
    if (upperMethod === "POST" && exportBundleMatch) {
      return await this.#mediaRoutes.handleExportBundle({
        fileId: exportBundleMatch[1],
        body,
        getParam,
        source,
        context,
      });
    }

    // 3. Client diagnostics logs (upload, loopback listing, and loopback active remote fetch)
    if (upperMethod === "POST" && pathname === "/api/v1/diagnostics/client-logs") {
      return await this.#diagnosticsStore.handlePost({ body, source, context });
    }
    if (upperMethod === "GET" && pathname === "/api/v1/diagnostics/client-logs") {
      return await this.#diagnosticsStore.handleList({ isLocalHttp });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/diagnostics/request-logs") {
      return await this.#diagnosticsStore.handleRequestLogs({
        body,
        isLocalHttp,
        pool: this.#pool,
        authToken: this.#authToken,
        ownerSyncEntity: this.#ownerSyncEntity,
        broadcastWs: (ev, tgt) => this.#broadcastWs(ev, tgt),
        getWsClientCount: () => this.#wsClients.size,
      });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/phone/diagnostics/request") {
      const isTrustedPeerBridge =
        source === "remote_rpc" &&
        context?.targetEntity === getMachineRpcEntity(this.#pool.machineId) &&
        Boolean(this.#peerSync?.getRemotePeer?.(context?.callerMachineId || context?.callerPeerId));
      const isRpcPrimary = this.#isRpcPrimary();
      return await this.#diagnosticsStore.handlePhoneDiagRequest({
        body,
        isLocalHttp,
        isTrustedPeerBridge,
        rpcPrimary: isRpcPrimary,
        pool: this.#pool,
        authToken: this.#authToken,
        ownerSyncEntity: this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY,
        machineId: this.#pool.machineId,
        broadcastWs: (ev, tgt, opts) => this.#broadcastWs(ev, tgt, opts),
        getWsClientCount: () => this.#wsClients.size,
      });
    }
    if (upperMethod === "GET" && pathname === "/api/v1/phone/diagnostics/latest") {
      const isTrustedPeerBridge =
        source === "remote_rpc" &&
        context?.targetEntity === getMachineRpcEntity(this.#pool.machineId) &&
        Boolean(this.#peerSync?.getRemotePeer?.(context?.callerMachineId || context?.callerPeerId));
      const isRpcPrimary = this.#isRpcPrimary();
      return await this.#diagnosticsStore.handlePhoneDiagLatest({
        getParam,
        isLocalHttp,
        isTrustedPeerBridge,
        rpcPrimary: isRpcPrimary,
      });
    }

    // 3b. Phase 2 Remote Control plane & bidirectional clipboard (zero video data through Bridge)
    if (upperMethod === "GET" && pathname === "/api/v1/remote/devices") {
      return await this.#remoteControl.handleGetDevices({ getParam });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/session/warmup") {
      return await this.#remoteControl.handleSessionWarmup({ body });
    }
    if (upperMethod === "POST" && (pathname === "/api/v1/remote/session/prepare" || pathname === "/api/v1/remote/prepare")) {
      return await this.#remoteControl.handleSessionPrepare({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/session/stop") {
      return await this.#remoteControl.handleSessionStop({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/privacy") {
      return await this.#remoteControl.handlePrivacy({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/pair") {
      return await this.#remoteControl.handlePair({ body });
    }
    if (upperMethod === "GET" && pathname === "/api/v1/remote/clipboard") {
      return await this.#remoteControl.handleGetClipboard({ getParam });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/clipboard") {
      return await this.#remoteControl.handlePostClipboard({ body, source });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/signal") {
      return await this.#remoteControl.handleSignal({ body });
    }

    // 3c. Batch 2: Controlled cross-machine exec (+ anti-suicide network guard), tunneled OpenSSH, and zero-VRAM ConPTY terminal
    if (upperMethod === "POST" && pathname === "/api/v1/remote/exec") {
      return await this.#remoteExec.handleExec({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/exec/guard/confirm") {
      return await this.#remoteExec.handleGuardConfirm({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/exec/guard/rollback") {
      return await this.#remoteExec.handleGuardRollback({ body });
    }
    if (upperMethod === "GET" && pathname === "/api/v1/remote/exec/guard/status") {
      return await this.#remoteExec.handleGuardStatus({ getParam });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/ssh/prepare") {
      return await this.#remoteSsh.handleSshPrepare({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/remote/ssh/stop") {
      return await this.#remoteSsh.handleSshStop({ body });
    }
    if (upperMethod === "GET" && pathname === "/api/v1/remote/ssh/sessions") {
      return await this.#remoteSsh.handleListSshSessions({ getParam });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/terminal/open") {
      return await this.#remoteTerminal.handleOpen({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/terminal/input") {
      return await this.#remoteTerminal.handleInput({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/terminal/resize") {
      return await this.#remoteTerminal.handleResize({ body });
    }
    if (upperMethod === "GET" && pathname === "/api/v1/terminal/poll") {
      return await this.#remoteTerminal.handlePoll({ getParam });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/terminal/close") {
      return await this.#remoteTerminal.handleClose({ body });
    }

    // 3d. Batch 3: Cross-cloud :443 popup-authorized wireless ADB rescue
    if (upperMethod === "POST" && pathname === "/api/v1/adb/request") {
      return await this.#remoteAdb.handleRequest({ body, isLocalHttp });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/adb/respond") {
      return await this.#remoteAdb.handleRespond({ body });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/adb/upgrade-to-pair") {
      return await this.#remoteAdb.handleUpgradeToPair({ body, source });
    }
    if (upperMethod === "POST" && pathname === "/api/v1/adb/revoke") {
      return await this.#remoteAdb.handleRevoke({ body });
    }
    if (upperMethod === "GET" && pathname === "/api/v1/adb/sessions") {
      return await this.#remoteAdb.handleListSessions({ getParam });
    }

    // 4. Messages, state tracks & boards
    const msgRouteRes = await handleMessageAndBoardRoutes({
      upperMethod,
      pathname,
      getParam,
      body,
      source,
      isLocalHttp,
      pool: this.#pool,
      coreBridge: this.#coreBridge,
      metadataBridge: this.#metadataBridge,
      mediaStore: this.#mediaStore,
      directoryService: this.#directoryService,
      deliveryTracker: this.#deliveryTracker,
      socialService: this.#socialService,
      peerSync: this.#peerSync,
      broadcastWs: (ev, tgt) => this.#broadcastWs(ev, tgt),
      ownerSyncEntity: this.#ownerSyncEntity,
      catlinkBundleTtlSec: this.#catlinkBundleTtlSec,
    });
    if (msgRouteRes) return msgRouteRes;

    // 5. System status, sync, pairing & local admin operations
    const sysRouteRes = await handleSystemAndSyncRoutes({
      upperMethod,
      pathname,
      getParam,
      body,
      isLocalHttp,
      pool: this.#pool,
      authToken: this.#authToken,
      ownerSyncEntity: this.#ownerSyncEntity,
      pairingProvider: this.#pairingProvider,
      bundleWorkDir: this.#bundleWorkDir,
      socialService: this.#socialService,
      domainService: this.#domainService,
      peerSync: this.#peerSync,
      lockscreenRescue: this.#lockscreenRescue,
      broadcastWs: (ev, tgt) => this.#broadcastWs(ev, tgt),
    });
    if (sysRouteRes) return sysRouteRes;

    return {
      status: 404,
      body: { ok: false, error_code: "NOT_FOUND", error_message: `No route for ${upperMethod} ${pathname}` },
    };
  }

  #isAllowedLockscreenRescueRoute(upperMethod, pathname) {
    if (upperMethod === "GET" && (pathname === "/api/v1/bootstrap" || pathname === "/api/v1/status" || pathname === "/api/v1/nodes")) {
      return true;
    }
    if (upperMethod === "GET" && pathname === "/api/v1/remote/devices") {
      return true;
    }
    if (upperMethod === "GET" && /^\/api\/v1\/remote\/devices\/[^/]+\/wallpaper$/.test(pathname)) {
      return true;
    }
    if (
      upperMethod === "POST" &&
      (pathname === "/api/v1/remote/session/warmup" ||
        pathname === "/api/v1/remote/session/prepare" ||
        pathname === "/api/v1/remote/prepare" ||
        pathname === "/api/v1/remote/session/stop" ||
        pathname === "/api/v1/remote/pair" ||
        pathname === "/api/v1/remote/signal" ||
        pathname === "/api/v1/remote/privacy")
    ) {
      return true;
    }
    if ((upperMethod === "GET" || upperMethod === "POST") && (pathname === "/api/v1/remote/clipboard" || pathname === "/api/v1/remote/clipboard/image")) {
      return true;
    }
    return false;
  }

  #isRpcPrimary() {
    const subs = this.#pool?.subscribedEntities;
    if (subs instanceof Set) return subs.has(CATLINK_RPC_ENTITY);
    if (Array.isArray(subs)) return subs.includes(CATLINK_RPC_ENTITY);
    const statusSubs = this.#pool?.getStatus?.()?.subscribed_entities;
    if (Array.isArray(statusSubs)) return statusSubs.includes(CATLINK_RPC_ENTITY);
    return true;
  }

  async handleClientHttpRequest(req, res, { source = "local_http" } = {}) {
    const isLocalHttp = source === "local_http";
    let urlObj;
    try {
      urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      writeJson(res, 400, { ok: false, error_code: "URL_INVALID", error_message: "Malformed request URL" });
      return;
    }
    const method = req.method ?? "GET";
    const pathname = urlObj.pathname;

    // Strictly loopback-only, ZERO-CORS internal read-only AI friend context endpoint (MUST run before CORS headers).
    // Prefix-match so any malformed subpath under /internal/social-context never falls through into CORS headers.
    if (pathname === "/internal/social-context" || pathname.startsWith("/internal/social-context/")) {
      const internalSocialCtxMatch = /^\/internal\/social-context\/([^/]+)$/.exec(pathname);
      if (!internalSocialCtxMatch) {
        writeJson(res, 404, { ok: false, error_code: "NOT_FOUND", error_message: "Invalid social context path" });
        return;
      }
      if (method !== "GET") {
        writeJson(res, 405, { ok: false, error_code: "METHOD_NOT_ALLOWED", error_message: "Only GET is allowed" });
        return;
      }
      await handleInternalSocialContextGet(req, res, urlObj, {
        isLocalHttp,
        socialReadToken: this.#socialReadToken,
        socialService: this.#socialService,
        entityId: safeDecodeURIComponent(internalSocialCtxMatch[1]),
      });
      return;
    }

    if (this.#pool?.machineId) {
      res.setHeader("X-CatLink-Handled-Machine", String(this.#pool.machineId));
    }
    if (this.#pool?.peerId) {
      res.setHeader("X-CatLink-Handled-Peer", String(this.#pool.peerId));
    }
    const origin = req.headers.origin;
    if (isAllowedLocalCorsOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, X-Filename, X-File-Name, X-Mime-Type, X-CatLink-Scope, X-CatLink-Target-Machine, X-CatLink-Client-Upload-Id, X-Clipboard-Origin, X-Clipboard-Sha256, X-Part-Sha256, Range"
      );
      res.setHeader(
        "Access-Control-Expose-Headers",
        "X-CatLink-Handled-Machine, X-CatLink-Handled-Peer, X-CatLink-Rehydrated"
      );
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    }
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Internal loopback-only pre-logon lockscreen rescue handoff endpoint
    if (isLocalHttp && method === "POST" && pathname === "/internal/prelogon-handoff") {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
      const tokenOk =
        (this.#internalToken && timingSafeTokenEqual(token, this.#internalToken)) ||
        timingSafeTokenEqual(token, this.#authToken);
      if (!tokenOk) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid handoff token" });
        return;
      }
      if (!this.#prelogonHandoffHandler) {
        writeJson(res, 409, { ok: false, error_code: "NOT_PRELOGON_RESCUE", error_message: "Gateway is not running in pre-logon rescue mode" });
        return;
      }
      try {
        const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
        const data = await this.#prelogonHandoffHandler(body && typeof body === "object" ? body : {});
        if (data?.status === "not_ready") {
          writeJson(res, 503, { ok: false, error_code: "PRELOGON_NOT_READY", error_message: "Pre-logon rescue controller is still initializing" });
          return;
        }
        writeJson(res, 200, { ok: true, data });
      } catch (err) {
        this.#writeHttpError(res, err);
      }
      return;
    }

    if (
      this.#lockscreenRescue &&
      pathname !== "/api/v1/health" &&
      !this.#isAllowedLockscreenRescueRoute(String(method).toUpperCase(), pathname)
    ) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      res.setHeader("Connection", "close");
      writeJson(res, 503, {
        ok: false,
        error_code: "LOCKSCREEN_RESCUE_UNSUPPORTED",
        error_message:
          "This endpoint is unavailable in pre-logon lockscreen rescue mode and will automatically resume after Windows sign-in",
      });
      req.resume();
      return;
    }

    // Internal loopback-only owner-outbound endpoints
    if (isLocalHttp && method === "POST" && pathname === "/internal/owner-outbound") {
      try {
        await this.#ownerOutboundBridge.handlePost(req, res);
      } catch (err) {
        this.#writeHttpError(res, err, { internalOutbound: true });
      }
      return;
    }
    const internalGetMatch = isLocalHttp ? /^\/internal\/owner-outbound\/([^/]+)$/.exec(pathname) : null;
    if (method === "GET" && internalGetMatch) {
      this.#ownerOutboundBridge.handleGet(req, res, safeDecodeURIComponent(internalGetMatch[1]));
      return;
    }

    // Binary streaming endpoints
    if (method === "POST" && (pathname === "/api/v1/files/upload" || pathname === "/api/v1/uploads")) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      await this.#mediaRoutes.handleHttpFileUpload(req, res, urlObj);
      return;
    }

    const chunkPartPutMatch = /^\/api\/v1\/files\/uploads\/([a-zA-Z0-9_-]{8,64})\/parts\/(\d+)$/.exec(pathname);
    if (method === "PUT" && chunkPartPutMatch) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        res.setHeader("Connection", "close");
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        req.resume();
        return;
      }
      await this.#mediaRoutes.handleHttpChunkedPartPut(req, res, chunkPartPutMatch[1], chunkPartPutMatch[2]);
      return;
    }

    const thumbPutHttpMatch = /^\/api\/v1\/files\/([a-zA-Z0-9_-]{8,64})\/thumb$/.exec(pathname);
    if (method === "PUT" && thumbPutHttpMatch) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      const contentType = String(req.headers["content-type"] ?? "");
      if (contentType.toLowerCase().includes("application/json")) {
        const jsonBody = await readJsonBody(req);
        const result = await this.dispatchInternal({
          method,
          path: pathname,
          query: urlObj.searchParams,
          body: jsonBody,
          authToken: token,
          context: { source },
        });
        writeJson(res, result.status, result.body);
        return;
      }
      await this.#mediaRoutes.handleHttpBinaryThumbPut(req, res, thumbPutHttpMatch[1]);
      return;
    }

    const fileGetMatch = /^\/api\/v1\/files\/([a-zA-Z0-9_-]{8,64})$/.exec(pathname);
    if (method === "GET" && fileGetMatch) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: true });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      await this.#mediaRoutes.handleHttpFileGet(req, res, urlObj, fileGetMatch[1]);
      return;
    }

    const socialMediaMatch = /^\/api\/v1\/social\/media\/([^/]+)$/.exec(pathname);
    if (method === "GET" && socialMediaMatch) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: true });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      await handleSocialMediaGet(req, res, this.#socialService, safeDecodeURIComponent(socialMediaMatch[1]));
      return;
    }

    if (pathname === "/api/v1/remote/clipboard/image" && (method === "GET" || method === "POST")) {
      const headerToken = extractBearerToken(req, urlObj, { allowQueryToken: false });
      const token =
        method === "GET"
          ? headerToken || extractBearerToken(req, urlObj, { allowQueryToken: true })
          : headerToken;
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      if (method === "GET") {
        await this.#remoteControl.handleHttpClipboardImageGet(req, res, urlObj, {
          usedQueryToken: !headerToken && Boolean(token),
        });
      } else {
        await this.#remoteControl.handleHttpClipboardImagePost(req, res, urlObj);
      }
      return;
    }

    const remoteWallpaperMatch = /^\/api\/v1\/remote\/devices\/([^/]+)\/wallpaper$/.exec(pathname);
    if (method === "GET" && remoteWallpaperMatch) {
      const headerToken = extractBearerToken(req, urlObj, { allowQueryToken: false });
      const token = headerToken || extractBearerToken(req, urlObj, { allowQueryToken: true });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      await this.#remoteControl.handleHttpWallpaperGet(req, res, safeDecodeURIComponent(remoteWallpaperMatch[1]), {
        usedQueryToken: !headerToken && Boolean(token),
        directOnly: urlObj.searchParams.get("direct_only") === "1" || urlObj.searchParams.get("direct_only") === "true",
      });
      return;
    }

    const bundleEntryMatch = /^\/api\/v1\/bundles\/([^/]+)\/entries\/(.+)$/.exec(pathname);
    if (method === "GET" && bundleEntryMatch) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: true });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      await this.#mediaRoutes.handleHttpBundleEntryGet(req, res, urlObj, bundleEntryMatch[1], bundleEntryMatch[2]);
      return;
    }

    // Standard JSON API endpoints (include DELETE so JSON bodies like /api/v1/profile/avatars are parsed & drained cleanly)
    const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
    const body =
      method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE"
        ? await readJsonBody(req)
        : null;
    const result = await this.dispatchInternal({
      method,
      path: pathname,
      query: urlObj.searchParams,
      body,
      authToken: token,
      context: { source },
    });
    writeJson(res, result.status, result.body);
  }

  async close() {
    if (this.#closingPromise) return await this.#closingPromise;
    if (this.#closed) return;
    this.#closed = true;

    this.#closingPromise = (async () => {
      this.#ownerOutboundBridge?.close?.();
      this.#peerSync.close();
      this.#directoryService.close();
      this.#diagnosticsStore.close();
      this.#remoteControl.close();
      this.#remoteExec.close();
      this.#remoteSsh.close();
      this.#remoteAdb.close();
      await this.#remoteTerminal.close().catch(() => {});
      this.#deliveryTracker.close();
      this.#unbindPoolEvents();

      const closeSockets = [];
      for (const client of [...this.#wsClients]) {
        this.#wsClients.delete(client);
        const sock = client.socket;
        if (!sock.destroyed) {
          try { sock.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
          closeSockets.push(
            new Promise((resolve) => {
              const t = setTimeout(resolve, 150);
              sock.once("close", () => { clearTimeout(t); resolve(); });
              sock.destroy();
            })
          );
        }
      }

      for (const sock of [...this.#httpSockets]) {
        this.#httpSockets.delete(sock);
        if (!sock.destroyed) {
          closeSockets.push(
            new Promise((resolve) => {
              const t = setTimeout(resolve, 150);
              sock.once("close", () => { clearTimeout(t); resolve(); });
              sock.destroy();
            })
          );
        }
      }

      await Promise.allSettled(closeSockets);
      await this.#mediaRoutes.close().catch(() => {});
      await this.#mediaStore.close().catch(() => {});

      if (this.#server) {
        const srv = this.#server;
        this.#server = null;
        await new Promise((resolve) => srv.close(() => resolve()));
      }
      this.#boundAddress = null;
    })();

    return await this.#closingPromise;
  }
}
