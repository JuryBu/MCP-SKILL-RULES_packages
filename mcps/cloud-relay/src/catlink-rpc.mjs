import crypto from "node:crypto";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { CATLINK_PEER_SYNC_ENTITY, ORIGIN_KINDS, createRelayError, encodeJsonFrame, FRAME_TYPES, isSocialEntity, WIRE_PREFACE } from "./protocol.mjs";
import {
  buildEnvelopeAad,
  computeAuthHmac,
  deriveEntityAeadKey,
  sha256Hex,
} from "./crypto.mjs";
import { buildCbinV1GoldenVector } from "./catlink-bin-crypto.mjs";
import { buildProfileSyncWsData } from "./gateway/http-utils.mjs";
import {
  AVATAR_WS_BROADCAST_CHUNK,
  CATLINK_OP_AVATAR_SYNC,
  MAX_AVATAR_BATCH_ITEMS,
  MAX_OWNER_ENTITY_AVATARS,
  buildAvatarSyncProofPayload,
  validateAvatarDataUrl,
  validateAvatarEntityId,
} from "./gateway/profile-avatars.mjs";

const deflateAsync = promisify(zlib.deflate);
const inflateAsync = promisify(zlib.inflate);

export { CATLINK_PEER_SYNC_ENTITY };
export const CATLINK_RPC_ENTITY = "L_catlink_rpc";
export const CATLINK_OWNER_ENTITY = "P_owner";
export const CATLINK_OP_RPC_REQ = "catlink_rpc";
export const CATLINK_OP_RPC_RES = "catlink_rpc_reply";
export const CATLINK_OP_READ_SYNC = "catlink_read_sync";
export const CATLINK_OP_PREF_SYNC = "catlink_pref_sync";
export const CATLINK_OP_PROFILE_SYNC = "catlink_profile_sync";
export { CATLINK_OP_AVATAR_SYNC };
export const CATLINK_OP_REQUEST_CLIENT_LOGS = "catlink_request_client_logs";
export const CATLINK_OP_REMOTE_CLIPBOARD = "catlink_remote_clipboard";
export const CATLINK_OP_REMOTE_PRIVACY_STATE = "catlink_remote_privacy_state";
export const CATLINK_OP_REMOTE_SIGNAL = "catlink_remote_signal";
export const CATLINK_OP_DEVICE_PRESENCE = "catlink_device_presence";
export const CATLINK_OP_THUMB_SYNC = "catlink_thumb_sync";
export const CATLINK_OP_TRANSFER_DELETE = "owner_transfer_delete";
export const CATLINK_OP_PHONE_DIAG_REQUEST = "catlink_phone_diag_request";
export const CATLINK_OP_ADB_AUTH_REQUEST = "catlink_adb_auth_request";
export const CATLINK_OP_ADB_REVOKED = "catlink_adb_revoked";

export function getMachineRpcEntity(machineId) {
  const clean = String(machineId ?? "local").trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `${CATLINK_RPC_ENTITY}:${clean || "local"}`;
}

const MAX_RPC_RESPONSE_RAW_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const MAX_RPC_REQUEST_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB inbound RPC request body cap
const MAX_RPC_BASE64_CHARS = Math.ceil((MAX_RPC_RESPONSE_RAW_BYTES * 4) / 3) + 64;
const RPC_COMPRESS_THRESHOLD_BYTES = 16 * 1024; // 16 KiB
const RPC_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000; // ±5 minutes
const RPC_REPLAY_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_SEEN_RPC_IDS = 4096;
const OVERSIZE_RPC_REPLAY_TTL_MS = 60 * 1000; // 60 seconds
const MAX_SEEN_OVERSIZE_RPC_IDS = 256;
const OVERSIZE_RPC_RATE_WINDOW_MS = 10 * 1000; // 10 seconds
const OVERSIZE_RPC_MAX_REPLIES_PER_WINDOW = 10;
export const MAX_PROFILE_SYNC_BYTES = 1024 * 1024; // 1 MiB total cloud-synced owner profile cap (fits 60 WebP stickers + avatars)
export const MAX_PROFILE_AVATAR_BYTES = 32 * 1024; // 32 KiB per avatar / sticker cap
export const MAX_PROFILE_STICKERS = 60; // Aligned with CatLink UI custom_stickers cap
export const MAX_PROFILE_ENTITY_AVATARS = 64;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function mapGatewayErrorToStatus(err, { internalOutbound = false } = {}) {
  const code = err?.code;
  if (internalOutbound && ["FILE_EMPTY", "ATTACHMENT_VERIFY_FAILED"].includes(code)) {
    return 422;
  }
  if (
    code === "HTTP_BODY_TOO_LARGE" ||
    code === "FILE_TOO_LARGE" ||
    code === "FILE_TOO_LARGE_USE_RANGE" ||
    code === "PART_TOO_LARGE" ||
    code === "THUMB_TOO_LARGE" ||
    code === "DIAGNOSTICS_TOO_LARGE" ||
    code === "PROFILE_TOO_LARGE" ||
    code === "CBIN_TOO_LARGE" ||
    code === "CLIPBOARD_TOO_LARGE" ||
    code === "SIGNAL_TOO_LARGE" ||
    code === "TERMINAL_INPUT_TOO_LARGE" ||
    code === "AVATAR_TOO_LARGE" ||
    code === "RPC_REQUEST_TOO_LARGE" ||
    code === "ATTACHMENT_LIMIT_EXCEEDED" ||
    code === "ATTACHMENT_TOTAL_TOO_LARGE"
  ) {
    return 413;
  }
  if (code === "RANGE_NOT_SATISFIABLE") {
    return 416;
  }
  if (code === "INSUFFICIENT_STORAGE" || code === "ENOSPC" || code === "EDQUOT") {
    return 507;
  }
  if (
    code === "ORIGINAL_EVICTED" ||
    code === "ADB_SESSION_EXPIRED" ||
    code === "PASS_EXPIRED" ||
    code === "PASS_REVOKED" ||
    code === "GRANT_EXPIRED" ||
    code === "TOMBSTONED"
  ) {
    return 410;
  }
  if (
    code === "UPLOAD_BUSY" ||
    code === "EXPORT_BUSY" ||
    code === "RATE_LIMITED" ||
    code === "EXEC_BUSY" ||
    code === "TERMINAL_BUSY" ||
    code === "SSH_BUSY" ||
    code === "ADB_BUSY" ||
    code === "QUOTA_EXCEEDED" ||
    code === "GUEST_POOL_QUOTA_EXCEEDED"
  ) {
    return 429;
  }
  if (
    code === "FILE_NOT_FOUND" ||
    code === "ORIGIN_FILE_MISSING" ||
    code === "TRANSFER_FILE_NOT_FOUND" ||
    code === "UPLOAD_NOT_FOUND" ||
    code === "BUNDLE_NOT_FOUND" ||
    code === "SESSION_NOT_FOUND" ||
    code === "DEVICE_NOT_FOUND" ||
    code === "WALLPAPER_UNAVAILABLE" ||
    code === "STICKER_NOT_FOUND" ||
    code === "GUARD_NOT_FOUND" ||
    code === "TERMINAL_NOT_FOUND" ||
    code === "ADB_SESSION_NOT_FOUND" ||
    code === "FRIEND_NOT_FOUND" ||
    code === "ROOM_NOT_FOUND" ||
    code === "MESSAGE_NOT_FOUND" ||
    code === "TARGET_NOT_FOUND" ||
    code === "USER_NOT_FOUND"
  ) {
    return 404;
  }
  if (
    code === "FILE_IN_USE" ||
    code === "ORIGIN_FILE_MODIFIED" ||
    code === "UPLOAD_CONFLICT" ||
    code === "PART_CONFLICT" ||
    code === "UPLOAD_COMPLETING" ||
    code === "PART_IN_PROGRESS" ||
    code === "UPLOAD_PARTS_IN_FLIGHT" ||
    code === "PROFILE_DESTRUCTIVE_WIPE_REJECTED" ||
    code === "PRIVACY_SUDOVDA_REQUIRED" ||
    code === "PRIVACY_RECONNECT_REQUIRED" ||
    code === "GUARD_ALREADY_ROLLED_BACK" ||
    code === "GUARD_ALREADY_CONFIRMED" ||
    code === "SESSION_CLOSED" ||
    code === "ADB_SESSION_ALREADY_DECIDED" ||
    code === "ADB_SESSION_REVOKED" ||
    code === "ADB_ALREADY_UPGRADED" ||
    code === "ADB_UPGRADE_IN_PROGRESS" ||
    code === "ADB_SESSION_NOT_AUTHORIZED" ||
    code === "ADB_SESSION_NOT_UPGRADEABLE" ||
    code === "EPOCH_CONFLICT" ||
    code === "DOMAIN_ALREADY_INITIALIZED" ||
    code === "PASS_EXHAUSTED"
  ) {
    return 409;
  }
  if (
    code === "CONTEXT_REF_FORBIDDEN" ||
    code === "ORIGIN_FILE_FORBIDDEN" ||
    code === "LOOPBACK_ONLY" ||
    code === "PHONE_CHANNEL_ONLY" ||
    code === "EXEC_DISABLED" ||
    code === "TERMINAL_DISABLED" ||
    code === "FRIEND_CONTEXT_FORBIDDEN" ||
    code === "MEDIA_ACCESS_FORBIDDEN" ||
    code === "AGENT_SEND_TO_FRIEND_FORBIDDEN" ||
    code === "BLOCKED_BY_RECIPIENT" ||
    code === "FRIEND_REMOVED" ||
    code === "FRIEND_BLOCKED" ||
    code === "NAMESPACE_FORBIDDEN" ||
    code === "FORBIDDEN" ||
    code === "DIRECT_ADD_DISABLED" ||
    code === "CARD_VERSION_REVOKED" ||
    code === "CARD_ALREADY_USED" ||
    code === "ADMIN_SIGNATURE_REQUIRED" ||
    code === "DELEGATION_REVOKED" ||
    code === "DELEGATION_PERMISSION_DENIED" ||
    code === "TENANT_KICKED" ||
    code === "TENANT_PASS_PREDATES_KICK" ||
    code === "PASS_BOUND_UID_MISMATCH" ||
    code === "OWNER_MODE_CANNOT_JOIN_AS_TENANT" ||
    code === "DEVICE_ENROLL_REQUIRED" ||
    code === "RECOVERY_SIG_REQUIRED" ||
    code === "INVALID_RECOVERY_SIG" ||
    code === "RECOVERY_SIG_INVALID" ||
    code === "ACCOUNT_REVOKED" ||
    code === "DEVICE_REVOKED" ||
    code === "ACCOUNT_KEY_MISMATCH" ||
    code === "DEVICE_KEY_MISMATCH" ||
    code === "DEVICE_CERT_VERIFICATION_FAILED" ||
    code === "TENANT_GRANT_INVALID" ||
    code === "ACCESS_PIN_REQUIRED" ||
    code === "INVALID_SENDER_DEVICE_CERT"
  ) {
    return 403;
  }
  if (code === "FEATURE_DISABLED") {
    return 501;
  }
  if (
    code === "NO_ACTIVE_CLOUD_NODES" ||
    code === "ALL_BUNDLE_DOWNLOADS_FAILED" ||
    code === "ALL_BUNDLE_UPLOADS_FAILED" ||
    code === "NO_ACTIVE_V2_CLOUD_NODES" ||
    code === "SOCIAL_SERVICE_UNAVAILABLE" ||
    code === "DOMAIN_SERVICE_UNAVAILABLE" ||
    code === "SOCIAL_V2_UNSUPPORTED" ||
    code === "DOMAIN_V3_UNSUPPORTED" ||
    code === "DOMAIN_NOT_INITIALIZED" ||
    code === "DOMAIN_INIT_INCOMPLETE_NODES" ||
    code === "DOMAIN_CAS_AUTHORITY_UNAVAILABLE" ||
    code === "ADMISSION_AUTHORITY_UNAVAILABLE" ||
    code === "SOURCE_MACHINE_OFFLINE" ||
    code === "APOLLO_NOT_INSTALLED" ||
    code === "APOLLO_START_FAILED" ||
    code === "APOLLO_API_TIMEOUT" ||
    code === "APOLLO_API_UNREACHABLE" ||
    code === "CLIPBOARD_WRITE_TIMEOUT" ||
    code === "PRIVACY_UNSUPPORTED_PLATFORM" ||
    code === "PRIVACY_CURTAIN_UNSUPPORTED" ||
    code === "PRIVACY_CURTAIN_FAILED" ||
    code === "PRIVACY_CURTAIN_TIMEOUT" ||
    code === "PRIVACY_CURTAIN_SPAWN_FAILED" ||
    code === "PRIVACY_CURTAIN_START_FAILED" ||
    code === "PRIVACY_CURTAIN_ABORTED" ||
    code === "PRIVACY_CONFIG_FAILED" ||
    code === "NETWORK_GUARD_ARM_FAILED" ||
    code === "GUARD_WATCHDOG_DEAD" ||
    code === "SSH_UNAVAILABLE" ||
    code === "TERMINAL_START_FAILED" ||
    code === "TERMINAL_SPAWN_FAILED" ||
    code === "TERMINAL_START_TIMEOUT" ||
    code === "TERMINAL_EXITED_EARLY" ||
    code === "TERMINAL_PIPE_FAILED" ||
    code === "TERMINAL_CONPTY_FAILED" ||
    code === "TERMINAL_ATTR_FAILED" ||
    code === "ADB_UNAVAILABLE" ||
    code === "ADB_RELAY_UNAVAILABLE" ||
    code === "GATEWAY_CLOSED" ||
    code === "ALL_CLOUD_NODES_FAILED" ||
    code === "CORE_UNAVAILABLE" ||
    code === "REQUEST_TIMEOUT" ||
    code === "CONNECTION_CLOSED"
  ) {
    return 503;
  }
  if (code === "REMOTE_PROXY_FAILED" || code === "ADB_TUNNEL_FAILED" || code === "ADB_TUNNEL_CLOSED") {
    return 502;
  }
  if (code === "ORIGIN_REHYDRATE_FAILED") {
    return 500;
  }
  if (code === "PEER_RPC_TIMEOUT") {
    return 504;
  }
  if (
    code === "HTTP_JSON_INVALID" ||
    code === "OWNER_OUTBOUND_INVALID" ||
    code === "URL_INVALID" ||
    code === "FILE_EMPTY" ||
    code === "THUMB_INVALID" ||
    code === "DIAGNOSTICS_INVALID" ||
    code === "PROFILE_INVALID" ||
    code === "CBIN_INVALID" ||
    code === "IMPORT_BUNDLE_INVALID" ||
    code === "EXPORT_BUNDLE_INVALID" ||
    code === "UPLOAD_INVALID" ||
    code === "PART_INDEX_INVALID" ||
    code === "PART_SIZE_MISMATCH" ||
    code === "UPLOAD_INCOMPLETE" ||
    code === "RANGE_INVALID" ||
    code === "HTTP_ABORTED" ||
    code === "CBIN_KEY_INVALID" ||
    code === "CBIN_NONCE_INVALID" ||
    code === "CBIN_CHUNK_INDEX_INVALID" ||
    code === "CBIN_INVALID_BUNDLE_ID" ||
    code === "CONTEXT_REF_INVALID" ||
    code === "BOARD_ID_REQUIRED" ||
    code === "MULTIPART_BOUNDARY_MISSING" ||
    code === "MULTIPART_BOUNDARY_INVALID" ||
    code === "MULTIPART_FILE_NOT_FOUND" ||
    code === "REMOTE_INVALID" ||
    code === "REMOTE_CONFIG_INVALID" ||
    code === "PIN_INVALID" ||
    code === "SIGNAL_INVALID" ||
    code === "STICKER_INVALID" ||
    code === "EXEC_INVALID" ||
    code === "TERMINAL_INVALID" ||
    code === "SSH_INVALID" ||
    code === "ADB_INVALID" ||
    code === "PHONE_DIAG_INVALID" ||
    code === "CONTEXT_REF_NOT_ALLOWED_FOR_EXTERNAL" ||
    code === "BOARD_EXTERNAL_MEMBER_FORBIDDEN" ||
    code === "SOCIAL_ENTITY_INVALID" ||
    code === "CARD_URI_INVALID" ||
    code === "CARD_SIG_INVALID" ||
    code === "CARD_EXPIRED" ||
    code === "CARD_INVALID" ||
    code === "CARD_TRUNCATED" ||
    code === "CARD_TRAILING_BYTES" ||
    code === "CARD_RELAYS_INVALID" ||
    code === "CARD_ADDR_TYPE_INVALID" ||
    code === "CARD_VERSION_UNSUPPORTED" ||
    code === "ADM_VERSION_UNSUPPORTED" ||
    code === "ADM_SIG_INVALID" ||
    code === "SELF_DM_FORBIDDEN" ||
    code === "D1_URI_INVALID" ||
    code === "D1_EXPIRED" ||
    code === "D1_TRUNCATED" ||
    code === "D1_VERSION_UNSUPPORTED" ||
    code === "D1_LENGTH_MISMATCH" ||
    code === "D1_PLAIN_TRUNCATED" ||
    code === "D1_PLAIN_TRAILING" ||
    code === "D1_IDENTITY_MISMATCH" ||
    code === "RECOVERY_CODE_INVALID" ||
    code === "RECOVERY_CODE_CHECKSUM_MISMATCH" ||
    code === "INVALID_PARAMS" ||
    code === "UNSUPPORTED_PARAMETER" ||
    code === "BUNDLE_ID_INVALID" ||
    code === "WEBP_INVALID" ||
    code === "WEBP_TOO_LARGE" ||
    code === "AVATAR_INVALID" ||
    code === "MESSAGE_BODY_TOO_LARGE" ||
    code === "TOO_MANY_ATTACHMENTS" ||
    code === "STICKER_TOO_LARGE" ||
    code === "SOCIAL_PAYLOAD_TOO_LARGE" ||
    code === "DEVICE_ID_REQUIRED" ||
    code === "UNSUPPORTED_A1_FLAGS" ||
    code === "A1_INVALID" ||
    code === "DOMAIN_FIELD_INVALID" ||
    code === "TENANT_BUNDLE_MUST_BE_CBIN_V2" ||
    code === "INVALID_PERMISSION_MASK" ||
    code === "PAIRING_QR_INVALID" ||
    code === "INVALID_ENVELOPE" ||
    code === "INVALID_ENVELOPE_CRYPTO_META"
  ) {
    return 400;
  }
  if (
    code === "ATTACHMENT_VERIFY_FAILED" ||
    code === "CBIN_FORMAT_INVALID" ||
    code === "CBIN_DECRYPT_FAILED" ||
    code === "CBIN_SHA256_MISMATCH" ||
    code === "BUNDLE_SHA256_MISMATCH" ||
    code === "BUNDLE_SIZE_MISMATCH" ||
    code === "PART_SHA256_MISMATCH" ||
    code === "FILE_SHA256_MISMATCH"
  ) {
    return 422;
  }
  return 500;
}

function hasForbiddenKeysDeep(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeysDeep(item, depth + 1));
  }
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) return true;
    if (hasForbiddenKeysDeep(value[k], depth + 1)) return true;
  }
  return false;
}

/**
 * Strips machine-local-only profile fields (such as `solar_location`) before persisting or
 * broadcasting cloud profile sync, so multiple PCs sharing `P_owner` never overwrite each other's locality.
 */
export function sanitizeProfileSyncPayload(profileObj) {
  if (!profileObj || typeof profileObj !== "object" || Array.isArray(profileObj)) {
    return profileObj;
  }
  const hasSolar = Object.prototype.hasOwnProperty.call(profileObj, "solar_location");
  const hasConfirmWipe = Object.prototype.hasOwnProperty.call(profileObj, "confirm_wipe");
  const hasAllowedEmpty = Object.prototype.hasOwnProperty.call(profileObj, "allowed_empty_categories");
  if (!hasSolar && !hasConfirmWipe && !hasAllowedEmpty) {
    return profileObj;
  }
  const clone = { ...profileObj };
  delete clone.solar_location;
  delete clone.confirm_wipe;
  delete clone.allowed_empty_categories;
  return clone;
}

export function validateProfileSyncPayload(profileObj) {
  if (!profileObj || typeof profileObj !== "object" || Array.isArray(profileObj)) {
    throw createRelayError("PROFILE_INVALID", "profile object is required");
  }
  if (hasForbiddenKeysDeep(profileObj)) {
    throw createRelayError("PROFILE_INVALID", "profile contains forbidden prototype keys");
  }
  for (const forbiddenKey of ["custom_wallpaper_data_url", "list_wallpaper_data_url"]) {
    const val = profileObj[forbiddenKey];
    if (typeof val === "string" && Buffer.byteLength(val, "utf8") > 4096) {
      throw createRelayError("PROFILE_TOO_LARGE", `Raw wallpaper field ${forbiddenKey} must stay local and cannot be cloud-synced`);
    }
  }
  if (profileObj.entity_wallpapers && typeof profileObj.entity_wallpapers === "object") {
    if (Buffer.byteLength(JSON.stringify(profileObj.entity_wallpapers), "utf8") > 4096) {
      throw createRelayError("PROFILE_TOO_LARGE", "Raw entity_wallpapers must stay local and cannot be cloud-synced");
    }
  }
  for (const avatarKey of ["owner_avatar_data_url", "avatar_data_url"]) {
    const val = profileObj[avatarKey];
    if (typeof val === "string" && Buffer.byteLength(val, "utf8") > MAX_PROFILE_AVATAR_BYTES) {
      throw createRelayError("PROFILE_TOO_LARGE", `${avatarKey} exceeds ${MAX_PROFILE_AVATAR_BYTES} bytes cap`);
    }
  }
  if (profileObj.entity_avatars && typeof profileObj.entity_avatars === "object" && !Array.isArray(profileObj.entity_avatars)) {
    const entries = Object.entries(profileObj.entity_avatars);
    if (entries.length > MAX_PROFILE_ENTITY_AVATARS) {
      throw createRelayError("PROFILE_TOO_LARGE", `entity_avatars exceeds max ${MAX_PROFILE_ENTITY_AVATARS} entries`);
    }
    for (const [k, v] of entries) {
      if (typeof v === "string" && Buffer.byteLength(v, "utf8") > MAX_PROFILE_AVATAR_BYTES) {
        throw createRelayError("PROFILE_TOO_LARGE", `entity_avatars[${k}] exceeds ${MAX_PROFILE_AVATAR_BYTES} bytes cap`);
      }
    }
  }
  if (Array.isArray(profileObj.custom_stickers)) {
    if (profileObj.custom_stickers.length > MAX_PROFILE_STICKERS) {
      throw createRelayError("PROFILE_TOO_LARGE", `custom_stickers exceeds max ${MAX_PROFILE_STICKERS} entries`);
    }
    for (const st of profileObj.custom_stickers) {
      if (typeof st?.data_url === "string" && Buffer.byteLength(st.data_url, "utf8") > MAX_PROFILE_AVATAR_BYTES) {
        throw createRelayError("PROFILE_TOO_LARGE", `custom_sticker exceeds ${MAX_PROFILE_AVATAR_BYTES} bytes cap`);
      }
    }
  }
  const totalBytes = Buffer.byteLength(JSON.stringify(profileObj), "utf8");
  if (totalBytes > MAX_PROFILE_SYNC_BYTES) {
    throw createRelayError(
      "PROFILE_TOO_LARGE",
      `Profile payload (${totalBytes} bytes) exceeds ${MAX_PROFILE_SYNC_BYTES} bytes limit`
    );
  }
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Deterministic canonical JSON serializer (recursively sorts object keys)
 * so cross-platform clients (Node / Kotlin / Rust) produce identical payload hashes.
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

/** Legacy v1 token proof (retained for golden-vector backwards compatibility). */
export function computeRpcTokenProof(authToken, reqId) {
  return crypto
    .createHmac("sha256", Buffer.from(String(authToken), "utf8"))
    .update(`catlink-rpc-v1|${String(reqId)}`, "utf8")
    .digest("hex");
}

/**
 * Hardened v2 RPC token proof binding request ID, timestamp, method, path,
 * and canonical digest of (query, body, reply_entity) against tampering & replay.
 */
export function computeRpcTokenProofV2(
  authToken,
  { reqId, tsMs, method = "GET", path = "/", query = {}, body = null, replyEntity = CATLINK_OWNER_ENTITY }
) {
  const payloadDigest = sha256Hex(
    Buffer.from(
      canonicalJson({
        query: query && typeof query === "object" ? query : {},
        body: body ?? null,
        reply_entity: String(replyEntity || CATLINK_OWNER_ENTITY),
      }),
      "utf8"
    )
  );
  const material = `catlink-rpc-v2|${String(reqId)}|${Number(tsMs)}|${String(method).toUpperCase()}|${String(path)}|${payloadDigest}`;
  return crypto
    .createHmac("sha256", Buffer.from(String(authToken), "utf8"))
    .update(material, "utf8")
    .digest("hex");
}

export function computeSyncProof(authToken, op, entityId, versionToken) {
  return crypto
    .createHmac("sha256", Buffer.from(String(authToken), "utf8"))
    .update(`catlink-sync-v1|${String(op)}|${String(entityId)}|${String(versionToken)}`, "utf8")
    .digest("hex");
}

/**
 * Hardened v2 sync proof binding payload fields (canonical JSON SHA-256) so peers sharing
 * cluster_secret without auth_token cannot replay a captured timestamp with tampered contents.
 */
export function computeSyncProofV2(authToken, op, entityId, versionToken, payloadFields = {}) {
  const digest = sha256Hex(Buffer.from(canonicalJson(payloadFields ?? {}), "utf8"));
  return crypto
    .createHmac("sha256", Buffer.from(String(authToken), "utf8"))
    .update(`catlink-sync-v2|${String(op)}|${String(entityId)}|${String(versionToken)}|${digest}`, "utf8")
    .digest("hex");
}

/**
 * Strict allowlist for remote 5G RPC routes.
 * Explicitly excludes /internal/*, /api/v1/pairing/*, /api/v1/bundles/download,
 * and host-admin topology/webhook/tombstone/pin mutations.
 */
export function isAllowedRemoteRpcRoute(method, reqPath) {
  const m = String(method ?? "").toUpperCase();
  const pathname = String(reqPath ?? "").split("?")[0];
  if (!pathname.startsWith("/api/v1/")) return false;
  if (pathname.startsWith("/api/v1/pairing")) return false;
  if (pathname === "/api/v1/bundles/download") return false;

  if (m === "GET") {
    if (
      pathname === "/api/v1/health" ||
      pathname === "/api/v1/bootstrap" ||
      pathname === "/api/v1/status" ||
      pathname === "/api/v1/nodes" ||
      pathname === "/api/v1/contacts" ||
      pathname === "/api/v1/directory" ||
      pathname === "/api/v1/conversations/search" ||
      pathname === "/api/v1/messages" ||
      pathname === "/api/v1/messages/search" ||
      pathname === "/api/v1/conversations/state" ||
      pathname === "/api/v1/profile/sync" ||
      pathname === "/api/v1/profile/avatars" ||
      pathname === "/api/v1/profile/stickers" ||
      pathname === "/api/v1/storage/stats" ||
      pathname === "/api/v1/transfer/items" ||
      pathname === "/api/v1/remote/devices" ||
      pathname === "/api/v1/remote/clipboard" ||
      pathname === "/api/v1/remote/exec/guard/status" ||
      pathname === "/api/v1/remote/ssh/sessions" ||
      pathname === "/api/v1/terminal/poll" ||
      pathname === "/api/v1/phone/diagnostics/latest" ||
      pathname === "/api/v1/adb/sessions" ||
      pathname === "/api/v1/social/identity" ||
      pathname === "/api/v1/social/friends" ||
      pathname === "/api/v1/social/devices" ||
      pathname === "/api/v1/social/quota" ||
      pathname === "/api/v1/array/status"
    ) {
      return true;
    }
    if (/^\/api\/v1\/boards\/[^/]+\/[^/]+\/(?:posts|members)$/.test(pathname)) return true;
    return false;
  }

  if (m === "PUT") {
    if (
      pathname === "/api/v1/profile/sync" ||
      pathname === "/api/v1/profile/avatars" ||
      pathname === "/api/v1/social/settings"
    ) return true;
    if (/^\/api\/v1\/files\/[a-zA-Z0-9_-]{8,64}\/thumb$/.test(pathname)) return true;
    return false;
  }

  if (m === "POST") {
    if (
      pathname === "/api/v1/messages" ||
      pathname === "/api/v1/boards" ||
      pathname === "/api/v1/profile/sync" ||
      pathname === "/api/v1/profile/avatars/fetch" ||
      pathname === "/api/v1/profile/stickers" ||
      pathname === "/api/v1/sync" ||
      pathname === "/api/v1/storage/clear-cache" ||
      pathname === "/api/v1/files/import-bundle" ||
      pathname === "/api/v1/files/uploads/init" ||
      pathname === "/api/v1/diagnostics/client-logs" ||
      pathname === "/api/v1/remote/session/warmup" ||
      pathname === "/api/v1/remote/session/prepare" ||
      pathname === "/api/v1/remote/prepare" ||
      pathname === "/api/v1/remote/session/stop" ||
      pathname === "/api/v1/remote/privacy" ||
      pathname === "/api/v1/remote/pair" ||
      pathname === "/api/v1/remote/clipboard" ||
      pathname === "/api/v1/remote/signal" ||
      pathname === "/api/v1/remote/exec" ||
      pathname === "/api/v1/remote/exec/guard/confirm" ||
      pathname === "/api/v1/remote/exec/guard/rollback" ||
      pathname === "/api/v1/remote/ssh/prepare" ||
      pathname === "/api/v1/remote/ssh/stop" ||
      pathname === "/api/v1/terminal/open" ||
      pathname === "/api/v1/terminal/input" ||
      pathname === "/api/v1/terminal/resize" ||
      pathname === "/api/v1/terminal/close" ||
      pathname === "/api/v1/phone/diagnostics/request" ||
      pathname === "/api/v1/adb/respond" ||
      pathname === "/api/v1/adb/upgrade-to-pair" ||
      pathname === "/api/v1/adb/revoke" ||
      pathname === "/api/v1/social/identity/card" ||
      pathname === "/api/v1/social/friends/add" ||
      pathname === "/api/v1/social/messages/recall" ||
      pathname === "/api/v1/social/rekey" ||
      pathname === "/api/v1/array/pass/inspect"
    ) {
      return true;
    }
    if (/^\/api\/v1\/files\/[a-zA-Z0-9_-]{8,64}\/export-bundle$/.test(pathname)) return true;
    if (/^\/api\/v1\/files\/uploads\/[a-zA-Z0-9_-]{8,64}\/(?:import-part|complete)$/.test(pathname)) return true;
    if (/^\/api\/v1\/messages\/[^/]+\/state$/.test(pathname)) return true;
    if (/^\/api\/v1\/conversations\/[^/]+\/(?:read|mute)$/.test(pathname)) return true;
    if (/^\/api\/v1\/boards\/[^/]+\/[^/]+\/(?:posts|invite|subscribe)$/.test(pathname)) return true;
    if (/^\/api\/v1\/social\/friends\/[^/]+\/block$/.test(pathname)) return true;
    if (/^\/api\/v1\/social\/devices\/[^/]+\/revoke$/.test(pathname)) return true;
    return false;
  }

  if (m === "PATCH") {
    if (pathname === "/api/v1/profile/stickers") return true;
    if (/^\/api\/v1\/profile\/stickers\/[^/]+$/.test(pathname)) return true;
    if (/^\/api\/v1\/social\/friends\/[^/]+$/.test(pathname)) return true;
    return false;
  }

  if (m === "DELETE") {
    if (pathname === "/api/v1/profile/avatars") return true;
    if (/^\/api\/v1\/profile\/avatars\/[^/]+$/.test(pathname)) return true;
    if (/^\/api\/v1\/transfer\/files\/[a-zA-Z0-9_-]{8,64}$/.test(pathname)) return true;
    if (/^\/api\/v1\/files\/uploads\/[a-zA-Z0-9_-]{8,64}$/.test(pathname)) return true;
    if (/^\/api\/v1\/profile\/stickers\/[^/]+$/.test(pathname)) return true;
    if (/^\/api\/v1\/social\/friends\/[^/]+$/.test(pathname)) return true;
    return false;
  }

  return false;
}

/**
 * Runs inside the development-machine CatLink Bridge.
 * Listens for end-to-end encrypted `catlink_rpc` requests relayed over
 * dual-cloud TCP 443 (zero cloud-server binary changes required) and
 * dispatches strictly allowlisted routes through LocalAppGateway.
 */
export class CatLinkRpcResponder {
  #pool;
  #gateway;
  #authToken;
  #rpcEntity;
  #rpcEntities;
  #ownerEntity;
  #rpcPrimary;
  #lockscreenRescue;
  #onMessageBound;
  #started = false;
  #inflight = new Set();
  #seenReqIds = new Map(); // req_id -> seenAtMs (bounded anti-replay window)
  #seenOversizeReqIds = new Map(); // separate bounded dedupe so oversize requests never pollute #seenReqIds
  #oversizeReplyTimestamps = []; // sliding window rate limit for unauthenticated 413 replies

  constructor({
    pool,
    gateway,
    authToken,
    rpcEntity = CATLINK_RPC_ENTITY,
    rpcEntities = null,
    rpcPrimary = true,
    lockscreenRescue = false,
    ownerEntity = CATLINK_OWNER_ENTITY,
  }) {
    if (!pool || !gateway) {
      throw createRelayError("CATLINK_RPC_INVALID", "CatLinkRpcResponder requires pool and gateway");
    }
    if (typeof authToken !== "string" || authToken.length < 8) {
      throw createRelayError("CATLINK_RPC_TOKEN_INVALID", "CatLinkRpcResponder requires authToken (>= 8 chars)");
    }
    this.#pool = pool;
    this.#gateway = gateway;
    this.#authToken = authToken;
    this.#rpcEntity = rpcEntity;
    this.#rpcPrimary = rpcPrimary !== false;
    this.#lockscreenRescue = Boolean(lockscreenRescue);
    const entityList = Array.isArray(rpcEntities) && rpcEntities.length > 0 ? rpcEntities : [rpcEntity];
    this.#rpcEntities = new Set(entityList.filter((e) => typeof e === "string" && e.trim().length > 0));
    if (this.#rpcEntities.size === 0 && rpcEntity) {
      this.#rpcEntities.add(rpcEntity);
    }
    this.#ownerEntity = ownerEntity;
    this.#onMessageBound = (record) => {
      void this.#handleInboundRecord(record).catch(() => {});
    };
  }

  get rpcEntities() {
    return [...this.#rpcEntities];
  }

  start() {
    if (this.#started) return;
    this.#started = true;
    this.#pool.on("message", this.#onMessageBound);
  }

  stop() {
    if (!this.#started) return;
    this.#started = false;
    this.#pool.off("message", this.#onMessageBound);
    this.#inflight.clear();
    this.#seenReqIds.clear();
    this.#seenOversizeReqIds.clear();
    this.#oversizeReplyTimestamps = [];
  }

  #pruneSeenReqIds(nowMs) {
    for (const [id, seenAt] of this.#seenReqIds.entries()) {
      if (nowMs - seenAt > RPC_REPLAY_TTL_MS || this.#seenReqIds.size > MAX_SEEN_RPC_IDS) {
        this.#seenReqIds.delete(id);
      } else {
        break;
      }
    }
  }

  #allowOversizeReply(reqId, nowMs) {
    for (const [id, seenAt] of this.#seenOversizeReqIds.entries()) {
      if (nowMs - seenAt > OVERSIZE_RPC_REPLAY_TTL_MS || this.#seenOversizeReqIds.size > MAX_SEEN_OVERSIZE_RPC_IDS) {
        this.#seenOversizeReqIds.delete(id);
      } else {
        break;
      }
    }
    if (!reqId || this.#inflight.has(reqId) || this.#seenReqIds.has(reqId) || this.#seenOversizeReqIds.has(reqId)) {
      return false;
    }
    this.#oversizeReplyTimestamps = this.#oversizeReplyTimestamps.filter(
      (ts) => nowMs - ts <= OVERSIZE_RPC_RATE_WINDOW_MS
    );
    if (this.#oversizeReplyTimestamps.length >= OVERSIZE_RPC_MAX_REPLIES_PER_WINDOW) {
      return false;
    }
    this.#seenOversizeReqIds.set(reqId, nowMs);
    this.#oversizeReplyTimestamps.push(nowMs);
    return true;
  }

  #extractOversizeReqId(payload) {
    if (typeof payload?.meta?.req_id === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(payload.meta.req_id.trim())) {
      return payload.meta.req_id.trim();
    }
    if (typeof payload?.body === "string") {
      const headMatch = /"req_id"\s*:\s*"([A-Za-z0-9._:-]{1,128})"/.exec(payload.body.slice(0, 1024));
      if (headMatch) return headMatch[1];
      if (payload.body.length > 1024) {
        const tailMatch = /"req_id"\s*:\s*"([A-Za-z0-9._:-]{1,128})"/.exec(payload.body.slice(-2048));
        if (tailMatch) return tailMatch[1];
      }
    }
    return "";
  }

  async #handleInboundRecord(record) {
    if (!this.#started || !record || typeof record !== "object") return;
    // Security invariant (Plan_v11 §2.7): revoked-device historical envelopes & external sealed webhooks
    // are strictly read-only/untrusted and MUST NEVER trigger RPC dispatch or control synchronization!
    if (record.historical_read_only || record.external_untrusted) return;
    const payload = record.payload;
    if (!payload || typeof payload !== "object") return;

    // Pre-logon lockscreen rescue mode strictly handles device presence, remote signaling, and remote-control RPC;
    // ignore all owner chat/profile/avatar/thumb/transfer/ADB/diagnostics sync ops so rescue NEVER pollutes memory/disk.
    if (
      this.#lockscreenRescue &&
      payload.op !== CATLINK_OP_DEVICE_PRESENCE &&
      payload.op !== CATLINK_OP_REMOTE_SIGNAL &&
      payload.op !== CATLINK_OP_RPC_REQ
    ) {
      return;
    }

    // Cross-device read watermark / mute preference synchronization (owner channel + HMAC verified)
    if (
      (payload.op === CATLINK_OP_READ_SYNC || payload.op === CATLINK_OP_PREF_SYNC) &&
      record.from_peer !== this.#pool.peerId &&
      record.target_entity === this.#ownerEntity
    ) {
      const meta = payload.meta ?? {};
      const entityId = typeof meta.entity_id === "string" ? meta.entity_id.trim() : "";
      if (!entityId || isSocialEntity(entityId)) return;
      const versionToken =
        payload.op === CATLINK_OP_READ_SYNC
          ? String(meta.read_cursor_seq ?? 0)
          : String(meta.updated_at_ms ?? 0);

      if (payload.op === CATLINK_OP_PREF_SYNC) {
        // Strictly require V2 payload-bound proof covering muted/pinned (blocks V1 downgrade)
        const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_PREF_SYNC, entityId, versionToken, {
          ...(typeof meta.muted === "boolean" ? { muted: meta.muted } : {}),
          ...(typeof meta.pinned === "boolean" ? { pinned: meta.pinned } : {}),
        });
        const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
        if (!timingSafeHexEqual(proofProvided, expectedV2)) {
          return;
        }
        const pref = this.#pool.updateConversationPref(entityId, {
          ...(typeof meta.muted === "boolean" ? { muted: meta.muted } : {}),
          ...(typeof meta.pinned === "boolean" ? { pinned: meta.pinned } : {}),
          updatedAtMs: meta.updated_at_ms ?? record.created_at_ms,
        });
        this.#gateway.broadcastExternalEvent("conversation_pref_updated", pref, entityId);
        return;
      }

      // CATLINK_OP_READ_SYNC:
      // - Keep sync_proof_v2 bound strictly to { read_cursor_seq } for 100% compatibility with v0.4.4/v0.4.5 mobile.
      // - Extended cross-machine anchors (read_until_ts_ms / read_msg_id / source_machine) MUST be authenticated by sync_proof_v3.
      const rawReadTs = Number(meta.read_until_ts_ms ?? 0);
      const hasReadUntilTs = Number.isFinite(rawReadTs) && rawReadTs > 0;
      const rawReadMsgId = typeof meta.read_msg_id === "string" ? meta.read_msg_id.trim() : "";
      const rawSourceMachine = typeof meta.source_machine === "string" ? meta.source_machine.trim() : "";
      const hasExtendedAnchors = hasReadUntilTs || rawReadMsgId.length > 0 || rawSourceMachine.length > 0;
      const hasProofV3 = typeof meta.sync_proof_v3 === "string" && meta.sync_proof_v3.length > 0;

      let v3Authenticated = false;
      if (hasProofV3 || hasExtendedAnchors) {
        const expectedV3 = computeSyncProofV2(this.#authToken, CATLINK_OP_READ_SYNC, entityId, versionToken, {
          read_cursor_seq: Number(meta.read_cursor_seq ?? 0),
          read_until_ts_ms: hasReadUntilTs ? rawReadTs : 0,
          read_msg_id: rawReadMsgId,
          ...(rawSourceMachine ? { source_machine: rawSourceMachine } : {}),
        });
        const providedV3 = hasProofV3
          ? meta.sync_proof_v3
          : typeof meta.sync_proof_v2 === "string"
            ? meta.sync_proof_v2
            : meta.sync_proof;
        if (!timingSafeHexEqual(providedV3, expectedV3)) {
          return;
        }
        v3Authenticated = true;
      } else {
        const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_READ_SYNC, entityId, versionToken, {
          read_cursor_seq: Number(meta.read_cursor_seq ?? 0),
        });
        const expectedV1 = computeSyncProof(this.#authToken, CATLINK_OP_READ_SYNC, entityId, versionToken);
        const legacyValid =
          typeof meta.sync_proof_v2 === "string"
            ? timingSafeHexEqual(meta.sync_proof_v2, expectedV2)
            : timingSafeHexEqual(meta.sync_proof, expectedV2) || timingSafeHexEqual(meta.sync_proof, expectedV1);
        if (!legacyValid) {
          return;
        }
      }

      const sourceMachine = rawSourceMachine || (typeof record.from_machine === "string" ? record.from_machine.trim() : "");
      const isCrossMachinePeer = Boolean(sourceMachine && sourceMachine !== this.#pool.machineId);
      let targetLocalCursor = Number(meta.read_cursor_seq ?? 0);
      let readUntilTsMs = v3Authenticated && hasReadUntilTs ? rawReadTs : 0;
      let readMsgId = v3Authenticated ? rawReadMsgId : "";

      if (v3Authenticated && (readUntilTsMs > 0 || readMsgId)) {
        const translated = this.#pool.resolveLocalCursorForReadSync({
          entityId,
          readMsgId,
          readUntilTsMs,
          ownerEntity: this.#ownerEntity,
        });
        targetLocalCursor = translated.local_cursor_seq;
        readUntilTsMs = Math.max(readUntilTsMs, translated.read_until_ts_ms);
        if (!readMsgId && translated.read_msg_id) readMsgId = translated.read_msg_id;
      } else if (!this.#rpcPrimary) {
        // Secondary Bridges (e.g. training) have independent local_cursor_seq numbering:
        // never let anchor-less legacy read_cursor_seq from mobile/primary poison local unread counts.
        return;
      } else if (
        isCrossMachinePeer &&
        (Boolean(this.#gateway.peerSync?.getRemotePeer?.(sourceMachine)) ||
          Boolean(this.#gateway.peerSync?.getRemotePeer?.(record.from_peer)) ||
          String(record.from_peer ?? "").includes("_catlink_bridge"))
      ) {
        // Never accept raw local_cursor_seq from another PC Bridge without V3 anchors.
        return;
      }

      const pref = this.#pool.updateConversationPref(entityId, {
        readCursorSeq: targetLocalCursor,
        ...(readUntilTsMs > 0 ? { readUntilTsMs } : {}),
        ...(readMsgId ? { readMsgId } : {}),
        updatedAtMs: meta.updated_at_ms ?? record.created_at_ms,
      });
      this.#gateway.broadcastExternalEvent("read_sync", pref, entityId);

      // When primary Bridge consumes an anchor-less legacy mobile read_sync, enrich with local anchor
      // and broadcast V3 read_sync so secondary Bridges converge safely without cursor pollution.
      if (!v3Authenticated && this.#rpcPrimary && pref.read_cursor_seq > 0) {
        const anchor = this.#pool.getLatestEnvelopeAnchorForEntity({
          entityId,
          cursorSeq: pref.read_cursor_seq,
          ownerEntity: this.#ownerEntity,
        });
        if (anchor && (anchor.created_at_ms > 0 || anchor.msg_id)) {
          const enriched = this.#pool.updateConversationPref(entityId, {
            readCursorSeq: pref.read_cursor_seq,
            ...(anchor.created_at_ms > 0 ? { readUntilTsMs: anchor.created_at_ms } : {}),
            ...(anchor.msg_id ? { readMsgId: anchor.msg_id } : {}),
          });
          const proofV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_READ_SYNC, entityId, enriched.read_cursor_seq, {
            read_cursor_seq: enriched.read_cursor_seq,
          });
          const proofV3 = computeSyncProofV2(this.#authToken, CATLINK_OP_READ_SYNC, entityId, enriched.read_cursor_seq, {
            read_cursor_seq: enriched.read_cursor_seq,
            read_until_ts_ms: enriched.read_until_ts_ms,
            read_msg_id: enriched.read_msg_id,
            source_machine: this.#pool.machineId,
          });
          void this.#pool
            .sendMessage({
              targetEntity: this.#ownerEntity,
              originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
              dedupeKey: `read-sync-bridge:${this.#pool.machineId}:${entityId}:${enriched.read_cursor_seq}:${enriched.read_until_ts_ms}`,
              fanoutAllNodes: true,
              payload: {
                op: CATLINK_OP_READ_SYNC,
                source: this.#pool.peerId,
                recipients: [this.#ownerEntity],
                body: "",
                meta: {
                  ...enriched,
                  source_machine: this.#pool.machineId,
                  sync_proof_v2: proofV2,
                  sync_proof_v3: proofV3,
                },
              },
            })
            .catch(() => {});
        }
      }
      return;
    }

    // Cross-device owner profile sync (strictly requires v2 payload-bound sync_proof + full validation;
    // delivered over both real-time P_owner SYSTEM_CONTROL and durable 48h L_catlink_owner_sync)
    if (
      payload.op === CATLINK_OP_PROFILE_SYNC &&
      record.from_peer !== this.#pool.peerId &&
      (record.target_entity === this.#ownerEntity || record.target_entity === CATLINK_PEER_SYNC_ENTITY)
    ) {
      const markProfIgnored = () => {
        if (record.target_entity === CATLINK_PEER_SYNC_ENTITY && record.msg_id) {
          try {
            this.#pool.ringStore?.markIgnoredEphemeralBatch?.([record.msg_id], Date.now());
          } catch {}
        }
      };
      const meta = payload.meta ?? {};
      const updatedAtMs = Number(meta.updated_at_ms);
      if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) {
        markProfIgnored();
        return;
      }
      let profileObj = meta.profile;
      if (!profileObj && typeof payload.body === "string" && payload.body.trim()) {
        if (Buffer.byteLength(payload.body, "utf8") > MAX_PROFILE_SYNC_BYTES + 4096) {
          markProfIgnored();
          return;
        }
        try {
          profileObj = JSON.parse(payload.body);
        } catch {
          markProfIgnored();
          return;
        }
      }
      try {
        validateProfileSyncPayload(profileObj);
      } catch {
        markProfIgnored();
        return;
      }
      const replaceFlag = Boolean(meta.replace);
      // Keep sync_proof_v2 strictly bound to "custom_stickers" for 100% v3.1.4 interoperability
      const proofV2Allowed = Array.isArray(meta.allowed_empty_categories)
        ? meta.allowed_empty_categories.filter((x) => x === "custom_stickers")
        : [];
      const proofPayload =
        proofV2Allowed.length > 0
          ? { profile: profileObj, replace: replaceFlag, allowed_empty_categories: proofV2Allowed }
          : { profile: profileObj, replace: replaceFlag };
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_PROFILE_SYNC, "profile", String(updatedAtMs), proofPayload);
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) {
        markProfIgnored();
        return;
      }

      const effectiveAllowedEmpty = [...proofV2Allowed];
      const extraAllowed = Array.isArray(meta.allowed_empty_extra)
        ? meta.allowed_empty_extra.filter((x) => x === "entity_aliases")
        : [];
      if (extraAllowed.length > 0 && typeof meta.sync_proof_v3 === "string") {
        const expectedV3 = computeSyncProofV2(this.#authToken, CATLINK_OP_PROFILE_SYNC, "profile", String(updatedAtMs), {
          profile: profileObj,
          replace: replaceFlag,
          allowed_empty_categories: [...proofV2Allowed, ...extraAllowed],
        });
        if (timingSafeHexEqual(meta.sync_proof_v3, expectedV3)) {
          effectiveAllowedEmpty.push(...extraAllowed);
        }
      }

      let saved;
      const sanitizedProfile = sanitizeProfileSyncPayload(profileObj);
      const curLocal = this.#pool.getOwnerProfileSync?.();
      const localManagesSeparately = curLocal?.profile?.avatars_managed_separately === true;
      const remoteManagesSeparately = sanitizedProfile?.avatars_managed_separately === true;
      const incomingAvatars =
        sanitizedProfile?.entity_avatars &&
        typeof sanitizedProfile.entity_avatars === "object" &&
        !Array.isArray(sanitizedProfile.entity_avatars) &&
        Object.keys(sanitizedProfile.entity_avatars).length > 0
          ? sanitizedProfile.entity_avatars
          : null;
      let preserveLegacyAvatarsFromCurrent = false;
      const seedAvatarsAfterApply = [];

      if (remoteManagesSeparately || localManagesSeparately) {
        // Keep avatars_managed_separately sticky once enabled; never regress back to legacy mode
        // from an older v3.1.4 peer, and atomically seed avatars ONLY after saveOwnerProfileSync applies.
        sanitizedProfile.avatars_managed_separately = true;
        sanitizedProfile.entity_avatars = {};
        if (!effectiveAllowedEmpty.includes("entity_avatars")) {
          effectiveAllowedEmpty.push("entity_avatars");
        }
        preserveLegacyAvatarsFromCurrent = true;
        if (incomingAvatars) {
          seedAvatarsAfterApply.push({
            map: incomingAvatars,
            updatedAtMs,
            overwriteExisting: false,
          });
        }
      } else if (incomingAvatars) {
        seedAvatarsAfterApply.push({
          map: incomingAvatars,
          updatedAtMs,
          overwriteExisting: true,
        });
      }

      try {
        saved = this.#pool.saveOwnerProfileSync({
          profile: sanitizedProfile,
          updatedAtMs,
          forceReplace: replaceFlag,
          allowDestructiveWipe: false,
          allowedEmptyCategories: effectiveAllowedEmpty,
          validateMerged: validateProfileSyncPayload,
          preserveLegacyAvatarsFromCurrent,
          seedAvatarsAfterApply,
        });
      } catch (err) {
        const code = err?.code;
        if (
          code === "PROFILE_DESTRUCTIVE_WIPE_REJECTED" ||
          code === "PROFILE_INVALID" ||
          code === "PROFILE_TOO_LARGE"
        ) {
          markProfIgnored();
        }
        // Transient SQLite / I/O errors remain unignored so next RangeSync retries safely
        return;
      }
      markProfIgnored();
      if (saved.applied) {
        if (
          Array.isArray(saved.seededItems) &&
          saved.seededItems.length > 0 &&
          saved.current.profile?.avatars_managed_separately === true
        ) {
          const stats = this.#pool.getOwnerEntityAvatarStats?.() ?? {
            count: saved.seededItems.length,
            updated_at_ms: saved.current.updated_at_ms,
          };
          for (let i = 0; i < saved.seededItems.length; i += AVATAR_WS_BROADCAST_CHUNK) {
            this.#gateway.broadcastExternalEvent(
              "profile_avatars_updated",
              {
                items: saved.seededItems.slice(i, i + AVATAR_WS_BROADCAST_CHUNK),
                count: stats.count,
                updated_at_ms: stats.updated_at_ms,
              },
              null
            );
          }
        }
        this.#gateway.broadcastExternalEvent(
          "profile_sync",
          buildProfileSyncWsData(saved.current.profile, {
            syncVersion: saved.current.version,
            updatedAtMs: saved.current.updated_at_ms,
          }),
          null
        );
      }
      return;
    }

    // Cross-device incremental owner entity avatar sync (<= 512 KiB, V2 authenticated;
    // delivered over both durable 48h L_catlink_owner_sync and real-time P_owner)
    if (
      payload.op === CATLINK_OP_AVATAR_SYNC &&
      record.from_peer !== this.#pool.peerId &&
      (record.target_entity === this.#ownerEntity || record.target_entity === CATLINK_PEER_SYNC_ENTITY)
    ) {
      const markAvatarIgnored = () => {
        if (record.target_entity === CATLINK_PEER_SYNC_ENTITY && record.msg_id) {
          try {
            this.#pool.ringStore?.markIgnoredEphemeralBatch?.([record.msg_id], Date.now());
          } catch {}
        }
      };
      if (typeof payload.body !== "string") {
        markAvatarIgnored();
        return;
      }
      if (Buffer.byteLength(payload.body, "utf8") > 512 * 1024) {
        markAvatarIgnored();
        return;
      }
      const meta = payload.meta ?? {};
      const updatedAtMs = Number(meta.updated_at_ms);
      if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) {
        markAvatarIgnored();
        return;
      }
      let parsedBody;
      try {
        parsedBody = JSON.parse(payload.body);
      } catch {
        markAvatarIgnored();
        return;
      }
      const rawItems = Array.isArray(parsedBody?.items) ? parsedBody.items : [];
      if (rawItems.length === 0 || rawItems.length > MAX_AVATAR_BATCH_ITEMS) {
        markAvatarIgnored();
        return;
      }
      const validated = [];
      try {
        for (const it of rawItems) {
          if (!it || typeof it !== "object" || Array.isArray(it)) {
            markAvatarIgnored();
            return;
          }
          const entityId = validateAvatarEntityId(it.entity_id);
          const itemTs = Number(it.updated_at_ms);
          if (!Number.isFinite(itemTs) || itemTs <= 0) {
            markAvatarIgnored();
            return;
          }
          if (it.deleted === true) {
            validated.push({
              entity_id: entityId,
              data_url: "",
              sha256: "",
              bytes: 0,
              updated_at_ms: Math.floor(itemTs),
              deleted: true,
            });
          } else {
            const checked = validateAvatarDataUrl(it.data_url);
            if (typeof it.sha256 === "string" && it.sha256 && it.sha256.toLowerCase() !== checked.sha256) {
              markAvatarIgnored();
              return;
            }
            validated.push({
              entity_id: entityId,
              data_url: checked.data_url,
              sha256: checked.sha256,
              bytes: checked.bytes,
              updated_at_ms: Math.floor(itemTs),
              deleted: false,
            });
          }
        }
      } catch {
        markAvatarIgnored();
        return;
      }
      const expectedV2 = computeSyncProofV2(
        this.#authToken,
        CATLINK_OP_AVATAR_SYNC,
        "avatars",
        String(updatedAtMs),
        buildAvatarSyncProofPayload(validated)
      );
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) {
        markAvatarIgnored();
        return;
      }
      try {
        const res = this.#pool.applyInboundOwnerEntityAvatarSync(validated, {
          nowMs: Date.now(),
          maxActive: MAX_OWNER_ENTITY_AVATARS,
        });
        markAvatarIgnored();
        if (res.applied.length > 0) {
          for (let i = 0; i < res.applied.length; i += AVATAR_WS_BROADCAST_CHUNK) {
            this.#gateway.broadcastExternalEvent(
              "profile_avatars_updated",
              {
                items: res.applied.slice(i, i + AVATAR_WS_BROADCAST_CHUNK),
                count: res.count,
                updated_at_ms: res.updated_at_ms,
              },
              null
            );
          }
        }
      } catch {
        // Leave unignored on transient SQLite I/O error so next RangeSync retries
      }
      return;
    }

    // Inbound 5G / peer remote clipboard control frames (strictly V2-authenticated, never echoed back to cloud)
    if (
      payload.op === CATLINK_OP_REMOTE_CLIPBOARD &&
      record.from_peer !== this.#pool.peerId &&
      record.target_entity === this.#ownerEntity &&
      typeof payload.body === "string"
    ) {
      if (Buffer.byteLength(payload.body, "utf8") > 256 * 1024) return;
      const meta = payload.meta ?? {};
      const deviceId = typeof meta.device_id === "string" ? meta.device_id.trim() : "";
      const seqStr = meta.seq !== undefined && meta.seq !== null ? String(meta.seq) : "";
      const updatedAtMs = Number(meta.updated_at_ms ?? 0);
      const originDeviceId = typeof meta.origin_device_id === "string" ? meta.origin_device_id : "remote_5g";
      const clipKind = meta.kind === "image" ? "image" : "text";
      if (!deviceId || !seqStr) return;

      let proofValid = false;
      if (clipKind === "image") {
        const imgSha = typeof meta.sha256 === "string" ? meta.sha256.trim().toLowerCase() : "";
        if (!/^[a-f0-9]{64}$/.test(imgSha)) return;
        const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_REMOTE_CLIPBOARD, deviceId, seqStr, {
          origin_device_id: originDeviceId,
          kind: "image",
          mime: String(meta.mime || "image/png"),
          bytes: Number(meta.bytes ?? 0),
          sha256: imgSha,
          updated_at_ms: updatedAtMs,
        });
        const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
        proofValid = timingSafeHexEqual(proofProvided, expectedV2);
      } else {
        const bodySha = sha256Hex(Buffer.from(payload.body, "utf8"));
        if (meta.sha256 !== bodySha) return;
        const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_REMOTE_CLIPBOARD, deviceId, seqStr, {
          origin_device_id: originDeviceId,
          sha256: bodySha,
          updated_at_ms: updatedAtMs,
        });
        const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
        proofValid = timingSafeHexEqual(proofProvided, expectedV2);
      }
      if (!proofValid) return;

      // Strictly isolate inbound cloud clipboard:
      // 1) If target_device_id is specified, it must match this host.
      // 2) Never let a peer desktop Bridge automatically overwrite another desktop Bridge's OS clipboard;
      //    instead, forward peer clipboard notifications to local WS listeners so an active desktop_remote window
      //    controlling that peer can selectively pull & apply text/images without polluting idle desktops!
      // 3) Only accept direct OS clipboard writes from mobile/5G while this host has an active remote session.
      const rc = this.#gateway.remoteControl;
      const targetDeviceId = typeof meta.target_device_id === "string" ? meta.target_device_id.trim() : "";
      if (targetDeviceId && rc?.matchesLocalDevice && !rc.matchesLocalDevice(targetDeviceId)) {
        return;
      }
      const isFromPeerBridge =
        Boolean(this.#gateway.peerSync?.getRemotePeer?.(deviceId)) ||
        Boolean(this.#gateway.peerSync?.getRemotePeer?.(record.from_peer)) ||
        (deviceId.startsWith("dev_") && rc?.matchesLocalDevice && !rc.matchesLocalDevice(deviceId));
      if (isFromPeerBridge) {
        rc?.forwardPeerClipboardToWs?.({
          device_id: deviceId,
          origin_device_id: originDeviceId,
          seq: Number(meta.seq ?? 0) || 0,
          kind: clipKind,
          mime: clipKind === "image" ? String(meta.mime || "image/png") : "text/plain",
          sha256: String(meta.sha256 || ""),
          bytes: clipKind === "image" ? Number(meta.bytes ?? 0) : Buffer.byteLength(payload.body, "utf8"),
          text: clipKind === "image" ? "" : payload.body,
          width: meta.width ?? null,
          height: meta.height ?? null,
          updated_at_ms: updatedAtMs || Date.now(),
        });
        return;
      }
      if (clipKind === "image") {
        // Mobile/5G image writes use POST /api/v1/remote/clipboard or /clipboard/image directly
        return;
      }
      if (rc && typeof rc.activeSessionCount === "number" && rc.activeSessionCount <= 0) {
        return;
      }
      await rc?.applyInboundCloudClipboard?.({
        text: payload.body,
        originDeviceId,
      });
      return;
    }

    // Cross-machine / 5G real-time remote privacy state alerts (V2 authenticated via payload_sha256, never echoed back)
    if (
      payload.op === CATLINK_OP_REMOTE_PRIVACY_STATE &&
      record.from_peer !== this.#pool.peerId &&
      record.target_entity === this.#ownerEntity &&
      typeof payload.body === "string"
    ) {
      if (Buffer.byteLength(payload.body, "utf8") > 8 * 1024) return;
      const meta = payload.meta ?? {};
      const deviceId = typeof meta.device_id === "string" ? meta.device_id.trim() : "";
      const tsMs = Number(meta.ts ?? meta.updated_at_ms ?? 0);
      const bodySha = sha256Hex(Buffer.from(payload.body, "utf8"));
      if (
        !deviceId ||
        !Number.isFinite(tsMs) ||
        tsMs <= 0 ||
        Math.abs(Date.now() - tsMs) > RPC_TIMESTAMP_WINDOW_MS ||
        meta.payload_sha256 !== bodySha
      ) {
        return;
      }
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_REMOTE_PRIVACY_STATE, deviceId, String(tsMs), {
        payload_sha256: bodySha,
      });
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) return;
      let parsedPrivacy = null;
      try {
        parsedPrivacy = JSON.parse(payload.body);
      } catch {
        return;
      }
      this.#gateway.peerSync?.ingestRemotePrivacyState?.(parsedPrivacy, {
        fromPeer: record.from_peer,
        fromMachine: record.from_machine,
      });
      return;
    }

    // Multi-machine peer Bridge presence broadcast (V2 authenticated, never echoed back to cloud)
    if (
      payload.op === CATLINK_OP_DEVICE_PRESENCE &&
      record.from_peer !== this.#pool.peerId &&
      record.target_entity === this.#ownerEntity &&
      typeof payload.body === "string"
    ) {
      if (Buffer.byteLength(payload.body, "utf8") > 32 * 1024) return;
      const meta = payload.meta ?? {};
      const deviceId = typeof meta.device_id === "string" ? meta.device_id.trim() : "";
      const updatedAtMs = Number(meta.updated_at_ms ?? 0);
      const bodySha = sha256Hex(Buffer.from(payload.body, "utf8"));
      if (
        !deviceId ||
        !Number.isFinite(updatedAtMs) ||
        updatedAtMs <= 0 ||
        Math.abs(Date.now() - updatedAtMs) > RPC_TIMESTAMP_WINDOW_MS ||
        meta.payload_sha256 !== bodySha
      ) {
        return;
      }
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_DEVICE_PRESENCE, deviceId, String(updatedAtMs), {
        payload_sha256: bodySha,
      });
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) return;
      let parsedPresence = null;
      try { parsedPresence = JSON.parse(payload.body); } catch { return; }
      this.#gateway.peerSync?.ingestDevicePresence?.(parsedPresence, {
        fromPeer: record.from_peer,
        fromMachine: record.from_machine,
        fromNodeId: record.received_from_node || record.node_id || "",
      });
      return;
    }

    // Cross-machine persistent thumbnail sync (<= 128 KiB raw -> <= 192 KiB base64, V2 authenticated;
    // delivered over durable 48h L_catlink_owner_sync or legacy P_owner channel)
    if (
      payload.op === CATLINK_OP_THUMB_SYNC &&
      record.from_peer !== this.#pool.peerId &&
      (record.target_entity === this.#ownerEntity || record.target_entity === CATLINK_PEER_SYNC_ENTITY)
    ) {
      const markThumbIgnored = () => {
        if (record.target_entity === CATLINK_PEER_SYNC_ENTITY && record.msg_id) {
          try {
            this.#pool.ringStore?.markIgnoredEphemeralBatch?.([record.msg_id], Date.now());
          } catch {}
        }
      };
      if (typeof payload.body !== "string") {
        markThumbIgnored();
        return;
      }
      if (Buffer.byteLength(payload.body, "utf8") > 192 * 1024) {
        markThumbIgnored();
        return;
      }
      const meta = payload.meta ?? {};
      const fileId = typeof meta.file_id === "string" ? meta.file_id.trim() : "";
      const mimeType = typeof meta.mime_type === "string" ? meta.mime_type.trim() : "image/webp";
      const expectedSha = typeof meta.sha256 === "string" ? meta.sha256.trim().toLowerCase() : "";
      const updatedAtMs = Number(meta.updated_at_ms ?? 0);
      if (!fileId || !expectedSha || !Number.isFinite(updatedAtMs) || updatedAtMs <= 0) {
        markThumbIgnored();
        return;
      }
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_THUMB_SYNC, fileId, String(updatedAtMs), {
        mime_type: mimeType,
        sha256: expectedSha,
      });
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) {
        markThumbIgnored();
        return;
      }
      const outcome = await this.#gateway.peerSync?.ingestTransferThumb?.({
        fileId,
        dataB64: payload.body,
        mimeType,
        expectedSha256: expectedSha,
      });
      // Mark ignored ONLY after confirmed disk persistence or deterministic rejection (tombstoned/invalid),
      // so transient I/O errors or mid-write restarts still recover on the next RangeSync.
      if (outcome === true || outcome === "tombstoned" || outcome === "invalid") {
        markThumbIgnored();
      }
      return;
    }

    // Durable cross-machine File Transfer Assistant delete tombstone (V2 authenticated;
    // persisted on L_catlink_owner_sync for RangeSync + transient SYSTEM_CONTROL on P_owner)
    if (
      payload.op === CATLINK_OP_TRANSFER_DELETE &&
      record.from_peer !== this.#pool.peerId &&
      (record.target_entity === this.#ownerEntity || record.target_entity === CATLINK_PEER_SYNC_ENTITY)
    ) {
      const meta = payload.meta ?? {};
      const fileId = typeof meta.file_id === "string" ? meta.file_id.trim() : "";
      const deletedAtMs = Number(meta.deleted_at_ms ?? 0);
      const sourceMachine = typeof meta.source_machine === "string" ? meta.source_machine.trim() : "";
      if (!fileId || !Number.isFinite(deletedAtMs) || deletedAtMs <= 0) return;
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_TRANSFER_DELETE, fileId, String(deletedAtMs), {
        source_machine: sourceMachine,
      });
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) return;
      await this.#gateway.peerSync?.ingestTransferDelete?.({
        fileId,
        deletedAtMs,
        sourceMachine,
      });
      return;
    }

    if (
      payload.op === CATLINK_OP_REMOTE_SIGNAL &&
      record.from_peer !== this.#pool.peerId &&
      record.target_entity === this.#ownerEntity &&
      typeof payload.body === "string"
    ) {
      if (Buffer.byteLength(payload.body, "utf8") > 16 * 1024) return;
      const meta = payload.meta ?? {};
      const sessionId = typeof meta.session_id === "string" ? meta.session_id.trim() : "";
      const signalId = typeof meta.signal_id === "string" ? meta.signal_id.trim() : "";
      const deviceId = typeof meta.device_id === "string" ? meta.device_id.trim() : "";
      const fromDeviceId = typeof meta.from_device_id === "string" ? meta.from_device_id : "remote_5g";
      const kind = typeof meta.kind === "string" ? meta.kind.trim() : "";
      const tsMs = Number(meta.ts_ms ?? 0);
      const bodySha = sha256Hex(Buffer.from(payload.body, "utf8"));
      if (!sessionId || !signalId || !kind || meta.payload_sha256 !== bodySha) return;
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_REMOTE_SIGNAL, sessionId, signalId, {
        device_id: deviceId,
        from_device_id: fromDeviceId,
        kind,
        payload_sha256: bodySha,
        ts_ms: tsMs,
      });
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) return;
      let parsedPayload = {};
      try { parsedPayload = JSON.parse(payload.body); } catch { return; }
      this.#gateway.remoteControl?.applyInboundCloudSignal?.({
        signalId,
        sessionId,
        fromDeviceId,
        kind,
        payload: parsedPayload,
        tsMs,
      });
      return;
    }

    // Batch 3 cross-machine P_owner control frame bridging:
    // When a peer PC bridge (e.g. training) emits phone_diag / adb_auth / adb_revoked over P_owner,
    // the primary bridge verifies sync_proof_v2 (and sync_proof_v3 when present), records ADB routing
    // ownership so 5G/LAN respond & revoke proxy cleanly back to that PC, and bridges to LAN-TLS phone WS
    // (critical when phone pauses 5G while connected to primary LAN WS!).
    if (
      payload.op === CATLINK_OP_ADB_AUTH_REQUEST &&
      record.from_peer !== this.#pool.peerId &&
      record.target_entity === this.#ownerEntity
    ) {
      const meta = payload.meta ?? {};
      const sessionId = typeof meta.session_id === "string" ? meta.session_id.trim() : "";
      const requesterMachine = typeof meta.requester_machine === "string" ? meta.requester_machine.trim() : "";
      const purpose = typeof meta.purpose === "string" ? meta.purpose : "";
      const mode = typeof meta.mode === "string" ? meta.mode : "";
      const durationSec = Number(meta.duration_sec ?? 0);
      const requestedAtMs = Number(meta.requested_at_ms ?? 0);
      if (!sessionId || !requesterMachine || !purpose || !mode || !Number.isFinite(durationSec) || !Number.isFinite(requestedAtMs)) {
        return;
      }
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_ADB_AUTH_REQUEST, "adb", sessionId, {
        requester_machine: requesterMachine,
        purpose,
        mode,
        duration_sec: durationSec,
        requested_at_ms: requestedAtMs,
      });
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) return;
      const hasSensitivePayload =
        (typeof meta.ticket === "string" && meta.ticket.length > 0) ||
        (meta.relay !== undefined && meta.relay !== null);
      if (hasSensitivePayload) {
        if (typeof meta.sync_proof_v3 !== "string" || meta.sync_proof_v3.length === 0 || typeof meta.ticket !== "string") {
          return;
        }
        const expectedV3 = computeSyncProofV2(this.#authToken, CATLINK_OP_ADB_AUTH_REQUEST, "adb", sessionId, {
          requester_machine: requesterMachine,
          purpose,
          mode,
          duration_sec: durationSec,
          requested_at_ms: requestedAtMs,
          expires_at_ms: Number(meta.expires_at_ms ?? 0),
          ticket_sha256: sha256Hex(Buffer.from(meta.ticket, "utf8")),
          relay: meta.relay ?? null,
        });
        if (!timingSafeHexEqual(meta.sync_proof_v3, expectedV3)) return;
      }
      const ownerMachine = (typeof record.from_machine === "string" && record.from_machine.trim()) || requesterMachine;
      this.#gateway.remoteAdb?.recordRemoteSessionRoute?.(sessionId, ownerMachine, Number(meta.expires_at_ms ?? 0) || null);
      this.#gateway.broadcastExternalEvent(
        "adb_auth_request",
        {
          session_id: sessionId,
          requester_machine: requesterMachine,
          purpose,
          mode,
          duration_sec: durationSec,
          requested_at_ms: requestedAtMs,
          expires_at_ms: meta.expires_at_ms,
          ticket: meta.ticket,
          relay: meta.relay,
        },
        null,
        { onlySources: ["lan_tls"] }
      );
      return;
    }

    if (
      payload.op === CATLINK_OP_ADB_REVOKED &&
      record.from_peer !== this.#pool.peerId &&
      record.target_entity === this.#ownerEntity
    ) {
      const meta = payload.meta ?? {};
      const sessionId = typeof meta.session_id === "string" ? meta.session_id.trim() : "";
      const reason = typeof meta.reason === "string" ? meta.reason : "";
      const revokedAtMs = Number(meta.revoked_at_ms ?? 0);
      if (!sessionId || !Number.isFinite(revokedAtMs) || revokedAtMs <= 0) return;
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_ADB_REVOKED, "adb", sessionId, {
        reason,
        revoked_at_ms: revokedAtMs,
      });
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) return;
      this.#gateway.remoteAdb?.clearRemoteSessionRoute?.(sessionId);
      this.#gateway.broadcastExternalEvent(
        "adb_revoked",
        { session_id: sessionId, reason, revoked_at_ms: revokedAtMs },
        null,
        { onlySources: ["lan_tls"] }
      );
      return;
    }

    if (
      payload.op === CATLINK_OP_PHONE_DIAG_REQUEST &&
      record.from_peer !== this.#pool.peerId &&
      record.target_entity === this.#ownerEntity
    ) {
      const meta = payload.meta ?? {};
      const requestId = typeof meta.request_id === "string" ? meta.request_id.trim() : "";
      const fromMachine = typeof meta.from_machine === "string" ? meta.from_machine.trim() : "";
      const dnsHosts = Array.isArray(meta.dns_hosts) ? meta.dns_hosts : [];
      const requestedAtMs = Number(meta.requested_at_ms ?? 0);
      if (!requestId || !fromMachine || !Number.isFinite(requestedAtMs) || requestedAtMs <= 0) return;
      const expectedV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_PHONE_DIAG_REQUEST, "phone_diag", requestId, {
        from_machine: fromMachine,
        dns_hosts: dnsHosts,
        requested_at_ms: requestedAtMs,
      });
      const proofProvided = typeof meta.sync_proof_v2 === "string" ? meta.sync_proof_v2 : meta.sync_proof;
      if (!timingSafeHexEqual(proofProvided, expectedV2)) return;
      this.#gateway.broadcastExternalEvent(
        "phone_diag_request",
        { request_id: requestId, from_machine: fromMachine, dns_hosts: dnsHosts, requested_at_ms: requestedAtMs },
        null,
        { onlySources: ["lan_tls"] }
      );
      return;
    }

    if (payload.op !== CATLINK_OP_RPC_REQ) return;
    if (!this.#rpcEntities.has(record.target_entity)) return;
    if (record.from_peer === this.#pool.peerId) return;

    let req;
    const sendOversizeReply = (bodyBytes) => {
      const oversizeReqId = this.#extractOversizeReqId(payload);
      const now = Date.now();
      if (!this.#allowOversizeReply(oversizeReqId, now)) return;
      const inboundNodeId = record.node_id ?? record.received_from_node ?? null;
      void this.#pool
        .sendMessage({
          targetEntity: this.#ownerEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `catlink-rpc-reply:${oversizeReqId}:${record.msg_id}`,
          preferredNodeId: inboundNodeId,
          fanoutAllNodes: false,
          payload: {
            op: CATLINK_OP_RPC_RES,
            source: this.#pool.peerId,
            recipients: [record.from_peer],
            in_reply_to: record.msg_id,
            body: JSON.stringify({
              ok: false,
              error_code: "RPC_REQUEST_TOO_LARGE",
              error_message: `RPC request body (${bodyBytes} bytes) exceeds ${MAX_RPC_REQUEST_BODY_BYTES} bytes limit`,
            }),
            meta: {
              req_id: oversizeReqId,
              status: 413,
              encoding: "json",
              responded_at_ms: now,
            },
          },
        })
        .catch(() => {});
    };
    try {
      if (typeof payload.body === "string") {
        const bodyBytes = Buffer.byteLength(payload.body, "utf8");
        if (bodyBytes > MAX_RPC_REQUEST_BODY_BYTES) {
          sendOversizeReply(bodyBytes);
          return;
        }
        req = JSON.parse(payload.body);
      } else if (payload.meta && typeof payload.meta === "object") {
        const metaBytes = Buffer.byteLength(JSON.stringify(payload.meta), "utf8");
        if (metaBytes > MAX_RPC_REQUEST_BODY_BYTES) {
          sendOversizeReply(metaBytes);
          return;
        }
        req = payload.meta;
      } else {
        return;
      }
    } catch {
      return;
    }
    if (!req || typeof req !== "object" || typeof req.req_id !== "string" || !req.req_id) return;
    if (this.#inflight.has(req.req_id)) return;

    const nowMs = Date.now();
    this.#pruneSeenReqIds(nowMs);

    // Restrict reply target strictly to ownerEntity (prevent unauthenticated arbitrary-entity amplification)
    if (
      typeof req.reply_entity === "string" &&
      req.reply_entity.length > 0 &&
      req.reply_entity !== this.#ownerEntity
    ) {
      return;
    }
    const replyEntity = this.#ownerEntity;
    const method = String(req.method ?? "GET").toUpperCase();
    const reqPath = String(req.path ?? "/api/v1/health");
    const query = req.query && typeof req.query === "object" ? req.query : {};
    const reqBody = req.body ?? null;

    this.#inflight.add(req.req_id);
    try {
      let result;
      let authenticated = false;
      const tsMs = Number(req.ts_ms);
      if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > RPC_TIMESTAMP_WINDOW_MS) {
        result = {
          status: 401,
          body: { ok: false, error_code: "RPC_TIMESTAMP_EXPIRED", error_message: "RPC timestamp outside allowed window" },
        };
      } else if (this.#seenReqIds.has(req.req_id)) {
        result = {
          status: 409,
          body: { ok: false, error_code: "RPC_REPLAY_DETECTED", error_message: "Duplicate RPC req_id rejected" },
        };
      } else {
        const expectedV2 = computeRpcTokenProofV2(this.#authToken, {
          reqId: req.req_id,
          tsMs,
          method,
          path: reqPath,
          query,
          body: reqBody,
          replyEntity,
        });
        const proofOk =
          typeof req.token_proof_v2 === "string"
            ? timingSafeHexEqual(req.token_proof_v2, expectedV2)
            : typeof req.token_proof === "string" && timingSafeHexEqual(req.token_proof, expectedV2);

        if (!proofOk) {
          result = {
            status: 401,
            body: { ok: false, error_code: "UNAUTHORIZED", error_message: "Invalid or tampered CatLink RPC proof" },
          };
        } else if (!isAllowedRemoteRpcRoute(method, reqPath)) {
          authenticated = true;
          this.#seenReqIds.set(req.req_id, nowMs);
          result = {
            status: 403,
            body: {
              ok: false,
              error_code: "REMOTE_RPC_FORBIDDEN",
              error_message: `Route ${method} ${reqPath} is forbidden over remote RPC`,
            },
          };
        } else {
          authenticated = true;
          this.#seenReqIds.set(req.req_id, nowMs);
          result = await this.#gateway.dispatchInternal({
            method,
            path: reqPath,
            query,
            body: reqBody,
            authToken: this.#authToken,
            context: {
              source: "remote_rpc",
              callerPeerId: record.from_peer,
              callerMachineId: record.from_machine ?? null,
              targetEntity: record.target_entity,
            },
          });
        }
      }

      let rawJson = JSON.stringify(result.body ?? {});
      if (Buffer.byteLength(rawJson, "utf8") > MAX_RPC_RESPONSE_RAW_BYTES) {
        result = {
          status: 413,
          body: { ok: false, error_code: "RPC_RESPONSE_TOO_LARGE", error_message: "RPC response exceeds 2 MiB cap" },
        };
        rawJson = JSON.stringify(result.body);
      }

      let responseBody = rawJson;
      let encoding = "json";
      const rawJsonBytes = Buffer.byteLength(rawJson, "utf8");
      if (rawJsonBytes >= RPC_COMPRESS_THRESHOLD_BYTES) {
        const compressed = await deflateAsync(Buffer.from(rawJson, "utf8"), { level: 6 });
        const compressedBase64Bytes = Math.ceil(compressed.length / 3) * 4;
        if (compressedBase64Bytes < rawJsonBytes) {
          responseBody = compressed.toString("base64");
          encoding = "deflate-base64";
        }
      }

      const inboundNodeId = record.node_id ?? record.received_from_node ?? null;
      await this.#pool.sendMessage({
        targetEntity: replyEntity,
        originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
        dedupeKey: `catlink-rpc-reply:${req.req_id}:${record.msg_id}`,
        preferredNodeId: inboundNodeId,
        fanoutAllNodes: authenticated,
        payload: {
          op: CATLINK_OP_RPC_RES,
          source: this.#pool.peerId,
          recipients: [record.from_peer],
          in_reply_to: record.msg_id,
          body: responseBody,
          meta: {
            req_id: req.req_id,
            status: result.status ?? 200,
            encoding,
            responded_at_ms: Date.now(),
          },
        },
      });
    } catch (err) {
      const errStatus = mapGatewayErrorToStatus(err);
      const inboundNodeId = record.node_id ?? record.received_from_node ?? null;
      await this.#pool
        .sendMessage({
          targetEntity: replyEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `catlink-rpc-reply:${req.req_id}:${record.msg_id}`,
          preferredNodeId: inboundNodeId,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_RPC_RES,
            source: this.#pool.peerId,
            recipients: [record.from_peer],
            in_reply_to: record.msg_id,
            body: JSON.stringify({
              ok: false,
              error_code: err?.code ?? "RPC_INTERNAL_ERROR",
              error_message: err?.message ?? "Failed to handle CatLink RPC",
              ...(typeof err?.source_machine === "string" && err.source_machine
                ? { source_machine: err.source_machine }
                : {}),
            }),
            meta: {
              req_id: req.req_id,
              status: errStatus,
              encoding: "json",
              responded_at_ms: Date.now(),
            },
          },
        })
        .catch(() => {});
    } finally {
      this.#inflight.delete(req.req_id);
    }
  }
}

/**
 * Reference client for remote 5G / off-LAN devices (used in Node black-box tests
 * and serves as 1:1 protocol reference for Android Kotlin foreground service).
 */
export class CatLinkRpcClient {
  #pool;
  #authToken;
  #rpcEntity;
  #replyEntity;
  #pending = new Map();
  #onMessageBound;
  #started = false;

  constructor({
    pool,
    authToken,
    rpcEntity = CATLINK_RPC_ENTITY,
    replyEntity = CATLINK_OWNER_ENTITY,
  }) {
    if (!pool) {
      throw createRelayError("CATLINK_RPC_INVALID", "CatLinkRpcClient requires pool");
    }
    this.#pool = pool;
    this.#authToken = authToken;
    this.#rpcEntity = rpcEntity;
    this.#replyEntity = replyEntity;
    this.#onMessageBound = (record) => {
      void this.#handleReply(record);
    };
  }

  start() {
    if (this.#started) return;
    this.#started = true;
    this.#pool.on("message", this.#onMessageBound);
  }

  stop() {
    if (!this.#started) return;
    this.#started = false;
    this.#pool.off("message", this.#onMessageBound);
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(createRelayError("RPC_CLIENT_CLOSED", "CatLinkRpcClient stopped"));
    }
    this.#pending.clear();
  }

  async #handleReply(record) {
    const payload = record?.payload;
    if (!payload || payload.op !== CATLINK_OP_RPC_RES) return;
    const reqId = payload.meta?.req_id;
    if (!reqId || !this.#pending.has(reqId)) return;

    const entry = this.#pending.get(reqId);
    this.#pending.delete(reqId);
    clearTimeout(entry.timer);

    try {
      let jsonStr = typeof payload.body === "string" ? payload.body : "";
      if (payload.meta?.encoding === "deflate-base64") {
        if (jsonStr.length > MAX_RPC_BASE64_CHARS) {
          throw createRelayError("RPC_REPLY_TOO_LARGE", "Compressed RPC reply exceeds safety limit");
        }
        const inflated = await inflateAsync(Buffer.from(jsonStr, "base64"), {
          maxOutputLength: MAX_RPC_RESPONSE_RAW_BYTES,
        });
        jsonStr = inflated.toString("utf8");
      } else if (Buffer.byteLength(jsonStr, "utf8") > MAX_RPC_RESPONSE_RAW_BYTES) {
        throw createRelayError("RPC_REPLY_TOO_LARGE", "RPC reply exceeds safety limit");
      }
      const parsed = jsonStr ? JSON.parse(jsonStr) : {};
      entry.resolve({
        status: Number(payload.meta?.status ?? 200),
        body: parsed,
      });
    } catch (err) {
      entry.reject(createRelayError("RPC_REPLY_DECODE_FAILED", `Failed to decode RPC reply: ${err.message}`));
    }
  }

  async request({
    method = "GET",
    path: reqPath = "/api/v1/health",
    query = {},
    body = null,
    timeoutMs = 15_000,
    reqId: explicitReqId = null,
    tsMs: explicitTsMs = null,
    rpcEntity: explicitRpcEntity = null,
    fanoutAllNodes = false,
  } = {}) {
    if (!this.#started) this.start();
    const targetRpcEntity = explicitRpcEntity || this.#rpcEntity;
    const reqId = explicitReqId || `rpc_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
    const tsMs =
      explicitTsMs !== null && explicitTsMs !== undefined && Number.isFinite(Number(explicitTsMs))
        ? Number(explicitTsMs)
        : Date.now();
    const upperMethod = String(method).toUpperCase();
    const tokenProofV2 = computeRpcTokenProofV2(this.#authToken, {
      reqId,
      tsMs,
      method: upperMethod,
      path: reqPath,
      query,
      body,
      replyEntity: this.#replyEntity,
    });

    let timer = null;
    const responsePromise = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        this.#pending.delete(reqId);
        reject(createRelayError("RPC_TIMEOUT", `CatLink RPC ${upperMethod} ${reqPath} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(reqId, { resolve, reject, timer });
    });
    // Prevent unhandledRejection if stop() rejects responsePromise while sendMessage() is still awaiting
    responsePromise.catch(() => {});

    try {
      await this.#pool.sendMessage({
        targetEntity: targetRpcEntity,
        // Ephemeral SYSTEM_CONTROL guarantees zero ringStore / RangeSync pollution!
        originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
        dedupeKey: `catlink-rpc-req:${reqId}:${crypto.randomBytes(4).toString("hex")}`,
        fanoutAllNodes: Boolean(fanoutAllNodes),
        payload: {
          op: CATLINK_OP_RPC_REQ,
          source: this.#pool.peerId,
          recipients: [targetRpcEntity],
          meta: { req_id: reqId },
          body: JSON.stringify({
            req_id: reqId,
            ts_ms: tsMs,
            method: upperMethod,
            path: reqPath,
            query,
            body,
            reply_entity: this.#replyEntity,
            token_proof: tokenProofV2,
            token_proof_v2: tokenProofV2,
          }),
        },
      });
    } catch (err) {
      clearTimeout(timer);
      this.#pending.delete(reqId);
      responsePromise.catch(() => {});
      throw err;
    }

    return await responsePromise;
  }
}

/**
 * Deterministic cross-platform golden test vectors (Node 24 <-> Rust <-> Android Kotlin API 26+)
 * ensuring bit-exact interoperability for CRLY1 framing, HMAC-SHA256 handshake,
 * ChaCha20-Poly1305 AEAD, and CatLink RPC v1/v2 token proofs.
 */
export function buildCrossPlatformGoldenVectors() {
  const clusterSecret = "demo-catlink-golden-secret-32-bytes-000000";
  const authToken = "demo-catlink-app-token-00000000";
  const peerId = "P_owner_mobile_demo";
  const machineId = "android_demo";
  const role = "client";
  const challenge = "0123456789abcdef0123456789abcdef";
  const timestampMs = 1796390400000;
  const nonceHex = "00112233445566778899aabb";
  const msgId = "msg_golden_0001";
  const targetEntity = "P_owner";
  const fromPeer = peerId;
  const originKind = ORIGIN_KINDS.HUMAN_OWNER;
  const createdAtMs = timestampMs;

  const authHmac = computeAuthHmac(clusterSecret, {
    challenge,
    peer_id: peerId,
    machine_id: machineId,
    role,
    timestamp_ms: timestampMs,
  });

  const plainObj = {
    op: "message",
    body: "你好猫猫连线 CatLink 🐾",
    sender_display: { title: "主人", host: "catlink_android", machine_id: machineId },
  };
  const rawBytes = Buffer.from(JSON.stringify(plainObj), "utf8");
  const plainSha256 = sha256Hex(rawBytes);
  const key32 = deriveEntityAeadKey(clusterSecret, targetEntity);
  const aad = buildEnvelopeAad({
    msg_id: msgId,
    from_peer: fromPeer,
    target_entity: targetEntity,
    origin_kind: originKind,
    created_at_ms: createdAtMs,
  });
  const nonce = Buffer.from(nonceHex, "hex");
  const cipher = crypto.createCipheriv("chacha20-poly1305", key32, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  const combinedCiphertext = Buffer.concat([cipher.update(rawBytes), cipher.final(), cipher.getAuthTag()]);

  const pingObj = { ts_ms: timestampMs };
  const pingFrameHex = encodeJsonFrame(FRAME_TYPES.PING, pingObj).toString("hex");
  const reqId = "rpc_golden_0001";
  const rpcProofHex = computeRpcTokenProof(authToken, reqId);
  const rpcProofV2Hex = computeRpcTokenProofV2(authToken, {
    reqId,
    tsMs: timestampMs,
    method: "GET",
    path: "/api/v1/directory",
    query: { refresh: "1" },
    body: null,
    replyEntity: "P_owner",
  });

  return {
    schema: "catlink-relay-golden-v1",
    wire_preface_hex: WIRE_PREFACE.toString("hex"),
    cluster_secret: clusterSecret,
    auth_token: authToken,
    handshake: {
      peer_id: peerId,
      machine_id: machineId,
      role,
      challenge,
      timestamp_ms: timestampMs,
      expected_auth_hmac_hex: authHmac,
    },
    aead_chacha20_poly1305: {
      msg_id: msgId,
      target_entity: targetEntity,
      from_peer: fromPeer,
      origin_kind: originKind,
      created_at_ms: createdAtMs,
      compression: "none",
      nonce_hex: nonceHex,
      plaintext_json: rawBytes.toString("utf8"),
      expected_key_hex: key32.toString("hex"),
      expected_aad_utf8: aad.toString("utf8"),
      expected_plain_sha256: plainSha256,
      expected_ciphertext_b64: combinedCiphertext.toString("base64"),
    },
    wire_frame_ping: {
      frame_type: FRAME_TYPES.PING,
      payload_json: JSON.stringify(pingObj),
      expected_frame_hex: pingFrameHex,
    },
    catlink_rpc_proof: {
      req_id: reqId,
      expected_token_proof_hex: rpcProofHex,
    },
    catlink_rpc_proof_v2: {
      req_id: reqId,
      ts_ms: timestampMs,
      method: "GET",
      path: "/api/v1/directory",
      query: { refresh: "1" },
      body: null,
      reply_entity: "P_owner",
      expected_token_proof_v2_hex: rpcProofV2Hex,
    },
    cbin_v1: buildCbinV1GoldenVector({ clusterSecret, entity: targetEntity }),
  };
}
