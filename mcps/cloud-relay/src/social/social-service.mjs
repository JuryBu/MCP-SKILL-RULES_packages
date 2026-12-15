import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRelayError, isSocialEntity, ORIGIN_KINDS } from "../protocol.mjs";
import { sha256Hex } from "../crypto.mjs";
import { isPathInsideRoot } from "../gateway/http-utils.mjs";
import {
  CBIN_V2_MAX_PLAIN_BYTES,
  SOCIAL_ENC_SCHEMES,
  decodeDeviceMigrationD1,
  decodeFriendCardF1,
  decodeRecoveryCode,
  decryptCbinV2Buffer,
  decryptSocialEnvelope,
  deriveDmRootKey,
  deriveUidFromEd25519Pk,
  encodeDeviceMigrationD1,
  encodeFriendCardF1,
  encryptCbinV2Buffer,
  encryptSocialEnvelope,
  signAuthV2User,
  signDeviceRevocationNotice,
  signRecoveryEnroll,
  unwrapEpochKeyV2,
  validateWebpBase64,
  verifyDeviceCert,
  verifyDeviceRevocationNotice,
  wrapEpochKeyV2,
} from "./identity-crypto.mjs";

const SOCIAL_RETENTION_TTL_SEC = 14 * 24 * 60 * 60;
const SOCIAL_RETENTION_DEFAULT_MS = SOCIAL_RETENTION_TTL_SEC * 1000;
const AI_CONTEXT_MAX_FILES = 4;
const AI_CONTEXT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const RANGE_SYNC_FETCH_BATCH = 64;
const SOCIAL_MAX_ATTACHMENTS = 8;
const SOCIAL_MAX_BODY_BYTES = 64 * 1024;
const SOCIAL_MAX_STICKER_BYTES = 32 * 1024;
const SOCIAL_MAX_ENVELOPE_PLAIN_BYTES = 220 * 1024;
const SAFE_BUNDLE_ID_RE = /^[a-zA-Z0-9_-]{4,96}$/;

function makeSocialId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
}

function sanitizeSticker(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const allowed = ["id", "label", "emoji", "pack_id", "asset_id", "mime_type", "width", "height", "file_id", "bundle_id"];
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(raw, k) && raw[k] !== undefined && raw[k] !== null) {
      const v = raw[k];
      if (typeof v === "string") out[k] = v.slice(0, 256);
      else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
  }
  if (Object.keys(out).length === 0) return null;
  if (Buffer.byteLength(JSON.stringify(out), "utf8") > SOCIAL_MAX_STICKER_BYTES) {
    throw createRelayError("STICKER_TOO_LARGE", "Sticker metadata exceeds 32 KiB limit");
  }
  return out;
}

function sanitizeReplyPreview(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const msgId = typeof raw.msg_id === "string" ? raw.msg_id.trim().slice(0, 128) : "";
  if (!msgId) return null;
  return {
    msg_id: msgId,
    sender_uid: typeof raw.sender_uid === "string" ? raw.sender_uid.trim().slice(0, 64) : "",
    excerpt: typeof raw.excerpt === "string" ? raw.excerpt.slice(0, 200) : "",
  };
}

function guessMediaKind(mime = "", name = "") {
  const m = String(mime || "").toLowerCase();
  const n = String(name || "").toLowerCase();
  if (m.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(n)) return "image";
  if (m.startsWith("audio/") || /\.(m4a|ogg|opus|wav|mp3|amr|aac|webm)$/i.test(n)) return "voice";
  if (m.startsWith("video/") || /\.(mp4|mov|mkv)$/i.test(n)) return "video";
  return "file";
}

function guessMimeFromName(name = "") {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return "audio/ogg";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

/**
 * CatLink v2.0.0 Social Domain Coordinator (for CatLink-Bridge).
 * - Strictly isolated from owner `catlink-ring.sqlite` and `cluster_secret` payloads.
 * - Manages permanent Ed25519/X25519 identity, 1v1 E2EE DMs, multi-device `account_sync_v2`,
 *   14d cloud `RangeSync` on `namespace: "social"`, `CBIN-V2` media encryption/caching,
 *   and read-only friend context retrieval for AI `@` mentions.
 */
export class SocialService {
  #pool;
  #store;
  #broadcastWs;
  #workDir;
  #deviceLabel;
  #platform;
  #defaultDisplayName;
  #pendingEnrollToken = null;
  #pendingRecoveryEnroll = false;
  #poolHandlers = [];
  #closed = false;
  #mediaDownloadInflight = new Map();
  #peerDeviceFetchInflight = new Map();
  #onlineDevicesByUid = new Map();
  #domainOperatorCertHandler = null;

  constructor({
    pool,
    store,
    broadcastWs = () => {},
    workDir = os.tmpdir(),
    masterSeed = null,
    displayName = "Owner",
    deviceLabel = "CatLink Bridge",
    platform = process.platform === "win32" ? "windows" : process.platform,
  }) {
    if (!pool || !store) {
      throw createRelayError("SOCIAL_SERVICE_INVALID", "SocialService requires pool and store");
    }
    this.#pool = pool;
    this.#store = store;
    this.#broadcastWs = typeof broadcastWs === "function" ? broadcastWs : () => {};
    this.#workDir = path.resolve(workDir);
    this.#deviceLabel = String(deviceLabel || "CatLink Bridge");
    this.#platform = String(platform || "windows");
    this.#defaultDisplayName = String(displayName || "Owner");

    this.#store.ensureIdentity({
      masterSeed,
      displayName: this.#defaultDisplayName,
      deviceLabel: this.#deviceLabel,
      platform: this.#platform,
    });
  }

  get store() {
    return this.#store;
  }

  get uid() {
    return this.#store.getIdentity()?.uid ?? null;
  }

  get deviceId() {
    return this.#store.getIdentity()?.device_id ?? null;
  }

  get socialPeerId() {
    const id = this.#store.getIdentity();
    return id ? `${id.uid}:${id.device_id}` : null;
  }

  setDomainOperatorCertHandler(handler) {
    this.#domainOperatorCertHandler = typeof handler === "function" ? handler : null;
  }

  async sendAccountSyncPayload(payload) {
    return await this.#sendAccountSync(payload);
  }

  async refreshSelfDevices({ conn = null } = {}) {
    const id = this.#store.getIdentity();
    if (!id?.uid || !id?.ed25519_pk) return;
    await this.#fetchPeerDevices(id.uid, id.ed25519_pk, conn).catch(() => {});
  }

  /**
   * Returns a `socialAuthProvider` callback suitable for `CloudRelayPool` / `CloudNodeConnection`
   * so the Bridge authenticates with `owner_dual_v2` over `b"CRLY\x02"`.
   */
  getSocialAuthProvider() {
    return () => {
      const id = this.#store.getIdentity({ includeSecrets: true });
      if (!id) return null;
      const enrollTok = this.#pendingEnrollToken;
      const recoveryEnroll = this.#pendingRecoveryEnroll;
      return {
        uid: id.uid,
        device_id: id.device_id,
        device_cert: id.device_cert,
        account_cert: id.account_cert ?? undefined,
        ...(enrollTok ? { device_enroll_token: enrollTok } : {}),
        ...(recoveryEnroll
          ? {
              recovery_enroll: true,
              signRecoveryEnroll: ({ challenge, uid, device_id, timestamp_ms }) =>
                signRecoveryEnroll(id.derived.ed25519Seed, { challenge, uid, device_id, timestamp_ms }),
            }
          : {}),
        signUserAuth: ({ challenge, uid, device_id, timestamp_ms }) =>
          signAuthV2User(id.device_sk_raw, { challenge, uid, device_id, timestamp_ms }),
      };
    };
  }

  start() {
    this.#unbindPool();
    const bind = (ev, fn) => {
      this.#pool.on(ev, fn);
      this.#poolHandlers.push({ ev, fn });
    };

    bind("node_connected", ({ nodeId, authOk }) => {
      if (this.#closed) return;
      void this.#onNodeConnected(nodeId, authOk).catch(() => {});
    });
    bind("social_envelope", ({ nodeId, conn, envelope }) => {
      if (this.#closed) return;
      void this.handleInboundSocialEnvelope(envelope, { nodeId, conn }).catch(() => {});
    });
    bind("social_state_track", ({ nodeId, stateUpdate }) => {
      if (this.#closed) return;
      this.#handleInboundSocialState(nodeId, stateUpdate);
    });
    bind("social_event", (ev) => {
      if (this.#closed) return;
      void this.#handleSocialEvent(ev).catch(() => {});
    });
    bind("peer_presence", (presence) => {
      if (this.#closed) return;
      this.#handlePeerPresence(presence);
    });
  }

  close() {
    this.#closed = true;
    this.#unbindPool();
  }

  #unbindPool() {
    for (const { ev, fn } of this.#poolHandlers) {
      this.#pool.off(ev, fn);
    }
    this.#poolHandlers = [];
  }

  // ---- Identity, Cards, Recovery & Device Migration ----

  getIdentitySummary() {
    const id = this.#store.getIdentity();
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    return {
      uid: id.uid,
      safety_code: id.safety_code,
      device_id: id.device_id,
      account_ed25519_pk: id.ed25519_pk,
      account_x25519_pk: id.x25519_pk,
      display_name: id.display_name,
      avatar_webp_b64: id.avatar_webp_b64,
      profile_ver: id.profile_ver,
      card_ver: id.card_ver,
      allow_direct_add: id.allow_direct_add,
      show_online_presence: id.show_online_presence,
      send_read_receipts: id.send_read_receipts,
    };
  }

  exportRecoveryCode() {
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    return {
      uid: id.uid,
      safety_code: id.safety_code,
      recovery_code: id.derived.recoveryCode,
    };
  }

  createFriendCard({
    reusable = false,
    ttlSec = 86_400,
    includeAdmission = true,
    maxUses = 1,
    admTtlSec = 86_400,
    relaysOverride = null,
  } = {}) {
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const homeRelays =
      Array.isArray(relaysOverride) && relaysOverride.length > 0
        ? relaysOverride
        : this.#pool.getActiveCloudRelayDescriptors();
    if (homeRelays.length === 0) {
      throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No active cloud relay nodes available to embed in friend card");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const cardTtl = Number(ttlSec);
    const cardExpSec =
      reusable && cardTtl === 0
        ? 0
        : nowSec + Math.max(60, Math.min(30 * 86_400, Number.isFinite(cardTtl) && cardTtl > 0 ? Math.floor(cardTtl) : 86_400));

    let admission = null;
    if (includeAdmission) {
      const admExp = nowSec + Math.max(60, Math.min(30 * 86_400, Number(admTtlSec) || 86_400));
      admission = {
        tidRaw8: crypto.randomBytes(8),
        issuerNodeId: homeRelays[0].node_id,
        expSec: admExp,
        maxUses: Math.max(1, Math.min(65_535, Math.floor(Number(maxUses) || 1))),
        ownerEd25519Seed: id.derived.ed25519Seed,
      };
    }

    const encoded = encodeFriendCardF1({
      accountIdentity: id.derived,
      displayName: id.display_name || this.#defaultDisplayName,
      cardVer: id.card_ver,
      cidRaw8: crypto.randomBytes(8),
      cardExpSec,
      reusable: Boolean(reusable),
      homeRelays,
      admission,
    });
    return {
      uri: encoded.uri,
      uid: id.uid,
      safety_code: id.safety_code,
      reusable: Boolean(reusable),
      card_exp_sec: cardExpSec,
      has_admission: Boolean(admission),
      relays_count: homeRelays.length,
      char_length: encoded.uri.length,
    };
  }

  async createMigrationQr({ labelHint = "", ttlSec = 180 } = {}) {
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const homeRelays = this.#pool.getActiveCloudRelayDescriptors();
    if (homeRelays.length === 0) {
      throw createRelayError("NO_ACTIVE_CLOUD_NODES", "No active cloud relay nodes available for device migration");
    }
    const clampedTtl = Math.max(60, Math.min(600, Math.floor(Number(ttlSec) || 180)));
    const authRes = await this.#pool.sendSocialControl("authorize_new_device", {
      ttl_sec: clampedTtl,
      ...(labelHint ? { label_hint: String(labelHint).slice(0, 128) } : {}),
    });
    const enrollToken = authRes?.data?.device_enroll_token;
    if (!enrollToken) {
      throw createRelayError("ENROLL_TOKEN_MISSING", "Cloud did not return device_enroll_token");
    }
    const expSec = Math.floor((Number(authRes?.data?.expires_at_ms) || Date.now() + clampedTtl * 1000) / 1000);
    const d1 = encodeDeviceMigrationD1({
      accountIdentity: id.derived,
      homeRelays,
      deviceEnrollToken: enrollToken,
      expSec,
    });
    return {
      uri: d1.uri,
      confirm_6: d1.confirm_6,
      expires_at_ms: expSec * 1000,
      uid: id.uid,
    };
  }

  async importMigrationQr(d1Uri) {
    const decoded = decodeDeviceMigrationD1(d1Uri);
    const nowSec = Math.floor(Date.now() / 1000);
    if (decoded.exp_sec > 0 && nowSec > decoded.exp_sec) {
      throw createRelayError("D1_EXPIRED", "Device migration QR has expired");
    }
    this.#pendingEnrollToken = decoded.device_enroll_token;
    this.#pendingRecoveryEnroll = false;
    const id = this.#store.ensureIdentity({
      masterSeed: Buffer.from(decoded.account_master_seed_hex, "hex"),
      displayName: this.#defaultDisplayName,
      deviceLabel: this.#deviceLabel,
      platform: this.#platform,
      forceNewDevice: true,
    });
    if (this.#pool.isTenantMode && this.socialPeerId && typeof this.#pool.setPeerId === "function") {
      this.#pool.setPeerId(this.socialPeerId);
    }
    // Immediately reconnect all cloud sessions using the new identity + single-use enroll token (sequential first node)
    if (typeof this.#pool.reconnectAllNodes === "function") {
      await this.#pool.reconnectAllNodes({ sequentialFirst: true }).catch(() => {});
    }
    this.#broadcastWs({ type: "social_identity_updated", data: this.getIdentitySummary() });
    return {
      uid: id.uid,
      safety_code: id.safety_code,
      device_id: id.device_id,
      confirm_6: decoded.confirm_6,
      home_relays: decoded.home_relays,
    };
  }

  async importRecoveryCode(recoveryCode) {
    const seedBuf = decodeRecoveryCode(recoveryCode);
    this.#pendingEnrollToken = null;
    this.#pendingRecoveryEnroll = true;
    const id = this.#store.ensureIdentity({
      masterSeed: seedBuf,
      displayName: this.#defaultDisplayName,
      deviceLabel: this.#deviceLabel,
      platform: this.#platform,
      forceNewDevice: true,
    });
    if (this.#pool.isTenantMode && this.socialPeerId && typeof this.#pool.setPeerId === "function") {
      this.#pool.setPeerId(this.socialPeerId);
    }
    if (typeof this.#pool.reconnectAllNodes === "function") {
      await this.#pool.reconnectAllNodes({ sequentialFirst: false }).catch(() => {});
    }
    this.#broadcastWs({ type: "social_identity_updated", data: this.getIdentitySummary() });
    return {
      uid: id.uid,
      safety_code: id.safety_code,
      device_id: id.device_id,
    };
  }

  // ---- Privacy Settings, Profile Sync & Device Management ----

  async updateSettings({
    display_name,
    avatar_webp_b64,
    allow_direct_add,
    show_online_presence,
    send_read_receipts,
    bump_card_ver = false,
  } = {}) {
    const { identity, profileChanged, settingsChanged } = this.#store.updateIdentitySettings({
      display_name,
      avatar_webp_b64,
      allow_direct_add,
      show_online_presence,
      send_read_receipts,
      bump_card_ver,
    });

    const privacyPatch = {};
    if (allow_direct_add !== undefined) privacyPatch.allow_direct_add = identity.allow_direct_add;
    if (show_online_presence !== undefined) privacyPatch.show_online_presence = identity.show_online_presence;
    if (send_read_receipts !== undefined) privacyPatch.send_read_receipts = identity.send_read_receipts;
    if (bump_card_ver) privacyPatch.min_card_ver = identity.card_ver;
    if (Object.keys(privacyPatch).length > 0 && this.#pool.getV2AuthenticatedConnections().length > 0) {
      await this.#pool.sendSocialControl("update_privacy", privacyPatch).catch(() => {});
    }

    if (profileChanged) {
      void this.#broadcastProfileUpdateToFriendsAndSelf(identity).catch(() => {});
    }
    if (settingsChanged) {
      void this.#sendAccountSync({
        op: "sync_settings",
        allow_direct_add: identity.allow_direct_add,
        show_online_presence: identity.show_online_presence,
        send_read_receipts: identity.send_read_receipts,
        card_ver: identity.card_ver,
        updated_at_ms: Date.now(),
      }).catch(() => {});
    }
    const summary = this.getIdentitySummary();
    if (profileChanged || settingsChanged) {
      this.#broadcastWs({ type: "social_identity_updated", data: summary });
    }
    return summary;
  }

  async #broadcastProfileUpdateToFriendsAndSelf(identity) {
    if (this.#pool.getV2AuthenticatedConnections().length === 0) return;
    // 1. Account multi-device sync
    await this.#sendAccountSync({
      op: "sync_profile",
      display_name: identity.display_name,
      avatar_webp_b64: identity.avatar_webp_b64,
      profile_ver: identity.profile_ver,
      updated_at_ms: Date.now(),
    }).catch(() => {});

    // 2. Active unblocked friends receive E2EE `dm_profile_card`
    const contacts = this.#store.listContacts({ includeRemoved: false }).filter((c) => !c.blocked);
    for (const c of contacts) {
      await this.#sendControlDmPayload(c, {
        v: 2,
        op: "dm_profile_card",
        profile_ver: identity.profile_ver,
        display_name: identity.display_name,
        avatar_webp_b64: identity.avatar_webp_b64,
      }).catch(() => {});
    }
  }

  async listDevices() {
    const res = await this.#pool.sendSocialControl("list_devices", {});
    return res?.data?.devices ?? [];
  }

  async revokeDevice(deviceId) {
    const targetDev = String(deviceId ?? "").trim();
    if (!targetDev) throw createRelayError("DEVICE_ID_REQUIRED", "device_id is required");
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const notice = signDeviceRevocationNotice(id.derived, {
      device_id: targetDev,
      revoked_at_ms: Date.now(),
    });
    const res = await this.#pool.sendSocialControl("revoke_device", {
      device_id: targetDev,
      revocation_notice: notice,
    });
    this.#store.markPeerDeviceRevoked(id.uid, targetDev, {
      revokedAtMs: notice.revoked_at_ms,
      ownerSigHex: notice.owner_sig_hex,
    });
    this.#broadcastWs({
      type: "social_device_revoked",
      data: { uid: id.uid, device_id: targetDev, revoked_at_ms: notice.revoked_at_ms },
    });
    return res?.data ?? { device_id: targetDev, revoked: true };
  }

  async getQuota() {
    const res = await this.#pool.sendSocialControl("get_quota", {});
    return res?.data ?? {};
  }

  // ---- Friends Lifecycle ----

  async addFriendFromCard({ cardUri, alias = null } = {}) {
    const rawUri = String(cardUri ?? "").trim();
    if (!rawUri) throw createRelayError("CARD_URI_INVALID", "card_uri is required");
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");

    let cardBytes;
    if (rawUri.startsWith("catlink://f1#")) {
      cardBytes = Buffer.from(rawUri.slice("catlink://f1#".length), "base64url");
    } else {
      cardBytes = Buffer.from(rawUri, "base64url");
    }
    const decoded = decodeFriendCardF1(cardBytes);
    if (decoded.uid === id.uid) {
      throw createRelayError("SELF_DM_FORBIDDEN", "Cannot add yourself as a friend");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (decoded.card_exp_sec > 0 && nowSec > decoded.card_exp_sec) {
      throw createRelayError("CARD_EXPIRED", "Friend card has expired");
    }

    const res = await this.#pool.sendSocialControl("open_dm", {
      target_uid: decoded.uid,
      card_bytes_b64: cardBytes.toString("base64"),
    });
    const data = res?.data ?? {};
    const contact = this.#store.upsertContact({
      peerUid: decoded.uid,
      selfUid: id.uid,
      ed25519Pk: data.peer_ed_pk || decoded.account_ed25519_pk,
      x25519Pk: data.peer_x_pk || decoded.account_x25519_pk,
      displayName: data.peer_name || decoded.display_name || decoded.uid,
      alias: alias !== null && alias !== undefined ? alias : undefined,
      blocked: false,
      removed: false,
      dmGrantCert: data.dm_grant_cert ?? null,
      updatedAtMs: Date.now(),
    });
    if (Number(data.key_epoch) > 1) {
      this.#store.ensureRoom({ roomId: contact.dm_id, roomKind: "dm", peerUid: contact.peer_uid, keyEpoch: Number(data.key_epoch) });
    }

    await this.#pool.updateSocialSubscriptionsAll({ add: [contact.dm_id] }).catch(() => {});
    const dirEntry = this.buildFriendDirectoryEntries().find((f) => f.entity_id === contact.dm_id) ?? null;
    this.#broadcastWs({ type: "social_friend_updated", data: dirEntry ?? contact }, contact.dm_id);
    void this.#syncFriendBookToSelf().catch(() => {});
    void this.#replayPendingEnvelopes(contact.dm_id).catch(() => {});

    return {
      entity_id: contact.dm_id,
      room_id: contact.dm_id,
      peer_uid: contact.peer_uid,
      display_name: contact.display_name,
      alias: contact.alias,
      key_epoch: Number(data.key_epoch || 1),
      friend: dirEntry,
    };
  }

  async updateFriendAlias(peerUid, alias) {
    const uid = String(peerUid ?? "").trim();
    const id = this.#store.getIdentity();
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const existing = this.#store.getContact(uid);
    if (!existing || existing.removed) {
      throw createRelayError("FRIEND_NOT_FOUND", `Friend ${uid} not found`);
    }
    const now = Date.now();
    const updated = this.#store.upsertContact({
      peerUid: uid,
      selfUid: id.uid,
      ed25519Pk: existing.ed25519_pk,
      x25519Pk: existing.x25519_pk,
      alias: alias === null || alias === undefined || String(alias).trim() === "" ? null : String(alias).trim(),
      aliasUpdatedAtMs: now,
      updatedAtMs: now,
    });
    const dirEntry = this.buildFriendDirectoryEntries().find((f) => f.entity_id === updated.dm_id) ?? null;
    this.#broadcastWs({ type: "social_friend_updated", data: dirEntry ?? updated }, updated.dm_id);
    void this.#syncFriendBookToSelf().catch(() => {});
    return dirEntry ?? updated;
  }

  async blockFriend(peerUid, blocked = true) {
    const uid = String(peerUid ?? "").trim();
    const id = this.#store.getIdentity();
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const existing = this.#store.getContact(uid);
    if (!existing) {
      throw createRelayError("FRIEND_NOT_FOUND", `Friend ${uid} not found`);
    }
    await this.#pool.sendSocialControl("block_user", { target_uid: uid, blocked: Boolean(blocked) });
    const updated = this.#store.upsertContact({
      peerUid: uid,
      selfUid: id.uid,
      ed25519Pk: existing.ed25519_pk,
      x25519Pk: existing.x25519_pk,
      displayName: existing.display_name,
      blocked: Boolean(blocked),
      updatedAtMs: Date.now(),
    });
    if (blocked) {
      await this.#pool.updateSocialSubscriptionsAll({ remove: [updated.dm_id] }).catch(() => {});
    } else if (!updated.removed) {
      await this.#pool.updateSocialSubscriptionsAll({ add: [updated.dm_id] }).catch(() => {});
    }
    const dirEntry = this.buildFriendDirectoryEntries().find((f) => f.entity_id === updated.dm_id) ?? null;
    this.#broadcastWs({ type: "social_friend_updated", data: dirEntry ?? updated }, updated.dm_id);
    void this.#syncFriendBookToSelf().catch(() => {});
    return { peer_uid: uid, entity_id: updated.dm_id, blocked: updated.blocked };
  }

  async removeFriend(peerUid) {
    const uid = String(peerUid ?? "").trim();
    const id = this.#store.getIdentity();
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const existing = this.#store.getContact(uid);
    if (!existing) {
      throw createRelayError("FRIEND_NOT_FOUND", `Friend ${uid} not found`);
    }
    await this.#pool.sendSocialControl("remove_friend", { target_uid: uid }).catch((err) => {
      if (err?.code !== "ROOM_NOT_FOUND") throw err;
    });
    this.#store.upsertContact({
      peerUid: uid,
      selfUid: id.uid,
      ed25519Pk: existing.ed25519_pk,
      x25519Pk: existing.x25519_pk,
      displayName: existing.display_name,
      removed: true,
      updatedAtMs: Date.now(),
    });
    await this.#pool.updateSocialSubscriptionsAll({ remove: [existing.dm_id] }).catch(() => {});
    this.#broadcastWs({ type: "social_friend_removed", data: { peer_uid: uid, entity_id: existing.dm_id } }, existing.dm_id);
    void this.#syncFriendBookToSelf().catch(() => {});
    return { peer_uid: uid, entity_id: existing.dm_id, removed: true };
  }

  async proposeDmRekey(entityId) {
    const roomId = String(entityId ?? "").trim();
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const contact = this.#store.getContactByDmId(roomId);
    if (!contact || contact.removed || contact.blocked) {
      throw createRelayError("FRIEND_NOT_FOUND", `Active friend room ${roomId} not found`);
    }
    const room = this.#store.getRoom(roomId) ?? this.#store.ensureRoom({ roomId, roomKind: "dm", peerUid: contact.peer_uid });
    const prevEpoch = Number(room.key_epoch || 1);
    const prevEpochKey = this.#resolveDmEpochKey(roomId, prevEpoch, contact, id);
    const nextEpoch = prevEpoch + 1;
    const newKey = crypto.randomBytes(32);

    const wrappedPeer = wrapEpochKeyV2({
      room_id: roomId,
      new_epoch: nextEpoch,
      sender_uid: id.uid,
      recipient_uid: contact.peer_uid,
      recipient_x25519_pk_hex: contact.x25519_pk,
      epochKey32: newKey,
      senderDeviceEd25519Seed: id.device_sk_raw,
    });
    const wrappedSelf = wrapEpochKeyV2({
      room_id: roomId,
      new_epoch: nextEpoch,
      sender_uid: id.uid,
      recipient_uid: id.uid,
      recipient_x25519_pk_hex: id.x25519_pk,
      epochKey32: newKey,
      senderDeviceEd25519Seed: id.device_sk_raw,
    });

    const res = await this.#pool.sendSocialControl("propose_rekey", {
      room_id: roomId,
      expected_epoch: prevEpoch,
      wrapped_keys: [wrappedPeer, wrappedSelf],
    });
    const committedEpoch = Number(res?.data?.new_epoch ?? nextEpoch);
    this.#store.saveRoomEpochKey(roomId, committedEpoch, newKey);

    // Persist new epoch key across offline devices (14d RangeSync durable backup):
    // 1. Same-account offline devices receive key via `account_sync_v2`
    await this.#sendAccountSync({
      op: "sync_room_key",
      room_id: roomId,
      key_epoch: committedEpoch,
      epoch_key_b64: newKey.toString("base64"),
      updated_at_ms: Date.now(),
    }).catch(() => {});
    // 2. Offline friend devices receive `dm_rekey_key` carrying the ECIES `wrappedPeer` encrypted under prevEpoch
    if (prevEpochKey) {
      await this.#sendControlDmPayload(
        contact,
        {
          v: 2,
          op: "dm_rekey_key",
          room_id: roomId,
          new_epoch: committedEpoch,
          wrapped_key: wrappedPeer,
        },
        { keyEpochOverride: prevEpoch, epochKeyOverride: prevEpochKey }
      ).catch(() => {});
    }

    return {
      room_id: roomId,
      key_epoch: committedEpoch,
    };
  }

  // ---- Messaging, Attachments (CBIN-V2), Recall, Read & Prefs ----

  #resolveDmEpochKey(roomId, epoch, contact, identityWithSecrets) {
    if (epoch <= 1) {
      return deriveDmRootKey(
        identityWithSecrets.derived.x25519Sk,
        Buffer.from(contact.x25519_pk, "hex"),
        identityWithSecrets.uid,
        contact.peer_uid,
        identityWithSecrets.derived.x25519Pk
      );
    }
    return this.#store.getRoomEpochKey(roomId, epoch);
  }

  async sendFriendMessage({
    targetEntity,
    body = "",
    resolvedFiles = [],
    inReplyTo = null,
    replyPreview = null,
    sticker = null,
    msgId = null,
    dedupeKey = null,
  } = {}) {
    const roomId = String(targetEntity ?? "").trim();
    if (roomId.startsWith("room:")) {
      throw createRelayError("FEATURE_DISABLED", "Mixed group rooms (room:*) are reserved for Phase 2");
    }
    if (!roomId.startsWith("dm:")) {
      throw createRelayError("SOCIAL_ENTITY_INVALID", `Expected canonical dm:<min>:<max>, got ${roomId}`);
    }
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const contact = this.#store.getContactByDmId(roomId);
    if (!contact || contact.removed) {
      throw createRelayError("FRIEND_NOT_FOUND", `Friend room ${roomId} not found`);
    }
    if (contact.blocked) {
      throw createRelayError("FRIEND_BLOCKED", "Unblock friend before sending messages");
    }
    const room = this.#store.getRoom(roomId) ?? this.#store.ensureRoom({ roomId, roomKind: "dm", peerUid: contact.peer_uid });
    const keyEpoch = Number(room.key_epoch || 1);
    const epochKey = this.#resolveDmEpochKey(roomId, keyEpoch, contact, id);
    if (!epochKey) {
      throw createRelayError("ROOM_KEY_MISSING", `Missing epoch ${keyEpoch} key for ${roomId}`);
    }

    const bodyStr = typeof body === "string" ? body : "";
    if (Buffer.byteLength(bodyStr, "utf8") > SOCIAL_MAX_BODY_BYTES) {
      throw createRelayError("MESSAGE_BODY_TOO_LARGE", `Social message body exceeds ${SOCIAL_MAX_BODY_BYTES} bytes`);
    }
    if (!Array.isArray(resolvedFiles) || resolvedFiles.length > SOCIAL_MAX_ATTACHMENTS) {
      throw createRelayError("TOO_MANY_ATTACHMENTS", `At most ${SOCIAL_MAX_ATTACHMENTS} attachments per social message`);
    }
    const cleanSticker = sanitizeSticker(sticker);
    let resolvedReplyPreview = sanitizeReplyPreview(replyPreview);
    if (!resolvedReplyPreview && inReplyTo) {
      const orig = this.#store.getMessageById(roomId, String(inReplyTo), id.uid);
      if (orig && !orig.recalled) {
        resolvedReplyPreview = {
          msg_id: orig.msg_id,
          sender_uid: orig.sender_uid,
          excerpt: String(orig.body || "").slice(0, 140),
        };
      }
    }

    // Validate thumbs and pre-check serialized plain envelope budget BEFORE uploading any cloud bundles
    // (prevents orphan cloud bundles if body+thumbs exceed cloud 256 KiB envelope limit).
    const validatedThumbs = [];
    let estAttMetaBytes = 0;
    for (let idx = 0; idx < resolvedFiles.length; idx += 1) {
      const f = resolvedFiles[idx];
      const validThumb =
        f.thumb_webp_b64 !== undefined && f.thumb_webp_b64 !== null && f.thumb_webp_b64 !== ""
          ? validateWebpBase64(f.thumb_webp_b64, { maxBytes: 32 * 1024, stripDataUrl: false })
          : null;
      validatedThumbs.push(validThumb);
      estAttMetaBytes += 512 + Buffer.byteLength(String(f.name || ""), "utf8") + (validThumb ? validThumb.length : 0);
    }
    const estPlainBytes =
      Buffer.byteLength(bodyStr, "utf8") +
      (cleanSticker ? Buffer.byteLength(JSON.stringify(cleanSticker), "utf8") : 0) +
      (resolvedReplyPreview ? Buffer.byteLength(JSON.stringify(resolvedReplyPreview), "utf8") : 0) +
      estAttMetaBytes +
      512;
    if (estPlainBytes > SOCIAL_MAX_ENVELOPE_PLAIN_BYTES) {
      throw createRelayError(
        "SOCIAL_PAYLOAD_TOO_LARGE",
        `Estimated social envelope plain size ${estPlainBytes} exceeds ${SOCIAL_MAX_ENVELOPE_PLAIN_BYTES} bytes`
      );
    }

    // Encrypt & upload any attachments via CBIN-V2 (per-file random 32B key)
    const attachments = [];
    for (let idx = 0; idx < resolvedFiles.length; idx += 1) {
      const f = resolvedFiles[idx];
      const validThumb = validatedThumbs[idx];
      const plainBytes = await fs.readFile(f.filePath);
      if (plainBytes.length === 0 || plainBytes.length > CBIN_V2_MAX_PLAIN_BYTES) {
        throw createRelayError(
          plainBytes.length === 0 ? "FILE_EMPTY" : "FILE_TOO_LARGE",
          `Social attachment ${f.name} size ${plainBytes.length} out of 1..${CBIN_V2_MAX_PLAIN_BYTES} bounds`
        );
      }
      const bundleId = makeSocialId("sbnd");
      const fileKey32 = crypto.randomBytes(32);
      const baseNonce12 = crypto.randomBytes(12);
      const enc = encryptCbinV2Buffer({ plainBytes, fileKey32, bundleId, baseNonce12 });
      const tmpDir = path.join(this.#workDir, "social-upload-tmp");
      await fs.mkdir(tmpDir, { recursive: true });
      const tmpFile = path.join(tmpDir, `${bundleId}.cbin2`);
      await fs.writeFile(tmpFile, enc.cbinBytes);
      let uploaded;
      try {
        uploaded = await this.#pool.uploadBundle({
          bundlePath: tmpFile,
          bundleSha256: enc.bundleSha256,
          totalBytes: enc.cbinBytes.length,
          bundleId,
          targetEntity: roomId,
          ttlSec: SOCIAL_RETENTION_TTL_SEC,
        });
      } finally {
        await fs.unlink(tmpFile).catch(() => {});
      }

      const mime = f.mime_type || guessMimeFromName(f.name);
      const kind = f.kind || guessMediaKind(mime, f.name);
      this.#store.saveMediaFile({
        bundleId,
        roomId,
        nodeId: uploaded.node_id,
        name: f.name,
        mime,
        kind,
        plainBytes: plainBytes.length,
        plainSha256: enc.plainSha256,
        bundleSha256: enc.bundleSha256,
        thumbWebpB64: validThumb,
        durationMs: f.duration_ms ?? null,
        width: f.width ?? null,
        height: f.height ?? null,
        buffer: plainBytes,
      });

      attachments.push({
        att_id: `att_${String(idx + 1).padStart(2, "0")}`,
        kind,
        bundle_id: bundleId,
        node_id: uploaded.node_id,
        file_key_b64: fileKey32.toString("base64"),
        base_nonce_hex: baseNonce12.toString("hex"),
        plain_sha256: enc.plainSha256,
        bundle_sha256: enc.bundleSha256,
        name: f.name,
        mime,
        bytes: plainBytes.length,
        width: f.width ?? null,
        height: f.height ?? null,
        duration_ms: f.duration_ms ?? null,
        ...(validThumb ? { thumb_webp_b64: validThumb } : {}),
      });
    }

    const plainPayload = {
      v: 2,
      op: "dm_msg",
      body: bodyStr,
      in_reply_to: inReplyTo ?? null,
      ...(resolvedReplyPreview ? { reply_preview: resolvedReplyPreview } : {}),
      ...(cleanSticker ? { sticker: cleanSticker } : {}),
      attachments,
      sender_profile: {
        name: id.display_name || this.#defaultDisplayName,
        profile_ver: id.profile_ver,
      },
    };

    const resolvedMsgId = msgId || makeSocialId("smsg");
    const resolvedDedupe = dedupeKey || `sdedupe_${resolvedMsgId}`;
    const createdAtMs = Date.now();
    const { envelope } = encryptSocialEnvelope({
      enc_scheme: SOCIAL_ENC_SCHEMES.DM_E2EE_V2,
      epochKey32: epochKey,
      key_epoch: keyEpoch,
      msg_id: resolvedMsgId,
      dedupe_key: resolvedDedupe,
      from_uid: id.uid,
      from_peer: `${id.uid}:${id.device_id}`,
      from_machine: this.#platform,
      target_entity: roomId,
      origin_kind: ORIGIN_KINDS.HUMAN_PEER,
      created_at_ms: createdAtMs,
      ttl_sec: SOCIAL_RETENTION_TTL_SEC,
      plainPayload,
      deviceEd25519Seed: id.device_sk_raw,
      sender_device_cert: id.device_cert,
    });

    const fanout = await this.#pool.fanoutSocialEnvelope(envelope);
    const savedEnv = { ...envelope, node_seq: Number(fanout.ack?.node_seq ?? 0) };
    this.#store.saveMessage({ envelope: savedEnv, plain: plainPayload, deliveryStage: 1 });
    this.#store.markRoomRead(roomId, { readUntilTsMs: createdAtMs, readMsgId: resolvedMsgId });

    const cleanMsg = this.#store.getMessageById(roomId, resolvedMsgId, id.uid);
    this.#broadcastWs({ type: "message", data: cleanMsg }, roomId);
    return {
      message: cleanMsg,
      node_id: fanout.node_id,
      fanout_node_ids: fanout.fanout_node_ids,
      ack: fanout.ack,
    };
  }

  async recallFriendMessage(entityId, msgId) {
    const roomId = String(entityId ?? "").trim();
    const targetMsgId = String(msgId ?? "").trim();
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const row = this.#store.getRawMessageRow(roomId, targetMsgId);
    if (!row) throw createRelayError("MESSAGE_NOT_FOUND", `Message ${targetMsgId} not found in ${roomId}`);
    if (row.from_uid !== id.uid) {
      throw createRelayError("FORBIDDEN", "Can only recall your own messages");
    }
    const contact = this.#store.getContactByDmId(roomId);
    if (!contact) throw createRelayError("FRIEND_NOT_FOUND", `Friend room ${roomId} not found`);
    const now = Date.now();
    this.#store.recallMessage(roomId, targetMsgId, { deletedAtMs: now, fromUid: id.uid, cloudDeleted: false });
    await this.#sendControlDmPayload(contact, {
      v: 2,
      op: "dm_recall",
      target_msg_id: targetMsgId,
    }).catch(() => {});
    // Push message tombstone to connected v2 clouds immediately so cloud purges original ciphertext
    let cloudConfirmed = false;
    for (const item of this.#pool.getV2AuthenticatedConnections()) {
      const ack = await item.conn
        .sendRangeSyncReq({
          phase: "summary",
          namespace: "social",
          entities: [roomId],
          tombstones: [{ kind: "message", target_id: targetMsgId, deleted_at_ms: now }],
          total_count: 0,
          total_xor_hex: "0".repeat(64),
          buckets: [],
        })
        .catch(() => null);
      if (ack) cloudConfirmed = true;
    }
    if (cloudConfirmed) {
      this.#store.recallMessage(roomId, targetMsgId, { deletedAtMs: now, fromUid: id.uid, cloudDeleted: true });
    }
    this.#broadcastWs({ type: "social_message_recalled", data: { entity_id: roomId, msg_id: targetMsgId } }, roomId);
    return { entity_id: roomId, msg_id: targetMsgId, recalled: true };
  }

  listMessages(roomId, { limit = 50, beforeMs = null, sinceMs = null } = {}) {
    const selfUid = this.uid;
    const messages = this.#store.listMessages(roomId, { selfUid, limit, beforeMs, sinceMs });
    const oldest = messages.length > 0 ? messages[0].created_at_ms : null;
    const newest = messages.length > 0 ? messages[messages.length - 1].created_at_ms : null;
    const olderCheck = oldest !== null ? this.#store.listMessages(roomId, { selfUid, limit: 1, beforeMs: oldest }) : [];
    return {
      messages,
      oldest_cursor: oldest,
      newest_cursor: newest,
      next_cursor: newest ?? 0,
      has_more: olderCheck.length > 0,
    };
  }

  async markRoomRead(entityId, { readUntilTsMs = Date.now(), readMsgId = null } = {}) {
    const roomId = String(entityId ?? "").trim();
    const id = this.#store.getIdentity();
    if (!id) throw createRelayError("SOCIAL_IDENTITY_NOT_INITIALIZED", "Social identity missing");
    const room = this.#store.markRoomRead(roomId, { readUntilTsMs, readMsgId });
    if (!room) throw createRelayError("ROOM_NOT_FOUND", `Social room ${roomId} not found`);

    const syncData = {
      entity_id: roomId,
      read_until_ts_ms: room.read_until_ts_ms,
      read_msg_id: room.read_msg_id,
      updated_at_ms: Date.now(),
    };
    this.#broadcastWs({ type: "read_sync", data: syncData }, roomId);
    void this.#sendAccountSync({ op: "sync_read", ...syncData }).catch(() => {});

    if (id.send_read_receipts && roomId.startsWith("dm:")) {
      const contact = this.#store.getContactByDmId(roomId);
      if (contact && !contact.blocked && !contact.removed) {
        void this.#sendControlDmPayload(contact, {
          v: 2,
          op: "dm_read_receipt",
          read_until_ts_ms: room.read_until_ts_ms,
          read_msg_id: room.read_msg_id,
        }).catch(() => {});
      }
    }
    return syncData;
  }

  async updateRoomPrefs(entityId, { muted, pinned } = {}) {
    const roomId = String(entityId ?? "").trim();
    const now = Date.now();
    const room = this.#store.updateRoomPrefs(roomId, { muted, pinned, updatedAtMs: now });
    if (!room) throw createRelayError("ROOM_NOT_FOUND", `Social room ${roomId} not found`);
    const pref = {
      entity_id: roomId,
      muted: room.muted,
      pinned: room.pinned,
      updated_at_ms: room.pref_updated_at_ms,
    };
    this.#broadcastWs({ type: "conversation_pref_updated", data: pref }, roomId);
    void this.#sendAccountSync({ op: "sync_pref", ...pref }).catch(() => {});
    return pref;
  }

  buildFriendDirectoryEntries() {
    const selfUid = this.uid;
    return selfUid ? this.#store.buildFriendDirectoryEntries(selfUid) : [];
  }

  searchMessages({ query, roomId = null, limit = 50 } = {}) {
    return this.#store.searchMessages({ query, roomId, selfUid: this.uid || "", limit });
  }

  // ---- Media Download & Decryption (CBIN-V2) ----

  #assertMediaAccessAllowed(roomId, recalled = false) {
    if (recalled) {
      throw createRelayError("MEDIA_ACCESS_FORBIDDEN", "Cannot access media belonging to a recalled message");
    }
    if (roomId && roomId.startsWith("dm:")) {
      const contact = this.#store.getContactByDmId(roomId);
      if (!contact || contact.removed || contact.blocked) {
        throw createRelayError("MEDIA_ACCESS_FORBIDDEN", "Friend is blocked, removed, or does not exist");
      }
    }
  }

  async getOrDownloadMedia(bundleId) {
    const bid = String(bundleId ?? "").trim();
    if (!bid || !SAFE_BUNDLE_ID_RE.test(bid)) {
      throw createRelayError("BUNDLE_ID_INVALID", "Invalid social media bundle_id format");
    }
    // Always check ACL & recall status on BOTH hot cache and cold download paths!
    const attIndex = this.#store.getAttachmentIndex(bid);
    if (attIndex) {
      this.#assertMediaAccessAllowed(attIndex.room_id, attIndex.recalled);
    }
    const cached = this.#store.getMediaMeta(bid);
    if (cached) {
      this.#assertMediaAccessAllowed(cached.room_id, Boolean(attIndex?.recalled));
      return cached;
    }

    if (this.#mediaDownloadInflight.has(bid)) {
      return await this.#mediaDownloadInflight.get(bid);
    }

    const work = (async () => {
      const attInfo = attIndex ?? this.#store.getAttachmentIndex(bid);
      if (!attInfo) {
        throw createRelayError("BUNDLE_NOT_FOUND", `Social media bundle ${bid} metadata not found`);
      }
      this.#assertMediaAccessAllowed(attInfo.room_id, attInfo.recalled);
      const { room_id: roomId, att } = attInfo;
      const tmpDir = path.join(this.#workDir, "social-download-tmp");
      await fs.mkdir(tmpDir, { recursive: true });
      const safeHashName = sha256Hex(bid);
      const tmpPath = path.join(tmpDir, `${safeHashName}.${crypto.randomBytes(4).toString("hex")}.cbin2`);
      try {
        const dlRes = await this.#pool.downloadBundle({
          bundleId: bid,
          outFilePath: tmpPath,
          preferredNodeId: att.node_id || null,
          expectedSha256: att.bundle_sha256 || null,
          totalBytes: att.bytes ? Number(att.bytes) + 65_536 : null,
          releaseAfterDownload: false,
          namespace: "social",
        });
        const cbinBytes = await fs.readFile(tmpPath);
        const fileKey32 = Buffer.from(String(att.file_key_b64 || ""), "base64");
        const plainBuf = decryptCbinV2Buffer({
          cbinBytes,
          fileKey32,
          bundleId: bid,
          expectedBaseNonceHex: att.base_nonce_hex || null,
          expectedBundleSha256: att.bundle_sha256 || null,
        });
        const actualPlainSha = sha256Hex(plainBuf);
        if (att.plain_sha256 && actualPlainSha !== String(att.plain_sha256).toLowerCase()) {
          throw createRelayError("CBIN_SHA256_MISMATCH", "Decrypted social media plain_sha256 mismatch");
        }
        let safeThumb = null;
        if (att.thumb_webp_b64) {
          try {
            safeThumb = validateWebpBase64(att.thumb_webp_b64, { maxBytes: 32 * 1024, stripDataUrl: false });
          } catch {
            safeThumb = null;
          }
        }
        const saved = this.#store.saveMediaFile({
          bundleId: bid,
          roomId,
          nodeId: dlRes.nodeId || att.node_id || "",
          name: att.name || `${bid}.bin`,
          mime: att.mime || guessMimeFromName(att.name),
          kind: att.kind || guessMediaKind(att.mime, att.name),
          plainBytes: plainBuf.length,
          plainSha256: actualPlainSha,
          bundleSha256: att.bundle_sha256 || dlRes.sha256 || "",
          thumbWebpB64: safeThumb,
          durationMs: att.duration_ms ?? null,
          width: att.width ?? null,
          height: att.height ?? null,
          buffer: plainBuf,
        });
        // Send 0x25 BUNDLE_RELEASE_ACK using authenticated `<uid>:<device_id>` (multi-device grace on server)
        const receiverPeer = this.socialPeerId;
        if (receiverPeer) {
          this.#pool.releaseBundle({
            bundleId: bid,
            nodeId: dlRes.nodeId || att.node_id || null,
            receiverPeer,
            namespace: "social",
          });
        }
        return saved;
      } finally {
        await fs.unlink(tmpPath).catch(() => {});
      }
    })();

    this.#mediaDownloadInflight.set(bid, work);
    try {
      return await work;
    } finally {
      this.#mediaDownloadInflight.delete(bid);
    }
  }

  // ---- AI `@` Friend Context (Strictly Read-Only, Active & Unblocked Only) ----

  async getFriendContextForAi(entityId, { limit = 20, beforeTs = null, messageIds = null } = {}) {
    const roomId = String(entityId ?? "").trim();
    if (!roomId.startsWith("dm:")) {
      throw createRelayError("CONTEXT_REF_INVALID", `Expected canonical dm:<min>:<max>, got ${roomId}`);
    }
    const contact = this.#store.getContactByDmId(roomId);
    if (!contact || contact.removed || contact.blocked) {
      throw createRelayError("FRIEND_CONTEXT_FORBIDDEN", "Friend is blocked, removed, or does not exist");
    }
    const selfUid = this.uid;
    let messages;
    if (Array.isArray(messageIds) && messageIds.length > 0) {
      messages = [];
      for (const mid of messageIds.slice(0, 20)) {
        const m = this.#store.getMessageById(roomId, String(mid), selfUid);
        if (m && !m.recalled) messages.push(m);
      }
    } else if (Number(limit) === 0) {
      messages = [];
    } else {
      const cap = Math.max(1, Math.min(100, Number(limit) || 20));
      messages = this.#store
        .listMessages(roomId, { selfUid, limit: cap, beforeMs: beforeTs })
        .filter((m) => !m.recalled);
    }

    const displayName = contact.alias || contact.display_name || contact.peer_uid;
    const allowedAttachments = [];
    const seenBundles = new Set();
    let totalAttBytes = 0;

    outer: for (const m of messages) {
      const atts = Array.isArray(m.meta?.attachments) ? m.meta.attachments : [];
      for (const att of atts) {
        if (allowedAttachments.length >= AI_CONTEXT_MAX_FILES) break outer;
        const bid = att.bundle_id || att.file_id;
        if (!bid || seenBundles.has(bid)) continue;
        // Pre-check declared size before downloading to avoid wasted cloud traffic
        const declaredBytes = Number(att.bytes || 0);
        if (declaredBytes > 0 && totalAttBytes + declaredBytes > AI_CONTEXT_MAX_TOTAL_BYTES) continue;
        seenBundles.add(bid);
        const media = await this.getOrDownloadMedia(bid).catch(() => null);
        if (!media || !media.local_path) continue;
        if (!isPathInsideRoot(this.#store.mediaDir, media.local_path)) continue;
        if (totalAttBytes + media.plain_bytes > AI_CONTEXT_MAX_TOTAL_BYTES) continue;
        totalAttBytes += media.plain_bytes;
        allowedAttachments.push({
          bundle_id: media.bundle_id,
          name: media.name,
          mime_type: media.mime,
          kind: media.kind,
          bytes: media.plain_bytes,
          sha256: media.plain_sha256,
          filePath: media.local_path,
        });
      }
    }

    return {
      entity_id: roomId,
      peer_uid: contact.peer_uid,
      display_name: displayName,
      raw_display_name: contact.display_name || contact.peer_uid,
      alias: contact.alias || null,
      messages: messages.map((m) => ({
        msg_id: m.msg_id,
        sender: m.is_self ? "主人" : displayName,
        is_self: m.is_self,
        created_at_ms: m.created_at_ms,
        body: m.body || "",
        attachments: (m.meta?.attachments ?? []).map((a) => ({
          bundle_id: a.bundle_id || a.file_id,
          name: a.name,
          kind: a.kind,
          bytes: a.bytes,
        })),
      })),
      attachments: allowedAttachments,
    };
  }

  // ---- Owner Admin Controls (0x30 ADMIN_CONTROL, OwnerDual Only) ----

  async adminSetQuota({
    targetUid = null,
    globalBytes,
    userBytes,
    maxBundleWireBytes,
    allowNewFriends,
    maxDiskBytes,
    maxBundlePlainBytes,
    retentionDays,
  } = {}) {
    if (retentionDays !== undefined && retentionDays !== null) {
      throw createRelayError(
        "UNSUPPORTED_PARAMETER",
        "retention_days is controlled by server startup flags and cannot be mutated via social_admin_set_quota"
      );
    }
    const params = {};
    const cleanUid = targetUid ? String(targetUid).trim() : "";
    if (cleanUid) params.target_uid = cleanUid;

    const resolvedGlobal =
      globalBytes !== undefined ? globalBytes : !cleanUid && maxDiskBytes !== undefined ? maxDiskBytes : undefined;
    const resolvedUser =
      userBytes !== undefined ? userBytes : cleanUid && maxDiskBytes !== undefined ? maxDiskBytes : undefined;
    const resolvedWire =
      maxBundleWireBytes !== undefined
        ? maxBundleWireBytes
        : maxBundlePlainBytes !== undefined
          ? Number(maxBundlePlainBytes) + 64 * 1024
          : undefined;

    if (Number.isFinite(Number(resolvedGlobal)) && Number(resolvedGlobal) > 0) {
      params.global_bytes = Math.floor(Number(resolvedGlobal));
    }
    if (Number.isFinite(Number(resolvedUser)) && Number(resolvedUser) > 0) {
      params.user_bytes = Math.floor(Number(resolvedUser));
    }
    if (Number.isFinite(Number(resolvedWire)) && Number(resolvedWire) > 0) {
      params.max_bundle_wire_bytes = Math.floor(Number(resolvedWire));
    }
    if (typeof allowNewFriends === "boolean") {
      params.allow_new_friends = allowNewFriends;
    }
    if (Object.keys(params).filter((k) => k !== "target_uid").length === 0) {
      throw createRelayError(
        "INVALID_PARAMS",
        "Provide at least one of global_bytes, user_bytes, max_bundle_wire_bytes, or allow_new_friends"
      );
    }
    const res = await this.#pool.sendAdminControl("social_admin_set_quota", params);
    return res?.data ?? res;
  }

  async adminRevokeUser(targetUid) {
    const uid = String(targetUid ?? "").trim();
    if (!uid) throw createRelayError("INVALID_PARAMS", "target_uid is required");
    const res = await this.#pool.sendAdminControl("social_admin_revoke_user", { target_uid: uid });
    return res?.data ?? res;
  }

  async adminRevokeAdmission(tid) {
    const clean = String(tid ?? "").trim();
    if (!clean) throw createRelayError("INVALID_PARAMS", "tid is required");
    const res = await this.#pool.sendAdminControl("social_admin_revoke_admission", { tid: clean });
    return res?.data ?? res;
  }

  // ---- Internal Cloud Sync, Inbound Verification & Event Handling ----

  async #onNodeConnected(nodeId, authOk) {
    const conn = this.#pool.getConnection(nodeId);
    if (!conn || !conn.isV2) return;
    if (authOk?.social_context?.account_cert) {
      this.#store.saveAccountCert(authOk.social_context.account_cert);
      this.#pendingEnrollToken = null;
      this.#pendingRecoveryEnroll = false;
    }
    const id = this.#store.getIdentity();
    if (!id) return;

    // 1. Reconcile authorized rooms from server (including DMs opened while offline)
    const roomsRes = await conn.sendSocialControl("list_rooms", { include_blocked: true }).catch(() => null);
    const serverRooms = Array.isArray(roomsRes?.data?.rooms) ? roomsRes.data.rooms : [];
    const syncEntities = new Set(this.#store.listAllActiveRoomIds(id.uid));
    const peersToRefresh = new Map([[id.uid, id.ed25519_pk]]);
    for (const r of serverRooms) {
      if (r.room_kind === "dm" && r.peer_uid && r.peer_ed25519_pk && r.peer_x25519_pk) {
        const existing = this.#store.getContact(r.peer_uid);
        this.#store.upsertContact({
          peerUid: r.peer_uid,
          selfUid: id.uid,
          ed25519Pk: r.peer_ed25519_pk,
          x25519Pk: r.peer_x25519_pk,
          displayName: existing?.display_name || r.peer_uid,
          blocked: Boolean(r.blocked),
          removed: r.status === "left",
          updatedAtMs: Number(r.updated_at_ms || Date.now()),
        });
        // Do NOT bump local `key_epoch` blindly until we actually possess that epoch key locally
        if (!r.blocked && r.status === "active") {
          syncEntities.add(r.room_id);
          peersToRefresh.set(r.peer_uid, r.peer_ed25519_pk);
        }
      }
    }

    // 2. Refresh device revocation lists for self & active friends BEFORE running RangeSync
    //    so devices revoked while offline can never bypass verification via inline certs!
    for (const [targetUid, acctPk] of peersToRefresh.entries()) {
      await this.#fetchPeerDevices(targetUid, acctPk, conn).catch(() => {});
    }

    const entityList = [...syncEntities];
    if (entityList.length > 0) {
      await conn.updateSocialSubscriptions({ add: entityList }).catch(() => {});
      await this.#runSocialRangeSyncOnConnection(conn, entityList).catch(() => {});
    }
    await this.#replayPendingEnvelopes().catch(() => {});
  }

  /**
   * Bidirectional 14d social RangeSync strictly aligned with Rust `server_v2.rs` / `social_storage.rs`:
   * - `phase: "summary"` with local `tombstones` and retention window aligned to `conn.lastLimits.social_retention_ms`
   * - Applies server tombstones locally before diffing
   * - Uses `sumRes.in_sync === true || sumRes.phase === "done"`
   * - Parses `sumRes.diff_buckets` as `Record<string, string[]>` (object map) and computes symmetric diff
   * - Iteratively drains `clientMissingIds` via `phase: "fetch"` (up to 64/batch, handles server 2 MiB truncation)
   * - Backfills `cloudMissingIds` (`backfill: true`) from local permanent store
   */
  async #runSocialRangeSyncOnConnection(conn, entities) {
    if (!entities || entities.length === 0) return { inSync: true, fetched: 0, backfilled: 0 };
    const id = this.#store.getIdentity();
    if (!id) return { inSync: true, fetched: 0, backfilled: 0 };
    const windowMs = Number(conn.lastLimits?.social_retention_ms) || SOCIAL_RETENTION_DEFAULT_MS;
    const nowMs = Date.now();
    const localTombstones = this.#store.listTombstones(entities, { ownUidOnly: id.uid, limit: 64 });
    let summary = this.#store.buildSocialRangeSyncSummary(entities, { nowMs, windowMs });

    const sumRes = await conn.sendRangeSyncReq({
      phase: "summary",
      namespace: "social",
      entities,
      tombstones: localTombstones,
      total_count: summary.total_count,
      total_xor_hex: summary.total_xor_hex,
      buckets: summary.buckets,
    });
    if (!sumRes) return { inSync: false, fetched: 0, backfilled: 0 };

    // Apply server tombstones first (confirmed physically deleted on cloud)
    let tombstonesApplied = 0;
    if (Array.isArray(sumRes.tombstones) && sumRes.tombstones.length > 0) {
      for (const tomb of sumRes.tombstones) {
        if (!tomb?.target_id || (tomb.kind !== "message" && tomb.kind !== "msg")) continue;
        for (const rid of entities) {
          const existingRow = this.#store.getRawMessageRow(rid, tomb.target_id);
          const existingTomb = this.#store.getMessageTombstone(rid, tomb.target_id);
          if (existingRow || existingTomb) {
            const wasRecalled = Boolean(existingRow?.recalled);
            this.#store.recallMessage(rid, tomb.target_id, {
              deletedAtMs: Number(tomb.deleted_at_ms || nowMs),
              fromUid: existingRow?.from_uid || existingTomb?.from_uid || "",
              cloudDeleted: true,
            });
            if (existingRow && !wasRecalled) {
              this.#broadcastWs({ type: "social_message_recalled", data: { entity_id: rid, msg_id: tomb.target_id } }, rid);
            }
            tombstonesApplied += 1;
          }
        }
      }
    }

    if (Array.isArray(sumRes.state_updates)) {
      for (const st of sumRes.state_updates) {
        this.#handleInboundSocialState(conn.nodeId, st);
      }
    }

    if (sumRes.in_sync === true || sumRes.phase === "done") {
      return { inSync: true, fetched: 0, backfilled: 0 };
    }

    if (tombstonesApplied > 0) {
      summary = this.#store.buildSocialRangeSyncSummary(entities, { nowMs, windowMs });
    }

    const diffBucketsObj =
      sumRes.diff_buckets && typeof sumRes.diff_buckets === "object" && !Array.isArray(sumRes.diff_buckets)
        ? sumRes.diff_buckets
        : {};
    const clientMissingSet = new Set();
    const cloudMissingSet = new Set();

    for (const [bucketKey, rawServerIds] of Object.entries(diffBucketsObj)) {
      const bucketId = Number(bucketKey);
      const serverIds = new Set(Array.isArray(rawServerIds) ? rawServerIds : []);
      const localIds = new Set(summary.bucketIdsMap.get(bucketId) ?? []);
      for (const mid of serverIds) {
        if (!localIds.has(mid)) {
          clientMissingSet.add(mid);
        }
      }
      for (const mid of localIds) {
        if (!serverIds.has(mid)) {
          cloudMissingSet.add(mid);
        }
      }
    }

    // Pull client-missing envelopes iteratively (survives server 2 MiB fetch response truncation)
    let fetched = 0;
    const remaining = [...clientMissingSet];
    const maxRounds = Math.max(4, Math.ceil(remaining.length / RANGE_SYNC_FETCH_BATCH) * 4);
    let round = 0;
    while (remaining.length > 0 && round < maxRounds) {
      round += 1;
      const batch = remaining.splice(0, RANGE_SYNC_FETCH_BATCH);
      const fetchRes = await conn.sendRangeSyncReq({
        phase: "fetch",
        namespace: "social",
        entities,
        want_msg_ids: batch,
        want_states_for: batch,
      });
      const envs = Array.isArray(fetchRes?.envelopes) ? fetchRes.envelopes : [];
      const returnedIds = new Set();
      for (const env of envs) {
        if (env?.msg_id) returnedIds.add(env.msg_id);
        await this.handleInboundSocialEnvelope(env, { nodeId: conn.nodeId, conn, fromRangeSync: true }).catch(() => {});
        fetched += 1;
      }
      if (Array.isArray(fetchRes?.state_updates)) {
        for (const st of fetchRes.state_updates) {
          this.#handleInboundSocialState(conn.nodeId, st);
        }
      }
      // If server truncated mid-batch (e.g. hit 2 MiB cap), re-queue unreturned IDs; stop if zero progress
      if (returnedIds.size > 0 && returnedIds.size < batch.length) {
        const unreturned = batch.filter((mid) => !returnedIds.has(mid));
        if (unreturned.length > 0) {
          remaining.unshift(...unreturned);
        }
      }
      if (returnedIds.size === 0) break;
    }

    // Backfill ONLY self-device authored cloud-missing messages (`backfill: true`), because
    // `server_v2.rs` binds `from_uid` / `from_peer` & `sender_device_cert` to the authenticated session!
    let backfilled = 0;
    const selfPeer = `${id.uid}:${id.device_id}`;
    if (cloudMissingSet.size > 0) {
      const toBackfill = this.#store
        .getEnvelopesByIdsForRooms(entities, [...cloudMissingSet])
        .filter((env) => env.from_uid === id.uid && env.from_peer === selfPeer);
      for (const env of toBackfill) {
        try {
          const ack = await conn.sendEnvelope({ ...env, backfill: true }, { timeoutMs: 8_000 });
          if (ack && (ack.status === "CLOUD_STORED" || ack.status === "DUPLICATE")) {
            backfilled += 1;
          }
        } catch {
          // isolate single item rejection
        }
      }
    }

    return { inSync: false, fetched, backfilled };
  }

  async #resolveAndVerifySenderDevice(envelope, expectedAccountEdPkHex, conn = null) {
    const senderUid = String(envelope.from_uid || "");
    const peerParts = String(envelope.from_peer || "").split(":");
    const senderDeviceId = peerParts.length >= 2 ? peerParts[1] : envelope.sender_device_cert?.device_id || "";
    if (!senderUid || !senderDeviceId) {
      throw createRelayError("SENDER_DEVICE_UNKNOWN", "Missing sender uid or device_id");
    }

    const cached = this.#store.getPeerDevice(senderUid, senderDeviceId);
    if (cached?.revoked) {
      throw createRelayError("SENDER_DEVICE_REVOKED", `Sender device ${senderDeviceId} is revoked`);
    }

    const inlineCert = envelope.sender_device_cert;
    if (
      inlineCert &&
      inlineCert.uid === senderUid &&
      inlineCert.device_id === senderDeviceId &&
      String(inlineCert.account_ed25519_pk || "").toLowerCase() === String(expectedAccountEdPkHex).toLowerCase() &&
      verifyDeviceCert(inlineCert)
    ) {
      this.#store.upsertPeerDeviceCert(inlineCert, { revoked: false });
      return inlineCert.device_ed25519_pk;
    }

    if (cached?.cert && String(cached.cert.account_ed25519_pk || "").toLowerCase() === String(expectedAccountEdPkHex).toLowerCase()) {
      return cached.cert.device_ed25519_pk;
    }

    // Fetch peer devices from cloud when not cached locally
    await this.#fetchPeerDevices(senderUid, expectedAccountEdPkHex, conn);
    const refreshed = this.#store.getPeerDevice(senderUid, senderDeviceId);
    if (refreshed?.revoked) {
      throw createRelayError("SENDER_DEVICE_REVOKED", `Sender device ${senderDeviceId} is revoked`);
    }
    if (refreshed?.cert?.device_ed25519_pk) {
      return refreshed.cert.device_ed25519_pk;
    }
    throw createRelayError("SENDER_DEVICE_CERT_MISSING", `Cannot resolve verified DeviceCert for ${senderUid}:${senderDeviceId}`);
  }

  async #fetchPeerDevices(targetUid, expectedAccountEdPkHex, conn = null) {
    if (this.#peerDeviceFetchInflight.has(targetUid)) {
      return await this.#peerDeviceFetchInflight.get(targetUid);
    }
    const work = (async () => {
      const res = conn?.isV2
        ? await conn.sendSocialControl("get_peer_devices", { target_uid: targetUid }).catch(() => null)
        : await this.#pool.sendSocialControl("get_peer_devices", { target_uid: targetUid }).catch(() => null);
      const devices = Array.isArray(res?.data?.devices) ? res.data.devices : [];
      for (const cert of devices) {
        if (
          cert?.uid === targetUid &&
          String(cert.account_ed25519_pk || "").toLowerCase() === String(expectedAccountEdPkHex).toLowerCase() &&
          verifyDeviceCert(cert)
        ) {
          this.#store.upsertPeerDeviceCert(cert, { revoked: false });
        }
      }
      const revoked = Array.isArray(res?.data?.revoked_devices) ? res.data.revoked_devices : [];
      for (const r of revoked) {
        if (!r?.device_id || !r?.owner_sig_hex) continue;
        // Strictly verify Ed25519 owner_sig_hex so a compromised relay can NEVER forge a permanent device revocation!
        const notice = {
          v: 2,
          uid: targetUid,
          device_id: r.device_id,
          revoked_at_ms: Number(r.revoked_at_ms || 0),
          owner_sig_hex: r.owner_sig_hex,
        };
        if (verifyDeviceRevocationNotice(notice, expectedAccountEdPkHex)) {
          this.#store.markPeerDeviceRevoked(targetUid, r.device_id, {
            revokedAtMs: notice.revoked_at_ms,
            ownerSigHex: notice.owner_sig_hex,
          });
        }
      }
    })();
    this.#peerDeviceFetchInflight.set(targetUid, work);
    try {
      await work;
    } finally {
      this.#peerDeviceFetchInflight.delete(targetUid);
    }
  }

  async handleInboundSocialEnvelope(envelope, { nodeId = null, conn = null, fromRangeSync = false } = {}) {
    if (!envelope?.msg_id || !isSocialEntity(envelope.target_entity)) return { handled: false };
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) return { handled: false };

    const targetEntity = envelope.target_entity;

    // 1. Account self-sync mailbox (`u:<self_uid>`)
    if (targetEntity === `u:${id.uid}`) {
      if (envelope.from_uid !== id.uid || envelope.enc_scheme !== SOCIAL_ENC_SCHEMES.ACCOUNT_SYNC_V2) {
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        return { handled: false, reason: "INVALID_ACCOUNT_SYNC" };
      }
      if (envelope.from_peer === `${id.uid}:${id.device_id}`) {
        this.#store.recordSeenControlEnvelope(envelope);
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        return { handled: true, ignored: "self_device" };
      }
      if (this.#store.hasSeenControlEnvelope(targetEntity, envelope.msg_id)) {
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        return { handled: true, duplicate: true };
      }
      let senderDevPk;
      try {
        senderDevPk = await this.#resolveAndVerifySenderDevice(envelope, id.ed25519_pk, conn);
      } catch (err) {
        if (err?.code === "SENDER_DEVICE_REVOKED") {
          this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        } else {
          this.#store.savePendingEnvelope(envelope, err?.code || "CERT_MISSING");
        }
        return { handled: false, reason: err?.code };
      }
      let plain;
      try {
        plain = decryptSocialEnvelope(envelope, {
          epochKey32: id.derived.accountSyncKey,
          senderDeviceEd25519PkHex: senderDevPk,
        });
      } catch (err) {
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        return { handled: false, reason: err?.code };
      }
      this.#store.recordSeenControlEnvelope(envelope);
      this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
      await this.#applyAccountSyncPayload(plain, id);
      return { handled: true, op: plain?.op };
    }

    // 2. 1v1 DM (`dm:<min>:<max>`)
    if (targetEntity.startsWith("dm:")) {
      if (this.#store.hasMessage(targetEntity, envelope.msg_id) || this.#store.hasSeenControlEnvelope(targetEntity, envelope.msg_id)) {
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        return { handled: true, duplicate: true };
      }
      const contact = this.#store.getContactByDmId(targetEntity);
      if (!contact || !contact.ed25519_pk || !contact.x25519_pk) {
        this.#store.savePendingEnvelope(envelope, "CONTACT_PENDING");
        return { handled: false, pending: true };
      }
      if (contact.blocked || contact.removed) {
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        return { handled: true, ignored: "blocked_or_removed" };
      }
      if (envelope.enc_scheme !== SOCIAL_ENC_SCHEMES.DM_E2EE_V2) {
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        return { handled: false, reason: "INVALID_DM_SCHEME" };
      }
      const isSelfSender = envelope.from_uid === id.uid;
      const isPeerSender = envelope.from_uid === contact.peer_uid;
      const fromPeerPrefix = String(envelope.from_peer || "").split(":")[0];
      if ((!isSelfSender && !isPeerSender) || fromPeerPrefix !== envelope.from_uid) {
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        return { handled: false, reason: "INVALID_DM_SENDER" };
      }
      const expectedAccountPk = isSelfSender ? id.ed25519_pk : contact.ed25519_pk;

      let senderDevPk;
      try {
        senderDevPk = await this.#resolveAndVerifySenderDevice(envelope, expectedAccountPk, conn);
      } catch (err) {
        if (err?.code === "SENDER_DEVICE_REVOKED") {
          this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        } else {
          this.#store.savePendingEnvelope(envelope, err?.code || "CERT_MISSING");
        }
        return { handled: false, reason: err?.code };
      }

      const keyEpoch = Number(envelope.key_epoch || 1);
      const epochKey = this.#resolveDmEpochKey(targetEntity, keyEpoch, contact, id);
      if (!epochKey) {
        this.#store.savePendingEnvelope(envelope, `MISSING_EPOCH_${keyEpoch}`);
        return { handled: false, pending: true };
      }

      let plain;
      try {
        plain = decryptSocialEnvelope(envelope, {
          epochKey32: epochKey,
          senderDeviceEd25519PkHex: senderDevPk,
        });
      } catch (err) {
        if (err?.code === "KEY_ID_MISMATCH") {
          this.#store.savePendingEnvelope(envelope, "KEY_ID_MISMATCH");
        } else {
          this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        }
        return { handled: false, reason: err?.code };
      }

      const op = String(plain?.op || "dm_msg");
      if (op === "dm_typing") {
        this.#store.recordSeenControlEnvelope(envelope);
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        if (!isSelfSender && !fromRangeSync) {
          this.#broadcastWs(
            { type: "social_typing", data: { entity_id: targetEntity, peer_uid: contact.peer_uid, ts_ms: Date.now() } },
            targetEntity
          );
        }
        return { handled: true, op };
      }

      if (op === "dm_read_receipt") {
        this.#store.recordSeenControlEnvelope(envelope);
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        if (!isSelfSender) {
          this.#store.markPeerRead(targetEntity, {
            readUntilTsMs: Number(plain.read_until_ts_ms || envelope.created_at_ms || 0),
            readMsgId: plain.read_msg_id || null,
          });
          this.#broadcastWs(
            {
              type: "social_read_receipt",
              data: {
                entity_id: targetEntity,
                peer_uid: contact.peer_uid,
                read_until_ts_ms: Number(plain.read_until_ts_ms || 0),
                read_msg_id: plain.read_msg_id || null,
              },
            },
            targetEntity
          );
        }
        return { handled: true, op };
      }

      if (op === "dm_profile_card") {
        this.#store.recordSeenControlEnvelope(envelope);
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        if (!isSelfSender && Number(plain.profile_ver || 0) >= contact.profile_ver) {
          let validatedAvatar = undefined;
          if (plain.avatar_webp_b64 !== undefined) {
            if (plain.avatar_webp_b64 === null || plain.avatar_webp_b64 === "") {
              validatedAvatar = null;
            } else {
              try {
                validatedAvatar = validateWebpBase64(plain.avatar_webp_b64, { maxBytes: 24 * 1024, stripDataUrl: false });
              } catch {
                // Drop invalid/oversized friend avatar without poisoning directory
                validatedAvatar = undefined;
              }
            }
          }
          this.#store.upsertContact({
            peerUid: contact.peer_uid,
            selfUid: id.uid,
            ed25519Pk: contact.ed25519_pk,
            x25519Pk: contact.x25519_pk,
            displayName: plain.display_name || contact.display_name,
            avatarWebpB64: validatedAvatar,
            profileVer: Number(plain.profile_ver || contact.profile_ver),
            updatedAtMs: Date.now(),
          });
          const entry = this.buildFriendDirectoryEntries().find((f) => f.entity_id === targetEntity);
          if (entry) this.#broadcastWs({ type: "social_friend_updated", data: entry }, targetEntity);
        }
        return { handled: true, op };
      }

      if (op === "dm_recall") {
        this.#store.recordSeenControlEnvelope(envelope);
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        const targetMid = String(plain.target_msg_id || "").trim();
        if (targetMid) {
          const orig = this.#store.getRawMessageRow(targetEntity, targetMid);
          // Reject cross-user recall if original message exists and belongs to a different sender;
          // otherwise record tombstone (with from_uid) even if original hasn't arrived yet (out-of-order RangeSync!).
          if (!orig || orig.from_uid === envelope.from_uid) {
            this.#store.recallMessage(targetEntity, targetMid, {
              deletedAtMs: Number(envelope.created_at_ms || Date.now()),
              fromUid: envelope.from_uid,
            });
            if (orig) {
              this.#broadcastWs({ type: "social_message_recalled", data: { entity_id: targetEntity, msg_id: targetMid } }, targetEntity);
            }
          }
        }
        return { handled: true, op };
      }

      if (op === "dm_rekey_key") {
        this.#store.recordSeenControlEnvelope(envelope);
        this.#store.deletePendingEnvelope(targetEntity, envelope.msg_id);
        if (!isSelfSender && plain.wrapped_key) {
          await this.#applyWrappedRekey(
            {
              room_id: targetEntity,
              new_epoch: Number(plain.new_epoch || plain.wrapped_key?.new_epoch || 0),
              sender_uid: envelope.from_uid,
              wrapped_key: plain.wrapped_key,
            },
            id,
            conn
          );
        }
        return { handled: true, op };
      }

      // Sanitize inbound attachment thumbs before storing
      if (Array.isArray(plain?.attachments)) {
        for (const att of plain.attachments) {
          if (att && att.thumb_webp_b64) {
            try {
              att.thumb_webp_b64 = validateWebpBase64(att.thumb_webp_b64, { maxBytes: 32 * 1024, stripDataUrl: false });
            } catch {
              delete att.thumb_webp_b64;
            }
          }
        }
      }

      // Standard dm_msg
      const saveRes = this.#store.saveMessage({
        envelope,
        plain,
        deliveryStage: isSelfSender ? 1 : 2,
      });
      if (!saveRes.inserted) {
        return { handled: true, duplicate: true };
      }
      if (!isSelfSender && plain.sender_profile?.name && Number(plain.sender_profile?.profile_ver || 0) > contact.profile_ver) {
        this.#store.upsertContact({
          peerUid: contact.peer_uid,
          selfUid: id.uid,
          ed25519Pk: contact.ed25519_pk,
          x25519Pk: contact.x25519_pk,
          displayName: plain.sender_profile.name,
          profileVer: Number(plain.sender_profile.profile_ver),
        });
      }
      if (!isSelfSender && !fromRangeSync && !saveRes.recalled) {
        this.#pool.sendSocialStateTrack(
          {
            msg_id: envelope.msg_id,
            target_entity: targetEntity,
            from_peer: envelope.from_peer,
            reporter_peer: `${id.uid}:${id.device_id}`,
            stage: 2,
            ack_seq: 1,
            result: null,
            note: null,
            meta: { received_via_node: nodeId || "" },
            updated_at_ms: Date.now(),
          },
          { fanoutAllNodes: false }
        );
      }

      const cleanMsg = this.#store.getMessageById(targetEntity, envelope.msg_id, id.uid);
      this.#broadcastWs({ type: "message", data: cleanMsg }, targetEntity);
      return { handled: true, op: "dm_msg", msg_id: envelope.msg_id };
    }

    return { handled: false };
  }

  async #applyAccountSyncPayload(plain, id) {
    if (!plain || typeof plain !== "object") return;
    if (plain.op === "sync_read" && typeof plain.entity_id === "string") {
      this.#store.markRoomRead(plain.entity_id, {
        readUntilTsMs: Number(plain.read_until_ts_ms || 0),
        readMsgId: plain.read_msg_id || null,
      });
      this.#broadcastWs({ type: "read_sync", data: plain }, plain.entity_id);
      return;
    }
    if (plain.op === "sync_pref" && typeof plain.entity_id === "string") {
      const updated = this.#store.updateRoomPrefs(plain.entity_id, {
        muted: plain.muted,
        pinned: plain.pinned,
        updatedAtMs: Number(plain.updated_at_ms || Date.now()),
      });
      if (updated) {
        this.#broadcastWs(
          {
            type: "conversation_pref_updated",
            data: { entity_id: plain.entity_id, muted: updated.muted, pinned: updated.pinned, updated_at_ms: updated.pref_updated_at_ms },
          },
          plain.entity_id
        );
      }
      return;
    }
    if (plain.op === "sync_profile") {
      const cur = this.#store.getIdentity();
      const remoteVer = Number(plain.profile_ver || 0);
      if (cur && remoteVer > cur.profile_ver) {
        try {
          this.#store.updateIdentitySettings({
            display_name: plain.display_name,
            avatar_webp_b64: plain.avatar_webp_b64,
            minProfileVer: remoteVer,
          });
          this.#broadcastWs({ type: "social_identity_updated", data: this.getIdentitySummary() });
        } catch {
          // ignore malformed sync_profile
        }
      }
      return;
    }
    if (plain.op === "sync_settings") {
      const cur = this.#store.getIdentity();
      if (cur) {
        this.#store.updateIdentitySettings({
          ...(typeof plain.allow_direct_add === "boolean" ? { allow_direct_add: plain.allow_direct_add } : {}),
          ...(typeof plain.show_online_presence === "boolean" ? { show_online_presence: plain.show_online_presence } : {}),
          ...(typeof plain.send_read_receipts === "boolean" ? { send_read_receipts: plain.send_read_receipts } : {}),
          minCardVer: Number(plain.card_ver || 0),
        });
        this.#broadcastWs({ type: "social_identity_updated", data: this.getIdentitySummary() });
      }
      return;
    }
    if (plain.op === "sync_room_key" && typeof plain.room_id === "string" && typeof plain.epoch_key_b64 === "string") {
      const epoch = Number(plain.key_epoch || 0);
      const keyBuf = Buffer.from(plain.epoch_key_b64, "base64");
      if (epoch > 1 && keyBuf.length === 32) {
        const room = this.#store.getRoom(plain.room_id);
        if (room) {
          this.#store.saveRoomEpochKey(plain.room_id, epoch, keyBuf);
          await this.#replayPendingEnvelopes(plain.room_id).catch(() => {});
        }
      }
      return;
    }
    if (plain.op === "sync_domain_operator_cert" && plain.delegation_cert) {
      if (this.#domainOperatorCertHandler) {
        await this.#domainOperatorCertHandler(plain);
      }
      return;
    }
    if (plain.op === "sync_friend_book" && Array.isArray(plain.friends)) {
      const toAdd = [];
      const toRemove = [];
      for (const f of plain.friends) {
        if (!f?.peer_uid || !f.ed_pk || !f.x_pk) continue;
        if (f.peer_uid === id.uid) continue;
        // Cryptographically validate peer_uid matches ed_pk!
        let derivedPeerUid;
        try {
          derivedPeerUid = deriveUidFromEd25519Pk(f.ed_pk);
        } catch {
          continue;
        }
        if (derivedPeerUid !== f.peer_uid) continue;

        const existing = this.#store.getContact(f.peer_uid);
        const remoteAliasTs = Number(f.alias_updated_at_ms ?? f.updated_at_ms ?? 0);
        const remoteStatusTs = Number(f.updated_at_ms || 0);
        const applyStatus = !existing || remoteStatusTs >= existing.updated_at_ms;
        const contact = this.#store.upsertContact({
          peerUid: f.peer_uid,
          selfUid: id.uid,
          ed25519Pk: f.ed_pk,
          x25519Pk: f.x_pk,
          displayName: existing?.display_name ? undefined : f.display_name || f.peer_uid,
          profileVer: f.profile_ver !== undefined ? Number(f.profile_ver) : undefined,
          alias: f.alias !== undefined ? f.alias : undefined,
          aliasUpdatedAtMs: remoteAliasTs,
          blocked: applyStatus ? Boolean(f.blocked) : undefined,
          removed: applyStatus ? Boolean(f.removed) : undefined,
          updatedAtMs: Math.max(remoteStatusTs, existing?.updated_at_ms ?? 0),
        });
        if (contact.blocked || contact.removed) toRemove.push(contact.dm_id);
        else toAdd.push(contact.dm_id);
      }
      if (toAdd.length > 0 || toRemove.length > 0) {
        void this.#pool.updateSocialSubscriptionsAll({ add: toAdd, remove: toRemove }).catch(() => {});
      }
      this.#broadcastWs({ type: "social_friend_updated", data: { friends: this.buildFriendDirectoryEntries() } });
    }
  }

  async #applyWrappedRekey(data, id, conn = null) {
    const roomId = String(data?.room_id || "");
    const wrapped = data?.wrapped_key;
    const newEpoch = Number(data?.new_epoch || 0);
    const senderUid = String(data?.sender_uid || "");
    if (!roomId || !wrapped || typeof wrapped !== "object" || newEpoch <= 1 || !senderUid) return false;

    const contact = this.#store.getContactByDmId(roomId);
    if (!contact || contact.removed || contact.blocked) return false;
    if (senderUid !== id.uid && senderUid !== contact.peer_uid) return false;

    // Strictly bind ALL 5 wrapped_key fields to outer event/room context (prevents cross-room/cross-epoch replay!)
    if (
      wrapped.room_id !== roomId ||
      Number(wrapped.new_epoch) !== newEpoch ||
      wrapped.sender_uid !== senderUid ||
      wrapped.recipient_uid !== id.uid
    ) {
      return false;
    }

    const room = this.#store.getRoom(roomId);
    if (room && newEpoch <= Number(room.key_epoch || 1)) {
      return false;
    }

    const expectedAccountPk = senderUid === id.uid ? id.ed25519_pk : contact.ed25519_pk;
    if (!expectedAccountPk) return false;

    // Refresh peer device list ONCE (strictly verifying owner_sig_hex on revocations),
    // then iterate ONLY locally verified, non-revoked certs from social_peer_devices!
    await this.#fetchPeerDevices(senderUid, expectedAccountPk, conn).catch(() => {});
    const activeDevices = this.#store.listPeerDevices(senderUid, { includeRevoked: false });
    const tryCerts = activeDevices
      .map((d) => d.cert)
      .filter(
        (c) =>
          c &&
          c.uid === senderUid &&
          String(c.account_ed25519_pk || "").toLowerCase() === expectedAccountPk.toLowerCase() &&
          verifyDeviceCert(c)
      );

    let unwrapped = null;
    for (const cert of tryCerts) {
      try {
        unwrapped = unwrapEpochKeyV2(wrapped, {
          recipientX25519Sk: id.derived.x25519Sk,
          recipientX25519PkHex: id.x25519_pk,
          senderDeviceEd25519PkHex: cert.device_ed25519_pk,
        });
        break;
      } catch {
        // try next non-revoked cert
      }
    }
    if (!unwrapped) return false;
    this.#store.saveRoomEpochKey(roomId, newEpoch, unwrapped);
    await this.#replayPendingEnvelopes(roomId).catch(() => {});
    return true;
  }

  #handleInboundSocialState(_nodeId, st) {
    if (!st?.target_entity || !st?.msg_id) return;
    if (Number(st.stage) >= 2) {
      this.#store.updateMessageDeliveryStage(st.target_entity, st.msg_id, Number(st.stage));
      this.#broadcastWs(
        {
          type: "state_update",
          data: {
            msg_id: st.msg_id,
            target_entity: st.target_entity,
            stage: Number(st.stage),
            reporter_peer: st.reporter_peer,
            updated_at_ms: Number(st.updated_at_ms || Date.now()),
          },
        },
        st.target_entity
      );
    }
  }

  async #handleSocialEvent(ev) {
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id || !ev?.event) return;
    const data = ev.data ?? {};

    if (ev.event === "dm_opened" && data.peer_uid && data.peer_ed_pk && data.peer_x_pk) {
      const contact = this.#store.upsertContact({
        peerUid: data.peer_uid,
        selfUid: id.uid,
        ed25519Pk: data.peer_ed_pk,
        x25519Pk: data.peer_x_pk,
        displayName: data.peer_name || data.peer_uid,
        blocked: false,
        removed: false,
        updatedAtMs: Number(data.opened_at_ms || Date.now()),
      });
      await this.#pool.updateSocialSubscriptionsAll({ add: [contact.dm_id] }).catch(() => {});
      const dirEntry = this.buildFriendDirectoryEntries().find((f) => f.entity_id === contact.dm_id);
      this.#broadcastWs({ type: "social_friend_updated", data: dirEntry ?? contact }, contact.dm_id);
      await this.#replayPendingEnvelopes(contact.dm_id).catch(() => {});
      return;
    }

    if (ev.event === "rekey_committed" && data.room_id && data.wrapped_key) {
      await this.#applyWrappedRekey(data, id);
      return;
    }

    if (ev.event === "device_revoked" && data.uid && data.device_id) {
      const contact = data.uid === id.uid ? null : this.#store.getContact(data.uid);
      const acctPk = data.uid === id.uid ? id.ed25519_pk : contact?.ed25519_pk;
      if (
        acctPk &&
        data.owner_sig_hex &&
        verifyDeviceRevocationNotice(
          { v: 2, uid: data.uid, device_id: data.device_id, revoked_at_ms: Number(data.revoked_at_ms || 0), owner_sig_hex: data.owner_sig_hex },
          acctPk
        )
      ) {
        this.#store.markPeerDeviceRevoked(data.uid, data.device_id, {
          revokedAtMs: Number(data.revoked_at_ms || Date.now()),
          ownerSigHex: data.owner_sig_hex,
        });
        this.#broadcastWs({ type: "social_device_revoked", data });
      }
      return;
    }

    if (ev.event === "recovery_enroll_alert" || ev.event === "quota_warning") {
      this.#broadcastWs({ type: `social_${ev.event}`, data });
    }
  }

  #handlePeerPresence(presence) {
    const rawPeer = String(presence?.peer_id || "");
    if (!rawPeer.startsWith("u_") || !rawPeer.includes(":")) return;
    const colonIdx = rawPeer.indexOf(":");
    const peerUid = rawPeer.slice(0, colonIdx);
    const deviceKey = `${presence?.nodeId || "cloud"}|${rawPeer.slice(colonIdx + 1)}`;
    const contact = this.#store.getContact(peerUid);
    if (!contact || contact.removed || contact.blocked) return;
    let devSet = this.#onlineDevicesByUid.get(peerUid);
    if (!devSet) {
      devSet = new Set();
      this.#onlineDevicesByUid.set(peerUid, devSet);
    }
    if (presence.online) {
      devSet.add(deviceKey);
    } else {
      devSet.delete(deviceKey);
    }
    const online = devSet.size > 0;
    this.#store.setContactOnline(peerUid, online, Number(presence.observed_at_ms || Date.now()));
    this.#broadcastWs(
      { type: "social_presence_updated", data: { entity_id: contact.dm_id, peer_uid: peerUid, online } },
      contact.dm_id
    );
  }

  async #sendControlDmPayload(contact, plainPayload, { keyEpochOverride = null, epochKeyOverride = null } = {}) {
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) return;
    const room = this.#store.getRoom(contact.dm_id) ?? { key_epoch: 1 };
    const keyEpoch = keyEpochOverride !== null ? Number(keyEpochOverride) : Number(room.key_epoch || 1);
    const epochKey = epochKeyOverride || this.#resolveDmEpochKey(contact.dm_id, keyEpoch, contact, id);
    if (!epochKey) return;
    const msgId = makeSocialId("sctl");
    const { envelope } = encryptSocialEnvelope({
      enc_scheme: SOCIAL_ENC_SCHEMES.DM_E2EE_V2,
      epochKey32: epochKey,
      key_epoch: keyEpoch,
      msg_id: msgId,
      dedupe_key: `dedupe_${msgId}`,
      from_uid: id.uid,
      from_peer: `${id.uid}:${id.device_id}`,
      from_machine: this.#platform,
      target_entity: contact.dm_id,
      origin_kind: ORIGIN_KINDS.HUMAN_PEER,
      created_at_ms: Date.now(),
      ttl_sec: SOCIAL_RETENTION_TTL_SEC,
      plainPayload,
      deviceEd25519Seed: id.device_sk_raw,
      sender_device_cert: id.device_cert,
    });
    await this.#pool.fanoutSocialEnvelope(envelope);
    this.#store.recordSeenControlEnvelope(envelope);
  }

  async #sendAccountSync(payloadObj) {
    if (this.#pool.getV2AuthenticatedConnections().length === 0) return;
    const id = this.#store.getIdentity({ includeSecrets: true });
    if (!id) return;
    const msgId = makeSocialId("async");
    const { envelope } = encryptSocialEnvelope({
      enc_scheme: SOCIAL_ENC_SCHEMES.ACCOUNT_SYNC_V2,
      epochKey32: id.derived.accountSyncKey,
      key_epoch: 1,
      msg_id: msgId,
      dedupe_key: `dedupe_${msgId}`,
      from_uid: id.uid,
      from_peer: `${id.uid}:${id.device_id}`,
      from_machine: this.#platform,
      target_entity: `u:${id.uid}`,
      origin_kind: ORIGIN_KINDS.ACCOUNT_SYNC,
      created_at_ms: Date.now(),
      ttl_sec: SOCIAL_RETENTION_TTL_SEC,
      plainPayload: { v: 2, ...payloadObj },
      deviceEd25519Seed: id.device_sk_raw,
      sender_device_cert: id.device_cert,
    });
    await this.#pool.fanoutSocialEnvelope(envelope);
    this.#store.recordSeenControlEnvelope(envelope);
  }

  async #syncFriendBookToSelf() {
    const friends = this.#store.listContacts({ includeRemoved: true }).map((c) => ({
      peer_uid: c.peer_uid,
      dm_id: c.dm_id,
      ed_pk: c.ed25519_pk,
      x_pk: c.x25519_pk,
      alias: c.alias,
      alias_updated_at_ms: c.alias_updated_at_ms,
      display_name: c.display_name,
      profile_ver: c.profile_ver,
      blocked: c.blocked,
      removed: c.removed,
      updated_at_ms: c.updated_at_ms,
    }));
    await this.#sendAccountSync({
      op: "sync_friend_book",
      friends,
      updated_at_ms: Date.now(),
    });
  }

  async #replayPendingEnvelopes(roomId = null) {
    const list = this.#store.listPendingEnvelopes(roomId);
    for (const item of list) {
      await this.handleInboundSocialEnvelope(item.envelope, { fromRangeSync: true }).catch(() => {});
    }
  }
}
