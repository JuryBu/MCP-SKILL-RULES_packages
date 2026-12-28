import { createRelayError } from "../protocol.mjs";
import {
  extractBearerToken,
  safeDecodeURIComponent,
  streamFileWithRange,
  timingSafeTokenEqual,
  writeJson,
} from "./http-utils.mjs";

import {
  CHUNKED_DEFAULT_PART_BYTES,
  CHUNKED_MAX_CONCURRENT_PARTS_PER_SESSION,
  CHUNKED_MAX_PART_BYTES,
  CHUNKED_MAX_TOTAL_BYTES,
  CHUNKED_MIN_PART_BYTES,
} from "./chunked-upload-manager.mjs";
import {
  OWNER_OUTBOUND_DIRECT_ORIGIN_THRESHOLD_BYTES,
  OWNER_OUTBOUND_MAX_ATTACHMENTS,
  OWNER_OUTBOUND_MAX_FILE_BYTES,
  OWNER_OUTBOUND_MAX_TOTAL_BYTES,
} from "./media-store.mjs";

export const CATLINK_BRIDGE_VERSION = "3.1.14";
export const CATLINK_PROTOCOL_VERSION = "3.0";

/**
 * Handles `GET /api/v1/bootstrap` (30-key capabilities negotiation + array_summary) and `/api/v1/social/*` JSON API routes.
 */
export async function handleBootstrapAndSocialRoutes({
  upperMethod,
  pathname,
  getParam,
  body,
  isLocalHttp,
  pool,
  socialService,
  domainService = null,
  coreBridge = null,
  remoteControl = null,
  remoteTerminal = null,
  remoteAdb = null,
  mediaStore = null,
  lockscreenRescue = false,
  prelogonRescueInstalled = false,
}) {
  if (upperMethod === "GET" && pathname === "/api/v1/bootstrap") {
    const account = socialService ? socialService.getIdentitySummary() : null;
    const arraySummary = domainService ? domainService.getBootstrapArraySummary() : null;
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          protocol_version: CATLINK_PROTOCOL_VERSION,
          bridge_name: "catlink-bridge",
          bridge_version: CATLINK_BRIDGE_VERSION,
          machine_id: pool.machineId,
          lockscreen_rescue: Boolean(lockscreenRescue),
          prelogon_rescue_installed: Boolean(prelogonRescueInstalled),
          ...(account
            ? {
                account: {
                  uid: account.uid,
                  safety_code: account.safety_code,
                  device_id: account.device_id,
                  display_name: account.display_name,
                  allow_direct_add: account.allow_direct_add,
                },
              }
            : {}),
          ...(arraySummary ? { array_summary: arraySummary } : {}),
          chunked_max_total_bytes: CHUNKED_MAX_TOTAL_BYTES,
          chunked_default_part_bytes: CHUNKED_DEFAULT_PART_BYTES,
          chunked_max_part_bytes: CHUNKED_MAX_PART_BYTES,
          chunked_transfer: {
            max_total_bytes: CHUNKED_MAX_TOTAL_BYTES,
            default_part_bytes: CHUNKED_DEFAULT_PART_BYTES,
            min_part_bytes: CHUNKED_MIN_PART_BYTES,
            max_part_bytes: CHUNKED_MAX_PART_BYTES,
            max_concurrent_parts: CHUNKED_MAX_CONCURRENT_PARTS_PER_SESSION,
          },
          owner_outbound_limits: {
            max_attachments: OWNER_OUTBOUND_MAX_ATTACHMENTS,
            max_file_bytes: mediaStore?.maxStagedAttachmentBytes ?? OWNER_OUTBOUND_MAX_FILE_BYTES,
            max_total_bytes: OWNER_OUTBOUND_MAX_TOTAL_BYTES,
            direct_origin_threshold_bytes:
              mediaStore?.directOriginThresholdBytes ?? OWNER_OUTBOUND_DIRECT_ORIGIN_THRESHOLD_BYTES,
          },
          capabilities: {
            streaming_delta: false,
            structured_blocks: false,
            live_run_state: false,
            stop_generation: false,
            explicit_interrupt: false,
            interactive_questions: false,
            slash_commands: false,
            hybrid_dedup: false,
            communication_core: Boolean(coreBridge),
            boards: Boolean(coreBridge),
            remote_control: Boolean(remoteControl),
            remote_terminal: !lockscreenRescue && Boolean(remoteTerminal),
            wireless_adb: !lockscreenRescue && Boolean(remoteAdb),
            p2p_friends: Boolean(socialService),
            direct_relay_v2: Boolean(socialService),
            mixed_rooms_reserved: Boolean(socialService),
            friend_context_refs: Boolean(socialService),
            logical_array_v3: Boolean(domainService),
            tenant_isolation_v3: Boolean(domainService),
            domain_admin_console: Boolean(domainService),
            array_access_pass_v3: Boolean(domainService),
            remote_relay_tenant_tickets: false,
            profile_avatars_v1: !lockscreenRescue,
            chunked_transfer_v1: !lockscreenRescue,
            prelogon_rescue_v1: true,
            adb_auto_pair_v1: !lockscreenRescue && Boolean(remoteAdb),
            adb_upgrade_to_pair_v1: !lockscreenRescue && Boolean(remoteAdb),
            origin_rehydrate_v1: !lockscreenRescue,
            selective_clear_uploads_v1: !lockscreenRescue,
            large_outbound_attachments_v1: !lockscreenRescue,
          },
        },
      },
    };
  }

  if (!pathname.startsWith("/api/v1/social")) {
    return null;
  }

  if (!socialService) {
    return {
      status: 503,
      body: {
        ok: false,
        error_code: "SOCIAL_SERVICE_UNAVAILABLE",
        error_message: "Social v2 service is not enabled on this Bridge",
      },
    };
  }

  // ---- Identity & Card ----
  if (upperMethod === "GET" && pathname === "/api/v1/social/identity") {
    return { status: 200, body: { ok: true, data: socialService.getIdentitySummary() } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/social/identity/card") {
    const p = body && typeof body === "object" ? body : {};
    const card = socialService.createFriendCard({
      reusable: Boolean(p.reusable),
      ttlSec: p.ttl_sec ?? 86_400,
      includeAdmission: p.include_admission !== false,
      maxUses: p.max_uses ?? 1,
      admTtlSec: p.adm_ttl_sec ?? 86_400,
    });
    return { status: 200, body: { ok: true, data: card } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/social/identity/export-recovery") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Recovery code export is strictly restricted to local loopback");
    }
    return { status: 200, body: { ok: true, data: socialService.exportRecoveryCode() } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/social/identity/migration-qr") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Device migration QR is strictly restricted to local loopback");
    }
    const labelHint = getParam("label_hint") || "";
    const ttlSec = Number(getParam("ttl_sec") ?? 180);
    const data = await socialService.createMigrationQr({ labelHint, ttlSec });
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/social/identity/import-migration") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Device migration import is strictly restricted to local loopback");
    }
    const data = await socialService.importMigrationQr(body?.uri ?? body?.d1_uri ?? "");
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/social/identity/import-recovery") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Recovery code import is strictly restricted to local loopback");
    }
    const data = await socialService.importRecoveryCode(body?.recovery_code ?? "");
    return { status: 200, body: { ok: true, data } };
  }

  // ---- Privacy & Profile Settings ----
  if (upperMethod === "PUT" && pathname === "/api/v1/social/settings") {
    const p = body && typeof body === "object" ? body : {};
    const updated = await socialService.updateSettings({
      display_name: p.display_name,
      avatar_webp_b64: p.avatar_webp_b64,
      allow_direct_add: p.allow_direct_add,
      show_online_presence: p.show_online_presence,
      send_read_receipts: p.send_read_receipts,
      bump_card_ver: Boolean(p.bump_card_ver),
    });
    return { status: 200, body: { ok: true, data: updated } };
  }

  // ---- Friends Management ----
  if (upperMethod === "GET" && pathname === "/api/v1/social/friends") {
    return { status: 200, body: { ok: true, data: { friends: socialService.buildFriendDirectoryEntries() } } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/social/friends/add") {
    const p = body && typeof body === "object" ? body : {};
    const added = await socialService.addFriendFromCard({
      cardUri: p.card_uri ?? p.uri ?? p.card ?? "",
      alias: p.alias ?? null,
    });
    return { status: 200, body: { ok: true, data: added } };
  }

  const friendBlockMatch = /^\/api\/v1\/social\/friends\/([^/]+)\/block$/.exec(pathname);
  if (upperMethod === "POST" && friendBlockMatch) {
    const peerUid = safeDecodeURIComponent(friendBlockMatch[1]);
    const blocked = body?.blocked !== false;
    const res = await socialService.blockFriend(peerUid, blocked);
    return { status: 200, body: { ok: true, data: res } };
  }

  const friendItemMatch = /^\/api\/v1\/social\/friends\/([^/]+)$/.exec(pathname);
  if (friendItemMatch) {
    const peerUid = safeDecodeURIComponent(friendItemMatch[1]);
    if (upperMethod === "PATCH") {
      const updated = await socialService.updateFriendAlias(peerUid, body?.alias ?? null);
      return { status: 200, body: { ok: true, data: updated } };
    }
    if (upperMethod === "DELETE") {
      const removed = await socialService.removeFriend(peerUid);
      return { status: 200, body: { ok: true, data: removed } };
    }
  }

  // ---- Recall & Rekey ----
  if (upperMethod === "POST" && pathname === "/api/v1/social/messages/recall") {
    const res = await socialService.recallFriendMessage(body?.entity_id ?? body?.room_id, body?.msg_id);
    return { status: 200, body: { ok: true, data: res } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/social/rekey") {
    const res = await socialService.proposeDmRekey(body?.entity_id ?? body?.room_id);
    return { status: 200, body: { ok: true, data: res } };
  }

  // ---- Devices & Quota ----
  if (upperMethod === "GET" && pathname === "/api/v1/social/devices") {
    const devices = await socialService.listDevices();
    return { status: 200, body: { ok: true, data: { devices } } };
  }

  const revokeDevMatch = /^\/api\/v1\/social\/devices\/([^/]+)\/revoke$/.exec(pathname);
  if (upperMethod === "POST" && revokeDevMatch) {
    const deviceId = safeDecodeURIComponent(revokeDevMatch[1]);
    const res = await socialService.revokeDevice(deviceId);
    return { status: 200, body: { ok: true, data: res } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/social/quota") {
    const quota = await socialService.getQuota();
    return { status: 200, body: { ok: true, data: quota } };
  }

  // ---- Owner-only Loopback Admin Controls ----
  if (upperMethod === "PUT" && pathname === "/api/v1/social/admin/quota") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Admin quota control is strictly restricted to local loopback");
    }
    const p = body && typeof body === "object" ? body : {};
    const data = await socialService.adminSetQuota({
      targetUid: p.target_uid ?? null,
      globalBytes: p.global_bytes,
      userBytes: p.user_bytes,
      maxBundleWireBytes: p.max_bundle_wire_bytes,
      allowNewFriends: p.allow_new_friends,
      // Backward-compatible aliases
      maxDiskBytes: p.max_disk_bytes,
      maxBundlePlainBytes: p.max_bundle_plain_bytes,
      retentionDays: p.retention_days,
    });
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/social/admin/revoke-user") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Admin user revocation is strictly restricted to local loopback");
    }
    const data = await socialService.adminRevokeUser(body?.target_uid ?? "");
    return { status: 200, body: { ok: true, data } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/social/admin/revoke-admission") {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Admin admission revocation is strictly restricted to local loopback");
    }
    const data = await socialService.adminRevokeAdmission(body?.tid ?? "");
    return { status: 200, body: { ok: true, data } };
  }

  return null;
}

/**
 * Streams decrypted CBIN-V2 social media file over HTTP (`GET /api/v1/social/media/:bundleId`).
 * Reuses hardened `streamFileWithRange` so untrusted friend MIME types (`.html`, `.svg`, etc.)
 * are ALWAYS downgraded to safe `attachment` + `nosniff` + `CSP: sandbox` + `no-referrer`,
 * preventing same-origin XSS theft of `authToken` while properly handling RFC 7233 ranges and stream teardown.
 */
export async function handleSocialMediaGet(req, res, socialService, bundleId) {
  if (!socialService) {
    writeJson(res, 503, { ok: false, error_code: "SOCIAL_SERVICE_UNAVAILABLE", error_message: "Social service unavailable" });
    return;
  }
  const media = await socialService.getOrDownloadMedia(bundleId);
  if (!media?.local_path) {
    writeJson(res, 404, { ok: false, error_code: "BUNDLE_NOT_FOUND", error_message: "Media file not available" });
    return;
  }
  await streamFileWithRange(
    req,
    res,
    media.local_path,
    media.name || `${bundleId}.bin`,
    media.mime || null,
    {
      cacheControlOverride: "private, max-age=86400",
      etagOverride: media.plain_sha256 ? `"${media.plain_sha256.slice(0, 32)}"` : undefined,
    }
  );
}

/**
 * Strictly loopback-only, ZERO-CORS, dedicated `socialReadToken` endpoint for AI read-only friend history lookup:
 * `GET /internal/social-context/:entityId?limit=20&before_ts=...`
 */
export async function handleInternalSocialContextGet(req, res, urlObj, { isLocalHttp, socialReadToken, socialService, entityId }) {
  // Explicitly guarantee zero CORS headers on this endpoint
  try {
    res.removeHeader("Access-Control-Allow-Origin");
    res.removeHeader("Access-Control-Allow-Headers");
    res.removeHeader("Access-Control-Allow-Methods");
  } catch {}

  if (!isLocalHttp) {
    writeJson(res, 403, { ok: false, error_code: "LOOPBACK_ONLY", error_message: "Endpoint is loopback-only" });
    return;
  }
  if (!socialReadToken) {
    writeJson(res, 503, { ok: false, error_code: "SOCIAL_READ_TOKEN_UNCONFIGURED", error_message: "socialReadToken not configured" });
    return;
  }
  const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
  if (!timingSafeTokenEqual(token, socialReadToken)) {
    writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Invalid socialReadToken" });
    return;
  }
  if (!socialService) {
    writeJson(res, 503, { ok: false, error_code: "SOCIAL_SERVICE_UNAVAILABLE", error_message: "Social service unavailable" });
    return;
  }

  const limit = Number(urlObj.searchParams.get("limit") ?? 20);
  const beforeRaw = urlObj.searchParams.get("before_ts");
  const beforeTs = beforeRaw !== null && beforeRaw !== "" && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : null;
  const ctx = await socialService.getFriendContextForAi(entityId, { limit, beforeTs });
  writeJson(res, 200, { ok: true, data: ctx });
}
