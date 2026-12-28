import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { promisify } from "node:util";
import {
  CATLINK_PEER_SYNC_ENTITY,
  ORIGIN_KINDS,
  TRANSFER_TOMBSTONE_ENTITY_ID,
  computeDynamicBundleTimeoutMs,
  createRelayError,
} from "../protocol.mjs";
import {
  decryptCbinV1ToFile,
  decryptCbinV1ToOffset,
  decryptCbinV2ToFile,
  decryptCbinV2ToOffset,
} from "../catlink-bin-crypto.mjs";
import {
  CHUNKED_DEFAULT_PART_BYTES,
  CHUNKED_LARGE_FILE_PIN_MS,
  CHUNKED_MAX_PART_BYTES,
  CHUNKED_MAX_TOTAL_BYTES,
  CHUNKED_MIN_FREE_DISK_BYTES,
  CHUNKED_TRANSFER_LARGE_FILE_PIN_MS,
} from "./chunked-upload-manager.mjs";
import {
  CATLINK_OP_DEVICE_PRESENCE,
  CATLINK_OP_THUMB_SYNC,
  CATLINK_OP_TRANSFER_DELETE,
  CATLINK_OWNER_ENTITY,
  CATLINK_RPC_ENTITY,
  CatLinkRpcClient,
  computeSyncProofV2,
  getMachineRpcEntity,
  sanitizeProfileSyncPayload,
  validateProfileSyncPayload,
} from "../catlink-rpc.mjs";
import {
  AVATAR_WS_BROADCAST_CHUNK,
  MAX_AVATAR_BATCH_ITEMS,
  MAX_OWNER_ENTITY_AVATARS,
  validateAvatarDataUrl,
  validateAvatarEntityId,
} from "./profile-avatars.mjs";
import { isPrelogonPeerId } from "./prelogon-rescue.mjs";
import {
  DEFAULT_EXPORT_INLINE_MAX_BYTES,
  MAX_CHAT_THUMB_BYTES,
  SHA256_HEX_RE,
  TRANSFER_ENTITY_ID,
  buildProfileSyncWsData,
  cleanConversationTitle,
  looksLikeFriendlyFallbackTitle,
  looksLikeRawConversationId,
  normFsPath,
  normalizeUploadScope,
  sanitizeSafeFileName,
} from "./http-utils.mjs";

const gunzipAsync = promisify(zlib.gunzip);

const PEER_ONLINE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_PRESENCE_INTERVAL_MS = 60_000;
const MIN_REPLY_PRESENCE_GAP_MS = 1_000;
const MIN_RECONCILE_GAP_MS = 30_000;
const RECONCILE_PROFILE_TIMEOUT_MS = 15_000;
const RECONCILE_RETRY_DELAYS_MS = [10_000, 30_000, 90_000];
const LAN_FETCH_TIMEOUT_MS = 2_500;
const LAN_HANDSHAKE_TIMEOUT_MS = 1_200;
const LAN_UNREACHABLE_COOLDOWN_MS = 90_000;
const MAX_LAN_NEG_CACHE_ENTRIES = 128;
const LAN_DIR_IDLE_TIMEOUT_MS = 4_500;
const LAN_DIR_TOTAL_TIMEOUT_MS = 6_000;
const LAN_SMALL_IDLE_TIMEOUT_MS = 3_000;
const LAN_SMALL_TOTAL_TIMEOUT_MS = 6_000;
const LAN_FILE_IDLE_TIMEOUT_MS = 15_000;
const LAN_UNREACHABLE_ERROR_CODES = new Set([
  "LAN_HANDSHAKE_TIMEOUT",
  "LAN_TLS_CLOSED",
  "LAN_CERT_PIN_MISMATCH",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "ECONNRESET",
  "EPIPE",
  "EADDRNOTAVAIL",
]);
const MAX_REMOTE_CATALOG_EXTRAS = 500;
const MAX_SYNC_THUMB_BYTES = MAX_CHAT_THUMB_BYTES;
const THUMB_SYNC_CLOUD_TTL_SEC = 48 * 3600;
const MISSING_THUMB_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_MISSING_THUMB_COOLDOWNS = 512;
const BACKFILL_THUMB_LIMIT = 64;
const BACKFILL_THUMB_CONCURRENCY = 2;
const THUMB_PEER_RPC_TIMEOUT_MS = 8_000;
const MACHINE_ID_HINT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_PEER_LAN_IPS = 8;
const MAX_TRANSPORT_HISTORY = 256;
const REMOTE_CATALOG_META_KEY = "catlink_remote_transfer_catalog";
const PEER_DIR_INDEX_META_KEY = "catlink_peer_dir_index";
const MAX_PERSISTED_PEER_DIR_ENTRIES = 600;
const PEER_DIR_INDEX_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days offline title/workspace memory
const WALLPAPER_CACHE_TTL_MS = 30_000;
const WALLPAPER_ETAG_CACHE_TTL_MS = 10 * 60 * 1000;
const PEER_DIR_CACHE_TTL_MS = 30_000;
const PEER_DIR_STALE_TTL_MS = 10 * 60 * 1000;
const PEER_DIR_ONLINE_GRACE_TTL_MS = 60 * 60 * 1000;
const PEER_DIR_FAIL_COOLDOWN_MS = 15_000;
const MAX_PEER_DIR_CONVS = 250;
const MAX_PEER_DIR_BOARDS = 50;
const MAX_PEER_DIR_BYTES = 1024 * 1024; // 1 MiB safety cap for LAN TLS directory JSON

function isValidPrivateLanIpv4(ip, { allowLoopback = false } = {}) {
  if (typeof ip !== "string") return false;
  const s = ip.trim();
  if (!net.isIPv4(s)) return false;
  const parts = s.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (allowLoopback && s === "127.0.0.1") return true;
  return false;
}

function sha256Hex(bufOrStr) {
  return crypto
    .createHash("sha256")
    .update(Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr ?? ""), "utf8"))
    .digest("hex");
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function sanitizePersistedWsLabel(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (s.includes("/") || s.includes("\\")) {
    const parts = s.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
    const tail = parts[parts.length - 1] ?? "";
    return tail.slice(0, 80) || null;
  }
  return s.slice(0, 80) || null;
}

export function formatFriendlyMachineLabel(machineId, displayName = "") {
  if (typeof displayName === "string" && displayName.trim()) return displayName.trim();
  if (machineId === "development") return "开发机";
  if (machineId === "training") return "训练机";
  return String(machineId || "对端设备");
}

/**
 * Multi-machine `P_owner` peer coordinator (v1.7):
 * - Peer Bridge presence discovery (`catlink_device_presence`, carrying LAN TLS addr + pinned cert fingerprint)
 * - Directed per-machine RPC client (`L_catlink_rpc:<machine_id>`)
 * - Cross-machine File Transfer Assistant catalog fusion, durable deletion tombstones,
 *   thumbnail sync, and on-demand single-flight file fetch (LAN Pinned TLS first -> CBIN-V1 cloud fallback)
 * - Startup / reconnect lightweight LWW snapshot reconciliation (profile, read/pref, transfer catalog & tombstones)
 */
export class CatLinkPeerSync {
  #pool;
  #authToken;
  #ownerSyncEntity;
  #mediaStore;
  #remoteControl;
  #broadcastWs;
  #lanTlsInfoProvider;
  #peerRpcTimeoutMs;
  #presenceIntervalMs;
  #lanDirIdleTimeoutMs;
  #lanDirTotalTimeoutMs;
  #lanHandshakeTimeoutMs;
  #lanUnreachableCooldownMs;
  #wallpaperCacheTtlMs;
  #wallpaperEtagCacheTtlMs;
  #lockscreenRescue = false;

  #rpcClient = null;
  #remotePeers = new Map(); // machineId -> presence record
  #remoteCatalogExtras = new Map(); // fileId -> metadata from peer snapshots (covers pre-7d history)
  #inflightFileFetches = new Map(); // `${fileId}:${variant}` -> Promise
  #inflightReconciles = new Map(); // machineId -> Promise
  #reconcileRetryState = new Map(); // machineId -> { attempts, timer }
  #inflightThumbBackfills = new Map(); // machineId -> Promise
  #missingThumbCooldowns = new Map(); // fileId -> expiresAtMs
  #lastReconcileAtMs = new Map(); // machineId -> ts
  #peerDirectories = new Map(); // machineId -> { machine_id, conversations, boards, sig, fetchedAtMs }
  #persistedPeerDirIndex = new Map(); // entity_id -> compact { entity_id, machine_id, host, conversation_id, title, alias, workspace, related_workspaces, kind, updated_at_ms }
  #inflightDirFetches = new Map(); // machineId -> { promise, force }
  #lastDirFetchFailAtMs = new Map(); // machineId -> ts
  #onPeerDirectoryUpdated = null;
  #wallpaperCache = new Map(); // deviceId -> { buf, mime, etag, fetchedAtMs }
  #inflightWallpaperFetches = new Map(); // deviceId -> Promise
  #lanUnreachableUntil = new Map(); // `${machineId}|${ip}:${port}|${certSha256}` -> expiresAtMs
  #preferredLanIpByMachine = new Map(); // machineId -> last reachable ip
  #lastLocalLanIpsSig = null;
  #lastReplyPresenceByPeer = new Map(); // machineId -> ts
  #activeLanRequests = new Set(); // active ClientRequest handles for deterministic close()
  #activeLanSockets = new Set(); // in-flight handshake TLS sockets for deterministic close()
  #presenceTimer = null;
  #lastBroadcastAtMs = 0;
  #lastPresenceTsMs = 0;
  #presenceSeq = 0;
  #poolHandlers = [];
  #started = false;
  #closed = false;

  constructor({
    pool,
    authToken,
    ownerSyncEntity = CATLINK_OWNER_ENTITY,
    mediaStore,
    remoteControl = null,
    broadcastWs = () => {},
    lanTlsInfoProvider = null,
    peerRpcTimeoutMs = 15_000,
    presenceIntervalMs = DEFAULT_PRESENCE_INTERVAL_MS,
    lanDirIdleTimeoutMs = LAN_DIR_IDLE_TIMEOUT_MS,
    lanDirTotalTimeoutMs = LAN_DIR_TOTAL_TIMEOUT_MS,
    lanHandshakeTimeoutMs = LAN_HANDSHAKE_TIMEOUT_MS,
    lanUnreachableCooldownMs = LAN_UNREACHABLE_COOLDOWN_MS,
    wallpaperCacheTtlMs = WALLPAPER_CACHE_TTL_MS,
    wallpaperEtagCacheTtlMs = WALLPAPER_ETAG_CACHE_TTL_MS,
    lockscreenRescue = false,
  }) {
    this.#pool = pool;
    this.#lockscreenRescue = Boolean(lockscreenRescue);
    this.#authToken = String(authToken ?? "");
    this.#ownerSyncEntity = ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    this.#mediaStore = mediaStore;
    this.#remoteControl = remoteControl ?? null;
    this.#broadcastWs = typeof broadcastWs === "function" ? broadcastWs : () => {};
    this.#lanTlsInfoProvider = typeof lanTlsInfoProvider === "function" ? lanTlsInfoProvider : null;
    this.#peerRpcTimeoutMs = Math.max(1_000, Number(peerRpcTimeoutMs) || 15_000);
    this.#presenceIntervalMs = Math.max(5_000, Number(presenceIntervalMs) || DEFAULT_PRESENCE_INTERVAL_MS);
    this.#lanDirIdleTimeoutMs = Math.max(250, Number(lanDirIdleTimeoutMs) || LAN_DIR_IDLE_TIMEOUT_MS);
    this.#lanDirTotalTimeoutMs = Math.max(
      this.#lanDirIdleTimeoutMs + 250,
      Number(lanDirTotalTimeoutMs) || LAN_DIR_TOTAL_TIMEOUT_MS
    );
    this.#lanHandshakeTimeoutMs = Math.max(150, Math.min(10_000, Number(lanHandshakeTimeoutMs) || LAN_HANDSHAKE_TIMEOUT_MS));
    const parsedCooldown = Number(lanUnreachableCooldownMs);
    this.#lanUnreachableCooldownMs = Number.isFinite(parsedCooldown)
      ? Math.max(0, Math.min(10 * 60 * 1000, parsedCooldown))
      : LAN_UNREACHABLE_COOLDOWN_MS;
    const parsedWpTtl = Number(wallpaperCacheTtlMs);
    this.#wallpaperCacheTtlMs = Number.isFinite(parsedWpTtl) && parsedWpTtl >= 0 ? parsedWpTtl : WALLPAPER_CACHE_TTL_MS;
    const parsedWpEtagTtl = Number(wallpaperEtagCacheTtlMs);
    this.#wallpaperEtagCacheTtlMs =
      Number.isFinite(parsedWpEtagTtl) && parsedWpEtagTtl >= 0 ? parsedWpEtagTtl : WALLPAPER_ETAG_CACHE_TTL_MS;
  }

  setLanTlsInfoProvider(fn) {
    this.#lanTlsInfoProvider = typeof fn === "function" ? fn : null;
  }

  setPeerDirectoryUpdatedCallback(fn) {
    this.#onPeerDirectoryUpdated = typeof fn === "function" ? fn : null;
  }

  start() {
    if (this.#started) return;
    this.#closed = false;
    this.#started = true;
    this.#loadPersistedRemoteCatalog();
    if (!this.#lockscreenRescue) {
      this.#loadPersistedPeerDirIndex();
    }

    if (this.#pool && this.#authToken.length >= 8 && this.#ownerSyncEntity) {
      this.#rpcClient = new CatLinkRpcClient({
        pool: this.#pool,
        authToken: this.#authToken,
        rpcEntity: getMachineRpcEntity(this.#pool.machineId),
        replyEntity: this.#ownerSyncEntity,
      });
      this.#rpcClient.start();
    }

    const bind = (ev, fn) => {
      this.#pool.on(ev, fn);
      this.#poolHandlers.push({ ev, fn });
    };
    bind("node_connected", () => {
      if (this.#closed) return;
      void this.broadcastLocalPresence({ forceRefresh: false, requestReply: true }).catch(() => {});
      if (this.#lockscreenRescue) return;
      // Also schedule throttled reconcile against known online peers after short (<5m) reconnects
      for (const peer of this.#remotePeers.values()) {
        if (this.isPeerOnline(peer) && !peer.lockscreen_rescue) {
          void this.reconcileFromPeer(peer.machine_id).catch(() => {});
        }
      }
    });
    bind("peer_presence", (ev) => {
      if (this.#closed || !ev || typeof ev !== "object") return;
      const mId = typeof ev.machine_id === "string" ? ev.machine_id.trim() : "";
      if (!mId || mId === this.#pool.machineId) return;
      const existing = this.#remotePeers.get(mId);
      if (!existing) return;
      if (ev.peer_id !== existing.peer_id) {
        // When a full non-prelogon peer connects for a machine currently cached as lockscreen rescue,
        // proactively refresh its snapshot so we converge to lockscreen_rescue=false without waiting 60s.
        if (ev.online === true && existing.lockscreen_rescue && !isPrelogonPeerId(ev.peer_id)) {
          void this.refreshRemoteDeviceSnapshots({ machineIds: [mId], timeoutMs: 2_500 }).catch(() => {});
        }
        return;
      }
      const nodeId = typeof ev.nodeId === "string" && ev.nodeId.trim() ? ev.nodeId.trim() : "";
      if (!existing.online_nodes) existing.online_nodes = new Set();
      if (ev.online === true) {
        if (nodeId) existing.online_nodes.add(nodeId);
        if (existing.online === false) {
          existing.online = true;
          existing.last_seen_at_ms = Date.now();
          this.#broadcastWs({ type: "remote_devices_updated", data: { machine_id: mId, device_id: existing.device_id, online: true } }, null);
          if (!this.#lockscreenRescue && !existing.lockscreen_rescue) {
            void this.reconcileFromPeer(mId).catch(() => {});
          }
        }
      } else if (ev.online === false) {
        if (nodeId) existing.online_nodes.delete(nodeId);
        // If an outgoing `*_prelogon` rescue peer disconnects while the full peer for the same machine is
        // already online on the cloud, do NOT flash the machine offline; refresh to adopt the full peer!
        const cloudSnap =
          typeof this.#pool.getOnlinePresenceSnapshot === "function" ? this.#pool.getOnlinePresenceSnapshot() : null;
        const machineStillOnlineWithFullPeer =
          isPrelogonPeerId(ev.peer_id) &&
          Array.isArray(cloudSnap?.online_peers) &&
          cloudSnap.online_peers.some((p) => p?.machine_id === mId && p?.peer_id && !isPrelogonPeerId(p.peer_id));
        if (machineStillOnlineWithFullPeer) {
          existing.online_nodes.clear();
          void this.refreshRemoteDeviceSnapshots({ machineIds: [mId], timeoutMs: 2_500 }).catch(() => {});
          return;
        }
        // Only mark globally offline when ALL observed cloud nodes report peer gone (prevents single-cloud blip outage)
        if (existing.online_nodes.size === 0 && existing.online !== false) {
          existing.online = false;
          this.#lastReconcileAtMs.delete(mId);
          this.#clearReconcileRetry(mId);
          this.#broadcastWs({ type: "remote_devices_updated", data: { machine_id: mId, online: false } }, null);
        }
      }
    });
    bind("machine_presence", (ev) => {
      if (this.#closed || !ev || typeof ev !== "object") return;
      const mId = typeof ev.machine_id === "string" ? ev.machine_id.trim() : "";
      if (!mId || mId === this.#pool.machineId) return;
      const existing = this.#remotePeers.get(mId);
      if (ev.online === false) {
        // Only mark known peer offline when our own cloud presence view is authoritative (all clouds connected),
        // so a local WAN blip clearing our own presence buckets NEVER breaks live LAN TLS peer connectivity.
        const isAuthoritative =
          typeof this.#pool.hasAuthoritativeCloudPresence === "function" &&
          this.#pool.hasAuthoritativeCloudPresence();
        if (isAuthoritative && existing && existing.online !== false) {
          existing.online = false;
          existing.online_nodes?.clear?.();
          this.#lastReconcileAtMs.delete(mId);
          this.#clearReconcileRetry(mId);
          this.#broadcastWs({ type: "remote_devices_updated", data: { machine_id: mId, device_id: existing.device_id, online: false } }, null);
        }
      } else if (ev.online === true) {
        if (existing && existing.online === false) {
          existing.online = true;
          existing.last_seen_at_ms = Date.now();
          this.#broadcastWs({ type: "remote_devices_updated", data: { machine_id: mId, device_id: existing.device_id, online: true } }, null);
          if (existing.lockscreen_rescue) {
            void this.refreshRemoteDeviceSnapshots({ machineIds: [mId], timeoutMs: 2_500 }).catch(() => {});
          } else if (!this.#lockscreenRescue) {
            void this.reconcileFromPeer(mId).catch(() => {});
          }
        } else if (existing && existing.lockscreen_rescue) {
          void this.refreshRemoteDeviceSnapshots({ machineIds: [mId], timeoutMs: 2_500 }).catch(() => {});
        }
      }
    });

    // Hydrate any durable transfer deletion tombstones already stored in ringStore (e.g. from RangeSync)
    void this.#reconcileLocalDurableDeletes().catch(() => {});

    if (this.#pool.getAuthenticatedNodeIds().length > 0) {
      void this.broadcastLocalPresence({ forceRefresh: false, requestReply: true }).catch(() => {});
    }

    this.#presenceTimer = setInterval(() => {
      if (this.#closed) return;
      if (this.#pool.getAuthenticatedNodeIds().length > 0) {
        void this.broadcastLocalPresence({ forceRefresh: false }).catch(() => {});
      }
    }, this.#presenceIntervalMs);
    this.#presenceTimer.unref?.();
  }

  close() {
    this.#closed = true;
    this.#started = false;
    if (this.#presenceTimer) {
      clearInterval(this.#presenceTimer);
      this.#presenceTimer = null;
    }
    for (const { ev, fn } of this.#poolHandlers) {
      this.#pool.off(ev, fn);
    }
    this.#poolHandlers = [];
    this.#rpcClient?.stop();
    this.#rpcClient = null;
    for (const req of this.#activeLanRequests) {
      try { req.destroy(); } catch {}
    }
    this.#activeLanRequests.clear();
    for (const sock of this.#activeLanSockets) {
      try { sock.destroy(); } catch {}
    }
    this.#activeLanSockets.clear();
    this.#inflightFileFetches.clear();
    this.#inflightReconciles.clear();
    for (const st of this.#reconcileRetryState.values()) {
      if (st?.timer) clearTimeout(st.timer);
    }
    this.#reconcileRetryState.clear();
    this.#inflightThumbBackfills.clear();
    this.#missingThumbCooldowns.clear();
    this.#peerDirectories.clear();
    this.#persistedPeerDirIndex.clear();
    this.#inflightDirFetches.clear();
    this.#lastDirFetchFailAtMs.clear();
    this.#onPeerDirectoryUpdated = null;
    this.#wallpaperCache.clear();
    this.#inflightWallpaperFetches.clear();
    this.#lanUnreachableUntil.clear();
    this.#preferredLanIpByMachine.clear();
    this.#lastLocalLanIpsSig = null;
    this.#remotePeers.clear();
    this.#remoteCatalogExtras.clear();
    this.#lastReconcileAtMs.clear();
    this.#lastReplyPresenceByPeer.clear();
    this.#lastFileFetchTransport.clear();
  }

  #loadPersistedRemoteCatalog() {
    this.#remoteCatalogExtras.clear();
    try {
      const saved = this.#pool.ringStore.getMetaJson(REMOTE_CATALOG_META_KEY, []);
      if (!Array.isArray(saved)) return;
      for (const item of saved) {
        if (!item?.file_id || this.#pool.isTransferFileTombstoned(item.file_id)) continue;
        if (item.source_machine === this.#pool.machineId) continue;
        this.#remoteCatalogExtras.set(item.file_id, item);
      }
    } catch {
      // Ignore corrupt meta cache
    }
  }

  #persistRemoteCatalog() {
    try {
      const list = [...this.#remoteCatalogExtras.values()]
        .filter((x) => x?.file_id && !this.#pool.isTransferFileTombstoned(x.file_id))
        .sort((a, b) => (b.created_at_ms ?? 0) - (a.created_at_ms ?? 0))
        .slice(0, MAX_REMOTE_CATALOG_EXTRAS);
      if (list.length < this.#remoteCatalogExtras.size) {
        this.#remoteCatalogExtras = new Map(list.map((x) => [x.file_id, x]));
      }
      this.#pool.ringStore.setMetaJson(REMOTE_CATALOG_META_KEY, list);
    } catch {
      // Best-effort persistence
    }
  }

  #loadPersistedPeerDirIndex() {
    this.#persistedPeerDirIndex.clear();
    if (this.#lockscreenRescue || this.#pool.ringStore?.isClosed) return;
    try {
      const saved = this.#pool.ringStore.getMetaJson(PEER_DIR_INDEX_META_KEY, []);
      if (!Array.isArray(saved)) return;
      const nowMs = Date.now();
      for (const item of saved) {
        if (!item || typeof item !== "object") continue;
        const entityId = typeof item.entity_id === "string" ? item.entity_id.trim() : "";
        const mId = typeof item.machine_id === "string" ? item.machine_id.trim() : "";
        if (!entityId || !mId || mId === this.#pool.machineId) continue;
        const updatedAtMs = Number(item.updated_at_ms ?? 0);
        if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0 || nowMs - updatedAtMs > PEER_DIR_INDEX_TTL_MS) {
          continue;
        }
        const convId = typeof item.conversation_id === "string" ? item.conversation_id.trim() : "";
        const rawTitle = typeof item.title === "string" ? cleanConversationTitle(item.title) : "";
        const rawAlias = typeof item.alias === "string" ? cleanConversationTitle(item.alias) : "";
        const safeTitle =
          rawTitle &&
          (item.kind === "board"
            ? rawTitle !== convId && !looksLikeRawConversationId(rawTitle, convId)
            : !looksLikeFriendlyFallbackTitle(rawTitle, convId))
            ? rawTitle.slice(0, 160)
            : null;
        const safeAlias =
          rawAlias && !looksLikeRawConversationId(rawAlias, convId) ? rawAlias.slice(0, 120) : null;
        const ws = sanitizePersistedWsLabel(item.workspace ?? item.workspace_label);
        const relWs = Array.isArray(item.related_workspaces)
          ? [...new Set(item.related_workspaces.map(sanitizePersistedWsLabel).filter((w) => w && w !== ws))].slice(0, 8)
          : [];
        if (!safeTitle && !safeAlias && !ws) continue;
        this.#persistedPeerDirIndex.set(entityId, {
          entity_id: entityId,
          machine_id: mId,
          host: typeof item.host === "string" ? item.host.trim() : "",
          conversation_id: convId,
          kind: item.kind === "board" ? "board" : "conversation",
          title: safeTitle,
          alias: safeAlias,
          workspace: ws,
          ...(relWs.length > 0 ? { related_workspaces: relWs } : {}),
          updated_at_ms: updatedAtMs,
        });
      }
    } catch {
      // Ignore corrupt meta cache
    }
  }

  #persistPeerDirIndex() {
    if (this.#lockscreenRescue || this.#pool.ringStore?.isClosed) return;
    try {
      const nowMs = Date.now();
      const list = [...this.#persistedPeerDirIndex.values()]
        .filter((x) => x?.entity_id && x.machine_id !== this.#pool.machineId && nowMs - Number(x.updated_at_ms ?? 0) <= PEER_DIR_INDEX_TTL_MS)
        .sort((a, b) => Number(b.updated_at_ms ?? 0) - Number(a.updated_at_ms ?? 0))
        .slice(0, MAX_PERSISTED_PEER_DIR_ENTRIES);
      if (list.length < this.#persistedPeerDirIndex.size) {
        this.#persistedPeerDirIndex = new Map(list.map((x) => [x.entity_id, x]));
      }
      this.#pool.ringStore.setMetaJson(PEER_DIR_INDEX_META_KEY, list);
    } catch {
      // Best-effort persistence
    }
  }

  #upsertPersistedPeerDirIndex(targetMachineId, normalizedDir) {
    if (this.#lockscreenRescue || !normalizedDir || targetMachineId === this.#pool.machineId) return;
    const nowMs = Date.now();
    let changed = false;

    const mergeRecord = (entityId, nextRec) => {
      const prev = this.#persistedPeerDirIndex.get(entityId);
      const nextAlias =
        nextRec.alias !== null ? nextRec.alias : nextRec.title ? null : (prev?.alias ?? null);
      const merged = {
        entity_id: entityId,
        machine_id: targetMachineId,
        host: nextRec.host || prev?.host || "",
        conversation_id: nextRec.conversation_id || prev?.conversation_id || "",
        kind: nextRec.kind,
        title: nextRec.title || prev?.title || null,
        alias: nextAlias,
        workspace: nextRec.workspace || prev?.workspace || null,
        ...(nextRec.related_workspaces?.length > 0
          ? { related_workspaces: nextRec.related_workspaces }
          : prev?.related_workspaces?.length > 0
            ? { related_workspaces: prev.related_workspaces }
            : {}),
        updated_at_ms: nowMs,
      };
      if (!merged.title && !merged.alias && !merged.workspace) return;
      const prevRel = JSON.stringify(prev?.related_workspaces ?? []);
      const nextRel = JSON.stringify(merged.related_workspaces ?? []);
      const needsTtlRefresh = Boolean(prev && nowMs - Number(prev.updated_at_ms ?? 0) > 24 * 60 * 60 * 1000);
      if (
        !prev ||
        prev.title !== merged.title ||
        prev.alias !== merged.alias ||
        prev.workspace !== merged.workspace ||
        prev.host !== merged.host ||
        prevRel !== nextRel ||
        needsTtlRefresh
      ) {
        changed = true;
      }
      this.#persistedPeerDirIndex.set(entityId, merged);
    };

    for (const c of normalizedDir.conversations ?? []) {
      if (!c?.entity_id || typeof c.entity_id !== "string") continue;
      const convId = String(c.conversation_id ?? "").trim();
      const rawTitle = cleanConversationTitle(c.title);
      const rawAlias = cleanConversationTitle(c.alias);
      const safeTitle =
        rawTitle && !looksLikeFriendlyFallbackTitle(rawTitle, convId) ? rawTitle.slice(0, 160) : null;
      const safeAlias =
        rawAlias && !looksLikeRawConversationId(rawAlias, convId) ? rawAlias.slice(0, 120) : null;
      const ws = sanitizePersistedWsLabel(c.workspace_label ?? c.workspace);
      const relWs = Array.isArray(c.related_workspaces)
        ? [...new Set(c.related_workspaces.map(sanitizePersistedWsLabel).filter((w) => w && w !== ws))].slice(0, 8)
        : [];
      if (!safeTitle && !safeAlias && !ws) continue;
      mergeRecord(c.entity_id, {
        host: typeof c.host === "string" ? c.host.trim() : "",
        conversation_id: convId,
        kind: "conversation",
        title: safeTitle,
        alias: safeAlias,
        workspace: ws,
        related_workspaces: relWs,
      });
    }

    for (const b of normalizedDir.boards ?? []) {
      if (!b?.entity_id || typeof b.entity_id !== "string") continue;
      const boardId = String(b.board_id ?? "").trim();
      const rawTitle = cleanConversationTitle(b.title);
      const safeTitle =
        rawTitle && rawTitle !== boardId && !looksLikeRawConversationId(rawTitle, boardId)
          ? rawTitle.slice(0, 160)
          : null;
      if (!safeTitle) continue;
      mergeRecord(b.entity_id, {
        host: "board",
        conversation_id: boardId,
        kind: "board",
        title: safeTitle,
        alias: null,
        workspace: null,
        related_workspaces: [],
      });
    }

    if (changed) {
      this.#persistPeerDirIndex();
    }
  }

  getPersistedPeerEntityMeta(entityId) {
    const key = String(entityId ?? "").trim();
    if (!key) return null;
    const rec = this.#persistedPeerDirIndex.get(key);
    if (!rec) return null;
    if (Date.now() - Number(rec.updated_at_ms ?? 0) > PEER_DIR_INDEX_TTL_MS) {
      this.#persistedPeerDirIndex.delete(key);
      return null;
    }
    return {
      ...rec,
      workspace_label: rec.workspace ?? null,
      ...(Array.isArray(rec.related_workspaces) ? { related_workspaces: [...rec.related_workspaces] } : {}),
    };
  }

  async #reconcileLocalDurableDeletes() {
    if (this.#closed || this.#pool.ringStore?.isClosed) return;
    const rows = this.#pool.ringStore.listEnvelopes({
      targetEntity: TRANSFER_TOMBSTONE_ENTITY_ID,
      matchLogicalEntity: true,
      excludeSystemControl: false,
      limit: 2000,
      order: "desc",
      latest: true,
    });
    for (const row of rows) {
      try {
        const msg = this.#pool.getMessageById(row.envelope?.msg_id);
        if (msg?.historical_read_only || msg?.external_untrusted) continue;
        const payload = msg?.payload;
        if (payload?.op !== CATLINK_OP_TRANSFER_DELETE) continue;
        const meta = payload.meta ?? {};
        const fileId = typeof meta.file_id === "string" ? meta.file_id.trim() : "";
        const deletedAtMs = Number(meta.deleted_at_ms ?? 0);
        const sourceMachine = typeof meta.source_machine === "string" ? meta.source_machine.trim() : "";
        if (!fileId || !Number.isFinite(deletedAtMs) || deletedAtMs <= 0) continue;
        const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_TRANSFER_DELETE, fileId, String(deletedAtMs), {
          source_machine: sourceMachine,
        });
        const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
        if (!timingSafeHexEqual(proofProvided, expectedV2)) continue;
        await this.ingestTransferDelete({ fileId, deletedAtMs, sourceMachine, emitWs: false });
      } catch {
        // Skip invalid record
      }
    }
  }

  async broadcastLocalPresence({ forceRefresh = false, requestReply = false } = {}) {
    if (this.#closed || !this.#ownerSyncEntity || !this.#authToken) return false;
    if (this.#pool.getAuthenticatedNodeIds().length === 0) return false;

    let baseDevice = null;
    if (this.#remoteControl?.buildLocalDeviceSnapshot) {
      try {
        baseDevice = await this.#remoteControl.buildLocalDeviceSnapshot({ forceRefresh });
      } catch {
        baseDevice = null;
      }
    }
    if (this.#closed) return false;
    const nowMs = Math.max(Date.now(), this.#lastPresenceTsMs + 1);
    this.#lastPresenceTsMs = nowMs;
    const presenceSeq = ++this.#presenceSeq;
    const lanInfo = this.#lanTlsInfoProvider ? this.#lanTlsInfoProvider() : null;
    const deviceId = baseDevice?.device_id || `dev_${this.#pool.machineId}`;
    const lanIps =
      Array.isArray(lanInfo?.lan_ips) && lanInfo.lan_ips.length > 0
        ? lanInfo.lan_ips
        : Array.isArray(baseDevice?.lan_ips)
          ? baseDevice.lan_ips
          : [];

    const presenceObj = {
      device_id: deviceId,
      machine_id: this.#pool.machineId,
      peer_id: this.#pool.peerId,
      display_name: String(baseDevice?.display_name || formatFriendlyMachineLabel(this.#pool.machineId)),
      rpc_entity: getMachineRpcEntity(this.#pool.machineId),
      rpc_primary: Array.isArray(this.#pool.subscribedEntities)
        ? this.#pool.subscribedEntities.includes(CATLINK_RPC_ENTITY)
        : true,
      hostname: baseDevice?.hostname || this.#pool.machineId,
      os: baseDevice?.os || `${process.platform}`,
      online: true,
      lockscreen_rescue: Boolean(baseDevice?.lockscreen_rescue),
      ...(typeof baseDevice?.prelogon_rescue_installed === "boolean"
        ? { prelogon_rescue_installed: baseDevice.prelogon_rescue_installed }
        : {}),
      remote_ready: Boolean(baseDevice?.remote_ready),
      apollo_installed: Boolean(baseDevice?.apollo_installed),
      apollo_running: Boolean(baseDevice?.apollo_running),
      apollo_ports: baseDevice?.apollo_ports ?? null,
      uac_service_installed: Boolean(baseDevice?.uac_service_installed),
      sudovda_installed: Boolean(baseDevice?.sudovda_installed),
      privacy_supported: Boolean(baseDevice?.privacy_supported),
      privacy_modes: Array.isArray(baseDevice?.privacy_modes) ? baseDevice.privacy_modes : [],
      privacy_active: Boolean(baseDevice?.privacy_active),
      privacy_mode: String(baseDevice?.privacy_mode || "none"),
      privacy_warning: typeof baseDevice?.privacy_warning === "string" ? baseDevice.privacy_warning : null,
      privacy_lost: Boolean(baseDevice?.privacy_lost),
      privacy_reason: typeof baseDevice?.privacy_reason === "string" ? baseDevice.privacy_reason : null,
      exec_supported: Boolean(baseDevice?.exec_supported),
      terminal_supported: Boolean(baseDevice?.terminal_supported),
      os_shell: typeof baseDevice?.os_shell === "string" ? baseDevice.os_shell : "",
      ssh_supported: Boolean(baseDevice?.ssh_supported),
      ssh_port: Number(baseDevice?.ssh_port ?? 22) || 22,
      ssh_user: typeof baseDevice?.ssh_user === "string" ? baseDevice.ssh_user : "",
      gpus: Array.isArray(baseDevice?.gpus) ? baseDevice.gpus : [],
      gpu_encoders: Array.isArray(baseDevice?.gpu_encoders) ? baseDevice.gpu_encoders : [],
      displays: Array.isArray(baseDevice?.displays) ? baseDevice.displays : [],
      lan_ips: lanIps,
      lan_tls_port: Number(lanInfo?.port ?? 0) || 0,
      lan_cert_sha256: typeof lanInfo?.cert_sha256 === "string" ? lanInfo.cert_sha256.toLowerCase() : "",
      relay_nodes: Array.isArray(baseDevice?.relay_nodes) ? baseDevice.relay_nodes : [],
      active_session_count: Number(baseDevice?.active_session_count ?? 0),
      active_sessions: Array.isArray(baseDevice?.active_sessions) ? baseDevice.active_sessions : [],
      wallpaper_etag: baseDevice?.wallpaper_etag ?? null,
      wallpaper_mime: baseDevice?.wallpaper_mime ?? null,
      wallpaper_bytes: Number(baseDevice?.wallpaper_bytes ?? 0),
      ...(requestReply ? { request_reply: true } : {}),
      updated_at_ms: nowMs,
    };

    const bodyStr = JSON.stringify(presenceObj);
    const bodySha = sha256Hex(bodyStr);
    const syncProofV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_DEVICE_PRESENCE, deviceId, String(nowMs), {
      payload_sha256: bodySha,
    });
    this.#lastBroadcastAtMs = nowMs;

    await this.#pool
      .sendMessage({
        targetEntity: this.#ownerSyncEntity,
        originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
        dedupeKey: `device-presence:${deviceId}:${nowMs}:${presenceSeq}`,
        fanoutAllNodes: true,
        payload: {
          op: CATLINK_OP_DEVICE_PRESENCE,
          source: this.#pool.peerId,
          recipients: [this.#ownerSyncEntity],
          body: bodyStr,
          meta: {
            device_id: deviceId,
            machine_id: this.#pool.machineId,
            updated_at_ms: nowMs,
            payload_sha256: bodySha,
            sync_proof: syncProofV2,
            sync_proof_v2: syncProofV2,
          },
        },
      })
      .catch(() => {});
    return true;
  }

  ingestDevicePresence(presenceObj, { fromPeer = "", fromMachine = "", fromNodeId = "" } = {}) {
    if (this.#closed || !presenceObj || typeof presenceObj !== "object") return false;
    const machineId = String(presenceObj.machine_id || fromMachine || "").trim();
    if (!machineId || machineId === this.#pool.machineId) return false;

    const nowMs = Date.now();
    const incomingUpdatedAtMs = Number(presenceObj.updated_at_ms ?? nowMs);
    if (!Number.isFinite(incomingUpdatedAtMs) || incomingUpdatedAtMs <= 0) return false;
    const prev = this.#remotePeers.get(machineId);
    const nextPeerId = String(presenceObj.peer_id || fromPeer || `P_${machineId}_catlink_bridge`);
    const incomingRescue = Boolean(presenceObj.lockscreen_rescue) || isPrelogonPeerId(nextPeerId);
    // Reject late-arriving rescue presence packets while a full non-rescue peer for the same machine is online.
    if (incomingRescue && prev && prev.online !== false && !prev.lockscreen_rescue && !isPrelogonPeerId(prev.peer_id)) {
      const cloudSnap =
        typeof this.#pool.getOnlinePresenceSnapshot === "function" ? this.#pool.getOnlinePresenceSnapshot() : null;
      const fullStillOnline =
        Array.isArray(cloudSnap?.online_peers) &&
        cloudSnap.online_peers.some((p) => p?.machine_id === machineId && p?.peer_id && !isPrelogonPeerId(p.peer_id));
      if (fullStillOnline) {
        return false;
      }
    }
    // Monotonic LWW guard: ignore out-of-order / replayed stale presence frames
    if (prev && incomingUpdatedAtMs < Number(prev.updated_at_ms ?? 0)) {
      return false;
    }
    const wasOfflineOrNew = !prev || prev.online === false || nowMs - prev.last_seen_at_ms > PEER_ONLINE_TTL_MS;
    const promotedFromRescue = Boolean(prev?.lockscreen_rescue && !incomingRescue);
    const deviceId = String(presenceObj.device_id || `dev_${machineId}`).trim();
    const localLanInfo = this.#lanTlsInfoProvider ? this.#lanTlsInfoProvider() : null;
    const allowLoopback = Boolean(localLanInfo?.is_loopback);
    const filteredLanIps = Array.isArray(presenceObj.lan_ips)
      ? [
          ...new Set(
            presenceObj.lan_ips
              .filter((x) => typeof x === "string" && isValidPrivateLanIpv4(x, { allowLoopback }))
              .map((x) => x.trim())
          ),
        ].slice(0, MAX_PEER_LAN_IPS)
      : [];
    const rawLanPort = Number(presenceObj.lan_tls_port ?? 0);
    const safeLanPort = Number.isInteger(rawLanPort) && rawLanPort >= 1 && rawLanPort <= 65535 ? rawLanPort : 0;
    const peerSwitched = Boolean(prev?.peer_id && prev.peer_id !== nextPeerId);
    const onlineNodes = !peerSwitched && prev?.online_nodes ? new Set(prev.online_nodes) : new Set();
    if (typeof fromNodeId === "string" && fromNodeId.trim()) {
      onlineNodes.add(fromNodeId.trim());
    }

    const normalized = {
      device_id: deviceId,
      machine_id: machineId,
      peer_id: nextPeerId,
      display_name: String(presenceObj.display_name || formatFriendlyMachineLabel(machineId)),
      rpc_entity: String(presenceObj.rpc_entity || getMachineRpcEntity(machineId)),
      ...(presenceObj.rpc_primary !== undefined ? { rpc_primary: Boolean(presenceObj.rpc_primary) } : {}),
      hostname: String(presenceObj.hostname || machineId),
      os: String(presenceObj.os || ""),
      online: true,
      lockscreen_rescue: incomingRescue,
      ...(typeof presenceObj.prelogon_rescue_installed === "boolean"
        ? { prelogon_rescue_installed: presenceObj.prelogon_rescue_installed }
        : {}),
      online_nodes: onlineNodes,
      remote_ready: Boolean(presenceObj.remote_ready),
      apollo_installed: Boolean(presenceObj.apollo_installed),
      apollo_running: Boolean(presenceObj.apollo_running),
      apollo_ports: presenceObj.apollo_ports ?? null,
      uac_service_installed: Boolean(presenceObj.uac_service_installed),
      sudovda_installed: Boolean(presenceObj.sudovda_installed),
      privacy_supported: Boolean(presenceObj.privacy_supported),
      privacy_modes: Array.isArray(presenceObj.privacy_modes) ? presenceObj.privacy_modes : [],
      privacy_active: Boolean(presenceObj.privacy_active),
      privacy_mode: String(presenceObj.privacy_mode || "none"),
      privacy_warning: typeof presenceObj.privacy_warning === "string" ? presenceObj.privacy_warning : null,
      privacy_lost: Boolean(presenceObj.privacy_lost),
      privacy_reason: typeof presenceObj.privacy_reason === "string" ? presenceObj.privacy_reason : null,
      exec_supported: Boolean(presenceObj.exec_supported),
      terminal_supported: Boolean(presenceObj.terminal_supported),
      os_shell: typeof presenceObj.os_shell === "string" ? presenceObj.os_shell : "",
      ssh_supported: Boolean(presenceObj.ssh_supported),
      ssh_port: Number(presenceObj.ssh_port ?? 22) || 22,
      ssh_user: typeof presenceObj.ssh_user === "string" ? presenceObj.ssh_user : "",
      gpus: Array.isArray(presenceObj.gpus) ? presenceObj.gpus : [],
      gpu_encoders: Array.isArray(presenceObj.gpu_encoders) ? presenceObj.gpu_encoders : [],
      displays: Array.isArray(presenceObj.displays) ? presenceObj.displays : [],
      lan_ips: filteredLanIps,
      lan_tls_port: safeLanPort,
      lan_cert_sha256:
        typeof presenceObj.lan_cert_sha256 === "string" && SHA256_HEX_RE.test(presenceObj.lan_cert_sha256)
          ? presenceObj.lan_cert_sha256.toLowerCase()
          : "",
      relay_nodes: Array.isArray(presenceObj.relay_nodes) ? presenceObj.relay_nodes : [],
      active_session_count: Number(presenceObj.active_session_count ?? 0),
      active_sessions: Array.isArray(presenceObj.active_sessions) ? presenceObj.active_sessions : [],
      wallpaper_etag: presenceObj.wallpaper_etag ?? null,
      wallpaper_mime: presenceObj.wallpaper_mime ?? null,
      wallpaper_bytes: Number(presenceObj.wallpaper_bytes ?? 0),
      wallpaper_url: presenceObj.wallpaper_etag
        ? `/api/v1/remote/devices/${encodeURIComponent(deviceId)}/wallpaper`
        : null,
      updated_at_ms: incomingUpdatedAtMs,
      last_seen_at_ms: nowMs,
    };

    if (prev && prev.wallpaper_etag !== normalized.wallpaper_etag) {
      this.#wallpaperCache.delete(deviceId);
    }
    const prevLanSig = prev
      ? `${prev.lan_tls_port}|${prev.lan_cert_sha256}|${(prev.lan_ips ?? []).join(",")}`
      : "";
    const nextLanSig = `${normalized.lan_tls_port}|${normalized.lan_cert_sha256}|${normalized.lan_ips.join(",")}`;
    if (wasOfflineOrNew || prevLanSig !== nextLanSig) {
      this.#clearLanUnreachableForMachine(machineId);
    }
    const remoteStateChanged =
      !prev ||
      Boolean(prev.lockscreen_rescue) !== Boolean(normalized.lockscreen_rescue) ||
      Boolean(prev.prelogon_rescue_installed) !== Boolean(normalized.prelogon_rescue_installed) ||
      prev.apollo_running !== normalized.apollo_running ||
      prev.active_session_count !== normalized.active_session_count ||
      prev.uac_service_installed !== normalized.uac_service_installed ||
      prev.sudovda_installed !== normalized.sudovda_installed ||
      prev.privacy_active !== normalized.privacy_active ||
      prev.privacy_mode !== normalized.privacy_mode ||
      prev.privacy_warning !== normalized.privacy_warning ||
      prev.exec_supported !== normalized.exec_supported ||
      prev.terminal_supported !== normalized.terminal_supported ||
      prev.ssh_supported !== normalized.ssh_supported ||
      prev.ssh_port !== normalized.ssh_port;
    const privacyChanged =
      (Boolean(prev) &&
        (prev.privacy_active !== normalized.privacy_active ||
          prev.privacy_mode !== normalized.privacy_mode ||
          prev.privacy_warning !== normalized.privacy_warning ||
          Boolean(prev.privacy_lost) !== Boolean(normalized.privacy_lost) ||
          (prev.privacy_reason ?? null) !== (normalized.privacy_reason ?? null))) ||
      (!prev && (Boolean(normalized.privacy_warning) || Boolean(normalized.privacy_lost)));
    this.#remotePeers.set(machineId, normalized);

    if (privacyChanged) {
      const effectiveReason = normalized.privacy_reason || normalized.privacy_warning || null;
      this.#broadcastWs(
        {
          type: "remote_privacy_state",
          data: {
            device_id: deviceId,
            privacy_active: normalized.privacy_active,
            privacy_mode: normalized.privacy_mode,
            privacy_lost: Boolean(normalized.privacy_lost || normalized.privacy_warning),
            ...(effectiveReason ? { reason: effectiveReason } : {}),
            ...(normalized.privacy_warning ? { privacy_warning: normalized.privacy_warning } : {}),
            ts: nowMs,
          },
        },
        null
      );
    }

    if (wasOfflineOrNew || remoteStateChanged) {
      this.#broadcastWs(
        {
          type: "remote_devices_updated",
          data: {
            machine_id: machineId,
            device_id: deviceId,
            online: true,
            apollo_running: normalized.apollo_running,
            active_session_count: normalized.active_session_count,
          },
        },
        null
      );
    }
    if (wasOfflineOrNew || presenceObj.request_reply === true) {
      const lastReply = this.#lastReplyPresenceByPeer.get(machineId) ?? 0;
      if (nowMs - lastReply >= MIN_REPLY_PRESENCE_GAP_MS) {
        this.#lastReplyPresenceByPeer.set(machineId, nowMs);
        void this.broadcastLocalPresence({ forceRefresh: false, requestReply: false }).catch(() => {});
      }
      if ((wasOfflineOrNew || promotedFromRescue) && !this.#lockscreenRescue && !incomingRescue) {
        void this.reconcileFromPeer(machineId, { force: promotedFromRescue }).catch(() => {});
      }
    }
    return true;
  }

  /**
   * Consumes an authenticated cross-machine / 5G `catlink_remote_privacy_state` frame, updates
   * cached peer privacy fields (with LWW guard), and forwards `remote_privacy_state` to local WS clients.
   */
  ingestRemotePrivacyState(ev, { fromMachine = "", fromPeer = "" } = {}) {
    if (this.#closed || !ev || typeof ev !== "object") return false;
    const deviceId = typeof ev.device_id === "string" ? ev.device_id.trim() : "";
    const machineId = String(ev.machine_id || fromMachine || "").trim();
    if (!deviceId) return false;
    if (machineId && machineId === this.#pool.machineId) return false;
    const peer = this.getRemotePeer(machineId) || this.getRemotePeer(deviceId) || this.getRemotePeer(fromPeer);
    const tsMs = Number(ev.ts ?? Date.now()) || Date.now();
    const privacyActive = Boolean(ev.privacy_active);
    const privacyMode = typeof ev.privacy_mode === "string" && ev.privacy_mode.trim() ? ev.privacy_mode.trim() : "none";
    const privacyWarning = typeof ev.privacy_warning === "string" && ev.privacy_warning.trim() ? ev.privacy_warning.trim() : null;
    const privacyLost = Boolean(ev.privacy_lost || privacyWarning);
    const reason = typeof ev.reason === "string" && ev.reason.trim() ? ev.reason.trim() : privacyWarning;

    if (peer) {
      if (tsMs < Number(peer.updated_at_ms ?? 0)) {
        return false;
      }
      this.patchRemoteDeviceState(peer.machine_id, {
        privacy_active: privacyActive,
        privacy_mode: privacyMode,
        privacy_warning: privacyWarning,
        privacy_lost: privacyLost,
        privacy_reason: reason,
        remote_updated_at_ms: tsMs,
        emit_privacy_event: true,
        force_privacy_event: true,
      });
      return true;
    }

    // Peer presence hasn't arrived yet: still forward alert to local WS listeners immediately
    this.#broadcastWs(
      {
        type: "remote_privacy_state",
        data: {
          device_id: deviceId,
          privacy_active: privacyActive,
          privacy_mode: privacyMode,
          privacy_lost: privacyLost,
          ...(reason ? { reason } : {}),
          ...(privacyWarning ? { privacy_warning: privacyWarning } : {}),
          ts: tsMs,
        },
      },
      null
    );
    return true;
  }

  /**
   * Immediately patches a cached remote peer's live remote-control snapshot (e.g. right after
   * a proxied /remote/session/stop or /prepare returns 200 OK) so subsequent GET /remote/devices
   * never serves a stale 30-60s presence heartbeat.
   */
  patchRemoteDeviceState(identifier, patch = {}) {
    const peer = this.getRemotePeer(identifier);
    if (!peer || !patch || typeof patch !== "object") return false;
    const nowMs = Date.now();
    const prevRescue = Boolean(peer.lockscreen_rescue);
    const prevRunning = Boolean(peer.apollo_running);
    const prevCount = Number(peer.active_session_count ?? 0);
    const remoteUpdatedAtMs = Number(patch.remote_updated_at_ms);
    const nextUpdatedAtMs =
      Number.isFinite(remoteUpdatedAtMs) && remoteUpdatedAtMs > 0
        ? Math.max(Number(peer.updated_at_ms ?? 0), remoteUpdatedAtMs)
        : Number(peer.updated_at_ms ?? 0);
    const nextPeer = {
      ...peer,
      ...(typeof patch.peer_id === "string" && patch.peer_id.trim() ? { peer_id: patch.peer_id.trim() } : {}),
      ...(typeof patch.lockscreen_rescue === "boolean" ? { lockscreen_rescue: patch.lockscreen_rescue } : {}),
      ...(typeof patch.prelogon_rescue_installed === "boolean"
        ? { prelogon_rescue_installed: patch.prelogon_rescue_installed }
        : {}),
      ...(typeof patch.apollo_running === "boolean" ? { apollo_running: patch.apollo_running } : {}),
      ...(Number.isFinite(Number(patch.active_session_count))
        ? { active_session_count: Math.max(0, Math.floor(Number(patch.active_session_count))) }
        : {}),
      ...(Array.isArray(patch.active_sessions) ? { active_sessions: patch.active_sessions } : {}),
      ...(typeof patch.uac_service_installed === "boolean" ? { uac_service_installed: patch.uac_service_installed } : {}),
      ...(typeof patch.sudovda_installed === "boolean" ? { sudovda_installed: patch.sudovda_installed } : {}),
      ...(typeof patch.privacy_supported === "boolean" ? { privacy_supported: patch.privacy_supported } : {}),
      ...(Array.isArray(patch.privacy_modes) ? { privacy_modes: patch.privacy_modes } : {}),
      ...(typeof patch.privacy_active === "boolean" ? { privacy_active: patch.privacy_active } : {}),
      ...(typeof patch.privacy_mode === "string" ? { privacy_mode: patch.privacy_mode } : {}),
      ...(patch.privacy_warning !== undefined ? { privacy_warning: patch.privacy_warning } : {}),
      ...(typeof patch.privacy_lost === "boolean" ? { privacy_lost: patch.privacy_lost } : {}),
      ...(patch.privacy_reason !== undefined ? { privacy_reason: patch.privacy_reason } : {}),
      ...(typeof patch.exec_supported === "boolean" ? { exec_supported: patch.exec_supported } : {}),
      ...(typeof patch.terminal_supported === "boolean" ? { terminal_supported: patch.terminal_supported } : {}),
      ...(typeof patch.os_shell === "string" ? { os_shell: patch.os_shell } : {}),
      ...(typeof patch.ssh_supported === "boolean" ? { ssh_supported: patch.ssh_supported } : {}),
      ...(Number.isFinite(Number(patch.ssh_port)) && Number(patch.ssh_port) > 0 ? { ssh_port: Math.floor(Number(patch.ssh_port)) } : {}),
      ...(typeof patch.ssh_user === "string" ? { ssh_user: patch.ssh_user } : {}),
      ...(typeof patch.display_name === "string" && patch.display_name.trim() ? { display_name: patch.display_name.trim() } : {}),
      ...(patch.wallpaper_etag !== undefined ? { wallpaper_etag: patch.wallpaper_etag } : {}),
      ...(patch.wallpaper_mime !== undefined ? { wallpaper_mime: patch.wallpaper_mime } : {}),
      ...(Number.isFinite(Number(patch.wallpaper_bytes)) && Number(patch.wallpaper_bytes) >= 0
        ? { wallpaper_bytes: Math.floor(Number(patch.wallpaper_bytes)) }
        : {}),
      ...(patch.wallpaper_etag !== undefined
        ? {
            wallpaper_url: patch.wallpaper_etag
              ? `/api/v1/remote/devices/${encodeURIComponent(peer.device_id)}/wallpaper`
              : null,
          }
        : {}),
      updated_at_ms: nextUpdatedAtMs,
      last_seen_at_ms: nowMs,
    };
    if (peer.wallpaper_etag !== nextPeer.wallpaper_etag) {
      this.#wallpaperCache.delete(peer.device_id);
    }
    const privacyPatched =
      Boolean(peer.privacy_active) !== Boolean(nextPeer.privacy_active) ||
      String(peer.privacy_mode || "none") !== String(nextPeer.privacy_mode || "none") ||
      (peer.privacy_warning ?? null) !== (nextPeer.privacy_warning ?? null) ||
      Boolean(peer.privacy_lost) !== Boolean(nextPeer.privacy_lost) ||
      (peer.privacy_reason ?? null) !== (nextPeer.privacy_reason ?? null);
    this.#remotePeers.set(peer.machine_id, nextPeer);
    if ((privacyPatched || patch.force_privacy_event === true) && patch.emit_privacy_event !== false) {
      const effectiveReason = nextPeer.privacy_reason || nextPeer.privacy_warning || null;
      this.#broadcastWs(
        {
          type: "remote_privacy_state",
          data: {
            device_id: nextPeer.device_id,
            privacy_active: Boolean(nextPeer.privacy_active),
            privacy_mode: String(nextPeer.privacy_mode || "none"),
            privacy_lost: Boolean(nextPeer.privacy_lost || nextPeer.privacy_warning),
            ...(effectiveReason ? { reason: String(effectiveReason) } : {}),
            ...(nextPeer.privacy_warning ? { privacy_warning: String(nextPeer.privacy_warning) } : {}),
            ts: nowMs,
          },
        },
        null
      );
    }
    if (
      prevRescue !== Boolean(nextPeer.lockscreen_rescue) ||
      prevRunning !== Boolean(nextPeer.apollo_running) ||
      prevCount !== Number(nextPeer.active_session_count ?? 0) ||
      privacyPatched
    ) {
      this.#broadcastWs(
        {
          type: "remote_devices_updated",
          data: {
            machine_id: nextPeer.machine_id,
            device_id: nextPeer.device_id,
            online: true,
            lockscreen_rescue: Boolean(nextPeer.lockscreen_rescue),
            apollo_running: Boolean(nextPeer.apollo_running),
            active_session_count: Number(nextPeer.active_session_count ?? 0),
            privacy_active: Boolean(nextPeer.privacy_active),
            privacy_mode: String(nextPeer.privacy_mode || "none"),
          },
        },
        null
      );
    }
    return true;
  }

  /**
   * Actively refreshes live remote device status snapshots from online peers (LAN TLS fast-path,
   * falling back to directed RPC) under a tight timeout budget so `GET /remote/devices?refresh=1`
   * always reflects real-time Apollo & session state.
   */
  async refreshRemoteDeviceSnapshots({ timeoutMs = 2_500, machineIds = null } = {}) {
    const filterSet = Array.isArray(machineIds) && machineIds.length > 0 ? new Set(machineIds.map(String)) : null;
    const peers = [...this.#remotePeers.values()].filter(
      (p) => this.isPeerOnline(p) && (!filterSet || filterSet.has(p.machine_id))
    );
    if (peers.length === 0) return 0;
    const budgetMs = Math.max(500, Math.min(8_000, Number(timeoutMs) || 2_500));
    let refreshed = 0;

    await Promise.allSettled(
      peers.map(async (peer) => {
        let devObj = null;
        let remoteUpdatedAtMs = 0;
        const startedAtMs = Date.now();
        // 1. Prefer direct pinned LAN TLS (sub-100ms on local subnet; skips negative-cached unreachable endpoints)
        const lanIps = this.#getCandidateLanIps(peer);
        if (lanIps.length > 0) {
          const lanPhaseBudgetMs = Math.max(400, Math.min(this.#lanHandshakeTimeoutMs + 200, Math.floor(budgetMs * 0.6)));
          const lanDeadlineMs = startedAtMs + lanPhaseBudgetMs;
          for (let idx = 0; idx < lanIps.length; idx += 1) {
            const ip = lanIps[idx];
            if (idx > 0 && Date.now() >= lanDeadlineMs) break;
            try {
              const res = await this.#pinnedLanHttpsGet({
                ip,
                port: peer.lan_tls_port,
                certSha256: peer.lan_cert_sha256,
                peerMachineId: peer.machine_id,
                reqPath: "/api/v1/remote/devices?direct_only=1&refresh=1",
                maxBytes: 256 * 1024,
                idleTimeoutMs: Math.min(budgetMs, 1_800),
                totalTimeoutMs: budgetMs,
              });
              if (res.status === 200 && res.bodyBuf) {
                const parsed = JSON.parse(res.bodyBuf.toString("utf8"));
                const list = Array.isArray(parsed?.data?.devices) ? parsed.data.devices : [];
                devObj = list.find((d) => d && (d.machine_id === peer.machine_id || d.device_id === peer.device_id)) ?? list[0] ?? null;
                remoteUpdatedAtMs = Number(parsed?.data?.updated_at_ms ?? 0);
                if (devObj) break;
              }
            } catch {
              // Fall through to next LAN IP or directed cloud RPC
            }
          }
        }
        // 2. Fallback to directed cloud RPC
        if (!devObj && this.#pool.getAuthenticatedNodeIds().length > 0) {
          const remainingRpcBudgetMs = Math.max(800, budgetMs - (Date.now() - startedAtMs));
          try {
            const rpcRes = await this.callPeerRpc(peer.machine_id, {
              method: "GET",
              path: "/api/v1/remote/devices",
              query: { direct_only: "1", refresh: "1" },
              timeoutMs: remainingRpcBudgetMs,
            });
            if (rpcRes?.status === 200) {
              const list = Array.isArray(rpcRes.body?.data?.devices) ? rpcRes.body.data.devices : [];
              devObj = list.find((d) => d && (d.machine_id === peer.machine_id || d.device_id === peer.device_id)) ?? list[0] ?? null;
              remoteUpdatedAtMs = Number(rpcRes.body?.data?.updated_at_ms ?? 0);
            }
          } catch {
            // Keep existing cached snapshot on transient failure
          }
        }
        if (devObj && typeof devObj === "object") {
          const prevWasRescue = Boolean(peer.lockscreen_rescue);
          const nextIsRescue = typeof devObj.lockscreen_rescue === "boolean" ? devObj.lockscreen_rescue : prevWasRescue;
          this.patchRemoteDeviceState(peer.machine_id, {
            ...(typeof devObj.peer_id === "string" && devObj.peer_id.trim() ? { peer_id: devObj.peer_id.trim() } : {}),
            ...(typeof devObj.lockscreen_rescue === "boolean" ? { lockscreen_rescue: devObj.lockscreen_rescue } : {}),
            ...(typeof devObj.prelogon_rescue_installed === "boolean"
              ? { prelogon_rescue_installed: devObj.prelogon_rescue_installed }
              : {}),
            apollo_running: Boolean(devObj.apollo_running),
            active_session_count: Number(devObj.active_session_count ?? 0),
            active_sessions: Array.isArray(devObj.active_sessions) ? devObj.active_sessions : [],
            uac_service_installed: Boolean(devObj.uac_service_installed),
            sudovda_installed: Boolean(devObj.sudovda_installed),
            ...(typeof devObj.display_name === "string" ? { display_name: devObj.display_name } : {}),
            ...(typeof devObj.privacy_supported === "boolean" ? { privacy_supported: devObj.privacy_supported } : {}),
            ...(Array.isArray(devObj.privacy_modes) ? { privacy_modes: devObj.privacy_modes } : {}),
            ...(typeof devObj.privacy_active === "boolean" ? { privacy_active: devObj.privacy_active } : {}),
            ...(typeof devObj.privacy_mode === "string" ? { privacy_mode: devObj.privacy_mode } : {}),
            ...(devObj.privacy_warning !== undefined ? { privacy_warning: devObj.privacy_warning } : {}),
            ...(typeof devObj.exec_supported === "boolean" ? { exec_supported: devObj.exec_supported } : {}),
            ...(typeof devObj.terminal_supported === "boolean" ? { terminal_supported: devObj.terminal_supported } : {}),
            ...(typeof devObj.os_shell === "string" ? { os_shell: devObj.os_shell } : {}),
            ...(typeof devObj.ssh_supported === "boolean" ? { ssh_supported: devObj.ssh_supported } : {}),
            ...(Number.isFinite(Number(devObj.ssh_port)) && Number(devObj.ssh_port) > 0 ? { ssh_port: Math.floor(Number(devObj.ssh_port)) } : {}),
            ...(typeof devObj.ssh_user === "string" ? { ssh_user: devObj.ssh_user } : {}),
            ...(devObj.wallpaper_etag !== undefined ? { wallpaper_etag: devObj.wallpaper_etag } : {}),
            ...(devObj.wallpaper_mime !== undefined ? { wallpaper_mime: devObj.wallpaper_mime } : {}),
            ...(Number.isFinite(Number(devObj.wallpaper_bytes)) ? { wallpaper_bytes: Number(devObj.wallpaper_bytes) } : {}),
            ...(Number.isFinite(remoteUpdatedAtMs) && remoteUpdatedAtMs > 0 ? { remote_updated_at_ms: remoteUpdatedAtMs } : {}),
          });
          if (prevWasRescue && !nextIsRescue && !this.#lockscreenRescue) {
            void this.reconcileFromPeer(peer.machine_id, { force: true }).catch(() => {});
          }
          refreshed += 1;
        }
      })
    );
    return refreshed;
  }

  getRemotePeer(identifier) {
    const key = String(identifier ?? "").trim();
    if (!key || key === this.#pool.machineId || key === this.#pool.peerId) return null;
    const direct = this.#remotePeers.get(key);
    if (direct) return direct;
    for (const peer of this.#remotePeers.values()) {
      if (peer.device_id === key || peer.peer_id === key || peer.machine_id === key) {
        return peer;
      }
    }
    return null;
  }

  isPeerOnline(peer) {
    if (!peer) return false;
    return peer.online !== false && Date.now() - Number(peer.last_seen_at_ms ?? 0) <= PEER_ONLINE_TTL_MS;
  }

  listRemoteDevices() {
    const nowMs = Date.now();
    const out = [];
    for (const peer of this.#remotePeers.values()) {
      const online = peer.online !== false && nowMs - Number(peer.last_seen_at_ms ?? 0) <= PEER_ONLINE_TTL_MS;
      out.push({
        device_id: peer.device_id,
        machine_id: peer.machine_id,
        peer_id: peer.peer_id,
        display_name: peer.display_name || formatFriendlyMachineLabel(peer.machine_id),
        rpc_entity: peer.rpc_entity || getMachineRpcEntity(peer.machine_id),
        hostname: peer.hostname,
        os: peer.os,
        online,
        lockscreen_rescue: Boolean(peer.lockscreen_rescue),
        ...(typeof peer.prelogon_rescue_installed === "boolean"
          ? { prelogon_rescue_installed: peer.prelogon_rescue_installed }
          : {}),
        remote_ready: Boolean(peer.remote_ready),
        apollo_installed: Boolean(peer.apollo_installed),
        apollo_running: Boolean(peer.apollo_running),
        apollo_ports: peer.apollo_ports,
        uac_service_installed: Boolean(peer.uac_service_installed),
        sudovda_installed: Boolean(peer.sudovda_installed),
        privacy_supported: Boolean(peer.privacy_supported),
        privacy_modes: Array.isArray(peer.privacy_modes) ? peer.privacy_modes : [],
        privacy_active: Boolean(peer.privacy_active),
        privacy_mode: String(peer.privacy_mode || "none"),
        privacy_warning: typeof peer.privacy_warning === "string" ? peer.privacy_warning : null,
        exec_supported: Boolean(peer.exec_supported),
        terminal_supported: Boolean(peer.terminal_supported),
        os_shell: String(peer.os_shell || ""),
        ssh_supported: Boolean(peer.ssh_supported),
        ssh_port: Number(peer.ssh_port ?? 22) || 22,
        ssh_user: String(peer.ssh_user || ""),
        gpus: peer.gpus,
        gpu_encoders: peer.gpu_encoders,
        displays: peer.displays,
        lan_ips: peer.lan_ips,
        relay_nodes: peer.relay_nodes,
        active_session_count: peer.active_session_count,
        active_sessions: peer.active_sessions,
        wallpaper_etag: peer.wallpaper_etag,
        wallpaper_mime: peer.wallpaper_mime,
        wallpaper_bytes: peer.wallpaper_bytes,
        wallpaper_url: peer.wallpaper_url,
      });
    }
    out.sort((a, b) => a.machine_id.localeCompare(b.machine_id));
    return out;
  }

  async callPeerRpc(
    targetMachineId,
    { method = "GET", path: reqPath = "/api/v1/health", query = {}, body = null, timeoutMs, skipUnseenCap = false } = {}
  ) {
    const mId = String(targetMachineId ?? "").trim();
    if (!mId || mId === this.#pool.machineId) {
      throw createRelayError("REMOTE_INVALID", "Peer RPC target must be a remote machine_id");
    }
    const knownPeer = this.getRemotePeer(mId);
    if (knownPeer && knownPeer.online === false) {
      throw createRelayError(
        "SOURCE_MACHINE_OFFLINE",
        `来源设备（${formatFriendlyMachineLabel(mId, knownPeer.display_name)}）当前离线，上线后可自动拉取`,
        { source_machine: mId }
      );
    }
    if (!this.#rpcClient || this.#pool.getAuthenticatedNodeIds().length === 0) {
      throw createRelayError(
        "SOURCE_MACHINE_OFFLINE",
        `来源设备（${formatFriendlyMachineLabel(mId, knownPeer?.display_name)}）当前离线，上线后可自动拉取`,
        { source_machine: mId }
      );
    }
    if (
      typeof this.#pool.hasAuthoritativeCloudPresence === "function" &&
      this.#pool.hasAuthoritativeCloudPresence()
    ) {
      const snap = this.#pool.getOnlinePresenceSnapshot?.();
      const onlineMachines = Array.isArray(snap?.online_machines) ? snap.online_machines : null;
      if (onlineMachines && !onlineMachines.includes(mId)) {
        throw createRelayError(
          "SOURCE_MACHINE_OFFLINE",
          `来源设备（${formatFriendlyMachineLabel(mId, knownPeer?.display_name)}）当前离线，上线后可自动拉取`,
          { source_machine: mId }
        );
      }
    }
    const targetRpcEntity = getMachineRpcEntity(mId);
    const requestedTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : this.#peerRpcTimeoutMs;
    const effectiveTimeout =
      skipUnseenCap || (knownPeer && this.isPeerOnline(knownPeer))
        ? requestedTimeout
        : Math.min(requestedTimeout, 6_000);
    try {
      return await this.#rpcClient.request({
        method,
        path: reqPath,
        query,
        body,
        timeoutMs: effectiveTimeout,
        rpcEntity: targetRpcEntity,
        fanoutAllNodes: false,
      });
    } catch (err) {
      if (err?.code === "RPC_TIMEOUT") {
        const peer = this.getRemotePeer(mId);
        if (!this.isPeerOnline(peer)) {
          throw createRelayError(
            "SOURCE_MACHINE_OFFLINE",
            `来源设备（${formatFriendlyMachineLabel(mId, peer?.display_name || knownPeer?.display_name)}）当前离线，上线后可自动拉取`,
            { source_machine: mId }
          );
        }
        throw createRelayError("PEER_RPC_TIMEOUT", `对端设备（${formatFriendlyMachineLabel(mId, peer?.display_name || knownPeer?.display_name)}）响应超时`, {
          source_machine: mId,
        });
      }
      throw err;
    }
  }

  collectRemoteTransferCatalog() {
    const byFileId = new Map();

    // 1. Seed from persisted peer snapshot extras (covers items older than 7-day cloud ring window)
    for (const [fid, item] of this.#remoteCatalogExtras.entries()) {
      if (!fid || this.#pool.isTransferFileTombstoned(fid)) continue;
      if (item.source_machine === this.#pool.machineId) continue;
      byFileId.set(fid, { ...item });
    }

    // 2. Overlay fresh P_owner `owner:transfer` envelopes (most authoritative & real-time)
    const transferMessages = this.#pool.queryMessages({
      targetEntity: TRANSFER_ENTITY_ID,
      matchLogicalEntity: true,
      excludeSystemControl: true,
      includeStates: false,
      limit: 400,
      order: "desc",
      latest: true,
    });
    for (const m of transferMessages) {
      const atts = Array.isArray(m.payload?.meta?.attachments) ? m.payload.meta.attachments : [];
      for (const a of atts) {
        const fid = typeof a?.file_id === "string" ? a.file_id.trim() : "";
        if (!fid || this.#pool.isTransferFileTombstoned(fid)) continue;
        const sourceMachine = String(a.source_machine || m.from_machine || this.#pool.machineId);
        const sourcePeer = String(a.source_peer || m.from_peer || "");
        const prev = byFileId.get(fid);
        byFileId.set(fid, {
          file_id: fid,
          msg_id: m.msg_id,
          name: sanitizeSafeFileName(a.name || prev?.name || "transfer.bin", "transfer.bin"),
          bytes: Number(a.bytes ?? prev?.bytes ?? 0),
          mime_type: String(a.mime_type || prev?.mime_type || "application/octet-stream"),
          sha256: typeof a.sha256 === "string" ? a.sha256.toLowerCase() : prev?.sha256 || "",
          created_at_ms: Number(a.created_at_ms ?? m.created_at_ms ?? prev?.created_at_ms ?? Date.now()),
          source_machine: sourceMachine,
          source_peer: sourcePeer,
          has_thumb: Boolean(a.has_thumb || prev?.has_thumb),
        });
      }
    }
    return byFileId;
  }

  async broadcastTransferThumb(fileId, rawBuf, mimeType) {
    if (this.#closed || !this.#ownerSyncEntity || !this.#authToken) return false;
    if (!Buffer.isBuffer(rawBuf) || rawBuf.length === 0 || rawBuf.length > MAX_SYNC_THUMB_BYTES) return false;
    if (this.#pool.getAuthenticatedNodeIds().length === 0) return false;

    const updatedAtMs = Date.now();
    const digest = sha256Hex(rawBuf);
    const msgId = `msg_thumb_${sha256Hex(`${fileId}:${digest}`).slice(0, 28)}`;
    const syncProofV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_THUMB_SYNC, fileId, String(updatedAtMs), {
      mime_type: mimeType,
      sha256: digest,
    });
    // Send first; mark sender's ignored_ephemeral_ids on confirmed cloud accept so RangeSync never pulls it back.
    try {
      await this.#pool.sendMessage({
        targetEntity: CATLINK_PEER_SYNC_ENTITY,
        originKind: ORIGIN_KINDS.HUMAN_OWNER,
        msgId,
        dedupeKey: `thumb-sync:${fileId}:${digest.slice(0, 16)}`,
        ttlSec: THUMB_SYNC_CLOUD_TTL_SEC,
        ephemeral: true,
        fanoutAllNodes: true,
        payload: {
          op: CATLINK_OP_THUMB_SYNC,
          source: this.#pool.peerId,
          recipients: [CATLINK_PEER_SYNC_ENTITY],
          body: rawBuf.toString("base64"),
          meta: {
            file_id: fileId,
            mime_type: mimeType,
            sha256: digest,
            updated_at_ms: updatedAtMs,
            sync_proof: syncProofV2,
            sync_proof_v2: syncProofV2,
          },
        },
      });
      try {
        this.#pool.ringStore?.markIgnoredEphemeralBatch?.([msgId], updatedAtMs);
      } catch {}
      return true;
    } catch {
      return false;
    }
  }

  async ingestTransferThumb({ fileId, dataB64, mimeType, expectedSha256 }) {
    if (this.#lockscreenRescue || this.#closed || this.#pool.ringStore?.isClosed) return false;
    if (!fileId || typeof dataB64 !== "string") return "invalid";
    if (this.#pool.isTransferFileTombstoned(fileId)) return "tombstoned";
    const rawBuf = Buffer.from(dataB64.replace(/\s+/g, ""), "base64");
    if (rawBuf.length === 0 || rawBuf.length > MAX_CHAT_THUMB_BYTES) return "invalid";
    if (expectedSha256 && sha256Hex(rawBuf) !== expectedSha256.toLowerCase()) return "invalid";
    try {
      await this.#mediaStore.storeChatThumb(fileId, rawBuf, mimeType);
      return true;
    } catch {
      return false;
    }
  }

  async broadcastTransferDelete(fileId, deletedAtMs = Date.now()) {
    const fid = String(fileId ?? "").trim();
    if (!fid) return false;
    const ts = Number.isFinite(Number(deletedAtMs)) && Number(deletedAtMs) > 0 ? Math.floor(Number(deletedAtMs)) : Date.now();
    this.#pool.upsertTransferTombstone(fid, ts, this.#pool.machineId);
    if (this.#remoteCatalogExtras.delete(fid)) {
      this.#persistRemoteCatalog();
    }
    this.#broadcastWs(
      {
        type: "transfer_item_deleted",
        data: { file_id: fid, deleted_at_ms: ts, source_machine: this.#pool.machineId },
      },
      null
    );

    if (this.#ownerSyncEntity && this.#authToken) {
      const syncProofV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_TRANSFER_DELETE, fid, String(ts), {
        source_machine: this.#pool.machineId,
      });
      const payload = {
        op: CATLINK_OP_TRANSFER_DELETE,
        source: this.#pool.peerId,
        recipients: [this.#ownerSyncEntity],
        body: "",
        meta: {
          file_id: fid,
          deleted_at_ms: ts,
          source_machine: this.#pool.machineId,
          conversation_entity: TRANSFER_TOMBSTONE_ENTITY_ID,
          sync_proof: syncProofV2,
          sync_proof_v2: syncProofV2,
        },
      };
      const dedupeKey = `transfer-del:${fid}`;
      const msgId = `msg_tdel_${sha256Hex(fid).slice(0, 28)}`;
      // 1. Persist durable tombstone on Bridge-only channel `L_catlink_owner_sync` (full 7d RangeSync
      //    without ever creating a ghost conversation in existing v0.4.4/v0.4.5 mobile P_owner clients).
      if (this.#pool.getAuthenticatedNodeIds().length > 0) {
        await this.#pool
          .sendMessage({
            targetEntity: CATLINK_PEER_SYNC_ENTITY,
            logicalEntity: TRANSFER_TOMBSTONE_ENTITY_ID,
            originKind: ORIGIN_KINDS.HUMAN_OWNER,
            dedupeKey,
            msgId,
            fanoutAllNodes: true,
            payload,
          })
          .catch(() => {});
        // 2. Also send a transient SYSTEM_CONTROL notification on P_owner for real-time mobile clients
        //    (silently ignored by legacy v0.4.4/v0.4.5 mobile clients, zero ghost session).
        void this.#pool
          .sendMessage({
            targetEntity: this.#ownerSyncEntity,
            originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
            dedupeKey: `transfer-del-ctl:${fid}:${ts}`,
            fanoutAllNodes: true,
            payload,
          })
          .catch(() => {});
      } else {
        this.#pool.storeLocalMessage({
          targetEntity: CATLINK_PEER_SYNC_ENTITY,
          logicalEntity: TRANSFER_TOMBSTONE_ENTITY_ID,
          originKind: ORIGIN_KINDS.HUMAN_OWNER,
          dedupeKey,
          msgId,
          payload,
          createdAtMs: ts,
        });
      }
    }
    return true;
  }

  async ingestTransferDelete({ fileId, deletedAtMs, sourceMachine = "", emitWs = true }) {
    if (this.#lockscreenRescue) return false;
    const fid = String(fileId ?? "").trim();
    if (!fid) return false;
    const alreadyTombstoned = this.#pool.isTransferFileTombstoned(fid);
    this.#pool.upsertTransferTombstone(fid, deletedAtMs, sourceMachine);
    if (this.#remoteCatalogExtras.delete(fid)) {
      this.#persistRemoteCatalog();
    }
    const localFile = this.#mediaStore.getUploadedFile(fid);
    if (localFile && normalizeUploadScope(localFile.scope) === "transfer" && !this.#mediaStore.isUploadPinned(fid)) {
      await this.#mediaStore.deleteUploadedFile(fid).catch(() => {});
    }
    const localThumb = this.#mediaStore.getChatThumb(fid);
    if (localThumb) {
      this.#mediaStore.dropStaleThumb(fid);
      await fs.unlink(localThumb.filePath).catch(() => {});
    }
    if (emitWs && !alreadyTombstoned) {
      this.#broadcastWs(
        {
          type: "transfer_item_deleted",
          data: { file_id: fid, deleted_at_ms: deletedAtMs, source_machine: sourceMachine || "remote" },
        },
        null
      );
    }
    return true;
  }

  #lanNegCacheKey(machineId, ip, port, certSha256) {
    return `${String(machineId || "")}|${String(ip || "")}:${Number(port || 0)}|${String(certSha256 || "").toLowerCase()}`;
  }

  #syncLocalLanFingerprint() {
    if (!this.#lanTlsInfoProvider) return;
    let info = null;
    try {
      info = this.#lanTlsInfoProvider();
    } catch {
      return;
    }
    const ips = Array.isArray(info?.lan_ips)
      ? [...new Set(info.lan_ips.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()))].sort()
      : [];
    const sig = ips.join(",");
    if (this.#lastLocalLanIpsSig !== null && this.#lastLocalLanIpsSig !== sig) {
      // Local network changed (e.g. moved back onto same Wi-Fi): invalidate stale LAN negative cache immediately
      this.#lanUnreachableUntil.clear();
    }
    this.#lastLocalLanIpsSig = sig;
  }

  #clearLanUnreachableForMachine(machineId) {
    const prefix = `${String(machineId || "")}|`;
    for (const key of this.#lanUnreachableUntil.keys()) {
      if (key.startsWith(prefix)) {
        this.#lanUnreachableUntil.delete(key);
      }
    }
    this.#preferredLanIpByMachine.delete(String(machineId || ""));
  }

  #isLanUnreachableError(err) {
    if (this.#closed || !err) return false;
    const code = typeof err.code === "string" ? err.code : "";
    if (code && LAN_UNREACHABLE_ERROR_CODES.has(code)) return true;
    const causeCode = typeof err.cause?.code === "string" ? err.cause.code : "";
    if (causeCode && LAN_UNREACHABLE_ERROR_CODES.has(causeCode)) return true;
    return false;
  }

  #markLanEndpointUnreachable(machineId, ip, port, certSha256) {
    if (this.#closed || this.#lanUnreachableCooldownMs <= 0 || !machineId || !ip) return;
    const key = this.#lanNegCacheKey(machineId, ip, port, certSha256);
    const expiresAtMs = Date.now() + this.#lanUnreachableCooldownMs;
    this.#lanUnreachableUntil.delete(key);
    this.#lanUnreachableUntil.set(key, expiresAtMs);
    while (this.#lanUnreachableUntil.size > MAX_LAN_NEG_CACHE_ENTRIES) {
      const oldest = this.#lanUnreachableUntil.keys().next().value;
      if (oldest === undefined) break;
      this.#lanUnreachableUntil.delete(oldest);
    }
    if (this.#preferredLanIpByMachine.get(machineId) === ip) {
      this.#preferredLanIpByMachine.delete(machineId);
    }
  }

  #markLanEndpointReachable(machineId, ip, port, certSha256) {
    if (!machineId || !ip) return;
    this.#lanUnreachableUntil.delete(this.#lanNegCacheKey(machineId, ip, port, certSha256));
    this.#preferredLanIpByMachine.set(machineId, ip);
  }

  #getCandidateLanIps(peer) {
    if (!peer || peer.lan_tls_port <= 0 || !peer.lan_cert_sha256 || !Array.isArray(peer.lan_ips) || peer.lan_ips.length === 0) {
      return [];
    }
    this.#syncLocalLanFingerprint();
    const nowMs = Date.now();
    const preferred = this.#preferredLanIpByMachine.get(peer.machine_id) ?? "";
    const active = [];
    for (const ip of peer.lan_ips) {
      const key = this.#lanNegCacheKey(peer.machine_id, ip, peer.lan_tls_port, peer.lan_cert_sha256);
      const exp = this.#lanUnreachableUntil.get(key);
      if (exp !== undefined) {
        if (nowMs < exp) continue;
        this.#lanUnreachableUntil.delete(key);
      }
      active.push(ip);
    }
    if (preferred && active.length > 1) {
      const idx = active.indexOf(preferred);
      if (idx > 0) {
        active.splice(idx, 1);
        active.unshift(preferred);
      }
    }
    return active;
  }

  getLanReachabilityDiagnostics() {
    const nowMs = Date.now();
    const unreachable = [];
    for (const [key, exp] of this.#lanUnreachableUntil.entries()) {
      if (nowMs >= exp) {
        this.#lanUnreachableUntil.delete(key);
        continue;
      }
      const [machineId, addr] = key.split("|");
      unreachable.push({
        machine_id: machineId,
        addr,
        remaining_ms: Math.max(0, exp - nowMs),
      });
    }
    return {
      cooldown_ms: this.#lanUnreachableCooldownMs,
      handshake_timeout_ms: this.#lanHandshakeTimeoutMs,
      unreachable,
      preferred_lan_ips: Object.fromEntries(this.#preferredLanIpByMachine.entries()),
    };
  }

  async #pinnedLanHttpsGet({
    ip,
    port,
    certSha256,
    peerMachineId = "",
    reqPath,
    method = "GET",
    requestBodyBuf = null,
    contentType = null,
    extraHeaders = null,
    maxBytes,
    writeToPath = null,
    idleTimeoutMs = LAN_FETCH_TIMEOUT_MS,
    totalTimeoutMs = 0,
  }) {
    const localLanInfo = this.#lanTlsInfoProvider ? this.#lanTlsInfoProvider() : null;
    if (!isValidPrivateLanIpv4(ip, { allowLoopback: Boolean(localLanInfo?.is_loopback) })) {
      throw createRelayError("LAN_IP_FORBIDDEN", `Refusing non-private LAN target IP: ${ip}`);
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw createRelayError("LAN_PORT_INVALID", `Invalid LAN TLS port: ${port}`);
    }
    const effectiveIdleMs = Math.max(250, Number(idleTimeoutMs) || LAN_FETCH_TIMEOUT_MS);
    const handshakeTimeoutMs = Math.max(150, Math.min(effectiveIdleMs, this.#lanHandshakeTimeoutMs));
    const effectiveTotalMs = Number(totalTimeoutMs) > 0 ? Math.max(effectiveIdleMs + 250, Number(totalTimeoutMs)) : 0;

    try {
      const result = await new Promise((resolve, reject) => {
      let settled = false;
      let writeStream = null;
      let req = null;
      let totalTimer = null;
      let pendingSock = null;
      const cleanupReq = () => {
        if (totalTimer) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
        if (req) this.#activeLanRequests.delete(req);
      };
      const doneErr = (err) => {
        if (settled) return;
        settled = true;
        cleanupReq();
        if (req && !req.destroyed) {
          try { req.destroy(); } catch {}
        }
        if (pendingSock && !pendingSock.destroyed) {
          pendingSock.on("error", () => {});
          try { pendingSock.destroy(); } catch {}
        }
        if (writeStream && !writeStream.closed && !writeStream.destroyed) {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            reject(err);
          };
          const fallbackTimer = setTimeout(finish, 500);
          fallbackTimer.unref?.();
          writeStream.once("close", () => {
            clearTimeout(fallbackTimer);
            finish();
          });
          try { writeStream.destroy(); } catch { finish(); }
        } else {
          try { writeStream?.destroy(); } catch {}
          reject(err);
        }
      };

      // Disable global Keep-Alive pool and verify leaf cert SHA-256 strictly BEFORE handing socket to https.request.
      // CRITICAL: Do NOT return `sock` synchronously from createConnection (returning sock causes http.Agent to
      // bind the socket immediately before secureConnect, racing cert verification and breaking req.timeout).
      const pinnedAgent = new https.Agent({ keepAlive: false });
      pinnedAgent.createConnection = (_options, cb) => {
        const sock = tls.connect({
          host: ip,
          port,
          rejectUnauthorized: false,
          servername: "catlink-lan.internal",
          minVersion: "TLSv1.2",
        });
        pendingSock = sock;
        this.#activeLanSockets.add(sock);
        sock.once("close", () => this.#activeLanSockets.delete(sock));
        sock.unref?.();
        let handedOff = false;
        let hsTimer = null;
        const clearHs = () => {
          if (hsTimer) {
            clearTimeout(hsTimer);
            hsTimer = null;
          }
          sock.off("error", failConnect);
          sock.off("close", onEarlyClose);
          sock.off("end", onEarlyClose);
        };
        const failConnect = (err) => {
          if (handedOff) return;
          handedOff = true;
          clearHs();
          sock.on("error", () => {});
          try { sock.destroy(); } catch {}
          cb(err);
        };
        const onEarlyClose = () => {
          failConnect(createRelayError("LAN_TLS_CLOSED", "LAN TLS socket closed before handshake completed"));
        };
        hsTimer = setTimeout(() => {
          failConnect(createRelayError("LAN_HANDSHAKE_TIMEOUT", "LAN TLS handshake timed out"));
        }, handshakeTimeoutMs);
        hsTimer.unref?.();
        sock.once("error", failConnect);
        sock.once("close", onEarlyClose);
        sock.once("end", onEarlyClose);
        sock.once("secureConnect", () => {
          if (handedOff) return;
          let actualFp = "";
          try {
            const peerCert = sock.getPeerCertificate?.(false);
            actualFp = Buffer.isBuffer(peerCert?.raw) && peerCert.raw.length > 0
              ? crypto.createHash("sha256").update(peerCert.raw).digest("hex")
              : typeof peerCert?.fingerprint256 === "string"
                ? peerCert.fingerprint256.replace(/:/g, "").toLowerCase()
                : "";
          } catch (certErr) {
            failConnect(createRelayError("LAN_CERT_PIN_MISMATCH", `Peer LAN TLS cert inspection failed: ${certErr?.message ?? certErr}`));
            return;
          }
          if (!actualFp || !timingSafeHexEqual(actualFp, certSha256)) {
            failConnect(createRelayError("LAN_CERT_PIN_MISMATCH", "Peer LAN TLS certificate fingerprint mismatch"));
            return;
          }
          handedOff = true;
          pendingSock = null;
          clearHs();
          cb(null, sock);
        });
        return undefined;
      };

      const reqHeaders = {
        Authorization: `Bearer ${this.#authToken}`,
        Connection: "close",
        ...(extraHeaders && typeof extraHeaders === "object" ? extraHeaders : {}),
      };
      if (Buffer.isBuffer(requestBodyBuf)) {
        reqHeaders["Content-Length"] = String(requestBodyBuf.length);
        if (contentType) reqHeaders["Content-Type"] = contentType;
      }

      req = https.request(
        {
          host: ip,
          port,
          path: reqPath,
          method: String(method || "GET").toUpperCase(),
          agent: pinnedAgent,
          headers: reqHeaders,
          timeout: effectiveIdleMs,
        },
        (res) => {
          const status = res.statusCode ?? 500;
          const respHeaders = res.headers ?? {};
          const resContentType = String(respHeaders["content-type"] ?? "");
          const etag = typeof respHeaders.etag === "string" ? respHeaders.etag : null;
          if (status !== 200) {
            const errChunks = [];
            let errBytes = 0;
            res.on("data", (c) => {
              errBytes += c.length;
              if (errBytes <= 16_384) errChunks.push(c);
            });
            res.on("end", () => {
              if (settled) return;
              settled = true;
              cleanupReq();
              resolve({ status, contentType: resContentType, etag, headers: respHeaders, bodyBuf: Buffer.concat(errChunks), bytes: errBytes, sha256: "" });
            });
            res.on("aborted", () => doneErr(createRelayError("LAN_FETCH_ABORTED", "Remote LAN response aborted")));
            res.on("close", () => {
              if (!settled && !res.complete) {
                doneErr(createRelayError("LAN_FETCH_ABORTED", "Remote LAN response closed prematurely"));
              }
            });
            res.on("error", doneErr);
            return;
          }

          const hash = crypto.createHash("sha256");
          let totalBytes = 0;
          const chunks = writeToPath ? null : [];
          if (writeToPath) {
            writeStream = fsSync.createWriteStream(writeToPath, { flags: "wx" });
            writeStream.on("error", doneErr);
          }

          res.on("data", (chunk) => {
            if (settled) return;
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
              res.destroy();
              doneErr(createRelayError("FILE_TOO_LARGE", `Remote LAN file exceeds limit (${maxBytes} bytes)`));
              return;
            }
            hash.update(chunk);
            if (writeStream) {
              if (!writeStream.write(chunk)) {
                res.pause();
                writeStream.once("drain", () => { if (!settled) res.resume(); });
              }
            } else {
              chunks.push(chunk);
            }
          });
          res.on("aborted", () => doneErr(createRelayError("LAN_FETCH_ABORTED", "Remote LAN file stream aborted")));
          res.on("close", () => {
            if (!settled && !res.complete) {
              doneErr(createRelayError("LAN_FETCH_ABORTED", "Remote LAN file stream closed before completion"));
            }
          });
          res.on("error", doneErr);
          res.on("end", () => {
            if (settled) return;
            if (!res.complete) {
              doneErr(createRelayError("LAN_FETCH_ABORTED", "Remote LAN file stream truncated"));
              return;
            }
            // All network bytes received; disarm totalTimer before flushing disk stream
            if (totalTimer) {
              clearTimeout(totalTimer);
              totalTimer = null;
            }
            const digest = hash.digest("hex");
            if (writeStream) {
              writeStream.once("close", () => {
                if (settled) return;
                settled = true;
                cleanupReq();
                resolve({ status: 200, contentType: resContentType, etag, headers: respHeaders, bodyBuf: null, bytes: totalBytes, sha256: digest });
              });
              writeStream.end();
            } else {
              settled = true;
              cleanupReq();
              resolve({ status: 200, contentType: resContentType, etag, headers: respHeaders, bodyBuf: Buffer.concat(chunks, totalBytes), bytes: totalBytes, sha256: digest });
            }
          });
        }
      );

      this.#activeLanRequests.add(req);
      if (effectiveTotalMs > 0) {
        totalTimer = setTimeout(() => {
          const timeoutErr = createRelayError("LAN_FETCH_TIMEOUT", `LAN peer fetch exceeded total timeout (${effectiveTotalMs}ms)`);
          try { req.destroy(timeoutErr); } catch {}
          doneErr(timeoutErr);
        }, effectiveTotalMs);
        totalTimer.unref?.();
      }
      req.on("timeout", () => {
        req.destroy(createRelayError("LAN_FETCH_TIMEOUT", "LAN peer fetch timed out"));
      });
      req.on("error", doneErr);
      if (Buffer.isBuffer(requestBodyBuf)) {
        req.end(requestBodyBuf);
      } else {
        req.end();
      }
    });
      if (peerMachineId) {
        this.#markLanEndpointReachable(peerMachineId, ip, port, certSha256);
      }
      return result;
    } catch (err) {
      if (peerMachineId && this.#isLanUnreachableError(err)) {
        this.#markLanEndpointUnreachable(peerMachineId, ip, port, certSha256);
      }
      throw err;
    }
  }

  /**
   * Fetches raw clipboard image bytes from an online remote peer.
   * Prefers direct pinned LAN TLS binary transfer (supports up to 8 MiB screenshots with zero base64 bloat),
   * falling back to directed cloud RPC (`include_image=1`) for <= 1.2 MiB screenshots over WAN.
   */
  async fetchRemoteClipboardImage(identifier, { timeoutMs = 8_000, maxBytes = 8 * 1024 * 1024 } = {}) {
    const peer = this.getRemotePeer(identifier);
    if (!peer || !this.isPeerOnline(peer)) return null;
    const budgetMs = Math.max(1_000, Math.min(20_000, Number(timeoutMs) || 8_000));

    const clipLanIps = this.#getCandidateLanIps(peer);
    if (clipLanIps.length > 0) {
      for (const ip of clipLanIps) {
        try {
          const res = await this.#pinnedLanHttpsGet({
            ip,
            port: peer.lan_tls_port,
            certSha256: peer.lan_cert_sha256,
            peerMachineId: peer.machine_id,
            reqPath: `/api/v1/remote/clipboard/image?device_id=${encodeURIComponent(peer.device_id)}&direct_only=1`,
            maxBytes,
            idleTimeoutMs: Math.min(budgetMs, 5_000),
            totalTimeoutMs: budgetMs,
          });
          if (res.status === 200 && res.bodyBuf && res.bodyBuf.length > 0) {
            return {
              buf: res.bodyBuf,
              mime: (res.contentType || "image/png").split(";")[0].trim() || "image/png",
              etag: res.etag ? res.etag.replace(/^"|"$/g, "") : res.sha256,
              sha256: String(res.headers?.["x-clipboard-sha256"] || res.sha256 || ""),
              seq: Number(res.headers?.["x-clipboard-seq"] ?? 0) || 0,
              origin_device_id: String(res.headers?.["x-clipboard-origin"] || peer.device_id),
              width: Number(res.headers?.["x-clipboard-width"] ?? 0) || null,
              height: Number(res.headers?.["x-clipboard-height"] ?? 0) || null,
              transport: "lan_tls",
            };
          }
          if (res.status === 404) return null;
        } catch {
          // Fall through to next LAN IP or cloud RPC
        }
      }
    }

    if (this.#pool.getAuthenticatedNodeIds().length > 0) {
      try {
        const rpcRes = await this.callPeerRpc(peer.machine_id, {
          method: "GET",
          path: "/api/v1/remote/clipboard",
          query: { device_id: peer.device_id, direct_only: "1", include_image: "1" },
          timeoutMs: budgetMs,
        });
        if (
          rpcRes?.status === 200 &&
          rpcRes.body?.data?.kind === "image" &&
          typeof rpcRes.body.data.image_b64 === "string" &&
          rpcRes.body.data.image_b64
        ) {
          const buf = Buffer.from(rpcRes.body.data.image_b64, "base64");
          if (buf.length > 0 && buf.length <= maxBytes) {
            return {
              buf,
              mime: rpcRes.body.data.mime || "image/png",
              etag: rpcRes.body.data.sha256 || sha256Hex(buf),
              sha256: rpcRes.body.data.sha256 || sha256Hex(buf),
              seq: Number(rpcRes.body.data.seq ?? 0) || 0,
              origin_device_id: rpcRes.body.data.origin_device_id || peer.device_id,
              width: rpcRes.body.data.width ?? null,
              height: rpcRes.body.data.height ?? null,
              transport: "cloud_rpc",
            };
          }
        }
      } catch {}
    }
    return null;
  }

  /**
   * Pushes a clipboard image (up to 8 MiB) to an online remote peer.
   * Uses direct pinned LAN TLS binary POST first (sub-50ms for 4K PNGs), falling back to
   * directed cloud RPC JSON base64 when image <= 1.2 MiB and LAN is unreachable.
   */
  async pushRemoteClipboardImage(
    identifier,
    { buf, mime = "image/png", originDeviceId = "remote_client", sha256 = "", timeoutMs = 10_000 } = {}
  ) {
    const peer = this.getRemotePeer(identifier);
    if (!peer || !this.isPeerOnline(peer)) {
      return {
        status: 503,
        body: { ok: false, error_code: "SOURCE_MACHINE_OFFLINE", error_message: `Remote peer ${identifier} is offline` },
      };
    }
    const budgetMs = Math.max(1_500, Math.min(25_000, Number(timeoutMs) || 10_000));

    const pushLanIps = this.#getCandidateLanIps(peer);
    if (pushLanIps.length > 0) {
      const qs = new URLSearchParams({
        device_id: peer.device_id,
        direct_only: "1",
        origin_device_id: String(originDeviceId || "remote_client"),
      });
      for (const ip of pushLanIps) {
        try {
          const res = await this.#pinnedLanHttpsGet({
            ip,
            port: peer.lan_tls_port,
            certSha256: peer.lan_cert_sha256,
            peerMachineId: peer.machine_id,
            reqPath: `/api/v1/remote/clipboard/image?${qs.toString()}`,
            method: "POST",
            requestBodyBuf: buf,
            contentType: mime,
            extraHeaders: sha256 ? { "X-Clipboard-Sha256": sha256 } : null,
            maxBytes: 256 * 1024,
            idleTimeoutMs: Math.min(budgetMs, 6_000),
            totalTimeoutMs: budgetMs,
          });
          if (res.bodyBuf && res.bodyBuf.length > 0) {
            try {
              const parsed = JSON.parse(res.bodyBuf.toString("utf8"));
              return { status: res.status, body: parsed };
            } catch {}
          }
          if (res.status >= 400 && res.status < 500) {
            return {
              status: res.status,
              body: { ok: false, error_code: "REMOTE_CLIPBOARD_REJECTED", error_message: `Peer returned HTTP ${res.status}` },
            };
          }
        } catch {
          // Fall through to next LAN IP or cloud RPC
        }
      }
    }

    // Cloud RPC fallback (bounded by 1.2 MiB raw -> ~1.6 MiB base64 inside 2 MiB RPC cap)
    if (buf.length > 1_200 * 1024) {
      return {
        status: 413,
        body: {
          ok: false,
          error_code: "CLIPBOARD_TOO_LARGE",
          error_message: `Remote clipboard image (${buf.length} bytes) exceeds 1.2 MiB WAN cloud fallback cap (LAN peer unreachable)`,
        },
      };
    }
    return await this.callPeerRpc(peer.machine_id, {
      method: "POST",
      path: "/api/v1/remote/clipboard",
      body: {
        device_id: peer.device_id,
        kind: "image",
        mime,
        image_b64: buf.toString("base64"),
        origin_device_id: originDeviceId,
        ...(sha256 ? { sha256 } : {}),
        _proxied: true,
      },
      timeoutMs: budgetMs,
    });
  }

  #resolveRemoteFileMeta(fileId, { sourceMachineHint = "", variant = "original" } = {}) {
    const catalog = this.collectRemoteTransferCatalog();
    const transferMeta = catalog.get(fileId);
    if (transferMeta && transferMeta.source_machine) {
      if (transferMeta.source_machine === this.#pool.machineId) return null;
      return { ...transferMeta, scope: "transfer" };
    }
    // Fallback: look up recent mirrored conversation / owner_outbound attachments so cross-machine chat images never 404
    const recentMsgs = this.#pool.queryMessages({
      targetEntity: this.#ownerSyncEntity,
      matchLogicalEntity: false,
      excludeSystemControl: true,
      includeStates: false,
      limit: 800,
      order: "desc",
      latest: true,
    });
    for (const m of recentMsgs) {
      const atts = Array.isArray(m.payload?.meta?.attachments) ? m.payload.meta.attachments : [];
      for (const a of atts) {
        if (a?.file_id !== fileId) continue;
        const srcMachine = String(a.source_machine || m.from_machine || "");
        if (!srcMachine) continue;
        // Authoritatively belongs to this local machine (simply evicted locally) -> never fall through to sourceMachineHint!
        if (srcMachine === this.#pool.machineId) return null;
        const isTransfer = m.logical_entity === TRANSFER_ENTITY_ID || m.payload?.op === "owner_transfer";
        return {
          file_id: fileId,
          msg_id: m.msg_id,
          name: sanitizeSafeFileName(a.name || "attachment.bin", "attachment.bin"),
          bytes: Number(a.bytes ?? 0),
          mime_type: String(a.mime_type || "application/octet-stream"),
          sha256: typeof a.sha256 === "string" ? a.sha256.toLowerCase() : "",
          created_at_ms: Number(a.created_at_ms ?? m.created_at_ms ?? Date.now()),
          source_machine: srcMachine,
          source_peer: String(a.source_peer || m.from_peer || ""),
          has_thumb: Boolean(a.has_thumb),
          scope: isTransfer ? "transfer" : "upload",
        };
      }
    }
    const cleanHint = typeof sourceMachineHint === "string" ? sourceMachineHint.trim() : "";
    if (cleanHint && MACHINE_ID_HINT_RE.test(cleanHint) && cleanHint !== this.#pool.machineId) {
      return {
        file_id: fileId,
        msg_id: null,
        name: "attachment.bin",
        bytes: 0,
        mime_type: "application/octet-stream",
        sha256: "",
        created_at_ms: Date.now(),
        source_machine: cleanHint,
        source_peer: "",
        has_thumb: variant === "thumb",
        scope: "upload",
      };
    }
    return null;
  }

  #recordFileFetchTransport(fileId, transport) {
    this.#lastFileFetchTransport.delete(fileId);
    this.#lastFileFetchTransport.set(fileId, transport);
    while (this.#lastFileFetchTransport.size > MAX_TRANSPORT_HISTORY) {
      const oldest = this.#lastFileFetchTransport.keys().next().value;
      if (oldest === undefined) break;
      this.#lastFileFetchTransport.delete(oldest);
    }
  }

  /**
   * Transparently fetches a remote File Transfer Assistant or mirrored chat file (or thumbnail)
   * from its source Bridge with single-flight deduplication, SHA-256 verification, and local LRU caching.
   */
  async ensureRemoteTransferFile(fileId, { variant = "original", sourceMachineHint = "" } = {}) {
    const fid = String(fileId ?? "").trim();
    if (!fid || this.#closed || this.#pool.ringStore?.isClosed) return null;
    if (this.#pool.isTransferFileTombstoned(fid)) return null;

    if (variant === "thumb") {
      const existingThumb = this.#mediaStore.getChatThumb(fid);
      if (existingThumb) return existingThumb;
    } else {
      const existingFile = this.#mediaStore.getUploadedFile(fid);
      if (existingFile) return existingFile;
    }

    const meta = this.#resolveRemoteFileMeta(fid, { sourceMachineHint, variant });
    if (!meta || !meta.source_machine || meta.source_machine === this.#pool.machineId) {
      return null;
    }

    const flightKey = `${fid}:${variant}`;
    if (this.#inflightFileFetches.has(flightKey)) {
      return await this.#inflightFileFetches.get(flightKey);
    }

    const task = this.#fetchRemoteTransferFileInternal(fid, meta, variant);
    this.#inflightFileFetches.set(flightKey, task);
    try {
      return await task;
    } finally {
      if (this.#inflightFileFetches.get(flightKey) === task) {
        this.#inflightFileFetches.delete(flightKey);
      }
    }
  }

  #lastFileFetchTransport = new Map(); // fileId -> "lan_tls" | "cloud_rpc_inline" | "cloud_rpc_cbin"

  getLastFileFetchTransport(fileId) {
    return this.#lastFileFetchTransport.get(String(fileId ?? "")) ?? null;
  }

  async #fetchRemoteTransferFileInternal(fileId, meta, variant) {
    const sourceMachine = meta.source_machine;
    const targetScope = normalizeUploadScope(meta.scope || "transfer");
    const targetRoot = targetScope === "transfer" ? this.#mediaStore.transferRoot : this.#mediaStore.uploadRoot;
    const expectedSha = typeof meta.sha256 === "string" && SHA256_HEX_RE.test(meta.sha256) ? meta.sha256.toLowerCase() : "";
    const peer = this.getRemotePeer(sourceMachine);

    // Path A: Direct LAN Pinned TLS streaming fetch (zero cloud hops, full LAN speed; skips negative-cached endpoints)
    const fileLanIps = peer && this.isPeerOnline(peer) ? this.#getCandidateLanIps(peer) : [];
    if (fileLanIps.length > 0) {
      for (const ip of fileLanIps) {
        if (variant === "thumb") {
          try {
            const res = await this.#pinnedLanHttpsGet({
              ip,
              port: peer.lan_tls_port,
              certSha256: peer.lan_cert_sha256,
              peerMachineId: peer.machine_id,
              reqPath: `/api/v1/files/${encodeURIComponent(fileId)}?variant=thumb&direct_only=1`,
              maxBytes: MAX_CHAT_THUMB_BYTES,
              idleTimeoutMs: LAN_SMALL_IDLE_TIMEOUT_MS,
              totalTimeoutMs: LAN_SMALL_TOTAL_TIMEOUT_MS,
            });
            if (res.status === 200 && res.bodyBuf && res.bodyBuf.length > 0) {
              if (this.#closed || this.#pool.ringStore?.isClosed || this.#pool.isTransferFileTombstoned(fileId)) return null;
              await this.#mediaStore.storeChatThumb(fileId, res.bodyBuf, res.contentType || "image/webp");
              return this.#mediaStore.getChatThumb(fileId);
            }
            if (res.status === 404) return null;
          } catch {
            // Try next LAN IP or fall back to cloud RPC
          }
          continue;
        }

        await fs.mkdir(targetRoot, { recursive: true });
        if (typeof fs.statfs === "function" && Number(meta.bytes) > this.#mediaStore.maxUploadBytes) {
          try {
            const stfs = await fs.statfs(targetRoot);
            const availBytes = Number(stfs.bavail) * Number(stfs.bsize);
            if (Number.isFinite(availBytes) && availBytes < Number(meta.bytes) + CHUNKED_MIN_FREE_DISK_BYTES) {
              throw createRelayError("INSUFFICIENT_STORAGE", `Insufficient free disk space to fetch large file ${fileId}`);
            }
          } catch (statErr) {
            if (statErr?.code === "INSUFFICIENT_STORAGE") throw statErr;
          }
        }
        const tmpPath = path.join(
          targetRoot,
          `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
        );
        const normTmp = normFsPath(tmpPath);
        this.#mediaStore.addActiveTempPath(normTmp);
        try {
          const declaredBytes = Number(meta.bytes ?? 0) || 0;
          const regularCutoff = this.#mediaStore.regularCutoffBytes ?? 64 * 1024 * 1024;
          const effectiveLanIdleMs =
            declaredBytes > regularCutoff
              ? Math.min(180_000, Math.max(30_000, LAN_FILE_IDLE_TIMEOUT_MS + Math.ceil(declaredBytes / (20 * 1024 * 1024)) * 1000))
              : LAN_FILE_IDLE_TIMEOUT_MS;
          const res = await this.#pinnedLanHttpsGet({
            ip,
            port: peer.lan_tls_port,
            certSha256: peer.lan_cert_sha256,
            peerMachineId: peer.machine_id,
            reqPath: `/api/v1/files/${encodeURIComponent(fileId)}?direct_only=1`,
            maxBytes: CHUNKED_MAX_TOTAL_BYTES,
            writeToPath: tmpPath,
            idleTimeoutMs: effectiveLanIdleMs,
            totalTimeoutMs: Math.min(600_000, Math.max(effectiveLanIdleMs + 30_000, computeDynamicBundleTimeoutMs(declaredBytes))),
          });
          if (res.status === 404 || res.status === 409 || res.status === 403) {
            await fs.unlink(tmpPath).catch(() => {});
            let parsedErr = null;
            if (res.bodyBuf && res.bodyBuf.length > 0) {
              try {
                parsedErr = JSON.parse(res.bodyBuf.toString("utf8"));
              } catch {}
            }
            const errCode = typeof parsedErr?.error_code === "string" ? parsedErr.error_code : "";
            if (
              errCode === "ORIGIN_FILE_MODIFIED" ||
              errCode === "ORIGIN_FILE_MISSING" ||
              errCode === "ORIGIN_FILE_FORBIDDEN"
            ) {
              throw createRelayError(
                errCode,
                parsedErr?.error_message || `Origin rehydration failed on ${sourceMachine}: ${fileId}`,
                {
                  source_machine: sourceMachine,
                  ...(parsedErr?.has_thumb === true ? { has_thumb: true } : {}),
                }
              );
            }
            if (res.status === 404) return null;
          }
          if (res.status === 410) {
            await fs.unlink(tmpPath).catch(() => {});
            throw createRelayError("ORIGINAL_EVICTED", `Original file evicted on ${sourceMachine}: ${fileId}`);
          }
          if (res.status === 200) {
            if (res.bytes <= 0) {
              await fs.unlink(tmpPath).catch(() => {});
              throw createRelayError("FILE_EMPTY", "Remote file is empty");
            }
            if (expectedSha && res.sha256 !== expectedSha) {
              await fs.unlink(tmpPath).catch(() => {});
              throw createRelayError("ATTACHMENT_VERIFY_FAILED", `SHA-256 mismatch fetching ${fileId} from ${sourceMachine}`);
            }
            if (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId)) {
              await fs.unlink(tmpPath).catch(() => {});
              return null;
            }
            const lanPinUntilMs =
              res.bytes > this.#mediaStore.maxUploadBytes
                ? Date.now() +
                  (targetScope === "transfer" ? CHUNKED_TRANSFER_LARGE_FILE_PIN_MS : CHUNKED_LARGE_FILE_PIN_MS)
                : 0;
            await this.#mediaStore.commitStoredFile({
              fileId,
              safeName: sanitizeSafeFileName(meta.name || "transfer.bin", "transfer.bin"),
              tmpPath,
              bytes: res.bytes,
              sha256: res.sha256,
              explicitMime: meta.mime_type || res.contentType || null,
              scope: targetScope,
              createdAtMs: meta.created_at_ms,
              pinUntilMs: lanPinUntilMs,
            });
            if (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId)) {
              await this.#mediaStore.deleteUploadedFile(fileId).catch(() => {});
              return null;
            }
            this.#recordFileFetchTransport(fileId, "lan_tls");
            return this.#mediaStore.getUploadedFile(fileId);
          }
          await fs.unlink(tmpPath).catch(() => {});
        } catch (err) {
          await fs.unlink(tmpPath).catch(() => {});
          if (
            err?.code === "ORIGINAL_EVICTED" ||
            err?.code === "ORIGIN_FILE_MODIFIED" ||
            err?.code === "ORIGIN_FILE_MISSING" ||
            err?.code === "ORIGIN_FILE_FORBIDDEN" ||
            err?.code === "ATTACHMENT_VERIFY_FAILED" ||
            err?.code === "INSUFFICIENT_STORAGE"
          ) {
            throw err;
          }
          // Try next LAN IP or fall back to cloud RPC
        } finally {
          this.#mediaStore.deleteActiveTempPath(normTmp);
        }
      }
    }

    // Path B: Directed cloud RPC (`L_catlink_rpc:<source_machine>`) + CBIN-V1 streaming bundle with 0x25 instant cloud release
    const dynamicExportTimeout =
      variant === "thumb"
        ? THUMB_PEER_RPC_TIMEOUT_MS
        : Math.max(30_000, computeDynamicBundleTimeoutMs(Number(meta.bytes ?? 0)));
    let rpcRes;
    try {
      rpcRes = await this.callPeerRpc(sourceMachine, {
        method: "POST",
        path: `/api/v1/files/${encodeURIComponent(fileId)}/export-bundle`,
        body: {
          direct_only: true,
          receiver_peer: this.#pool.peerId,
          ...(variant === "thumb" ? { variant: "thumb" } : {}),
        },
        timeoutMs: dynamicExportTimeout,
      });
    } catch (err) {
      if (err?.code === "SOURCE_MACHINE_OFFLINE") {
        throw createRelayError(
          "SOURCE_MACHINE_OFFLINE",
          `来源设备（${formatFriendlyMachineLabel(sourceMachine, this.getRemotePeer(sourceMachine)?.display_name)}）当前离线，上线后可自动拉取`,
          { source_machine: sourceMachine }
        );
      }
      throw err;
    }

    const rpcOriginCode = typeof rpcRes.body?.error_code === "string" ? rpcRes.body.error_code : "";
    if (
      rpcOriginCode === "ORIGIN_FILE_MODIFIED" ||
      rpcOriginCode === "ORIGIN_FILE_MISSING" ||
      rpcOriginCode === "ORIGIN_FILE_FORBIDDEN"
    ) {
      throw createRelayError(
        rpcOriginCode,
        rpcRes.body?.error_message || `Origin rehydration failed on ${sourceMachine}: ${fileId}`,
        {
          source_machine: sourceMachine,
          ...(rpcRes.body?.has_thumb === true ? { has_thumb: true } : {}),
        }
      );
    }
    if (rpcRes.status === 404) return null;
    if (rpcRes.status === 410) {
      throw createRelayError("ORIGINAL_EVICTED", `Original file evicted on ${sourceMachine}: ${fileId}`);
    }
    if (variant !== "thumb" && rpcRes.status === 413 && rpcRes.body?.error_code === "FILE_TOO_LARGE_USE_RANGE") {
      return await this.#fetchRemoteFileChunkedViaCloudRpc({
        sourceMachine,
        fileId,
        meta,
        expectedSha,
        targetScope,
        targetRoot,
        fileTotalBytes: Number(rpcRes.body.file_total_bytes ?? meta.bytes ?? 0),
        stepBytes: Number(rpcRes.body.default_range_bytes ?? CHUNKED_DEFAULT_PART_BYTES),
      });
    }
    if (rpcRes.status !== 200 || !rpcRes.body?.ok || !rpcRes.body?.data) {
      throw createRelayError(
        rpcRes.body?.error_code || "REMOTE_PROXY_FAILED",
        rpcRes.body?.error_message || `Failed to export ${fileId} from ${sourceMachine}`,
        { source_machine: sourceMachine }
      );
    }

    const data = rpcRes.body.data;
    if (variant === "thumb") {
      if (data.mode === "bundle" && typeof data.bundle_id === "string" && data.bundle_id) {
        // Guard against orphan cloud bundle leak if an older peer unexpectedly exported original bundle
        this.#pool.releaseBundle({ bundleId: data.bundle_id, nodeId: data.node_id || null });
        return null;
      }
      if (data.mode === "inline" && typeof data.data_b64 === "string") {
        if (this.#closed || this.#pool.ringStore?.isClosed || this.#pool.isTransferFileTombstoned(fileId)) return null;
        let buf = Buffer.from(data.data_b64, "base64");
        if (data.encoding === "gzip") {
          buf = await gunzipAsync(buf, { maxOutputLength: MAX_CHAT_THUMB_BYTES });
        }
        await this.#mediaStore.storeChatThumb(fileId, buf, data.mime_type || data.mime || "image/webp");
        return this.#mediaStore.getChatThumb(fileId);
      }
      return null;
    }

    await fs.mkdir(targetRoot, { recursive: true });
    const tmpPlainPath = path.join(
      targetRoot,
      `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
    );
    const normTmpPlain = normFsPath(tmpPlainPath);
    this.#mediaStore.addActiveTempPath(normTmpPlain);

    try {
      if (data.mode === "inline" && typeof data.data_b64 === "string") {
        let rawBuf = Buffer.from(data.data_b64, "base64");
        if (data.encoding === "gzip") {
          rawBuf = await gunzipAsync(rawBuf, { maxOutputLength: DEFAULT_EXPORT_INLINE_MAX_BYTES });
        }
        if (rawBuf.length <= 0) throw createRelayError("FILE_EMPTY", "Exported inline file is empty");
        const actualSha = sha256Hex(rawBuf);
        const wantSha = expectedSha || (typeof data.plain_sha256 === "string" ? data.plain_sha256.toLowerCase() : "");
        if (wantSha && actualSha !== wantSha) {
          throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Inline SHA-256 mismatch for ${fileId}`);
        }
        if (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId)) {
          return null;
        }
        await fs.writeFile(tmpPlainPath, rawBuf);
        await this.#mediaStore.commitStoredFile({
          fileId,
          safeName: sanitizeSafeFileName(data.name || meta.name || "transfer.bin", "transfer.bin"),
          tmpPath: tmpPlainPath,
          bytes: rawBuf.length,
          sha256: actualSha,
          explicitMime: data.mime_type || meta.mime_type || null,
          scope: targetScope,
          createdAtMs: meta.created_at_ms,
        });
        if (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId)) {
          await this.#mediaStore.deleteUploadedFile(fileId).catch(() => {});
          return null;
        }
        this.#recordFileFetchTransport(fileId, "cloud_rpc_inline");
        return this.#mediaStore.getUploadedFile(fileId);
      }

      if (data.mode === "bundle" && typeof data.bundle_id === "string" && data.bundle_id) {
        const tmpCbinPath = path.join(
          this.#mediaStore.bundleWorkDir,
          `imp_${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.cbin`
        );
        const normTmpCbin = normFsPath(tmpCbinPath);
        this.#mediaStore.addActiveTempPath(normTmpCbin);
        try {
          await fs.mkdir(this.#mediaStore.bundleWorkDir, { recursive: true });
          const useCbinV2 = Number(data.cbin_version) === 2 || data.format === "cbin-v2" || this.#pool.isTenantMode;
          const bundleNamespace =
            (typeof data.namespace === "string" && data.namespace.trim() ? data.namespace.trim() : null) ||
            (this.#pool.isTenantMode ? "tenant" : null);
          const dlRes = await this.#pool.downloadBundle({
            bundleId: data.bundle_id,
            outFilePath: tmpCbinPath,
            preferredNodeId: data.node_id || null,
            expectedSha256: data.bundle_sha256 || data.sha256 || null,
            totalBytes: Number(data.total_bytes) || null,
            releaseAfterDownload: false,
            namespace: bundleNamespace,
          });
          const wantPlainSha = expectedSha || (typeof data.plain_sha256 === "string" ? data.plain_sha256.toLowerCase() : "");
          let decRes;
          if (useCbinV2) {
            const rawKeyHex =
              typeof data.file_key_hex === "string" && /^[a-f0-9]{64}$/i.test(data.file_key_hex.trim())
                ? data.file_key_hex.trim().toLowerCase()
                : "";
            if (!rawKeyHex) {
              throw createRelayError("IMPORT_BUNDLE_INVALID", "Peer CBIN-V2 bundle missing valid file_key_hex");
            }
            decRes = await decryptCbinV2ToFile({
              inputPath: tmpCbinPath,
              outputPath: tmpPlainPath,
              fileKeyHex: rawKeyHex,
              bundleId: data.bundle_id,
              expectedPlainSha256: wantPlainSha,
              maxPlainBytes: this.#mediaStore.maxUploadBytes,
            });
          } else {
            const key32 = this.#pool.deriveEntityKey(this.#ownerSyncEntity);
            decRes = await decryptCbinV1ToFile({
              inputPath: tmpCbinPath,
              outputPath: tmpPlainPath,
              key32,
              bundleId: data.bundle_id,
              expectedPlainSha256: wantPlainSha,
              maxPlainBytes: this.#mediaStore.maxUploadBytes,
            });
          }
          this.#pool.releaseBundle({ bundleId: data.bundle_id, nodeId: dlRes.nodeId, namespace: bundleNamespace });
          if (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId)) {
            await fs.unlink(tmpPlainPath).catch(() => {});
            return null;
          }
          await this.#mediaStore.commitStoredFile({
            fileId,
            safeName: sanitizeSafeFileName(data.name || meta.name || "transfer.bin", "transfer.bin"),
            tmpPath: tmpPlainPath,
            bytes: decRes.plainBytes,
            sha256: decRes.plainSha256,
            explicitMime: data.mime_type || meta.mime_type || null,
            scope: targetScope,
            createdAtMs: meta.created_at_ms,
          });
          if (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId)) {
            await this.#mediaStore.deleteUploadedFile(fileId).catch(() => {});
            return null;
          }
          this.#recordFileFetchTransport(fileId, "cloud_rpc_cbin");
          return this.#mediaStore.getUploadedFile(fileId);
        } finally {
          this.#mediaStore.deleteActiveTempPath(normTmpCbin);
          await fs.unlink(tmpCbinPath).catch(() => {});
        }
      }

      throw createRelayError("REMOTE_PROXY_FAILED", `Unsupported export mode from ${sourceMachine}: ${data.mode}`);
    } catch (err) {
      await fs.unlink(tmpPlainPath).catch(() => {});
      throw err;
    } finally {
      this.#mediaStore.deleteActiveTempPath(normTmpPlain);
    }
  }

  async #fetchRemoteFileChunkedViaCloudRpc({
    sourceMachine,
    fileId,
    meta,
    expectedSha,
    targetScope,
    targetRoot,
    fileTotalBytes,
    stepBytes,
  }) {
    if (!Number.isSafeInteger(fileTotalBytes) || fileTotalBytes <= 0 || fileTotalBytes > CHUNKED_MAX_TOTAL_BYTES) {
      throw createRelayError(
        "FILE_TOO_LARGE",
        `Remote file ${fileId} size (${fileTotalBytes}) exceeds chunked transfer limit (${CHUNKED_MAX_TOTAL_BYTES})`
      );
    }
    const safeStepBytes = Math.max(
      64 * 1024,
      Math.min(
        CHUNKED_MAX_PART_BYTES,
        Number.isSafeInteger(stepBytes) && stepBytes > 0 ? stepBytes : CHUNKED_DEFAULT_PART_BYTES
      )
    );
    await fs.mkdir(targetRoot, { recursive: true });
    if (typeof fs.statfs === "function") {
      try {
        const stfs = await fs.statfs(targetRoot);
        const availBytes = Number(stfs.bavail) * Number(stfs.bsize);
        if (Number.isFinite(availBytes) && availBytes < fileTotalBytes + CHUNKED_MIN_FREE_DISK_BYTES) {
          throw createRelayError(
            "INSUFFICIENT_STORAGE",
            `Insufficient free disk space for chunked remote pull (${availBytes} < ${fileTotalBytes + CHUNKED_MIN_FREE_DISK_BYTES})`
          );
        }
      } catch (statErr) {
        if (statErr?.code === "INSUFFICIENT_STORAGE") throw statErr;
      }
    }

    const tmpPlainPath = path.join(
      targetRoot,
      `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.chunkpull`
    );
    const normTmpPlain = normFsPath(tmpPlainPath);
    this.#mediaStore.addActiveTempPath(normTmpPlain);
    let initHandle = null;
    try {
      initHandle = await fs.open(tmpPlainPath, "wx", 0o600);
      await initHandle.close();
      initHandle = null;

      await fs.mkdir(this.#mediaStore.bundleWorkDir, { recursive: true });
      let offset = 0;
      let lastMeta = {};
      let partSeq = 0;
      while (offset < fileTotalBytes) {
        if (this.#closed || (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId))) {
          await fs.unlink(tmpPlainPath).catch(() => {});
          return null;
        }
        const reqLen = Math.min(safeStepBytes, fileTotalBytes - offset);
        const regularCutoff = this.#mediaStore.regularCutoffBytes ?? 64 * 1024 * 1024;
        const firstSliceRehydrateBoostMs =
          offset === 0 && fileTotalBytes > regularCutoff
            ? Math.min(180_000, Math.ceil(fileTotalBytes / (25 * 1024 * 1024)) * 1000)
            : 0;
        const sliceRpc = await this.callPeerRpc(sourceMachine, {
          method: "POST",
          path: `/api/v1/files/${encodeURIComponent(fileId)}/export-bundle`,
          body: {
            direct_only: true,
            receiver_peer: this.#pool.peerId,
            range_offset: offset,
            range_length: reqLen,
          },
          timeoutMs: Math.min(240_000, Math.max(30_000, computeDynamicBundleTimeoutMs(reqLen) + firstSliceRehydrateBoostMs)),
        });
        const sliceOriginCode = typeof sliceRpc.body?.error_code === "string" ? sliceRpc.body.error_code : "";
        if (
          sliceOriginCode === "ORIGIN_FILE_MODIFIED" ||
          sliceOriginCode === "ORIGIN_FILE_MISSING" ||
          sliceOriginCode === "ORIGIN_FILE_FORBIDDEN"
        ) {
          await fs.unlink(tmpPlainPath).catch(() => {});
          throw createRelayError(
            sliceOriginCode,
            sliceRpc.body?.error_message || `Origin rehydration failed on ${sourceMachine}: ${fileId}`,
            {
              source_machine: sourceMachine,
              ...(sliceRpc.body?.has_thumb === true ? { has_thumb: true } : {}),
            }
          );
        }
        if (sliceRpc.status === 404) {
          await fs.unlink(tmpPlainPath).catch(() => {});
          return null;
        }
        if (sliceRpc.status === 410) {
          await fs.unlink(tmpPlainPath).catch(() => {});
          throw createRelayError("ORIGINAL_EVICTED", `Original file evicted on ${sourceMachine}: ${fileId}`);
        }
        if (sliceRpc.status !== 200 || !sliceRpc.body?.ok || !sliceRpc.body?.data?.bundle_id) {
          throw createRelayError(
            sliceRpc.body?.error_code || "REMOTE_PROXY_FAILED",
            sliceRpc.body?.error_message || `Chunked export failed at offset ${offset} for ${fileId}`
          );
        }
        const d = sliceRpc.body.data;
        lastMeta = d;
        const bundleNamespace =
          (typeof d.namespace === "string" && d.namespace.trim() ? d.namespace.trim() : null) ||
          (this.#pool.isTenantMode ? "tenant" : null);
        const tmpCbinPath = path.join(
          this.#mediaStore.bundleWorkDir,
          `imp_${fileId}_r${partSeq}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.cbin`
        );
        const normTmpCbin = normFsPath(tmpCbinPath);
        this.#mediaStore.addActiveTempPath(normTmpCbin);
        let dlNodeId = d.node_id || null;
        try {
          const dlRes = await this.#pool.downloadBundle({
            bundleId: d.bundle_id,
            outFilePath: tmpCbinPath,
            preferredNodeId: dlNodeId,
            expectedSha256: d.bundle_sha256 || d.sha256 || null,
            totalBytes: Number(d.total_bytes) || null,
            releaseAfterDownload: false,
            namespace: bundleNamespace,
          });
          dlNodeId = dlRes.nodeId || dlNodeId;
          const useCbinV2 = Number(d.cbin_version) === 2 || d.format === "cbin-v2" || this.#pool.isTenantMode;
          let decRes;
          if (useCbinV2) {
            const rawKeyHex =
              typeof d.file_key_hex === "string" && /^[a-f0-9]{64}$/i.test(d.file_key_hex.trim())
                ? d.file_key_hex.trim().toLowerCase()
                : "";
            if (!rawKeyHex) {
              throw createRelayError("IMPORT_BUNDLE_INVALID", "Peer CBIN-V2 range bundle missing valid file_key_hex");
            }
            decRes = await decryptCbinV2ToOffset({
              inputPath: tmpCbinPath,
              targetPath: tmpPlainPath,
              targetOffset: offset,
              expectedPlainBytes: reqLen,
              fileKeyHex: rawKeyHex,
              bundleId: d.bundle_id,
              expectedPlainSha256: typeof d.plain_sha256 === "string" ? d.plain_sha256.toLowerCase() : null,
              maxPlainBytes: CHUNKED_MAX_PART_BYTES,
            });
          } else {
            const key32 = this.#pool.deriveEntityKey(this.#ownerSyncEntity);
            decRes = await decryptCbinV1ToOffset({
              inputPath: tmpCbinPath,
              targetPath: tmpPlainPath,
              targetOffset: offset,
              expectedPlainBytes: reqLen,
              key32,
              bundleId: d.bundle_id,
              expectedPlainSha256: typeof d.plain_sha256 === "string" ? d.plain_sha256.toLowerCase() : null,
              maxPlainBytes: CHUNKED_MAX_PART_BYTES,
            });
          }
          offset += decRes.plainBytes;
          partSeq += 1;
        } finally {
          try {
            this.#pool.releaseBundle({ bundleId: d.bundle_id, nodeId: dlNodeId, namespace: bundleNamespace });
          } catch {}
          this.#mediaStore.deleteActiveTempPath(normTmpCbin);
          await fs.unlink(tmpCbinPath).catch(() => {});
        }
      }

      const verifyHandle = await fs.open(tmpPlainPath, "r");
      let actualSha = "";
      try {
        const st = await verifyHandle.stat();
        if (!st.isFile() || st.size !== fileTotalBytes) {
          throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Chunked pull size mismatch: ${st.size} !== ${fileTotalBytes}`);
        }
        const hasher = crypto.createHash("sha256");
        const rbuf = Buffer.allocUnsafe(256 * 1024);
        let rpos = 0;
        while (rpos < fileTotalBytes) {
          const toRead = Math.min(rbuf.length, fileTotalBytes - rpos);
          const { bytesRead } = await verifyHandle.read(rbuf, 0, toRead, rpos);
          if (bytesRead <= 0) throw createRelayError("ATTACHMENT_VERIFY_FAILED", "Unexpected EOF hashing chunked remote file");
          hasher.update(rbuf.subarray(0, bytesRead));
          rpos += bytesRead;
        }
        actualSha = hasher.digest("hex");
      } finally {
        await verifyHandle.close().catch(() => {});
      }

      const wantFileSha =
        expectedSha || (typeof lastMeta.file_sha256 === "string" ? lastMeta.file_sha256.toLowerCase() : "");
      if (wantFileSha && actualSha !== wantFileSha) {
        throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Chunked remote pull SHA-256 mismatch for ${fileId}`);
      }
      if (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId)) {
        await fs.unlink(tmpPlainPath).catch(() => {});
        return null;
      }

      const pinDurationMs =
        targetScope === "transfer" ? CHUNKED_TRANSFER_LARGE_FILE_PIN_MS : CHUNKED_LARGE_FILE_PIN_MS;
      await this.#mediaStore.commitStoredFile({
        fileId,
        safeName: sanitizeSafeFileName(lastMeta.name || meta.name || "transfer.bin", "transfer.bin"),
        tmpPath: tmpPlainPath,
        bytes: fileTotalBytes,
        sha256: actualSha,
        explicitMime: lastMeta.mime_type || meta.mime_type || null,
        scope: targetScope,
        createdAtMs: meta.created_at_ms,
        pinUntilMs: Date.now() + pinDurationMs,
        unlinkTmpOnRenameError: false,
      });
      if (targetScope === "transfer" && this.#pool.isTransferFileTombstoned(fileId)) {
        await this.#mediaStore.deleteUploadedFile(fileId).catch(() => {});
        return null;
      }
      this.#recordFileFetchTransport(fileId, "cloud_rpc_cbin_chunked");
      return this.#mediaStore.getUploadedFile(fileId);
    } catch (err) {
      if (initHandle) await initHandle.close().catch(() => {});
      await fs.unlink(tmpPlainPath).catch(() => {});
      throw err;
    } finally {
      this.#mediaStore.deleteActiveTempPath(normTmpPlain);
    }
  }

  /**
   * Fetches a remote device's desktop wallpaper thumbnail (LAN Pinned TLS first -> peer RPC fallback),
   * with single-flight deduplication, negative-cached LAN bypass, and extended ETag-validated cache TTL.
   */
  async fetchRemoteDeviceWallpaper(deviceId, { timeoutMs = 8_000 } = {}) {
    const peer = this.getRemotePeer(deviceId);
    if (!peer || !this.isPeerOnline(peer)) return null;

    const cached = this.#wallpaperCache.get(peer.device_id);
    const normPeerEtag =
      typeof peer.wallpaper_etag === "string" ? peer.wallpaper_etag.trim().replace(/^"|"$/g, "") : "";
    const hasPeerEtag = normPeerEtag.length > 0;
    const cacheTtlMs = hasPeerEtag ? this.#wallpaperEtagCacheTtlMs : this.#wallpaperCacheTtlMs;
    if (
      cached &&
      Date.now() - cached.fetchedAtMs < cacheTtlMs &&
      (!hasPeerEtag || cached.etag === normPeerEtag)
    ) {
      return cached;
    }

    const inflight = this.#inflightWallpaperFetches.get(peer.device_id);
    if (inflight) {
      return await inflight;
    }

    const rpcTimeoutMs = Math.max(500, Math.min(20_000, Number(timeoutMs) || 8_000));
    const task = (async () => {
      const storeIfFresh = (entry) => {
        if (this.#closed) return;
        const livePeer = this.#remotePeers.get(peer.machine_id);
        const liveEtag =
          typeof livePeer?.wallpaper_etag === "string" ? livePeer.wallpaper_etag.trim().replace(/^"|"$/g, "") : "";
        if (liveEtag && entry.etag && liveEtag !== entry.etag) {
          return;
        }
        this.#wallpaperCache.set(peer.device_id, entry);
      };

      const lanIps = this.#getCandidateLanIps(peer);
      if (lanIps.length > 0) {
        for (const ip of lanIps) {
          try {
            const res = await this.#pinnedLanHttpsGet({
              ip,
              port: peer.lan_tls_port,
              certSha256: peer.lan_cert_sha256,
              peerMachineId: peer.machine_id,
              reqPath: `/api/v1/remote/devices/${encodeURIComponent(peer.device_id)}/wallpaper?direct_only=1`,
              maxBytes: 256 * 1024,
              idleTimeoutMs: Math.min(LAN_SMALL_IDLE_TIMEOUT_MS, rpcTimeoutMs),
              totalTimeoutMs: Math.min(LAN_SMALL_TOTAL_TIMEOUT_MS, rpcTimeoutMs),
            });
            if (res.status === 200 && res.bodyBuf && res.bodyBuf.length > 0) {
              const entry = {
                buf: res.bodyBuf,
                mime: res.contentType || peer.wallpaper_mime || "image/webp",
                etag: (res.etag || peer.wallpaper_etag || sha256Hex(res.bodyBuf).slice(0, 16)).replace(/^"|"$/g, ""),
                fetchedAtMs: Date.now(),
              };
              storeIfFresh(entry);
              return entry;
            }
          } catch {
            // Fall back to next LAN IP or peer RPC
          }
        }
      }

      if (this.#closed) return null;
      try {
        const res = await this.callPeerRpc(peer.machine_id, {
          method: "GET",
          path: "/api/v1/remote/devices",
          query: { include_wallpaper_b64: "1", direct_only: "1" },
          timeoutMs: rpcTimeoutMs,
        });
        const dev = Array.isArray(res?.body?.data?.devices)
          ? res.body.data.devices.find((d) => d.device_id === peer.device_id || d.machine_id === peer.machine_id)
          : null;
        if (dev?.wallpaper_thumb_b64) {
          const buf = Buffer.from(dev.wallpaper_thumb_b64, "base64");
          if (buf.length > 0) {
            const entry = {
              buf,
              mime: dev.wallpaper_mime || "image/webp",
              etag: String(dev.wallpaper_etag || sha256Hex(buf).slice(0, 16)).replace(/^"|"$/g, ""),
              fetchedAtMs: Date.now(),
            };
            storeIfFresh(entry);
            return entry;
          }
        }
      } catch {
        // Best-effort
      }
      return null;
    })();

    this.#inflightWallpaperFetches.set(peer.device_id, task);
    try {
      return await task;
    } finally {
      if (this.#inflightWallpaperFetches.get(peer.device_id) === task) {
        this.#inflightWallpaperFetches.delete(peer.device_id);
      }
    }
  }

  getCachedPeerDirectories() {
    const nowMs = Date.now();
    const out = [];
    for (const [key, entry] of this.#peerDirectories.entries()) {
      if (!entry || entry.machine_id === this.#pool.machineId) {
        this.#peerDirectories.delete(key);
        continue;
      }
      const peer = this.#remotePeers.get(entry.machine_id);
      // Keep last known good directory for up to 60m while peer remains online (background refresh still updates every 30s)
      const maxAgeMs = peer && this.isPeerOnline(peer) ? PEER_DIR_ONLINE_GRACE_TTL_MS : PEER_DIR_STALE_TTL_MS;
      if (nowMs - Number(entry.fetchedAtMs ?? 0) > maxAgeMs) {
        this.#peerDirectories.delete(key);
        continue;
      }
      out.push(entry);
    }
    return out;
  }

  hasOnlinePeers() {
    for (const peer of this.#remotePeers.values()) {
      if (this.isPeerOnline(peer)) return true;
    }
    return false;
  }

  hasOnlinePeerMachine(machineId) {
    const peer = this.getRemotePeer(machineId);
    return Boolean(peer && this.isPeerOnline(peer));
  }

  hasStaleOnlinePeerDirectories() {
    const nowMs = Date.now();
    for (const peer of this.#remotePeers.values()) {
      if (!this.isPeerOnline(peer)) continue;
      const lastFail = this.#lastDirFetchFailAtMs.get(peer.machine_id) ?? 0;
      if (lastFail > 0 && nowMs - lastFail < PEER_DIR_FAIL_COOLDOWN_MS) continue;
      const cached = this.#peerDirectories.get(peer.machine_id);
      if (!cached || nowMs - Number(cached.fetchedAtMs ?? 0) >= PEER_DIR_CACHE_TTL_MS) {
        return true;
      }
    }
    return false;
  }

  #normalizeRemoteDirectoryPayload(targetMachineId, dirData) {
    if (!dirData || typeof dirData !== "object") return null;
    const sections = dirData.sections && typeof dirData.sections === "object" ? dirData.sections : {};
    const rawConvs = Array.isArray(sections.conversations) ? sections.conversations : [];
    const rankOf = (c) => {
      const sk = c?.source_kind || c?.source;
      return sk === "shared_contact" ? 3 : sk === "recent_live" ? 2 : 1;
    };
    const prioritizedConvs = [...rawConvs].sort(
      (a, b) => rankOf(b) - rankOf(a) || (Number(b?.last_activity_ms || b?.last_active_at || 0) - Number(a?.last_activity_ms || a?.last_active_at || 0))
    );
    const conversations = [];
    const seenConvIds = new Set();
    for (const c of prioritizedConvs) {
      if (!c || typeof c !== "object" || typeof c.entity_id !== "string" || !c.entity_id) continue;
      const mId = typeof c.machine_id === "string" && c.machine_id.trim() ? c.machine_id.trim() : targetMachineId;
      if (mId !== targetMachineId) continue;
      if (seenConvIds.has(c.entity_id)) continue;
      seenConvIds.add(c.entity_id);
      const { unread_count: _u, read_cursor_seq: _r, muted: _m, pinned: _p, last_message: _l, ...cleanConv } = c;
      conversations.push({ ...cleanConv, machine_id: targetMachineId });
      if (conversations.length >= MAX_PEER_DIR_CONVS) break;
    }

    const rawBoards = Array.isArray(sections.boards) ? sections.boards : [];
    const boards = [];
    const seenBoardIds = new Set();
    for (const b of rawBoards) {
      if (!b || typeof b !== "object" || typeof b.entity_id !== "string" || !b.entity_id) continue;
      const hostMachine = String(b.machine_id || b.host_machine_id || targetMachineId).trim();
      if (hostMachine !== targetMachineId) continue;
      if (seenBoardIds.has(b.entity_id)) continue;
      seenBoardIds.add(b.entity_id);
      const { read_cursor_seq: _r, muted: _m, pinned: _p, last_message: _l, ...cleanBoard } = b;
      boards.push({ ...cleanBoard, machine_id: targetMachineId });
      if (boards.length >= MAX_PEER_DIR_BOARDS) break;
    }

    const sig = sha256Hex(
      `${conversations.map((c) => `${c.entity_id}|${c.title ?? ""}|${c.source_kind ?? ""}|${c.workspace ?? ""}|${c.online ? 1 : 0}|${c.running ? 1 : 0}`).join(";")}\n${boards.map((b) => `${b.entity_id}|${b.title ?? ""}|${b.latest_floor ?? 0}|${b.member_count ?? 0}`).join(";")}`
    ).slice(0, 24);

    return {
      machine_id: targetMachineId,
      conversations,
      boards,
      sig,
      fetchedAtMs: Date.now(),
    };
  }

  /**
   * Fetches a peer Bridge's local-only directory (`GET /api/v1/directory?direct_only=1`),
   * preferring direct LAN Pinned TLS and falling back to directed cloud RPC (`L_catlink_rpc:<machine>`).
   */
  async refreshPeerDirectory(targetMachineId, { force = false } = {}) {
    const mId = String(targetMachineId ?? "").trim();
    if (!mId || mId === this.#pool.machineId || this.#closed || this.#lockscreenRescue) return null;
    const knownPeer = this.#remotePeers.get(mId);
    if (knownPeer?.lockscreen_rescue) return this.#peerDirectories.get(mId) ?? null;
    const prev = this.#peerDirectories.get(mId);
    const nowMs = Date.now();
    if (!force && prev && nowMs - Number(prev.fetchedAtMs ?? 0) < PEER_DIR_CACHE_TTL_MS) {
      return prev;
    }
    const lastFail = this.#lastDirFetchFailAtMs.get(mId) ?? 0;
    if (!force && lastFail > 0 && nowMs - lastFail < PEER_DIR_FAIL_COOLDOWN_MS) {
      return prev ?? null;
    }
    const inflight = this.#inflightDirFetches.get(mId);
    if (inflight) {
      if (!force || inflight.force) {
        return await inflight.promise;
      }
      await inflight.promise.catch(() => {});
      if (this.#closed) return null;
    }

    const task = (async () => {
      const peer = this.getRemotePeer(mId);
      let dirData = null;

      // Path A: Direct LAN Pinned TLS (sub-50ms, zero cloud traffic; skips negative-cached unreachable endpoints)
      const dirLanIps = peer && this.isPeerOnline(peer) ? this.#getCandidateLanIps(peer) : [];
      if (dirLanIps.length > 0) {
        for (const ip of dirLanIps) {
          try {
            const res = await this.#pinnedLanHttpsGet({
              ip,
              port: peer.lan_tls_port,
              certSha256: peer.lan_cert_sha256,
              peerMachineId: peer.machine_id,
              reqPath: `/api/v1/directory?direct_only=1${force ? "&refresh=1" : ""}`,
              maxBytes: MAX_PEER_DIR_BYTES,
              idleTimeoutMs: this.#lanDirIdleTimeoutMs,
              totalTimeoutMs: this.#lanDirTotalTimeoutMs,
            });
            if (res.status === 200 && res.bodyBuf && res.bodyBuf.length > 0) {
              const parsed = JSON.parse(res.bodyBuf.toString("utf8"));
              if (parsed?.ok && parsed?.data) {
                dirData = parsed.data;
                break;
              }
            }
          } catch {
            // Try next LAN IP or fall back to cloud RPC
          }
        }
      }

      // Path B: Directed Cloud RPC (`L_catlink_rpc:<machine_id>`)
      if (!dirData && !this.#closed) {
        try {
          const rpcRes = await this.callPeerRpc(mId, {
            method: "GET",
            path: "/api/v1/directory",
            query: force ? { direct_only: "1", refresh: "1" } : { direct_only: "1" },
            timeoutMs: 8_000,
          });
          if (rpcRes?.status === 200 && rpcRes?.body?.ok && rpcRes?.body?.data) {
            dirData = rpcRes.body.data;
          }
        } catch {
          // Best-effort when peer is temporarily unreachable
        }
      }

      if (this.#closed) return null;
      if (!dirData) {
        this.#lastDirFetchFailAtMs.set(mId, Date.now());
        return prev ?? null;
      }
      const normalized = this.#normalizeRemoteDirectoryPayload(mId, dirData);
      if (!normalized) {
        this.#lastDirFetchFailAtMs.set(mId, Date.now());
        return prev ?? null;
      }

      this.#lastDirFetchFailAtMs.delete(mId);
      const changed = !prev || prev.sig !== normalized.sig;
      this.#peerDirectories.set(mId, normalized);
      this.#upsertPersistedPeerDirIndex(mId, normalized);
      if (changed && this.#onPeerDirectoryUpdated) {
        try {
          this.#onPeerDirectoryUpdated(mId, normalized);
        } catch {}
      }
      return normalized;
    })();

    const entry = { promise: task, force: Boolean(force) };
    this.#inflightDirFetches.set(mId, entry);
    try {
      return await task;
    } finally {
      if (this.#inflightDirFetches.get(mId) === entry) {
        this.#inflightDirFetches.delete(mId);
      }
    }
  }

  async refreshAllPeerDirectories({ force = false } = {}) {
    if (this.#closed) return [];
    const targets = [];
    for (const peer of this.#remotePeers.values()) {
      if (this.isPeerOnline(peer)) targets.push(peer.machine_id);
    }
    if (targets.length === 0) return [];
    const results = await Promise.allSettled(targets.map((mId) => this.refreshPeerDirectory(mId, { force })));
    return results.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
  }

  #clearReconcileRetry(machineId) {
    const st = this.#reconcileRetryState.get(machineId);
    if (st?.timer) clearTimeout(st.timer);
    this.#reconcileRetryState.delete(machineId);
  }

  #scheduleReconcileRetry(machineId) {
    if (this.#closed) return;
    const peer = this.#remotePeers.get(machineId);
    if (peer && !this.isPeerOnline(peer)) {
      this.#clearReconcileRetry(machineId);
      return;
    }
    const prev = this.#reconcileRetryState.get(machineId);
    const attempt = (prev?.attempts ?? 0) + 1;
    if (attempt > RECONCILE_RETRY_DELAYS_MS.length) {
      this.#clearReconcileRetry(machineId);
      return;
    }
    if (prev?.timer) clearTimeout(prev.timer);
    const delayMs = RECONCILE_RETRY_DELAYS_MS[attempt - 1];
    const timer = setTimeout(() => {
      const cur = this.#reconcileRetryState.get(machineId);
      if (cur && cur.timer === timer) {
        cur.timer = null;
      }
      if (this.#closed) return;
      const livePeer = this.#remotePeers.get(machineId);
      if (livePeer && !this.isPeerOnline(livePeer)) {
        this.#clearReconcileRetry(machineId);
        return;
      }
      void this.reconcileFromPeer(machineId, { force: true }).catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.#reconcileRetryState.set(machineId, { attempts: attempt, timer });
  }

  async #reconcileAvatarsFromPeer(mId, manifestRes) {
    if (this.#closed || this.#pool.ringStore?.isClosed) return { avatarsUpdated: 0, ok: false };
    if (manifestRes.status !== "fulfilled" || manifestRes.value?.status !== 200) {
      // 404 / 403 means older peer Bridge without profile_avatars_v1 -> do not retry
      const status = manifestRes.status === "fulfilled" ? Number(manifestRes.value?.status ?? 0) : 0;
      return { avatarsUpdated: 0, ok: status === 404 || status === 403 };
    }
    const remoteManifest = manifestRes.value.body?.data?.manifest;
    if (!remoteManifest || typeof remoteManifest !== "object" || Array.isArray(remoteManifest)) {
      return { avatarsUpdated: 0, ok: true };
    }
    const localManifest = this.#pool.getOwnerEntityAvatarManifest({ includeDeleted: true }).manifest;
    const tombstonesToApply = [];
    const keysToFetch = [];

    for (const [rawEntityId, rMeta] of Object.entries(remoteManifest)) {
      if (!rMeta || typeof rMeta !== "object") continue;
      let entityId;
      try {
        entityId = validateAvatarEntityId(rawEntityId);
      } catch {
        continue;
      }
      const rTs = Number(rMeta.updated_at_ms ?? 0);
      if (!Number.isFinite(rTs) || rTs <= 0) continue;
      const rDeleted = Boolean(rMeta.deleted);
      const lMeta = localManifest[entityId];
      const lTs = Number(lMeta?.updated_at_ms ?? 0);
      const lDeleted = Boolean(lMeta?.deleted);

      if (lMeta && rTs < lTs) continue;
      if (lMeta && rTs === lTs) {
        if (!rDeleted && lDeleted) continue;
        if (rDeleted && lDeleted) continue;
        if (!rDeleted && !lDeleted && String(rMeta.sha256 ?? "") <= String(lMeta.sha256 ?? "")) continue;
      }
      if (rDeleted) {
        tombstonesToApply.push({
          entity_id: entityId,
          data_url: "",
          sha256: "",
          bytes: 0,
          updated_at_ms: Math.floor(rTs),
          deleted: true,
        });
      } else {
        keysToFetch.push(entityId);
      }
    }

    const totalApplied = [];
    let fetchAllOk = true;
    if (tombstonesToApply.length > 0) {
      try {
        const res = this.#pool.applyInboundOwnerEntityAvatarSync(tombstonesToApply, {
          nowMs: Date.now(),
          maxActive: MAX_OWNER_ENTITY_AVATARS,
        });
        totalApplied.push(...res.applied);
      } catch {
        fetchAllOk = false;
      }
    }

    for (let i = 0; i < keysToFetch.length; i += MAX_AVATAR_BATCH_ITEMS) {
      if (this.#closed || this.#pool.ringStore?.isClosed) break;
      const batch = keysToFetch.slice(i, i + MAX_AVATAR_BATCH_ITEMS);
      try {
        const fetchRes = await this.callPeerRpc(mId, {
          method: "POST",
          path: "/api/v1/profile/avatars/fetch",
          body: { keys: batch, include_deleted: true },
          timeoutMs: RECONCILE_PROFILE_TIMEOUT_MS,
        });
        if (fetchRes?.status !== 200 || !fetchRes.body?.data?.items) {
          fetchAllOk = false;
          continue;
        }
        const validated = [];
        for (const [rawId, it] of Object.entries(fetchRes.body.data.items)) {
          if (!it || typeof it !== "object") continue;
          try {
            const entityId = validateAvatarEntityId(rawId);
            const ts = Number(it.updated_at_ms ?? 0);
            if (!Number.isFinite(ts) || ts <= 0) continue;
            if (it.deleted === true) {
              validated.push({
                entity_id: entityId,
                data_url: "",
                sha256: "",
                bytes: 0,
                updated_at_ms: Math.floor(ts),
                deleted: true,
              });
            } else {
              const checked = validateAvatarDataUrl(it.data_url);
              validated.push({
                entity_id: entityId,
                data_url: checked.data_url,
                sha256: checked.sha256,
                bytes: checked.bytes,
                updated_at_ms: Math.floor(ts),
                deleted: false,
              });
            }
          } catch {}
        }
        if (validated.length > 0) {
          const appliedRes = this.#pool.applyInboundOwnerEntityAvatarSync(validated, {
            nowMs: Date.now(),
            maxActive: MAX_OWNER_ENTITY_AVATARS,
          });
          totalApplied.push(...appliedRes.applied);
        }
      } catch {
        fetchAllOk = false;
      }
    }

    if (totalApplied.length > 0) {
      const stats = this.#pool.getOwnerEntityAvatarStats();
      for (let i = 0; i < totalApplied.length; i += AVATAR_WS_BROADCAST_CHUNK) {
        this.#broadcastWs(
          {
            type: "profile_avatars_updated",
            data: {
              items: totalApplied.slice(i, i + AVATAR_WS_BROADCAST_CHUNK),
              count: stats.count,
              updated_at_ms: stats.updated_at_ms,
            },
          },
          null
        );
      }
    }
    return { avatarsUpdated: totalApplied.length, ok: fetchAllOk };
  }

  /**
   * Pulls lightweight LWW state snapshots (profile, decoupled avatars, conversation read/pref,
   * transfer catalog & tombstones) from an online peer Bridge on startup / reconnect so offline
   * changes converge immediately.
   */
  async reconcileFromPeer(targetMachineId, { force = false } = {}) {
    const mId = String(targetMachineId ?? "").trim();
    if (!mId || mId === this.#pool.machineId || this.#closed || this.#lockscreenRescue) return { ok: false, skipped: true };
    const targetPeer = this.#remotePeers.get(mId);
    if (targetPeer?.lockscreen_rescue) return { ok: false, skipped: true };
    const nowMs = Date.now();
    if (!force && nowMs - (this.#lastReconcileAtMs.get(mId) ?? 0) < MIN_RECONCILE_GAP_MS) {
      return { ok: false, skipped: true };
    }
    if (this.#inflightReconciles.has(mId)) {
      return await this.#inflightReconciles.get(mId);
    }

    const task = (async () => {
      this.#lastReconcileAtMs.set(mId, Date.now());
      const [profileRes, avatarManifestRes, stateRes, transferRes, dirRes] = await Promise.allSettled([
        this.callPeerRpc(mId, {
          method: "GET",
          path: "/api/v1/profile/sync",
          query: { omit_avatars: "1" },
          timeoutMs: RECONCILE_PROFILE_TIMEOUT_MS,
        }),
        this.callPeerRpc(mId, {
          method: "GET",
          path: "/api/v1/profile/avatars",
          query: { manifest: "1", include_deleted: "1" },
          timeoutMs: RECONCILE_PROFILE_TIMEOUT_MS,
        }),
        this.callPeerRpc(mId, { method: "GET", path: "/api/v1/conversations/state", timeoutMs: 8_000 }),
        this.callPeerRpc(mId, {
          method: "GET",
          path: "/api/v1/transfer/items",
          query: { limit: "200", include_tombstones: "1", direct_only: "1" },
          timeoutMs: 8_000,
        }),
        this.refreshPeerDirectory(mId, { force: true }),
      ]);

      if (this.#closed || this.#pool.ringStore?.isClosed) {
        return { ok: false, skipped: true };
      }

      let profileUpdated = false;
      const profileFetchOk = profileRes.status === "fulfilled" && profileRes.value?.status === 200;
      if (profileFetchOk) {
        const d = profileRes.value.body?.data;
        if (d?.profile && Number(d.updated_at_ms) > 0) {
          try {
            const sanitized = sanitizeProfileSyncPayload(d.profile);
            validateProfileSyncPayload(sanitized);
            const allowedEmpty = Array.isArray(d.allowed_empty_categories)
              ? d.allowed_empty_categories.filter((x) => x === "custom_stickers" || x === "entity_aliases")
              : [];
            const localBefore = this.#pool.getOwnerProfileSync();
            const localManagesSeparately = localBefore?.profile?.avatars_managed_separately === true;
            const remoteManagesSeparately =
              sanitized.avatars_managed_separately === true || d.avatars_managed_separately === true;
            const incomingAvatars =
              sanitized.entity_avatars &&
              typeof sanitized.entity_avatars === "object" &&
              !Array.isArray(sanitized.entity_avatars) &&
              Object.keys(sanitized.entity_avatars).length > 0
                ? sanitized.entity_avatars
                : null;
            let preserveLegacyAvatarsFromCurrent = false;
            const seedAvatarsAfterApply = [];

            if (remoteManagesSeparately || localManagesSeparately) {
              // Sticky decoupled mode: never regress from v3.1.5 back to legacy v3.1.4 mode,
              // and perform all avatar seeding atomically inside saveOwnerProfileSync only if applied.
              sanitized.avatars_managed_separately = true;
              sanitized.entity_avatars = {};
              if (!allowedEmpty.includes("entity_avatars")) allowedEmpty.push("entity_avatars");
              preserveLegacyAvatarsFromCurrent = true;
              if (incomingAvatars) {
                seedAvatarsAfterApply.push({
                  map: incomingAvatars,
                  updatedAtMs: Number(d.updated_at_ms),
                  overwriteExisting: false,
                });
              }
            } else if (incomingAvatars) {
              seedAvatarsAfterApply.push({
                map: incomingAvatars,
                updatedAtMs: Number(d.updated_at_ms),
                overwriteExisting: true,
              });
            }

            const saved = this.#pool.saveOwnerProfileSync({
              profile: sanitized,
              updatedAtMs: Number(d.updated_at_ms),
              forceReplace: true,
              allowDestructiveWipe: false,
              allowedEmptyCategories: allowedEmpty,
              validateMerged: validateProfileSyncPayload,
              preserveLegacyAvatarsFromCurrent,
              seedAvatarsAfterApply,
            });
            if (saved.applied) {
              profileUpdated = true;
              if (
                Array.isArray(saved.seededItems) &&
                saved.seededItems.length > 0 &&
                saved.current.profile?.avatars_managed_separately === true
              ) {
                const stats = this.#pool.getOwnerEntityAvatarStats();
                for (let i = 0; i < saved.seededItems.length; i += AVATAR_WS_BROADCAST_CHUNK) {
                  this.#broadcastWs(
                    {
                      type: "profile_avatars_updated",
                      data: {
                        items: saved.seededItems.slice(i, i + AVATAR_WS_BROADCAST_CHUNK),
                        count: stats.count,
                        updated_at_ms: stats.updated_at_ms,
                      },
                    },
                    null
                  );
                }
              }
              this.#broadcastWs(
                {
                  type: "profile_sync",
                  data: buildProfileSyncWsData(saved.current.profile, {
                    syncVersion: saved.current.version,
                    updatedAtMs: saved.current.updated_at_ms,
                  }),
                },
                null
              );
            }
          } catch {
            // Ignore invalid remote profile
          }
        }
      }

      const avatarReconcile = await this.#reconcileAvatarsFromPeer(mId, avatarManifestRes);
      if (profileFetchOk && avatarReconcile.ok) {
        this.#clearReconcileRetry(mId);
      } else {
        this.#scheduleReconcileRetry(mId);
      }

      let prefsMerged = 0;
      if (stateRes.status === "fulfilled" && stateRes.value?.status === 200) {
        const prefs = Array.isArray(stateRes.value.body?.data?.prefs) ? stateRes.value.body.data.prefs : [];
        for (const p of prefs) {
          if (!p?.entity_id) continue;
          const prevLocal = this.#pool.getConversationPref(p.entity_id);
          const readUntilTsMs = Number(p.read_until_ts_ms ?? 0);
          const readMsgId = typeof p.read_msg_id === "string" ? p.read_msg_id.trim() : "";
          let localCursor = 0;
          let resolvedTs = readUntilTsMs;
          if (readUntilTsMs > 0 || readMsgId) {
            const translated = this.#pool.resolveLocalCursorForReadSync({
              entityId: p.entity_id,
              readMsgId,
              readUntilTsMs,
              ownerEntity: this.#ownerSyncEntity,
            });
            localCursor = translated.local_cursor_seq;
            resolvedTs = Math.max(resolvedTs, translated.read_until_ts_ms);
          }
          const remoteUpdatedAtMs = Number(p.updated_at_ms ?? 0);
          const canApplyLwwFlags =
            Number.isFinite(remoteUpdatedAtMs) &&
            remoteUpdatedAtMs > 0 &&
            remoteUpdatedAtMs > Number(prevLocal.updated_at_ms ?? 0);
          const hasReadAdvance =
            localCursor > Number(prevLocal.read_cursor_seq ?? 0) ||
            resolvedTs > Number(prevLocal.read_until_ts_ms ?? 0);
          if (!hasReadAdvance && !canApplyLwwFlags) continue;
          const nextPref = this.#pool.updateConversationPref(p.entity_id, {
            ...(localCursor > 0 ? { readCursorSeq: localCursor } : {}),
            ...(resolvedTs > 0 ? { readUntilTsMs: resolvedTs } : {}),
            ...(readMsgId ? { readMsgId } : {}),
            ...(canApplyLwwFlags && typeof p.muted === "boolean" ? { muted: p.muted } : {}),
            ...(canApplyLwwFlags && typeof p.pinned === "boolean" ? { pinned: p.pinned } : {}),
            updatedAtMs: canApplyLwwFlags ? remoteUpdatedAtMs : Math.max(Number(prevLocal.updated_at_ms ?? 0), 1),
          });
          if (hasReadAdvance) {
            this.#broadcastWs({ type: "read_sync", data: nextPref }, p.entity_id);
          }
          if (canApplyLwwFlags && (nextPref.muted !== prevLocal.muted || nextPref.pinned !== prevLocal.pinned)) {
            this.#broadcastWs({ type: "conversation_pref_updated", data: nextPref }, p.entity_id);
          }
          prefsMerged += 1;
        }
      }

      let tombstonesMerged = 0;
      let catalogAdded = 0;
      if (transferRes.status === "fulfilled" && transferRes.value?.status === 200) {
        const d = transferRes.value.body?.data ?? {};
        const tombstones = Array.isArray(d.tombstones) ? d.tombstones : [];
        for (const t of tombstones) {
          if (!t?.file_id) continue;
          await this.ingestTransferDelete({
            fileId: t.file_id,
            deletedAtMs: Number(t.deleted_at_ms ?? Date.now()),
            sourceMachine: String(t.deleted_by_machine || mId),
            emitWs: true,
          });
          tombstonesMerged += 1;
        }
        const files = Array.isArray(d.files) ? d.files : [];
        let catalogDirty = false;
        for (const f of files) {
          const fid = typeof f?.file_id === "string" ? f.file_id.trim() : "";
          if (!fid || this.#pool.isTransferFileTombstoned(fid)) continue;
          const srcMachine = String(f.source_machine || f.from_machine || mId);
          if (srcMachine === this.#pool.machineId) continue;
          if (!this.#remoteCatalogExtras.has(fid)) {
            this.#remoteCatalogExtras.set(fid, {
              file_id: fid,
              msg_id: f.msg_id ?? null,
              name: sanitizeSafeFileName(f.name || "transfer.bin", "transfer.bin"),
              bytes: Number(f.bytes ?? 0),
              mime_type: String(f.mime_type || "application/octet-stream"),
              sha256: typeof f.sha256 === "string" ? f.sha256.toLowerCase() : "",
              created_at_ms: Number(f.created_at_ms ?? Date.now()),
              source_machine: srcMachine,
              source_peer: String(f.source_peer || ""),
              has_thumb: Boolean(f.thumb_url || f.has_thumb),
            });
            catalogAdded += 1;
            catalogDirty = true;
          }
        }
        if (catalogDirty) this.#persistRemoteCatalog();
      }

      // Non-blocking background self-heal for pre-existing / missed remote thumbnails (transfer + P_owner chats)
      if (!this.#closed && !this.#pool.ringStore?.isClosed) {
        void this.backfillMissingThumbsFromPeer(mId).catch(() => {});
      }

      return {
        ok: true,
        profileUpdated,
        avatarsUpdated: avatarReconcile.avatarsUpdated,
        prefsMerged,
        tombstonesMerged,
        catalogAdded,
        directoryRefreshed: dirRes.status === "fulfilled" && Boolean(dirRes.value),
      };
    })();

    this.#inflightReconciles.set(mId, task);
    try {
      return await task;
    } finally {
      if (this.#inflightReconciles.get(mId) === task) {
        this.#inflightReconciles.delete(mId);
      }
    }
  }

  #setMissingThumbCooldown(fileId, expiresAtMs) {
    this.#missingThumbCooldowns.delete(fileId);
    this.#missingThumbCooldowns.set(fileId, expiresAtMs);
    while (this.#missingThumbCooldowns.size > MAX_MISSING_THUMB_COOLDOWNS) {
      const oldest = this.#missingThumbCooldowns.keys().next().value;
      if (oldest === undefined) break;
      this.#missingThumbCooldowns.delete(oldest);
    }
  }

  #isMissingThumbInCooldown(fileId, nowMs) {
    const exp = this.#missingThumbCooldowns.get(fileId);
    if (!exp) return false;
    if (nowMs >= exp) {
      this.#missingThumbCooldowns.delete(fileId);
      return false;
    }
    return true;
  }

  /**
   * Self-heals missing recent thumbnails (both File Transfer Assistant and P_owner chat images)
   * originating from `targetMachineId`, using LAN TLS first then 5G RPC, bounded concurrency,
   * 10-minute 404 negative caching, and immediate abort if the peer goes offline.
   */
  async backfillMissingThumbsFromPeer(targetMachineId, { limit = BACKFILL_THUMB_LIMIT } = {}) {
    const mId = String(targetMachineId ?? "").trim();
    if (!mId || mId === this.#pool.machineId || this.#closed || this.#lockscreenRescue || this.#pool.ringStore?.isClosed) {
      return { attempted: 0, fetched: 0, missing: 0, aborted: false };
    }
    if (this.#remotePeers.get(mId)?.lockscreen_rescue) {
      return { attempted: 0, fetched: 0, missing: 0, aborted: false };
    }
    if (this.#inflightThumbBackfills.has(mId)) {
      return await this.#inflightThumbBackfills.get(mId);
    }

    const maxItems = Math.max(1, Math.min(256, Math.floor(Number(limit) || BACKFILL_THUMB_LIMIT)));
    const task = (async () => {
      const nowMs = Date.now();
      const candidatesById = new Map();

      const consider = (fid, createdAtMs, hasThumb, mimeType) => {
        if (!fid || this.#pool.isTransferFileTombstoned(fid)) return;
        const mime = String(mimeType || "").toLowerCase();
        if (!hasThumb && !mime.startsWith("image/")) return;
        if (this.#mediaStore.getChatThumb(fid)) return;
        if (this.#isMissingThumbInCooldown(fid, nowMs)) return;
        const ts = Number(createdAtMs ?? 0) || 0;
        const prev = candidatesById.get(fid);
        if (!prev || ts > prev.created_at_ms) {
          candidatesById.set(fid, { file_id: fid, created_at_ms: ts });
        }
      };

      const catalog = this.collectRemoteTransferCatalog();
      for (const item of catalog.values()) {
        if (item.source_machine !== mId) continue;
        consider(item.file_id, item.created_at_ms, item.has_thumb, item.mime_type);
      }

      if (this.#ownerSyncEntity) {
        const recentMsgs = this.#pool.queryMessages({
          targetEntity: this.#ownerSyncEntity,
          matchLogicalEntity: false,
          excludeSystemControl: true,
          includeStates: false,
          limit: 400,
          order: "desc",
          latest: true,
        });
        for (const m of recentMsgs) {
          const atts = Array.isArray(m.payload?.meta?.attachments) ? m.payload.meta.attachments : [];
          for (const a of atts) {
            const fid = typeof a?.file_id === "string" ? a.file_id.trim() : "";
            if (!fid) continue;
            const srcMachine = String(a.source_machine || m.from_machine || "");
            if (srcMachine !== mId) continue;
            consider(fid, a.created_at_ms ?? m.created_at_ms, a.has_thumb, a.mime_type);
          }
        }
      }

      const queue = [...candidatesById.values()]
        .sort((a, b) => b.created_at_ms - a.created_at_ms)
        .slice(0, maxItems);
      if (queue.length === 0) {
        return { attempted: 0, fetched: 0, missing: 0, aborted: false };
      }

      let cursor = 0;
      let attempted = 0;
      let fetched = 0;
      let missing = 0;
      let consecutiveTimeouts = 0;
      let aborted = false;

      const worker = async () => {
        while (!aborted && !this.#closed && !this.#pool.ringStore?.isClosed) {
          const idx = cursor++;
          if (idx >= queue.length) break;
          const item = queue[idx];
          if (this.#mediaStore.getChatThumb(item.file_id)) continue;
          attempted += 1;
          try {
            const res = await this.ensureRemoteTransferFile(item.file_id, {
              variant: "thumb",
              sourceMachineHint: mId,
            });
            if (this.#closed || this.#pool.ringStore?.isClosed) {
              aborted = true;
              break;
            }
            consecutiveTimeouts = 0;
            if (res) {
              fetched += 1;
            } else {
              missing += 1;
              this.#setMissingThumbCooldown(item.file_id, Date.now() + MISSING_THUMB_COOLDOWN_MS);
            }
          } catch (err) {
            const code = err?.code;
            if (
              code === "SOURCE_MACHINE_OFFLINE" ||
              code === "NO_ACTIVE_CLOUD_NODES" ||
              code === "ALL_CLOUD_NODES_FAILED"
            ) {
              aborted = true;
              break;
            }
            if (code === "PEER_RPC_TIMEOUT" || code === "RPC_TIMEOUT" || code === "CONNECTION_CLOSED") {
              consecutiveTimeouts += 1;
              if (consecutiveTimeouts >= 2) {
                aborted = true;
                break;
              }
            }
          }
        }
      };

      const workers = Array.from({ length: Math.min(BACKFILL_THUMB_CONCURRENCY, queue.length) }, () => worker());
      await Promise.allSettled(workers);
      return { attempted, fetched, missing, aborted };
    })();

    this.#inflightThumbBackfills.set(mId, task);
    try {
      return await task;
    } finally {
      if (this.#inflightThumbBackfills.get(mId) === task) {
        this.#inflightThumbBackfills.delete(mId);
      }
    }
  }
}
