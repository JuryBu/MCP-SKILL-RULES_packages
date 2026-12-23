import crypto from "node:crypto";
import { CATLINK_PEER_SYNC_ENTITY, ORIGIN_KINDS, createRelayError } from "../protocol.mjs";
import { safeDecodeURIComponent } from "./http-utils.mjs";

export const CATLINK_OP_AVATAR_SYNC = "catlink_avatar_sync";
export const MAX_OWNER_AVATAR_BYTES = 32 * 1024;
export const MAX_OWNER_ENTITY_AVATARS = 1024;
export const MAX_AVATAR_BATCH_ITEMS = 32;
export const MAX_AVATAR_ENTITY_ID_CHARS = 192;
export const AVATAR_SYNC_CLOUD_TTL_SEC = 48 * 3600;
export const AVATAR_CLOUD_BROADCAST_CHUNK = 4; // 4 x 32 KiB <= 172 KiB encrypted, fits both v1 & v3 256 KiB tenant cap
export const AVATAR_WS_BROADCAST_CHUNK = 8; // <= 256 KiB per WS frame, well under 4 MiB WS cap
export const LEGACY_PROFILE_FALLBACK_MAX_AVATARS = 64;
export const LEGACY_PROFILE_FALLBACK_MAX_BYTES = 900 * 1024;

const FORBIDDEN_ENTITY_IDS = new Set(["__proto__", "constructor", "prototype"]);
const DATA_URL_AVATAR_RE = /^data:(image\/(?:webp|png|jpeg|jpg|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function sha256Hex(bufOrStr) {
  return crypto
    .createHash("sha256")
    .update(Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr ?? ""), "utf8"))
    .digest("hex");
}

function detectAvatarImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return "image/gif";
  }
  return null;
}

export function validateAvatarEntityId(rawId) {
  if (typeof rawId !== "string") {
    throw createRelayError("AVATAR_INVALID", "entity_id must be a non-empty string");
  }
  const id = rawId.trim();
  if (!id || id.length > MAX_AVATAR_ENTITY_ID_CHARS) {
    throw createRelayError(
      "AVATAR_INVALID",
      `entity_id must be 1..${MAX_AVATAR_ENTITY_ID_CHARS} characters`
    );
  }
  if (FORBIDDEN_ENTITY_IDS.has(id) || /[\u0000-\u001f\u007f]/.test(id)) {
    throw createRelayError("AVATAR_INVALID", "entity_id contains forbidden value or control characters");
  }
  return id;
}

export function validateAvatarDataUrl(rawDataUrl) {
  if (typeof rawDataUrl !== "string") {
    throw createRelayError("AVATAR_INVALID", "data_url must be a base64 image DataURL string");
  }
  const trimmed = rawDataUrl.trim();
  if (!trimmed) {
    throw createRelayError("AVATAR_INVALID", "data_url cannot be empty");
  }
  // Pre-cap loosely before whitespace stripping so wrapped Android Base64.DEFAULT near 32 KiB isn't falsely rejected
  const rawLen = Buffer.byteLength(trimmed, "utf8");
  if (rawLen > MAX_OWNER_AVATAR_BYTES * 2) {
    throw createRelayError(
      "AVATAR_TOO_LARGE",
      `Avatar data_url (${rawLen} bytes) exceeds ${MAX_OWNER_AVATAR_BYTES} bytes cap`
    );
  }
  const match = DATA_URL_AVATAR_RE.exec(trimmed);
  if (!match) {
    throw createRelayError(
      "AVATAR_INVALID",
      "data_url must match data:image/(webp|png|jpeg|gif);base64,..."
    );
  }
  const cleanB64 = match[2].replace(/\s+/g, "");
  if (!cleanB64 || !STRICT_BASE64_RE.test(cleanB64)) {
    throw createRelayError("AVATAR_INVALID", "Avatar data_url contains invalid base64 payload");
  }
  const rawBuf = Buffer.from(cleanB64, "base64");
  const magicMime = detectAvatarImageMagic(rawBuf);
  if (!magicMime) {
    throw createRelayError(
      "AVATAR_INVALID",
      "Avatar data_url bytes do not match a valid WebP/PNG/JPEG/GIF image header"
    );
  }
  const canonicalB64 = rawBuf.toString("base64");
  const normalizedDataUrl = `data:${magicMime};base64,${canonicalB64}`;
  const normalizedBytes = Buffer.byteLength(normalizedDataUrl, "utf8");
  if (normalizedBytes > MAX_OWNER_AVATAR_BYTES) {
    throw createRelayError(
      "AVATAR_TOO_LARGE",
      `Normalized avatar data_url (${normalizedBytes} bytes) exceeds ${MAX_OWNER_AVATAR_BYTES} bytes cap`
    );
  }
  return {
    data_url: normalizedDataUrl,
    sha256: sha256Hex(Buffer.from(normalizedDataUrl, "utf8")),
    bytes: normalizedBytes,
    mime: magicMime,
  };
}

export function buildAvatarSyncProofPayload(items) {
  return {
    items: items.map((it) => ({
      entity_id: String(it.entity_id ?? ""),
      sha256: String(it.sha256 ?? ""),
      bytes: Number(it.bytes ?? 0),
      updated_at_ms: Number(it.updated_at_ms ?? 0),
      deleted: Boolean(it.deleted),
    })),
  };
}

export async function broadcastAvatarSyncItems({
  pool,
  authToken,
  ownerSyncEntity,
  items,
  computeProofV2,
}) {
  if (!pool || !authToken || typeof computeProofV2 !== "function" || !Array.isArray(items) || items.length === 0) return false;
  if (pool.getAuthenticatedNodeIds().length === 0) return false;

  const chunks = [];
  for (let i = 0; i < items.length; i += AVATAR_CLOUD_BROADCAST_CHUNK) {
    chunks.push(items.slice(i, i + AVATAR_CLOUD_BROADCAST_CHUNK));
  }

  let anySent = false;
  for (let idx = 0; idx < chunks.length; idx += 1) {
    const chunk = chunks[idx].map((it) => ({
      entity_id: String(it.entity_id),
      data_url: it.deleted ? "" : String(it.data_url ?? ""),
      sha256: it.deleted ? "" : String(it.sha256 ?? ""),
      bytes: it.deleted ? 0 : Number(it.bytes ?? 0),
      updated_at_ms: Number(it.updated_at_ms ?? Date.now()),
      deleted: Boolean(it.deleted),
    }));
    const batchTs = Math.max(...chunk.map((c) => Number(c.updated_at_ms) || 0), Date.now());
    const proofPayload = buildAvatarSyncProofPayload(chunk);
    const syncProofV2 = computeProofV2(
      authToken,
      CATLINK_OP_AVATAR_SYNC,
      "avatars",
      String(batchTs),
      proofPayload
    );
    const bodyStr = JSON.stringify({ items: chunk });
    const digest = sha256Hex(`${pool.peerId}:${batchTs}:${idx}:${bodyStr}`);
    // Non-deterministic random suffix eliminates ABA / same-ms cross-PC msg_id collisions;
    // pre-mark ignored_ephemeral_ids BEFORE sendMessage so partial-node failure or RTT reconnect never self-echoes.
    const durableMsgId = `msg_avatar_${digest.slice(0, 16)}_${crypto.randomBytes(6).toString("hex")}`;
    try {
      pool.ringStore?.markIgnoredEphemeralBatch?.([durableMsgId], batchTs);
    } catch {}

    // 1. Durable 48h peer-sync envelope on L_catlink_owner_sync (survives offline PC shifts via RangeSync)
    try {
      await pool.sendMessage({
        targetEntity: CATLINK_PEER_SYNC_ENTITY,
        originKind: ORIGIN_KINDS.HUMAN_OWNER,
        msgId: durableMsgId,
        dedupeKey: `avatar-sync:${batchTs}:${digest.slice(0, 16)}`,
        ttlSec: AVATAR_SYNC_CLOUD_TTL_SEC,
        ephemeral: true,
        fanoutAllNodes: true,
        timeoutMs: 12_000,
        payload: {
          op: CATLINK_OP_AVATAR_SYNC,
          source: pool.peerId,
          recipients: [CATLINK_PEER_SYNC_ENTITY],
          body: bodyStr,
          meta: {
            updated_at_ms: batchTs,
            item_count: chunk.length,
            sync_proof: syncProofV2,
            sync_proof_v2: syncProofV2,
          },
        },
      });
      anySent = true;
    } catch {
      // Best-effort durable sync; peer reconcileFromPeer still catches up
    }

    // 2. Real-time transient notification on P_owner for live 5G mobile clients
    if (ownerSyncEntity) {
      void pool
        .sendMessage({
          targetEntity: ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `avatar-sync-rt:${batchTs}:${digest.slice(0, 16)}`,
          fanoutAllNodes: true,
          timeoutMs: 10_000,
          payload: {
            op: CATLINK_OP_AVATAR_SYNC,
            source: pool.peerId,
            recipients: [ownerSyncEntity],
            body: bodyStr,
            meta: {
              updated_at_ms: batchTs,
              item_count: chunk.length,
              sync_proof: syncProofV2,
              sync_proof_v2: syncProofV2,
            },
          },
        })
        .catch(() => {});
    }
  }
  return anySent;
}

/**
 * Handles decoupled owner conversation/entity avatar CRUD routes (`/api/v1/profile/avatars*`).
 * Stores avatars in dedicated SQLite table `owner_entity_avatars` with LWW tombstones,
 * never bloating the 1 MiB main `/api/v1/profile/sync` payload.
 */
export async function handleProfileAvatarRoutes({
  upperMethod,
  pathname,
  getParam,
  body,
  pool,
  authToken,
  ownerSyncEntity,
  computeProofV2,
  broadcastWs,
}) {
  if (pathname !== "/api/v1/profile/avatars" && !pathname.startsWith("/api/v1/profile/avatars/")) {
    return null;
  }

  // 1. GET /api/v1/profile/avatars (?manifest=1[&include_deleted=1] | ?keys=a,b,c)
  if (upperMethod === "GET" && pathname === "/api/v1/profile/avatars") {
    const rawKeys = typeof getParam === "function" ? String(getParam("keys") ?? "").trim() : "";
    const includeDeleted =
      typeof getParam === "function" &&
      (getParam("include_deleted") === "1" || getParam("include_deleted") === "true");

    if (rawKeys) {
      // Query params from URLSearchParams are already percent-decoded; do NOT double-decode
      const parsedKeys = rawKeys
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean);
      if (parsedKeys.length === 0) {
        return {
          status: 400,
          body: { ok: false, error_code: "AVATAR_INVALID", error_message: "keys query parameter cannot be empty" },
        };
      }
      if (parsedKeys.length > MAX_AVATAR_BATCH_ITEMS) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "AVATAR_INVALID",
            error_message: `Cannot fetch more than ${MAX_AVATAR_BATCH_ITEMS} avatars per request`,
          },
        };
      }
      const cleanKeys = parsedKeys.map((k) => validateAvatarEntityId(k));
      const fetched = pool.getOwnerEntityAvatarsByKeys(cleanKeys, { includeDeleted });
      return {
        status: 200,
        body: {
          ok: true,
          data: fetched,
        },
      };
    }

    const manifestData = pool.getOwnerEntityAvatarManifest({ includeDeleted });
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          max_avatars: MAX_OWNER_ENTITY_AVATARS,
          max_avatar_bytes: MAX_OWNER_AVATAR_BYTES,
          max_batch_items: MAX_AVATAR_BATCH_ITEMS,
          count: manifestData.count,
          updated_at_ms: manifestData.updated_at_ms,
          manifest: manifestData.manifest,
        },
      },
    };
  }

  // 2. POST /api/v1/profile/avatars/fetch ({ keys: string[], include_deleted?: boolean })
  if (upperMethod === "POST" && pathname === "/api/v1/profile/avatars/fetch") {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    if (!Array.isArray(payload.keys)) {
      return {
        status: 400,
        body: { ok: false, error_code: "AVATAR_INVALID", error_message: "keys[] array is required" },
      };
    }
    if (payload.keys.length > MAX_AVATAR_BATCH_ITEMS) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "AVATAR_INVALID",
          error_message: `Cannot fetch more than ${MAX_AVATAR_BATCH_ITEMS} avatars per request`,
        },
      };
    }
    const cleanKeys = payload.keys.map((k) => validateAvatarEntityId(k));
    const includeDeleted = payload.include_deleted === true;
    const fetched = pool.getOwnerEntityAvatarsByKeys(cleanKeys, { includeDeleted });
    return {
      status: 200,
      body: {
        ok: true,
        data: fetched,
      },
    };
  }

  // 3. PUT /api/v1/profile/avatars ({ items: [{ entity_id, data_url, updated_at_ms? }] } | single item shorthand)
  if (upperMethod === "PUT" && pathname === "/api/v1/profile/avatars") {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    let rawItems = [];
    if (Array.isArray(payload.items)) {
      rawItems = payload.items;
    } else if (typeof payload.entity_id === "string" || typeof payload.data_url === "string") {
      rawItems = [payload];
    } else {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "AVATAR_INVALID",
          error_message: "Provide items[] or { entity_id, data_url }",
        },
      };
    }
    if (rawItems.length === 0) {
      return {
        status: 400,
        body: { ok: false, error_code: "AVATAR_INVALID", error_message: "items[] must not be empty" },
      };
    }
    if (rawItems.length > MAX_AVATAR_BATCH_ITEMS) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "AVATAR_INVALID",
          error_message: `Cannot upsert more than ${MAX_AVATAR_BATCH_ITEMS} avatars per request`,
        },
      };
    }

    const nowMs = Date.now();
    const dedupMap = new Map();
    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        throw createRelayError("AVATAR_INVALID", "Each avatar item must be an object");
      }
      const entityId = validateAvatarEntityId(rawItem.entity_id);
      const checked = validateAvatarDataUrl(rawItem.data_url);
      const rawTs = Number(rawItem.updated_at_ms);
      const hasExplicitTs = Number.isFinite(rawTs) && rawTs > 0;
      const updatedAtMs = hasExplicitTs ? Math.floor(rawTs) : nowMs;
      const prev = dedupMap.get(entityId);
      if (prev && prev.updated_at_ms > updatedAtMs) continue;
      dedupMap.set(entityId, {
        entity_id: entityId,
        data_url: checked.data_url,
        sha256: checked.sha256,
        bytes: checked.bytes,
        updated_at_ms: updatedAtMs,
        explicit_ts: hasExplicitTs,
      });
    }

    const res = pool.upsertOwnerEntityAvatars([...dedupMap.values()], {
      nowMs,
      maxActive: MAX_OWNER_ENTITY_AVATARS,
    });

    if (res.applied.length > 0) {
      for (let i = 0; i < res.applied.length; i += AVATAR_WS_BROADCAST_CHUNK) {
        broadcastWs(
          {
            type: "profile_avatars_updated",
            data: {
              items: res.applied.slice(i, i + AVATAR_WS_BROADCAST_CHUNK),
              count: res.count,
              updated_at_ms: res.updated_at_ms,
            },
          },
          null
        );
      }
      void broadcastAvatarSyncItems({
        pool,
        authToken,
        ownerSyncEntity,
        items: res.applied,
        computeProofV2,
      }).catch(() => {});
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          applied: res.applied.map((it) => ({
            entity_id: it.entity_id,
            sha256: it.sha256,
            bytes: it.bytes,
            updated_at_ms: it.updated_at_ms,
            deleted: false,
          })),
          skipped: res.skipped,
          count: res.count,
          updated_at_ms: res.updated_at_ms,
        },
      },
    };
  }

  // 4. DELETE /api/v1/profile/avatars or DELETE /api/v1/profile/avatars/:entityId
  const deleteByPathMatch = /^\/api\/v1\/profile\/avatars\/([^/]+)$/.exec(pathname);
  if (upperMethod === "DELETE" && (pathname === "/api/v1/profile/avatars" || deleteByPathMatch)) {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const nowMs = Date.now();
    const qTsRaw = typeof getParam === "function" ? Number(getParam("updated_at_ms")) : NaN;
    const bodyTsRaw = Number(payload.updated_at_ms);
    const explicitTs =
      Number.isFinite(bodyTsRaw) && bodyTsRaw > 0
        ? Math.floor(bodyTsRaw)
        : Number.isFinite(qTsRaw) && qTsRaw > 0
          ? Math.floor(qTsRaw)
          : null;
    const defaultTs = explicitTs ?? nowMs;

    const targetIds = [];
    if (deleteByPathMatch) {
      targetIds.push(safeDecodeURIComponent(deleteByPathMatch[1]));
    } else {
      const qId = typeof getParam === "function" ? String(getParam("entity_id") ?? "").trim() : "";
      if (qId) targetIds.push(qId);
      if (typeof payload.entity_id === "string" && payload.entity_id.trim()) {
        targetIds.push(payload.entity_id.trim());
      }
      if (Array.isArray(payload.entity_ids)) {
        for (const id of payload.entity_ids) {
          targetIds.push(id);
        }
      }
    }

    if (targetIds.length === 0) {
      return {
        status: 400,
        body: { ok: false, error_code: "AVATAR_INVALID", error_message: "entity_id or entity_ids[] is required" },
      };
    }
    if (targetIds.length > MAX_AVATAR_BATCH_ITEMS) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "AVATAR_INVALID",
          error_message: `Cannot delete more than ${MAX_AVATAR_BATCH_ITEMS} avatars per request`,
        },
      };
    }

    const uniqueIds = [...new Set(targetIds.map((id) => validateAvatarEntityId(id)))];
    const res = pool.deleteOwnerEntityAvatars(
      uniqueIds.map((entity_id) => ({ entity_id, updated_at_ms: defaultTs, explicit_ts: explicitTs !== null })),
      { nowMs }
    );

    if (res.deleted.length > 0) {
      for (let i = 0; i < res.deleted.length; i += AVATAR_WS_BROADCAST_CHUNK) {
        broadcastWs(
          {
            type: "profile_avatars_updated",
            data: {
              items: res.deleted.slice(i, i + AVATAR_WS_BROADCAST_CHUNK),
              count: res.count,
              updated_at_ms: res.updated_at_ms,
            },
          },
          null
        );
      }
      void broadcastAvatarSyncItems({
        pool,
        authToken,
        ownerSyncEntity,
        items: res.deleted,
        computeProofV2,
      }).catch(() => {});
    }

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          deleted: res.deleted.map((it) => ({
            entity_id: it.entity_id,
            updated_at_ms: it.updated_at_ms,
            deleted: true,
          })),
          skipped: res.skipped,
          count: res.count,
          updated_at_ms: res.updated_at_ms,
        },
      },
    };
  }

  return null;
}
