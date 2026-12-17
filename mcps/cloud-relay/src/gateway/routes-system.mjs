import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ORIGIN_KINDS, isSocialEntity } from "../protocol.mjs";
import { extractPureDataBundle } from "../pure-data-bundle.mjs";
import {
  CATLINK_OP_PREF_SYNC,
  CATLINK_OP_PROFILE_SYNC,
  CATLINK_OP_READ_SYNC,
  CATLINK_OWNER_ENTITY,
  computeSyncProof,
  computeSyncProofV2,
  sanitizeProfileSyncPayload,
  validateProfileSyncPayload,
} from "../catlink-rpc.mjs";
import { buildProfileSyncWsData, safeDecodeURIComponent } from "./http-utils.mjs";
import { handleProfileStickerRoutes } from "./profile-stickers.mjs";

const LOCAL_ONLY_ADMIN_PATHS = new Set([
  "/api/v1/nodes/add",
  "/api/v1/nodes/replace",
  "/api/v1/nodes/drain",
  "/api/v1/cluster/drain",
  "/api/v1/webhooks",
  "/api/v1/bundles/download",
  "/api/v1/entities/pin",
  "/api/v1/subscriptions",
  "/api/v1/tombstones",
  "/api/v1/profile/history",
]);

/**
 * Handles system status, contacts, profile/read/mute cloud sync, pairing QR,
 * and loopback-restricted host-admin routes.
 */
export async function handleSystemAndSyncRoutes({
  upperMethod,
  pathname,
  getParam,
  body,
  isLocalHttp,
  pool,
  authToken,
  ownerSyncEntity,
  pairingProvider,
  bundleWorkDir,
  socialService = null,
  domainService = null,
  broadcastWs,
}) {
  const commitOwnerProfile = ({
    profileObj,
    updatedAtMs,
    forceReplace = true,
    allowDestructiveWipe = false,
    allowedEmptyCategories = [],
  }) => {
    const cleanProfile = sanitizeProfileSyncPayload(profileObj);
    validateProfileSyncPayload(cleanProfile);
    const safeAllowedEmpty = Array.isArray(allowedEmptyCategories)
      ? allowedEmptyCategories.filter((x) => x === "custom_stickers")
      : [];
    const saved = pool.saveOwnerProfileSync({
      profile: cleanProfile,
      updatedAtMs,
      forceReplace,
      allowDestructiveWipe,
      allowedEmptyCategories: safeAllowedEmpty,
      validateMerged: validateProfileSyncPayload,
    });
    const responseData = {
      applied: saved.applied,
      sync_version: Number(saved.current.version ?? 0),
      updated_at_ms: Number(saved.current.updated_at_ms ?? 0),
      profile: saved.current.profile,
    };
    if (saved.applied) {
      broadcastWs(
        {
          type: "profile_sync",
          data: buildProfileSyncWsData(responseData.profile, {
            syncVersion: responseData.sync_version,
            updatedAtMs: responseData.updated_at_ms,
          }),
        },
        null
      );
      if (ownerSyncEntity && pool.getAuthenticatedNodeIds().length > 0) {
        const proofPayload =
          safeAllowedEmpty.length > 0
            ? { profile: responseData.profile, replace: true, allowed_empty_categories: safeAllowedEmpty }
            : { profile: responseData.profile, replace: true };
        const syncProofV2 = computeSyncProofV2(
          authToken,
          CATLINK_OP_PROFILE_SYNC,
          "profile",
          String(responseData.updated_at_ms),
          proofPayload
        );
        void pool
          .sendMessage({
            targetEntity: ownerSyncEntity,
            originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
            dedupeKey: `profile-sync:${responseData.updated_at_ms}:${responseData.sync_version}`,
            fanoutAllNodes: true,
            timeoutMs: 12_000,
            payload: {
              op: CATLINK_OP_PROFILE_SYNC,
              source: pool.peerId,
              recipients: [ownerSyncEntity],
              body: JSON.stringify(responseData.profile),
              meta: {
                version: responseData.sync_version,
                updated_at_ms: responseData.updated_at_ms,
                replace: true,
                ...(safeAllowedEmpty.length > 0 ? { allowed_empty_categories: safeAllowedEmpty } : {}),
                sync_proof: syncProofV2,
                sync_proof_v2: syncProofV2,
              },
            },
          })
          .catch(() => {});
      }
    }
    return responseData;
  };
  if (upperMethod === "GET" && pathname === "/api/v1/status") {
    return { status: 200, body: { ok: true, data: pool.getPoolStatus() } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/nodes") {
    const status = pool.getPoolStatus();
    return {
      status: 200,
      body: { ok: true, data: { epoch: status.epoch, nodes: status.nodes, manifest_nodes: status.manifest_nodes } },
    };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/contacts") {
    return { status: 200, body: { ok: true, data: pool.getContacts() } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/contacts") {
    if (!isLocalHttp) {
      return { status: 403, body: { ok: false, error_code: "LOCAL_ONLY", error_message: "Contacts write is local-only" } };
    }
    return { status: 200, body: { ok: true, data: pool.saveContacts(body ?? {}) } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/profile/history") {
    if (!isLocalHttp) {
      return {
        status: 403,
        body: { ok: false, error_code: "LOCAL_ONLY", error_message: "Profile history is restricted to local loopback" },
      };
    }
    return { status: 200, body: { ok: true, data: { snapshots: pool.listOwnerProfileHistory() } } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/profile/sync") {
    const saved = pool.getOwnerProfileSync();
    const hasProfile = Number(saved?.version ?? 0) > 0 && saved?.profile && Object.keys(saved.profile).length > 0;
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          sync_version: Number(saved?.version ?? 0),
          updated_at_ms: Number(saved?.updated_at_ms ?? 0),
          profile: hasProfile ? saved.profile : null,
        },
      },
    };
  }

  if ((upperMethod === "PUT" || upperMethod === "POST") && pathname === "/api/v1/profile/sync") {
    const payload = body ?? {};
    const isWrapped =
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      payload.profile &&
      typeof payload.profile === "object" &&
      !Array.isArray(payload.profile) &&
      payload.version !== 2;
    const rawProfileObj = isWrapped ? payload.profile : payload;
    const forceReplace = isWrapped ? Boolean(payload.replace) : true;
    const updatedAtMs = Number(payload.updated_at_ms ?? rawProfileObj?.updated_at_ms ?? Date.now()) || Date.now();
    const responseData = commitOwnerProfile({
      profileObj: rawProfileObj,
      updatedAtMs,
      forceReplace,
      allowDestructiveWipe: payload?.confirm_wipe === true,
    });
    return { status: 200, body: { ok: true, data: responseData } };
  }

  const stickerRes = await handleProfileStickerRoutes({
    upperMethod,
    pathname,
    getParam,
    body,
    isLocalHttp,
    pool,
    bundleWorkDir,
    commitOwnerProfile,
  });
  if (stickerRes) return stickerRes;

  if (upperMethod === "GET" && pathname === "/api/v1/conversations/state") {
    return { status: 200, body: { ok: true, data: { prefs: pool.listConversationPrefs() } } };
  }

  const readMatch = /^\/api\/v1\/conversations\/([^/]+)\/read$/.exec(pathname);
  if (upperMethod === "POST" && readMatch) {
    const rawEntityId = safeDecodeURIComponent(readMatch[1]).trim();
    const entityId = rawEntityId === CATLINK_OWNER_ENTITY ? "owner:inbox" : rawEntityId;
    const payload = body ?? {};
    if (isSocialEntity(entityId)) {
      if (!socialService) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOCIAL_SERVICE_UNAVAILABLE", error_message: "Social v2 service unavailable" },
        };
      }
      if (entityId.startsWith("u:")) {
        return {
          status: 400,
          body: { ok: false, error_code: "SOCIAL_ENTITY_INVALID", error_message: "Cannot mark self-sync mailbox read" },
        };
      }
      const latestMsg = socialService.listMessages(entityId, { limit: 1 }).messages?.[0] ?? null;
      const maxAllowedTs = Math.max(Number(latestMsg?.created_at_ms || 0), Date.now() + 5_000);
      const rawTs = Number(payload.read_until_ts_ms);
      const clampedTs =
        Number.isFinite(rawTs) && rawTs > 0
          ? Math.min(Math.floor(rawTs), maxAllowedTs)
          : Math.max(Number(latestMsg?.created_at_ms || 0), Date.now());
      const readData = await socialService.markRoomRead(entityId, {
        readUntilTsMs: clampedTs,
        readMsgId: typeof payload.read_msg_id === "string" && payload.read_msg_id.trim() ? payload.read_msg_id.trim() : null,
      });
      return { status: 200, body: { ok: true, data: readData } };
    }
    const effectiveOwner = ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const summaries = pool.listEntitySummaries({ ownerEntity: effectiveOwner });
    const found = summaries.find((s) => s.entity_id === entityId);
    const localMaxCursor = Number(found?.max_cursor_seq ?? 0);
    const rawCursor = Number(payload.read_cursor_seq);
    const hasExplicitCursor = Number.isFinite(rawCursor) && rawCursor > 0;
    const sourceMachine = typeof payload.source_machine === "string" ? payload.source_machine.trim() : "";
    const explicitMsgId = typeof payload.read_msg_id === "string" ? payload.read_msg_id.trim() : "";
    const explicitTsRaw = Number(payload.read_until_ts_ms);
    const hasExplicitTs = Number.isFinite(explicitTsRaw) && explicitTsRaw > 0;
    const hasAnchorInput = Boolean(explicitMsgId) || hasExplicitTs;
    const crossMachineOrOvershoot =
      (Boolean(sourceMachine) && sourceMachine !== pool.machineId) ||
      !hasExplicitCursor ||
      (hasExplicitCursor && Math.floor(rawCursor) > localMaxCursor);

    let readCursorSeq = 0;
    let resolvedAnchorTs = 0;
    let resolvedAnchorMsgId = "";
    if (hasAnchorInput && crossMachineOrOvershoot) {
      const resolved = pool.resolveLocalCursorForReadSync({
        entityId,
        readMsgId: explicitMsgId,
        readUntilTsMs: hasExplicitTs ? Math.floor(explicitTsRaw) : 0,
        ownerEntity: effectiveOwner,
      });
      readCursorSeq = Number(resolved?.local_cursor_seq ?? 0);
      resolvedAnchorTs = Number(resolved?.read_until_ts_ms ?? 0);
      resolvedAnchorMsgId = typeof resolved?.read_msg_id === "string" ? resolved.read_msg_id.trim() : "";
    } else if (!hasExplicitCursor) {
      readCursorSeq = localMaxCursor;
    } else if (sourceMachine && sourceMachine !== pool.machineId && Math.floor(rawCursor) > localMaxCursor) {
      readCursorSeq = localMaxCursor;
    } else {
      readCursorSeq = Math.floor(rawCursor);
    }

    const anchor = pool.getLatestEnvelopeAnchorForEntity({
      entityId,
      cursorSeq: readCursorSeq,
      ownerEntity: effectiveOwner,
    });
    const anchorTs = Math.max(Number(anchor?.created_at_ms ?? 0), resolvedAnchorTs);
    const maxExplicitTs = Math.max(anchorTs, Date.now() + 5_000);
    const clampedExplicitTs = hasExplicitTs ? Math.min(Math.floor(explicitTsRaw), maxExplicitTs) : 0;
    const readUntilTsMs = Math.max(clampedExplicitTs, anchorTs);
    const readMsgId = explicitMsgId || resolvedAnchorMsgId || anchor?.msg_id || "";
    const pref = pool.updateConversationPref(entityId, {
      readCursorSeq,
      ...(readUntilTsMs > 0 ? { readUntilTsMs } : {}),
      ...(readMsgId ? { readMsgId } : {}),
    });
    broadcastWs({ type: "read_sync", data: pref }, entityId);
    if (ownerSyncEntity && pool.getAuthenticatedNodeIds().length > 0) {
      // Keep sync_proof_v2 strictly bound to { read_cursor_seq } so existing v0.4.4/v0.4.5 mobile clients
      // continue verifying computer read_sync frames seamlessly; authenticate extended cross-machine anchors with sync_proof_v3.
      const syncProofV2 = computeSyncProofV2(authToken, CATLINK_OP_READ_SYNC, entityId, pref.read_cursor_seq, {
        read_cursor_seq: pref.read_cursor_seq,
      });
      const syncProofV3 = computeSyncProofV2(authToken, CATLINK_OP_READ_SYNC, entityId, pref.read_cursor_seq, {
        read_cursor_seq: pref.read_cursor_seq,
        read_until_ts_ms: pref.read_until_ts_ms,
        read_msg_id: pref.read_msg_id,
        source_machine: pool.machineId,
      });
      void pool
        .sendMessage({
          targetEntity: ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `read-sync:${pool.machineId}:${entityId}:${pref.read_cursor_seq}:${pref.read_until_ts_ms}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_READ_SYNC,
            source: pool.peerId,
            recipients: [ownerSyncEntity],
            body: "",
            meta: {
              ...pref,
              source_machine: pool.machineId,
              sync_proof_v2: syncProofV2,
              sync_proof_v3: syncProofV3,
            },
          },
        })
        .catch(() => {});
    }
    return { status: 200, body: { ok: true, data: pref } };
  }

  const muteMatch = /^\/api\/v1\/conversations\/([^/]+)\/mute$/.exec(pathname);
  if (upperMethod === "POST" && muteMatch) {
    const rawEntityId = safeDecodeURIComponent(muteMatch[1]).trim();
    const entityId = rawEntityId === CATLINK_OWNER_ENTITY ? "owner:inbox" : rawEntityId;
    const payload = body ?? {};
    const patch = {};
    if (typeof payload.muted === "boolean") patch.muted = payload.muted;
    if (typeof payload.pinned === "boolean") patch.pinned = payload.pinned;
    if (isSocialEntity(entityId)) {
      if (!socialService) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOCIAL_SERVICE_UNAVAILABLE", error_message: "Social v2 service unavailable" },
        };
      }
      if (entityId.startsWith("u:")) {
        return {
          status: 400,
          body: { ok: false, error_code: "SOCIAL_ENTITY_INVALID", error_message: "Cannot mute/pin self-sync mailbox" },
        };
      }
      const pref = await socialService.updateRoomPrefs(entityId, patch);
      return { status: 200, body: { ok: true, data: pref } };
    }
    const pref = pool.updateConversationPref(entityId, patch);
    broadcastWs({ type: "conversation_pref_updated", data: pref }, entityId);
    if (ownerSyncEntity && pool.getAuthenticatedNodeIds().length > 0) {
      const syncProofV2 = computeSyncProofV2(authToken, CATLINK_OP_PREF_SYNC, entityId, pref.updated_at_ms, {
        muted: pref.muted,
        pinned: pref.pinned,
      });
      void pool
        .sendMessage({
          targetEntity: ownerSyncEntity,
          originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
          dedupeKey: `pref-sync:${entityId}:${pref.updated_at_ms}`,
          fanoutAllNodes: true,
          payload: {
            op: CATLINK_OP_PREF_SYNC,
            source: pool.peerId,
            recipients: [ownerSyncEntity],
            body: "",
            meta: { ...pref, sync_proof_v2: syncProofV2 },
          },
        })
        .catch(() => {});
    }
    return { status: 200, body: { ok: true, data: pref } };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/pairing/qr") {
    if (!isLocalHttp) {
      return {
        status: 403,
        body: {
          ok: false,
          error_code: "LOOPBACK_ONLY",
          error_message: "Pairing QR containing cluster credentials is restricted to local loopback",
        },
      };
    }
    if (!pairingProvider) {
      return {
        status: 503,
        body: { ok: false, error_code: "PAIRING_NOT_CONFIGURED", error_message: "Pairing provider is not configured on this gateway" },
      };
    }
    const pairData = await pairingProvider({ cloudNodes: pool.getEffectiveCloudNodes(), epoch: pool.epoch });
    return { status: 200, body: { ok: true, data: pairData } };
  }

  if (!isLocalHttp && LOCAL_ONLY_ADMIN_PATHS.has(pathname)) {
    return {
      status: 403,
      body: { ok: false, error_code: "LOCAL_ONLY", error_message: `${pathname} is restricted to local loopback` },
    };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/nodes/add") {
    const payload = body ?? {};
    const node = payload.node ?? payload;
    if (!node?.node_id || !Array.isArray(node.endpoints) || !node.cert_sha256) {
      return {
        status: 400,
        body: { ok: false, error_code: "NODE_DESCRIPTOR_INVALID", error_message: "node_id, endpoints[], and cert_sha256 are required" },
      };
    }
    const result = await pool.addNode(node, { targetNodeId: payload.target_node_id ?? null });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/nodes/replace") {
    const payload = body ?? {};
    if (!payload.old_node_id || !payload.new_node) {
      return {
        status: 400,
        body: { ok: false, error_code: "REPLACE_PARAMS_INVALID", error_message: "old_node_id and new_node are required" },
      };
    }
    const result = await pool.replaceNode({
      oldNodeId: payload.old_node_id,
      newNode: payload.new_node,
      targetNodeId: payload.target_node_id ?? null,
    });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/webhooks") {
    const payload = body ?? {};
    if (pool.isTenantMode && domainService) {
      if (!payload.target_entity) {
        return {
          status: 400,
          body: { ok: false, error_code: "WEBHOOK_PARAMS_INVALID", error_message: "target_entity is required" },
        };
      }
      const result = await domainService.registerTenantWebhook({
        targetEntity: payload.target_entity,
        githubSecret: payload.github_secret ?? null,
      });
      return { status: 200, body: { ok: true, data: result } };
    }
    if (!payload.hook_token || !payload.target_entity) {
      return {
        status: 400,
        body: { ok: false, error_code: "WEBHOOK_PARAMS_INVALID", error_message: "hook_token and target_entity are required" },
      };
    }
    const result = await pool.registerWebhook({
      hookToken: payload.hook_token,
      targetEntity: payload.target_entity,
      githubSecret: payload.github_secret ?? null,
      targetNodeId: payload.target_node_id ?? null,
    });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "POST" && (pathname === "/api/v1/nodes/drain" || pathname === "/api/v1/cluster/drain")) {
    const payload = body ?? {};
    if (!payload.old_node_id) {
      return {
        status: 400,
        body: { ok: false, error_code: "DRAIN_PARAMS_INVALID", error_message: "old_node_id is required" },
      };
    }
    const result = await pool.drainNode({ oldNodeId: payload.old_node_id, targetNodeId: payload.target_node_id ?? null });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/bundles/download") {
    const payload = body ?? {};
    if (!payload.bundle_id || (!payload.out_file_path && !payload.extract_dir)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "BUNDLE_DOWNLOAD_PARAMS_INVALID",
          error_message: "bundle_id and either out_file_path or extract_dir are required",
        },
      };
    }
    const tempBundlePath = payload.out_file_path
      ? path.resolve(payload.out_file_path)
      : path.join(bundleWorkDir, `dl_${Date.now()}_${crypto.randomBytes(6).toString("hex")}.v2`);
    await fs.mkdir(path.dirname(tempBundlePath), { recursive: true });
    try {
      const dlRes = await pool.downloadBundle({
        bundleId: payload.bundle_id,
        outFilePath: tempBundlePath,
        preferredNodeId: payload.preferred_node_id ?? null,
        expectedSha256: payload.expected_sha256 ?? null,
        releaseAfterDownload: payload.release_after_download !== false,
      });
      let extracted = null;
      if (payload.extract_dir) {
        const outDir = path.resolve(payload.extract_dir);
        await fs.mkdir(outDir, { recursive: true });
        extracted = await extractPureDataBundle({ bundlePath: tempBundlePath, outDir });
      }
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            ...dlRes,
            bundle_path: payload.out_file_path ? tempBundlePath : null,
            extracted_files: extracted?.files ?? null,
          },
        },
      };
    } finally {
      if (!payload.out_file_path) {
        await fs.unlink(tempBundlePath).catch(() => {});
      }
    }
  }

  if (upperMethod === "POST" && pathname === "/api/v1/sync") {
    const payload = body ?? {};
    const result = await pool.triggerRangeSyncAll({
      entities: Array.isArray(payload.entities) ? payload.entities : undefined,
    });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/entities/pin") {
    const payload = body ?? {};
    if (!payload.entity_id) {
      return { status: 400, body: { ok: false, error_code: "ENTITY_ID_REQUIRED", error_message: "entity_id is required" } };
    }
    const result = await pool.setEntityPin({
      entityId: payload.entity_id,
      accessPin: payload.access_pin ?? null,
      pinVerifierHash: payload.pin_verifier_hash ?? null,
      targetNodeId: payload.target_node_id ?? null,
    });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/subscriptions") {
    const payload = body ?? {};
    if (!Array.isArray(payload.entities)) {
      return { status: 400, body: { ok: false, error_code: "SUBSCRIPTIONS_INVALID", error_message: "entities[] is required" } };
    }
    const result = await pool.updateSubscriptions(payload.entities, { accessTokens: payload.access_tokens ?? null });
    return { status: 200, body: { ok: true, data: result } };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/tombstones") {
    const payload = body ?? {};
    const normalizedKind = payload.kind === "msg" ? "message" : payload.kind;
    if ((normalizedKind !== "entity" && normalizedKind !== "message") || !payload.target_id) {
      return {
        status: 400,
        body: { ok: false, error_code: "TOMBSTONE_PARAMS_INVALID", error_message: "kind ('entity'|'message') and target_id are required" },
      };
    }
    const result = await pool.addTombstone({
      kind: normalizedKind,
      targetId: payload.target_id,
      targetNodeId: payload.target_node_id ?? null,
    });
    return { status: 200, body: { ok: true, data: result } };
  }

  return null;
}
