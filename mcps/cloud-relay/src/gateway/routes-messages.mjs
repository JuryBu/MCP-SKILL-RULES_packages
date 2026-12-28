import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CATLINK_PEER_SYNC_ENTITY, DELIVERY_STAGES, ORIGIN_KINDS, isSocialEntity } from "../protocol.mjs";
import { CATLINK_OWNER_ENTITY } from "../catlink-rpc.mjs";
import { resolveContextRefs } from "./context-refs.mjs";
import {
  LOCAL_DELIVERY_PIN_MS,
  TERMINAL_FAILED_DELIVERIES,
  TRANSFER_ENTITY_ID,
  formatCleanMessage,
  isPathInsideRoot,
  parseValidClientCreatedAtMs,
  safeDecodeURIComponent,
  sanitizeSafeFileName,
} from "./http-utils.mjs";

function normalizeClientCreatedAtMs(payload, nowMs) {
  const rawMetaVal =
    payload?.meta && typeof payload.meta === "object" ? payload.meta.client_created_at_ms : undefined;
  const raw = rawMetaVal !== undefined && rawMetaVal !== null && rawMetaVal !== ""
    ? rawMetaVal
    : payload?.client_created_at_ms;
  return parseValidClientCreatedAtMs(raw, nowMs);
}

function normalizeBoardMemberInputs(rawMembers, { defaultMachineId, directoryService }) {
  if (!Array.isArray(rawMembers)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawMembers) {
    if (out.length >= 64) break;
    if (typeof item === "string") {
      const s = item.trim();
      if (!s) continue;
      const convMatch = /^conv:([^:]+):([^:]+):(.+)$/.exec(s);
      if (convMatch) {
        const surface = directoryService?.getKnownSurface?.(s, "desktop") ?? "desktop";
        const key = `${convMatch[1]}|${convMatch[2]}|${surface}|${convMatch[3]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          machine_id: convMatch[1],
          host: convMatch[2],
          surface,
          conversation_id: convMatch[3],
        });
      } else {
        const key = `contact:${s}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ contact: s });
      }
      continue;
    }
    if (item && typeof item === "object") {
      if (typeof item.contact === "string" && item.contact.trim()) {
        const c = item.contact.trim();
        const key = `contact:${c}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ contact: c });
        continue;
      }
      if (typeof item.host === "string" && item.host.trim() && typeof item.conversation_id === "string" && item.conversation_id.trim()) {
        const machine_id = String(item.machine_id || defaultMachineId || "").trim();
        const host = item.host.trim();
        const conversation_id = item.conversation_id.trim();
        const entityId = machine_id ? `conv:${machine_id}:${host}:${conversation_id}` : "";
        const surface =
          (typeof item.surface === "string" && item.surface.trim()) ||
          (entityId ? directoryService?.getKnownSurface?.(entityId, "desktop") : null) ||
          "desktop";
        const key = `${machine_id}|${host}|${surface}|${conversation_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ machine_id, host, surface, conversation_id });
      }
    }
  }
  return out;
}

function hasForbiddenSocialBoardMembers(rawMembers) {
  if (!Array.isArray(rawMembers)) return false;
  for (const item of rawMembers) {
    if (typeof item === "string") {
      const s = item.trim();
      const low = s.toLowerCase();
      if (isSocialEntity(low) || low.startsWith("u_") || low === "friend" || low === "room") return true;
    } else if (item && typeof item === "object") {
      const vals = [
        item.entity_id,
        item.contact,
        item.conversation_id,
        item.peer_uid,
        item.uid,
        item.member_id,
        item.host,
        item.machine_id,
        item.kind,
      ];
      for (const v of vals) {
        if (typeof v === "string") {
          const low = v.trim().toLowerCase();
          if (isSocialEntity(low) || low === "friend" || low === "room" || low.startsWith("u_")) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Handles message & board routes:
 * - `POST /api/v1/boards`
 * - `GET /api/v1/boards/:machine/:boardId/members`
 * - `POST /api/v1/boards/:machine/:boardId/invite`
 * - `POST /api/v1/boards/:machine/:boardId/subscribe`
 * - `GET|POST /api/v1/boards/:machine/:boardId/posts`
 * - `GET|POST /api/v1/messages`
 * - `POST /api/v1/messages/:msgId/state`
 */
export async function handleMessageAndBoardRoutes({
  upperMethod,
  pathname,
  getParam,
  body,
  source,
  isLocalHttp,
  pool,
  coreBridge,
  metadataBridge,
  mediaStore,
  directoryService,
  deliveryTracker,
  socialService = null,
  peerSync = null,
  broadcastWs,
  ownerSyncEntity,
  catlinkBundleTtlSec,
}) {
  if (upperMethod === "POST" && pathname === "/api/v1/boards") {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    if (hasForbiddenSocialBoardMembers(payload.members)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "BOARD_EXTERNAL_MEMBER_FORBIDDEN",
          error_message: "AI collaboration boards (board:*) cannot include external human friends or rooms",
        },
      };
    }
    if (!coreBridge) {
      return {
        status: 503,
        body: { ok: false, error_code: "CORE_BRIDGE_UNAVAILABLE", error_message: "Core bridge not configured" },
      };
    }
    const title = String(payload.title ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 128);
    if (!title) {
      return {
        status: 400,
        body: { ok: false, error_code: "BOARD_INVALID", error_message: "Non-empty string field 'title' is required" },
      };
    }
    const targetMachine = String(payload.machine_id ?? pool.machineId).trim() || pool.machineId;
    const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true" || payload._proxied === true;
    if (!directOnly && targetMachine !== pool.machineId && peerSync?.callPeerRpc) {
      const rpcRes = await peerSync.callPeerRpc(targetMachine, {
        method: "POST",
        path: "/api/v1/boards",
        body: { ...payload, machine_id: targetMachine, title, _proxied: true },
        timeoutMs: 12_000,
      });
      if (rpcRes?.status >= 200 && rpcRes?.status < 300) {
        void directoryService.refreshInBackground();
      }
      return rpcRes;
    }
    const members = normalizeBoardMemberInputs(payload.members, {
      defaultMachineId: pool.machineId,
      directoryService,
    });
    const res = await coreBridge.createBoard({
      title,
      members,
      settings: payload.settings ?? null,
    });
    const createdBoard = res?.board ?? res ?? {};
    const hostMachine = String(createdBoard.host_machine_id || createdBoard.machine_id || pool.machineId);
    const createdId = String(createdBoard.board_id || "");
    const normalizedBoard = {
      ...createdBoard,
      board_id: createdId,
      machine_id: hostMachine,
      host_machine_id: hostMachine,
      entity_id: createdId ? `board:${hostMachine}:${createdId}` : undefined,
      title: createdBoard.title || title,
      member_count: Math.max(Number(createdBoard.member_count ?? 0), members.length + 1),
    };
    void directoryService.refreshInBackground();
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          board: normalizedBoard,
          entity_id: normalizedBoard.entity_id,
          board_id: createdId,
          machine_id: hostMachine,
        },
      },
    };
  }

  const boardInviteMatch = /^\/api\/v1\/boards\/([^/]+)\/([^/]+)\/invite$/.exec(pathname);
  if (upperMethod === "POST" && boardInviteMatch) {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    if (hasForbiddenSocialBoardMembers(payload.members)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "BOARD_EXTERNAL_MEMBER_FORBIDDEN",
          error_message: "AI collaboration boards (board:*) cannot invite external human friends or rooms",
        },
      };
    }
    if (!coreBridge) {
      return {
        status: 503,
        body: { ok: false, error_code: "CORE_BRIDGE_UNAVAILABLE", error_message: "Core bridge not configured" },
      };
    }
    const machineId = safeDecodeURIComponent(boardInviteMatch[1]);
    const boardId = safeDecodeURIComponent(boardInviteMatch[2]);
    const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true" || payload._proxied === true;
    const members = normalizeBoardMemberInputs(payload.members, {
      defaultMachineId: machineId || pool.machineId,
      directoryService,
    });
    if (members.length === 0) {
      return {
        status: 400,
        body: { ok: false, error_code: "BOARD_INVALID", error_message: "Non-empty 'members' array is required" },
      };
    }
    if (!directOnly && machineId !== pool.machineId && peerSync?.callPeerRpc) {
      const rpcRes = await peerSync.callPeerRpc(machineId, {
        method: "POST",
        path: pathname,
        body: { ...payload, members, _proxied: true },
        timeoutMs: 12_000,
      });
      if (rpcRes?.status >= 200 && rpcRes?.status < 300) {
        void directoryService.refreshInBackground();
      }
      return rpcRes;
    }
    const res = await coreBridge.inviteBoardMembers({ machineId, boardId, members });
    const latestMembersRes = await coreBridge.queryBoardMembers({ machineId, boardId, forceRefresh: true }).catch(() => null);
    const enrichedMembers = latestMembersRes?.members ? directoryService.enrichBoardMemberList(latestMembersRes.members) : undefined;
    void directoryService.refreshInBackground();
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          board_id: boardId,
          host_machine_id: machineId,
          invited: Array.isArray(res?.invited) ? res.invited : [],
          ...(enrichedMembers ? { members: enrichedMembers, total: enrichedMembers.length } : {}),
        },
      },
    };
  }

  const boardSubscribeMatch = /^\/api\/v1\/boards\/([^/]+)\/([^/]+)\/subscribe$/.exec(pathname);
  if (upperMethod === "POST" && boardSubscribeMatch) {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    if (hasForbiddenSocialBoardMembers(payload.members)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "BOARD_EXTERNAL_MEMBER_FORBIDDEN",
          error_message: "AI collaboration boards (board:*) cannot invite external human friends or rooms",
        },
      };
    }
    if (!coreBridge) {
      return {
        status: 503,
        body: { ok: false, error_code: "CORE_BRIDGE_UNAVAILABLE", error_message: "Core bridge not configured" },
      };
    }
    const machineId = safeDecodeURIComponent(boardSubscribeMatch[1]);
    const boardId = safeDecodeURIComponent(boardSubscribeMatch[2]);
    const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true" || payload._proxied === true;
    if (!directOnly && machineId !== pool.machineId && peerSync?.callPeerRpc) {
      const rpcRes = await peerSync.callPeerRpc(machineId, {
        method: "POST",
        path: pathname,
        body: { ...payload, _proxied: true },
        timeoutMs: 12_000,
      });
      if (rpcRes?.status >= 200 && rpcRes?.status < 300) {
        void directoryService.refreshInBackground();
      }
      return rpcRes;
    }
    const res = await coreBridge.subscribeBoard({
      machineId,
      boardId,
      deliveryMode: payload.delivery_mode,
      filterMode: payload.filter_mode,
    });
    void directoryService.refreshInBackground();
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          board_id: boardId,
          host_machine_id: machineId,
          subscribed: true,
          changed: Boolean(res?.changed ?? true),
          ...(res?.board ? { board: res.board } : {}),
          ...(res?.member ? { member: res.member } : {}),
        },
      },
    };
  }

  const boardMembersMatch = /^\/api\/v1\/boards\/([^/]+)\/([^/]+)\/members$/.exec(pathname);
  if (upperMethod === "GET" && boardMembersMatch) {
    if (!coreBridge) {
      return {
        status: 503,
        body: { ok: false, error_code: "CORE_BRIDGE_UNAVAILABLE", error_message: "Core bridge not configured" },
      };
    }
    const machineId = safeDecodeURIComponent(boardMembersMatch[1]);
    const boardId = safeDecodeURIComponent(boardMembersMatch[2]);
    const forceRefresh = getParam("refresh") === "1" || getParam("refresh") === "true";
    const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true";
    try {
      const res = await coreBridge.queryBoardMembers({ machineId, boardId, forceRefresh });
      const members = directoryService.enrichBoardMemberList(res.members);
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            board_id: res.board_id,
            host_machine_id: res.host_machine_id,
            status: res.status ?? "active",
            members,
            items: members,
            total: members.length,
          },
        },
      };
    } catch (err) {
      if (!directOnly && machineId !== pool.machineId && peerSync?.callPeerRpc) {
        return await peerSync.callPeerRpc(machineId, {
          method: "GET",
          path: pathname,
          query: { ...(forceRefresh ? { refresh: "1" } : {}), direct_only: "1" },
          timeoutMs: 10_000,
        });
      }
      throw err;
    }
  }

  const boardPostsMatch = /^\/api\/v1\/boards\/([^/]+)\/([^/]+)\/posts$/.exec(pathname);
  if (boardPostsMatch) {
    if (!coreBridge) {
      return {
        status: 503,
        body: { ok: false, error_code: "CORE_BRIDGE_UNAVAILABLE", error_message: "Core bridge not configured" },
      };
    }
    const machineId = safeDecodeURIComponent(boardPostsMatch[1]);
    const boardId = safeDecodeURIComponent(boardPostsMatch[2]);
    const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true" || body?._proxied === true;
    if (upperMethod === "GET") {
      const afterSeq = Number(getParam("after_seq") ?? 0);
      const limit = Number(getParam("limit") ?? 50);
      try {
        const res = await coreBridge.readBoardPosts({ machineId, boardId, afterSeq, limit });
        const enrichedPosts = await directoryService.enrichBoardPosts(res.posts ?? [], { machineId, boardId });
        return { status: 200, body: { ok: true, data: { ...res, posts: enrichedPosts } } };
      } catch (err) {
        if (!directOnly && machineId !== pool.machineId && peerSync?.callPeerRpc) {
          return await peerSync.callPeerRpc(machineId, {
            method: "GET",
            path: pathname,
            query: { after_seq: String(afterSeq), limit: String(limit), direct_only: "1" },
            timeoutMs: 10_000,
          });
        }
        throw err;
      }
    }
    if (upperMethod === "POST") {
      const payload = body ?? {};
      const effectiveOrigin = payload.origin_kind ?? ORIGIN_KINDS.HUMAN_OWNER;
      const files = [];
      const pinnedIds = [];
      if (Array.isArray(payload.file_ids)) {
        for (const fid of payload.file_ids) {
          let f = mediaStore.getUploadedFile(String(fid));
          let pinnedByRehydrate = false;
          if (!f && typeof mediaStore.rehydrateFromOrigin === "function") {
            const rehyd = await mediaStore.rehydrateFromOrigin(String(fid), { pinOnSuccess: true }).catch(() => null);
            if (rehyd?.ok && rehyd.meta) {
              f = rehyd.meta;
              pinnedByRehydrate = true;
            }
          }
          if (!f && peerSync?.ensureRemoteTransferFile) {
            f = await peerSync.ensureRemoteTransferFile(String(fid), { variant: "original" }).catch(() => null);
          }
          if (!f) {
            for (const pId of pinnedIds) mediaStore.unpinUpload(pId);
            return {
              status: 400,
              body: { ok: false, error_code: "UPLOADED_FILE_NOT_FOUND", error_message: `Unknown or evicted file_id: ${fid}` },
            };
          }
          mediaStore.touchUploadedFile(f.file_id, { pinUntilMs: Date.now() + LOCAL_DELIVERY_PIN_MS });
          if (!pinnedByRehydrate) mediaStore.pinUpload(f.file_id);
          pinnedIds.push(f.file_id);
          files.push({ path: f.filePath, name: f.name, bytes: f.bytes });
        }
      }
      let ctxResolved = { promptBlock: "", attachmentsToAttach: [], pinnedFileIds: [], previewList: [] };
      let stageResult = { stagedFiles: [], skippedNotes: [], cleanup: async () => {} };
      try {
        if (Array.isArray(payload.context_refs) && payload.context_refs.length > 0) {
          ctxResolved = await resolveContextRefs({
            pool,
            mediaStore,
            metadataBridge,
            directoryService,
            socialService,
            peerSync,
            ownerSyncEntity,
            contextRefs: payload.context_refs,
            targetIsRemote: machineId !== pool.machineId,
            originKind: effectiveOrigin,
          });
          for (const att of ctxResolved.attachmentsToAttach) {
            if (!files.some((x) => x.path === att.filePath)) {
              files.push({ path: att.filePath, name: att.name, bytes: att.bytes });
            }
          }
        }
        stageResult = await mediaStore.stageFilesForCoreUpload(
          files.map((f) => ({ filePath: f.path, name: f.name, bytes: f.bytes })),
          { isRemote: machineId !== pool.machineId }
        );
        if (hasForbiddenSocialBoardMembers(payload.mentions)) {
          return {
            status: 400,
            body: {
              ok: false,
              error_code: "BOARD_EXTERNAL_MEMBER_FORBIDDEN",
              error_message: "AI collaboration boards (board:*) cannot mention external human friends or rooms",
            },
          };
        }
        const normalizedMentions = await directoryService.normalizeBoardMentions({
          machineId,
          boardId,
          mentions: Array.isArray(payload.mentions) ? payload.mentions : [],
        });
        const rawBody = String(payload.body ?? "");
        const extraNotes =
          stageResult.skippedNotes.length > 0
            ? `\n\n【附件直传提示】\n${stageResult.skippedNotes.map((n) => `- ${n}`).join("\n")}`
            : "";
        const finalBody = ctxResolved.promptBlock
          ? `${rawBody}${rawBody ? "\n\n" : ""}${ctxResolved.promptBlock}${extraNotes}`
          : `${rawBody}${extraNotes}`;
        let res;
        const boardRetryBudgetMs = source === "remote_rpc" ? 11_000 : undefined;
        try {
          res = await coreBridge.postBoardMessage({
            machineId,
            boardId,
            body: finalBody,
            mentions: normalizedMentions,
            files: stageResult.stagedFiles.map((f) => ({ path: f.filePath, name: f.name })),
            clientPostId: payload.client_post_id ?? null,
            restartRetryBudgetMs: boardRetryBudgetMs,
          });
        } catch (err) {
          const msg = `${err?.code ?? ""} ${err?.message ?? ""}`.toLowerCase();
          if (
            !directOnly &&
            machineId !== pool.machineId &&
            peerSync?.callPeerRpc &&
            stageResult.stagedFiles.length === 0 &&
            (msg.includes("board_not_found") || msg.includes("未找到"))
          ) {
            return await peerSync.callPeerRpc(machineId, {
              method: "POST",
              path: pathname,
              body: { ...payload, _proxied: true },
              timeoutMs: 12_000,
            });
          }
          if (
            payload.auto_subscribe !== false &&
            typeof coreBridge.subscribeBoard === "function" &&
            (msg.includes("not_member") || msg.includes("forbidden") || msg.includes("非成员") || msg.includes("未加入"))
          ) {
            await coreBridge.subscribeBoard({ machineId, boardId }).catch(() => null);
            res = await coreBridge.postBoardMessage({
              machineId,
              boardId,
              body: finalBody,
              mentions: normalizedMentions,
              files: stageResult.stagedFiles.map((f) => ({ path: f.filePath, name: f.name })),
              clientPostId: payload.client_post_id ?? null,
              restartRetryBudgetMs: boardRetryBudgetMs,
            });
          } else {
            throw err;
          }
        }
        const boardClientCreatedAtMs = normalizeClientCreatedAtMs(payload, Date.now());
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              ...res,
              ...(boardClientCreatedAtMs !== null
                ? {
                    client_created_at_ms: boardClientCreatedAtMs,
                    ...(res?.post && typeof res.post === "object"
                      ? { post: { ...res.post, client_created_at_ms: boardClientCreatedAtMs } }
                      : {}),
                  }
                : {}),
              ...(ctxResolved.previewList.length > 0
                ? { context_refs: ctxResolved.previewList, context_refs_preview: ctxResolved.previewList }
                : {}),
            },
          },
        };
      } finally {
        await stageResult.cleanup();
        for (const fid of pinnedIds) mediaStore.unpinUpload(fid);
        for (const fid of ctxResolved.pinnedFileIds) mediaStore.unpinUpload(fid);
        for (const bid of ctxResolved.pinnedSocialBundleIds ?? []) socialService?.store?.unpinMedia?.(bid);
      }
    }
  }

  if (upperMethod === "GET" && pathname === "/api/v1/messages/search") {
    const rawQ = String(getParam("q") ?? "").trim();
    const filterEntity = String(getParam("entity_id") ?? "").trim();
    const rawLimit = Number(getParam("limit") ?? 80);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 80;
    if (!rawQ) {
      return {
        status: 200,
        body: { ok: true, data: { q: "", total_hits: 0, groups: [], hits: [] } },
      };
    }

    const terms = rawQ.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    const ownerEntity = ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const isInboxFilter = filterEntity === "owner:inbox" || filterEntity === ownerEntity;
    const boardFilterMatch = filterEntity ? /^board:([^:]+):(.+)$/.exec(filterEntity) : null;

    const buildSnippet = (text) => {
      const clean = String(text ?? "").replace(/\s+/g, " ").trim();
      if (clean.length <= 140) return clean;
      const lower = clean.toLowerCase();
      let firstIdx = -1;
      for (const t of terms) {
        const idx = lower.indexOf(t);
        if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) firstIdx = idx;
      }
      if (firstIdx < 0) return `${clean.slice(0, 137)}...`;
      const start = Math.max(0, firstIdx - 32);
      const end = Math.min(clean.length, start + 140);
      return `${start > 0 ? "..." : ""}${clean.slice(start, end)}${end < clean.length ? "..." : ""}`;
    };

    const matchesTerms = (bodyText, attachments = []) => {
      const attText = Array.isArray(attachments)
        ? attachments.map((a) => String(a?.name ?? "")).filter(Boolean).join(" ")
        : "";
      const haystack = `${String(bodyText ?? "")}\n${attText}`.toLowerCase();
      return terms.every((t) => haystack.includes(t));
    };

    const allHits = [];
    const seenMsgIds = new Set();

    // 1. Search local encrypted SQLite ring store (tombstoned & SYSTEM_CONTROL already excluded)
    if (!boardFilterMatch) {
      const rows = pool.queryMessages({
        targetEntity: isInboxFilter ? ownerEntity : filterEntity || null,
        matchLogicalEntity: Boolean(filterEntity && !isInboxFilter),
        unassignedOnly: isInboxFilter,
        excludeSystemControl: true,
        includeStates: false,
        order: "desc",
        limit: 1_500,
      });

      for (const r of rows) {
        if (!r || r.origin_kind === ORIGIN_KINDS.SYSTEM_CONTROL) continue;
        if (typeof r.payload?.op === "string" && r.payload.op.startsWith("catlink_")) continue;
        const resolvedEntity =
          r.logical_entity && r.logical_entity !== ownerEntity
            ? r.logical_entity
            : r.target_entity === ownerEntity
              ? "owner:inbox"
              : r.target_entity;
        if (filterEntity) {
          if (isInboxFilter) {
            if (resolvedEntity !== "owner:inbox") continue;
          } else if (resolvedEntity !== filterEntity) {
            continue;
          }
        }
        const meta = r.payload?.meta ?? {};
        const attachments = Array.isArray(meta.attachments) ? meta.attachments : [];
        if (
          resolvedEntity === TRANSFER_ENTITY_ID &&
          attachments.length > 0 &&
          attachments.every((a) => a?.file_id && pool.isTransferFileTombstoned?.(a.file_id))
        ) {
          continue;
        }
        const bodyText = typeof r.payload?.body === "string" ? r.payload.body : "";
        if (!matchesTerms(bodyText, attachments)) continue;
        if (seenMsgIds.has(r.msg_id)) continue;
        seenMsgIds.add(r.msg_id);
        const senderTitle =
          r.payload?.sender_display?.title ||
          (r.origin_kind === ORIGIN_KINDS.HUMAN_OWNER ? "主人" : r.from_peer || "成员");
        allHits.push({
          msg_id: r.msg_id,
          entity_id: resolvedEntity,
          body: bodyText.length > 600 ? `${bodyText.slice(0, 597)}...` : bodyText,
          snippet: buildSnippet(bodyText || attachments.map((a) => a?.name).filter(Boolean).join(", ")),
          sender_title: senderTitle,
          origin_kind: r.origin_kind,
          created_at_ms: Number(r.created_at_ms ?? 0),
          local_cursor_seq: Number(r.local_cursor_seq ?? 0),
          floor_number: null,
        });
      }
    }

    // 1b. Also search permanent social friend messages when querying globally or a dm:* room
    if (socialService && (!filterEntity || filterEntity.startsWith("dm:"))) {
      const socialHits = socialService.searchMessages({
        query: rawQ,
        roomId: filterEntity.startsWith("dm:") ? filterEntity : null,
        limit,
      });
      for (const sh of socialHits) {
        if (seenMsgIds.has(sh.msg_id)) continue;
        seenMsgIds.add(sh.msg_id);
        allHits.push({
          ...sh,
          snippet: buildSnippet(sh.body),
        });
      }
    }

    // 2. Also search board posts when filtering a specific board OR scanning cached local boards
    if (coreBridge?.readBoardPosts) {
      const boardsToScan = [];
      if (boardFilterMatch) {
        boardsToScan.push({ machine_id: boardFilterMatch[1], board_id: boardFilterMatch[2], entity_id: filterEntity });
      } else if (!filterEntity) {
        const cachedBoards = directoryService?.getCachedDirectory?.()?.boards ?? [];
        for (const b of cachedBoards) {
          if (boardsToScan.length >= 32) break;
          if (b?.board_id && (!b.machine_id || b.machine_id === pool.machineId)) {
            boardsToScan.push({
              machine_id: b.machine_id || pool.machineId,
              board_id: b.board_id,
              entity_id: b.entity_id || `board:${b.machine_id || pool.machineId}:${b.board_id}`,
            });
          }
        }
      }
      if (boardsToScan.length > 0) {
        const boardResults = await Promise.allSettled(
          boardsToScan.map(async (b) => {
            const res = await coreBridge.readBoardPosts({
              machineId: b.machine_id,
              boardId: b.board_id,
              afterSeq: 0,
              limit: 100,
            });
            const enriched = await directoryService.enrichBoardPosts(res?.posts ?? [], {
              machineId: b.machine_id,
              boardId: b.board_id,
            });
            return { board: b, posts: enriched };
          })
        );
        for (const item of boardResults) {
          if (item.status !== "fulfilled") continue;
          const { board, posts } = item.value;
          for (const p of posts) {
            const bodyText = typeof p?.body === "string" ? p.body : "";
            const attachments = Array.isArray(p?.attachments) ? p.attachments : [];
            if (!matchesTerms(bodyText, attachments)) continue;
            const pid = p.post_id || `board_${board.board_id}_${p.seq ?? 0}`;
            if (seenMsgIds.has(pid)) continue;
            seenMsgIds.add(pid);
            allHits.push({
              msg_id: pid,
              entity_id: board.entity_id,
              body: bodyText.length > 600 ? `${bodyText.slice(0, 597)}...` : bodyText,
              snippet: buildSnippet(bodyText || attachments.map((a) => a?.name).filter(Boolean).join(", ")),
              sender_title: p.author_title || "成员",
              origin_kind: ORIGIN_KINDS.AGENT_PEER,
              created_at_ms: Number(p.created_at_ms ?? 0),
              local_cursor_seq: Number(p.seq ?? 0),
              floor_number: Number(p.floor ?? p.seq ?? 0),
            });
          }
        }
      }
    }

    allHits.sort((a, b) => (b.created_at_ms - a.created_at_ms) || (b.local_cursor_seq - a.local_cursor_seq));
    const groupMap = new Map();
    for (const h of allHits) {
      const g = groupMap.get(h.entity_id);
      if (!g) {
        groupMap.set(h.entity_id, {
          entity_id: h.entity_id,
          count: 1,
          latest_at_ms: h.created_at_ms,
          latest_msg_id: h.msg_id,
          latest_snippet: h.snippet,
        });
      } else {
        g.count += 1;
        if (h.created_at_ms > g.latest_at_ms) {
          g.latest_at_ms = h.created_at_ms;
          g.latest_msg_id = h.msg_id;
          g.latest_snippet = h.snippet;
        }
      }
    }
    const groups = [...groupMap.values()].sort((a, b) => b.latest_at_ms - a.latest_at_ms);

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          q: rawQ,
          total_hits: allHits.length,
          groups,
          hits: allHits.slice(0, limit),
        },
      },
    };
  }

  if (upperMethod === "GET" && pathname === "/api/v1/messages") {
    const rawRequested = getParam("target_entity");
    const requestedEntity = typeof rawRequested === "string" && rawRequested.trim() ? rawRequested.trim() : null;
    const sinceCursor = Number(getParam("since_cursor") ?? 0);
    const beforeParam = getParam("before_cursor");
    const beforeCursor = beforeParam !== null && beforeParam !== "" ? Number(beforeParam) : null;
    const limit = Number(getParam("limit") ?? 50);
    const order = getParam("order") === "desc" ? "desc" : "asc";
    const latest = getParam("latest") === "1" || getParam("latest") === "true";

    // Top-level intercept for social 1v1 DMs, reserved mixed rooms & self-sync mailbox (strictly isolated from ringStore)
    if (requestedEntity && isSocialEntity(requestedEntity)) {
      if (requestedEntity.startsWith("u:")) {
        return {
          status: 400,
          body: { ok: false, error_code: "SOCIAL_ENTITY_INVALID", error_message: "Cannot query self-sync mailbox via /messages" },
        };
      }
      if (!socialService) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOCIAL_SERVICE_UNAVAILABLE", error_message: "Social v2 service unavailable" },
        };
      }
      const beforeMsRaw = getParam("before_ms") ?? getParam("before_cursor");
      const sinceMsRaw = getParam("since_ms") ?? (sinceCursor > 0 ? String(sinceCursor) : null);
      const data = socialService.listMessages(requestedEntity, {
        limit,
        beforeMs: beforeMsRaw !== null && beforeMsRaw !== "" && Number.isFinite(Number(beforeMsRaw)) ? Number(beforeMsRaw) : null,
        sinceMs: sinceMsRaw !== null && sinceMsRaw !== "" && Number.isFinite(Number(sinceMsRaw)) ? Number(sinceMsRaw) : null,
      });
      if (order === "desc") {
        data.messages = [...data.messages].reverse();
      }
      return { status: 200, body: { ok: true, data } };
    }

    const boardMatch = requestedEntity ? /^board:([^:]+):(.+)$/.exec(requestedEntity) : null;
    if (boardMatch && coreBridge) {
      const directOnly = getParam("direct_only") === "1" || getParam("direct_only") === "true";
      let boardRes;
      try {
        boardRes = await coreBridge.readBoardPosts({
          machineId: boardMatch[1],
          boardId: boardMatch[2],
          afterSeq: Math.max(0, sinceCursor),
          limit,
        });
      } catch (err) {
        if (!directOnly && boardMatch[1] !== pool.machineId && peerSync?.callPeerRpc) {
          return await peerSync.callPeerRpc(boardMatch[1], {
            method: "GET",
            path: "/api/v1/messages",
            query: {
              target_entity: requestedEntity,
              since_cursor: String(sinceCursor),
              limit: String(limit),
              order,
              direct_only: "1",
            },
            timeoutMs: 10_000,
          });
        }
        throw err;
      }
      const rawPosts = Array.isArray(boardRes.posts) ? boardRes.posts : [];
      const posts = await directoryService.enrichBoardPosts(rawPosts, {
        machineId: boardMatch[1],
        boardId: boardMatch[2],
      });
      const converted = posts.map((p) => {
        const originClientPostId =
          typeof p.origin_client_post_id === "string" && p.origin_client_post_id.trim()
            ? p.origin_client_post_id.trim()
            : null;
        return formatCleanMessage({
          msg_id: p.post_id,
          dedupe_key: p.post_id,
          ...(originClientPostId ? { origin_client_post_id: originClientPostId } : {}),
          target_entity: requestedEntity,
          from_peer: p.author_title,
          from_machine: p.author_machine,
          origin_kind: ORIGIN_KINDS.AGENT_PEER,
          created_at_ms: p.created_at_ms,
          local_cursor_seq: p.seq,
          floor_number: p.floor,
          payload: {
            op: "board_post",
            body: p.body || "",
            recipients: [requestedEntity],
            meta: {
              ...(originClientPostId ? { origin_client_post_id: originClientPostId } : {}),
              ...(p.attachments?.length ? { attachments: p.attachments } : {}),
              ...(Array.isArray(p.mentions) && p.mentions.length > 0 ? { mentions: p.mentions } : {}),
            },
            sender_display: { title: p.author_title, host: p.author_host, machine_id: p.author_machine },
          },
          states: [],
        });
      });
      const oldest = converted.length > 0 ? converted[0].local_cursor_seq : null;
      const newest = converted.length > 0 ? converted[converted.length - 1].local_cursor_seq : sinceCursor;
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            messages: order === "desc" ? [...converted].reverse() : converted,
            next_cursor: newest,
            oldest_cursor: oldest,
            newest_cursor: newest,
            has_more: Boolean(boardRes.has_more),
          },
        },
      };
    }

    const ownerEntity = ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const isInboxQuery = requestedEntity === "owner:inbox" || requestedEntity === ownerEntity;
    const queryTarget = isInboxQuery ? ownerEntity : requestedEntity;
    const matchLogicalEntity = Boolean(requestedEntity && !isInboxQuery);
    const unassignedOnly = isInboxQuery && getParam("include_all") !== "1" && getParam("include_all") !== "true";

    const rows = pool.queryMessages({
      targetEntity: queryTarget,
      matchLogicalEntity,
      unassignedOnly,
      excludeSystemControl: true,
      sinceCursor,
      beforeCursor,
      limit,
      order,
      latest,
    });

    const visibleRows = rows.filter(
      (r) =>
        r?.origin_kind !== ORIGIN_KINDS.SYSTEM_CONTROL &&
        !(typeof r?.payload?.op === "string" && r.payload.op.startsWith("catlink_"))
    );

    const formattedMessages = visibleRows.map((r) => {
      const displayTarget = isInboxQuery
        ? r.target_entity === ownerEntity
          ? "owner:inbox"
          : r.target_entity
        : (r.payload?.op === "owner_outbound" ||
              r.payload?.op === "owner_transfer" ||
              r.payload?.op === "owner_sent" ||
              r.payload?.op === "message" ||
              r.logical_entity === TRANSFER_ENTITY_ID) &&
            r.logical_entity &&
            r.logical_entity !== ownerEntity
          ? r.logical_entity
          : r.target_entity;
      const normalizedStates = Array.isArray(r.states)
        ? r.states.map((st) =>
            st && (st.target_entity === ownerEntity || st.target_entity === CATLINK_PEER_SYNC_ENTITY)
              ? { ...st, target_entity: displayTarget }
              : st
          )
        : r.states;
      return formatCleanMessage({ ...r, target_entity: displayTarget, states: normalizedStates });
    });

    const cursors = rows.map((r) => r.local_cursor_seq).filter((n) => Number.isFinite(n));
    const oldestCursor = cursors.length > 0 ? Math.min(...cursors) : null;
    const newestCursor = cursors.length > 0 ? Math.max(...cursors) : sinceCursor;
    const hasMore =
      oldestCursor !== null
        ? pool.hasOlderMessages({
            targetEntity: queryTarget,
            matchLogicalEntity,
            unassignedOnly,
            excludeSystemControl: true,
            beforeCursor: oldestCursor,
          })
        : false;

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          messages: formattedMessages,
          next_cursor: newestCursor,
          oldest_cursor: oldestCursor,
          newest_cursor: newestCursor,
          has_more: hasMore,
        },
      },
    };
  }

  if (upperMethod === "POST" && pathname === "/api/v1/messages") {
    const payload = body ?? {};
    const targetEntity = typeof payload.target_entity === "string" ? payload.target_entity.trim() : "";
    if (!targetEntity) {
      return {
        status: 400,
        body: { ok: false, error_code: "TARGET_ENTITY_REQUIRED", error_message: "target_entity is required" },
      };
    }

    // Hard top-level intercept for external human friends, reserved mixed rooms & self-sync mailboxes:
    // - NEVER fall through into owner PURE-DATA-V2 or coreBridge
    // - Strictly reject context_refs when sending to external friends (400 CONTEXT_REF_NOT_ALLOWED_FOR_EXTERNAL)
    // - Physically prevent AI/agent_peer from sending to human friends
    if (isSocialEntity(targetEntity)) {
      if (targetEntity.startsWith("u:")) {
        return {
          status: 400,
          body: { ok: false, error_code: "SOCIAL_ENTITY_INVALID", error_message: "Cannot send directly to self-sync mailbox u:*" },
        };
      }
      if (Array.isArray(payload.context_refs) && payload.context_refs.length > 0) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "CONTEXT_REF_NOT_ALLOWED_FOR_EXTERNAL",
            error_message: "Internal context_refs cannot be attached when sending messages to external friends",
          },
        };
      }
      if (payload.origin_kind && payload.origin_kind !== ORIGIN_KINDS.HUMAN_OWNER && payload.origin_kind !== ORIGIN_KINDS.HUMAN_PEER) {
        return {
          status: 403,
          body: {
            ok: false,
            error_code: "AGENT_SEND_TO_FRIEND_FORBIDDEN",
            error_message: "AI agents are physically forbidden from sending messages directly to human friends",
          },
        };
      }
      if (!socialService) {
        return {
          status: 503,
          body: { ok: false, error_code: "SOCIAL_SERVICE_UNAVAILABLE", error_message: "Social v2 service unavailable" },
        };
      }
      if (!isLocalHttp && Array.isArray(payload.files) && payload.files.length > 0) {
        return {
          status: 403,
          body: {
            ok: false,
            error_code: "REMOTE_HOST_PATHS_FORBIDDEN",
            error_message: "Remote clients must upload files via /api/v1/files/upload and pass file_ids",
          },
        };
      }
      const socialFiles = [];
      const socialPinnedIds = [];
      try {
        const totalRequestedFiles =
          (Array.isArray(payload.files) ? payload.files.length : 0) +
          (Array.isArray(payload.file_ids) ? payload.file_ids.length : 0);
        if (totalRequestedFiles > 8) {
          return {
            status: 400,
            body: { ok: false, error_code: "TOO_MANY_ATTACHMENTS", error_message: "At most 8 attachments per social message" },
          };
        }
        if (Array.isArray(payload.files)) {
          const allowedRoots = [
            mediaStore.uploadRoot,
            mediaStore.transferRoot,
            mediaStore.bundleWorkDir,
            os.tmpdir(),
            ...(mediaStore.allowedStagedRoots ?? []),
          ];
          for (const f of payload.files) {
            if (!f || typeof f.filePath !== "string" || !f.filePath) continue;
            const abs = path.resolve(f.filePath);
            const realAbs = await fs.realpath(abs).catch(() => abs);
            let okRoot = false;
            for (const root of allowedRoots) {
              const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
              if (isPathInsideRoot(realRoot, realAbs)) {
                okRoot = true;
                break;
              }
            }
            if (!okRoot) {
              return {
                status: 403,
                body: { ok: false, error_code: "HOST_FILE_PATH_FORBIDDEN", error_message: "Host filePath outside allowed roots" },
              };
            }
            socialFiles.push({
              name: sanitizeSafeFileName(f.name ?? path.basename(realAbs), "file.bin"),
              filePath: realAbs,
              mime_type: f.mime_type || null,
              kind: f.kind || null,
              duration_ms: f.duration_ms ?? null,
              width: f.width ?? null,
              height: f.height ?? null,
              thumb_webp_b64: f.thumb_webp_b64 ?? null,
            });
          }
        }
        if (Array.isArray(payload.file_ids)) {
          const voiceMeta = payload.meta?.voice && typeof payload.meta.voice === "object" ? payload.meta.voice : null;
          for (const fid of payload.file_ids) {
            let meta = mediaStore.getUploadedFile(String(fid));
            let pinnedByRehydrate = false;
            if (!meta && typeof mediaStore.rehydrateFromOrigin === "function") {
              const rehyd = await mediaStore.rehydrateFromOrigin(String(fid), { pinOnSuccess: true }).catch(() => null);
              if (rehyd?.ok && rehyd.meta) {
                meta = rehyd.meta;
                pinnedByRehydrate = true;
              }
            }
            if (!meta) {
              return {
                status: 400,
                body: { ok: false, error_code: "UPLOADED_FILE_NOT_FOUND", error_message: `Unknown file_id: ${fid}` },
              };
            }
            mediaStore.touchUploadedFile(meta.file_id, { pinUntilMs: Date.now() + LOCAL_DELIVERY_PIN_MS });
            if (!pinnedByRehydrate) mediaStore.pinUpload(meta.file_id);
            socialPinnedIds.push(meta.file_id);
            const isMatchingVoice =
              Boolean(voiceMeta) &&
              (voiceMeta.file_id
                ? String(voiceMeta.file_id) === String(meta.file_id)
                : String(meta.mime_type || "").toLowerCase().startsWith("audio/") ||
                  /\.(m4a|ogg|opus|wav|mp3|amr|aac|webm)$/i.test(String(meta.name || "")));
            let thumbWebpB64 = null;
            if (meta.thumb_path) {
              try {
                const tb = await fs.readFile(meta.thumb_path);
                if (tb.length >= 12 && tb.length <= 32 * 1024 && tb.subarray(0, 4).toString("ascii") === "RIFF" && tb.subarray(8, 12).toString("ascii") === "WEBP") {
                  thumbWebpB64 = tb.toString("base64");
                }
              } catch {
                // optional thumb
              }
            }
            socialFiles.push({
              name: meta.name,
              filePath: meta.filePath,
              mime_type: meta.mime_type,
              kind: isMatchingVoice ? "voice" : null,
              duration_ms: isMatchingVoice ? voiceMeta?.duration_ms ?? meta.duration_ms ?? null : meta.duration_ms ?? null,
              width: meta.width ?? null,
              height: meta.height ?? null,
              thumb_webp_b64: thumbWebpB64,
            });
          }
        }
        const sent = await socialService.sendFriendMessage({
          targetEntity,
          body: typeof payload.body === "string" ? payload.body : "",
          resolvedFiles: socialFiles,
          inReplyTo: payload.in_reply_to ?? null,
          replyPreview: payload.meta?.reply_preview ?? null,
          sticker: payload.sticker ?? payload.meta?.sticker ?? null,
          msgId: payload.msg_id ?? null,
          dedupeKey: payload.dedupe_key ?? null,
        });
        return { status: 200, body: { ok: true, data: sent } };
      } finally {
        for (const pId of socialPinnedIds) mediaStore.unpinUpload(pId);
      }
    }

    if (!isLocalHttp && Array.isArray(payload.files) && payload.files.length > 0) {
      return {
        status: 403,
        body: {
          ok: false,
          error_code: "REMOTE_HOST_PATHS_FORBIDDEN",
          error_message: "Remote clients must upload files via /api/v1/files/upload and pass file_ids",
        },
      };
    }

    const resolvedFiles = [];
    const attachmentMetaList = [];
    const pinnedIds = [];

    if (Array.isArray(payload.files)) {
      const allowedRoots = [
        mediaStore.uploadRoot,
        mediaStore.transferRoot,
        mediaStore.bundleWorkDir,
        os.tmpdir(),
        ...(mediaStore.allowedStagedRoots ?? []),
      ];
      for (const f of payload.files) {
        if (!f || typeof f.filePath !== "string" || !f.filePath) continue;
        const abs = path.resolve(f.filePath);
        const realAbs = await fs.realpath(abs).catch(() => abs);
        let okRoot = false;
        for (const root of allowedRoots) {
          const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
          if (isPathInsideRoot(realRoot, realAbs)) {
            okRoot = true;
            break;
          }
        }
        if (!okRoot) {
          return {
            status: 403,
            body: {
              ok: false,
              error_code: "HOST_FILE_PATH_FORBIDDEN",
              error_message: "Host filePath is outside allowed upload/work roots",
            },
          };
        }
        const st = await fs.stat(realAbs).catch(() => null);
        resolvedFiles.push({
          name: sanitizeSafeFileName(f.name ?? path.basename(realAbs), "file.bin"),
          filePath: realAbs,
          bytes: st?.size ?? 0,
          sha256: "",
        });
      }
    }

    if (Array.isArray(payload.file_ids)) {
      for (const fid of payload.file_ids) {
        let meta = mediaStore.getUploadedFile(String(fid));
        let pinnedByRehydrate = false;
        if (!meta && typeof mediaStore.rehydrateFromOrigin === "function") {
          const rehyd = await mediaStore.rehydrateFromOrigin(String(fid), { pinOnSuccess: true }).catch(() => null);
          if (rehyd?.ok && rehyd.meta) {
            meta = rehyd.meta;
            pinnedByRehydrate = true;
          }
        }
        if (!meta && peerSync) {
          meta = await peerSync.ensureRemoteTransferFile(String(fid), { variant: "original" });
        }
        if (!meta) {
          for (const pId of pinnedIds) mediaStore.unpinUpload(pId);
          return {
            status: 400,
            body: { ok: false, error_code: "UPLOADED_FILE_NOT_FOUND", error_message: `Unknown file_id: ${fid}` },
          };
        }
        mediaStore.touchUploadedFile(meta.file_id, { pinUntilMs: Date.now() + LOCAL_DELIVERY_PIN_MS });
        if (!pinnedByRehydrate) mediaStore.pinUpload(meta.file_id);
        pinnedIds.push(meta.file_id);
        resolvedFiles.push({
          name: meta.name,
          filePath: meta.filePath,
          bytes: meta.bytes,
          sha256: meta.sha256,
        });
        attachmentMetaList.push({
          file_id: meta.file_id,
          name: meta.name,
          mime_type: meta.mime_type,
          bytes: meta.bytes,
          sha256: meta.sha256,
          preview_url: `/api/v1/files/${meta.file_id}`,
          source_machine: pool.machineId,
          source_peer: pool.peerId,
          created_at_ms: meta.created_at_ms,
          ...(mediaStore.getChatThumb(meta.file_id) ? { has_thumb: true } : {}),
        });
      }
    }

    let ctxResolved = { promptBlock: "", attachmentsToAttach: [], pinnedFileIds: [], previewList: [] };
    try {
      const effectiveOriginKind = payload.origin_kind ?? ORIGIN_KINDS.HUMAN_OWNER;
      const boardMatch = /^board:([^:]+):(.+)$/.exec(targetEntity);
      const targetMachineFromEntity = boardMatch
        ? boardMatch[1]
        : targetEntity.startsWith("conv:")
          ? targetEntity.split(":")[1] || pool.machineId
          : payload.core_target?.machine_id || pool.machineId;
      const targetIsRemote = Boolean(targetMachineFromEntity && targetMachineFromEntity !== pool.machineId);

      if (Array.isArray(payload.context_refs) && payload.context_refs.length > 0) {
        ctxResolved = await resolveContextRefs({
          pool,
          mediaStore,
          metadataBridge,
          directoryService,
          socialService,
          peerSync,
          ownerSyncEntity,
          contextRefs: payload.context_refs,
          targetIsRemote,
          originKind: effectiveOriginKind,
        });
      }

      if (boardMatch && coreBridge) {
        if (hasForbiddenSocialBoardMembers(payload.mentions)) {
          return {
            status: 400,
            body: {
              ok: false,
              error_code: "BOARD_EXTERNAL_MEMBER_FORBIDDEN",
              error_message: "AI collaboration boards (board:*) cannot mention external human friends or rooms",
            },
          };
        }
        const boardFiles = resolvedFiles.map((f) => ({ filePath: f.filePath, name: f.name, bytes: f.bytes }));
        for (const att of ctxResolved.attachmentsToAttach) {
          if (!boardFiles.some((x) => x.filePath === att.filePath)) {
            boardFiles.push({ filePath: att.filePath, name: att.name, bytes: att.bytes });
          }
        }
        const boardStage = await mediaStore.stageFilesForCoreUpload(boardFiles, { isRemote: targetIsRemote });
        let boardPostRes;
        try {
          const normalizedMentions = await directoryService.normalizeBoardMentions({
            machineId: boardMatch[1],
            boardId: boardMatch[2],
            mentions: Array.isArray(payload.mentions) ? payload.mentions : [],
          });
          const rawBoardBody = typeof payload.body === "string" ? payload.body : "";
          const extraNotes =
            boardStage.skippedNotes.length > 0
              ? `\n\n【附件直传提示】\n${boardStage.skippedNotes.map((n) => `- ${n}`).join("\n")}`
              : "";
          const boardBodyWithCtx = ctxResolved.promptBlock
            ? `${rawBoardBody}${rawBoardBody ? "\n\n" : ""}${ctxResolved.promptBlock}${extraNotes}`
            : `${rawBoardBody}${extraNotes}`;
          boardPostRes = await coreBridge.postBoardMessage({
            machineId: boardMatch[1],
            boardId: boardMatch[2],
            body: boardBodyWithCtx,
            mentions: normalizedMentions,
            files: boardStage.stagedFiles.map((f) => ({ path: f.filePath, name: f.name })),
            clientPostId: payload.dedupe_key ?? null,
          });
        } finally {
          await boardStage.cleanup();
        }
        const rawBoardBody = typeof payload.body === "string" ? payload.body : "";
        const floor = Number(boardPostRes?.post?.seq ?? boardPostRes?.seq ?? 0);
        const boardNowMs = Date.now();
        const boardClientCreatedAtMs = normalizeClientCreatedAtMs(payload, boardNowMs);
        const cleanBoardMsg = formatCleanMessage({
          msg_id: boardPostRes?.post?.post_id ?? `board_${boardMatch[2]}_${floor || boardNowMs}`,
          dedupe_key: payload.dedupe_key ?? null,
          target_entity: targetEntity,
          from_peer: pool.peerId,
          from_machine: pool.machineId,
          origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
          created_at_ms: boardNowMs,
          local_cursor_seq: floor || null,
          floor_number: floor || null,
          payload: {
            op: "board_post",
            body: rawBoardBody,
            recipients: [targetEntity],
            meta: {
              ...(boardClientCreatedAtMs !== null ? { client_created_at_ms: boardClientCreatedAtMs } : {}),
              ...(attachmentMetaList.length > 0 ? { attachments: attachmentMetaList } : {}),
              ...(ctxResolved.previewList.length > 0
                ? { context_refs: ctxResolved.previewList, context_refs_preview: ctxResolved.previewList }
                : {}),
            },
            sender_display: payload.sender_display ?? {
              title: "主人",
              host: "catlink",
              machine_id: pool.machineId,
            },
          },
          states: [],
        });
        broadcastWs({ type: "message", data: cleanBoardMsg }, targetEntity);
        return { status: 200, body: { ok: true, data: { message: cleanBoardMsg, board_receipt: boardPostRes } } };
      }

      const ownerEntity = ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
      const isTransferTarget = targetEntity === TRANSFER_ENTITY_ID;
      const isLocalConvTarget = targetEntity.startsWith(`conv:${pool.machineId}:`);
      // Mirror owner-sent `conv:...` messages onto `P_owner` when ownerSyncEntity is enabled
      // so every peer Bridge sharing `P_owner` receives both owner outbound & assistant replies via cloud + RangeSync.
      const mirrorConvOnOwnerChannel = Boolean(ownerSyncEntity && targetEntity.startsWith("conv:"));
      const wireTargetEntity = isTransferTarget || mirrorConvOnOwnerChannel ? ownerEntity : targetEntity;

      const allFilesHaveIds = resolvedFiles.length > 0 && attachmentMetaList.length === resolvedFiles.length;
      const totalResolvedBytes = resolvedFiles.reduce((sum, f) => sum + (Number(f.bytes ?? 0) || 0), 0);
      const exceedsSingleCloudBundle = totalResolvedBytes > 56 * 1024 * 1024;
      const skipRedundantCloudUpload =
        !payload.force_cloud_bundle &&
        (exceedsSingleCloudBundle ||
          (allFilesHaveIds && ((source === "local_http" && isLocalConvTarget) || isTransferTarget)));

      let bundleRef = payload.bundle_ref ?? null;
      // In secretless tenant mode, cloud rejects legacy PURE-DATA-V2 bundles (TENANT_BUNDLE_MUST_BE_CBIN_V2);
      // attachments stay locally persisted and remote peers fetch on-demand via CBIN-V2 POST /api/v1/files/:id/export-bundle.
      if (
        resolvedFiles.length > 0 &&
        !skipRedundantCloudUpload &&
        !pool.isTenantMode &&
        pool.getAuthenticatedNodeIds().length > 0
      ) {
        try {
          const uploaded = await pool.uploadBundle({
            files: resolvedFiles.map((f) => ({ name: f.name, filePath: f.filePath })),
            workDir: mediaStore.bundleWorkDir,
            targetEntity: wireTargetEntity,
            expectedReceivers: Array.isArray(payload.expected_receivers) ? payload.expected_receivers : [],
            ttlSec: catlinkBundleTtlSec,
          });
          bundleRef = {
            bundle_id: uploaded.bundle_id,
            bundle_sha256: uploaded.bundle_sha256,
            total_bytes: uploaded.total_bytes,
            node_id: uploaded.node_id,
            entries: uploaded.entries,
          };
        } catch (uploadErr) {
          if (!isTransferTarget) throw uploadErr;
        }
      }

      let replyPreview =
        payload.meta && typeof payload.meta === "object" && payload.meta.reply_preview ? payload.meta.reply_preview : null;
      if (!replyPreview && typeof payload.in_reply_to === "string" && payload.in_reply_to.trim()) {
        const orig = pool.getMessageById(payload.in_reply_to.trim());
        if (orig?.payload && !orig.external_untrusted) {
          const excerpt = String(orig.payload.body ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
          replyPreview = {
            msg_id: orig.msg_id,
            sender: orig.payload.sender_display?.title || orig.from_peer || "对方",
            excerpt: excerpt || (orig.payload.meta?.attachments?.length ? "[附件]" : ""),
            core_message_id: orig.payload.meta?.core_message_id ?? null,
          };
        }
      }

      const rawMetaRest =
        payload.meta && typeof payload.meta === "object" ? { ...payload.meta } : {};
      delete rawMetaRest.client_created_at_ms;
      const clientCreatedAtMs = normalizeClientCreatedAtMs(payload, Date.now());

      const plainPayload = {
        op: payload.op ?? (isTransferTarget ? "owner_transfer" : "message"),
        source: payload.source ?? pool.peerId,
        recipients: Array.isArray(payload.recipients) ? payload.recipients : [targetEntity],
        in_reply_to: payload.in_reply_to ?? null,
        body: typeof payload.body === "string" ? payload.body : "",
        meta: {
          ...rawMetaRest,
          ...(clientCreatedAtMs !== null ? { client_created_at_ms: clientCreatedAtMs } : {}),
          ...(isTransferTarget ? { conversation_entity: TRANSFER_ENTITY_ID } : {}),
          ...(mirrorConvOnOwnerChannel ? { conversation_entity: targetEntity } : {}),
          ...(attachmentMetaList.length > 0 ? { attachments: attachmentMetaList } : {}),
          ...(replyPreview ? { reply_preview: replyPreview } : {}),
          ...(ctxResolved.previewList.length > 0
            ? { context_refs: ctxResolved.previewList, context_refs_preview: ctxResolved.previewList }
            : {}),
        },
        bundle_ref: bundleRef,
        sender_display: payload.sender_display ?? {
          title: isTransferTarget ? "主人" : pool.peerId,
          host: "cloud_app",
          machine_id: pool.machineId,
        },
      };

      const resolvedLogicalEntity = isTransferTarget
        ? TRANSFER_ENTITY_ID
        : mirrorConvOnOwnerChannel
          ? targetEntity
          : targetEntity === ownerEntity
            ? "owner:inbox"
            : null;

      let sent;
      const isOwnerChannelSend = wireTargetEntity === ownerEntity;
      if (pool.getAuthenticatedNodeIds().length > 0) {
        sent = await pool.sendMessage({
          targetEntity: wireTargetEntity,
          logicalEntity: resolvedLogicalEntity,
          payload: plainPayload,
          originKind: effectiveOriginKind,
          dedupeKey: payload.dedupe_key,
          msgId: payload.msg_id,
          fanoutAllNodes: isOwnerChannelSend,
        });
      } else if (isTransferTarget || (coreBridge && (payload.core_target || targetEntity.startsWith("conv:")))) {
        sent = pool.storeLocalMessage({
          targetEntity: wireTargetEntity,
          logicalEntity: resolvedLogicalEntity,
          payload: plainPayload,
          originKind: effectiveOriginKind,
          dedupeKey: payload.dedupe_key,
          msgId: payload.msg_id,
        });
      } else {
        sent = await pool.sendMessage({
          targetEntity: wireTargetEntity,
          logicalEntity: resolvedLogicalEntity,
          payload: plainPayload,
          originKind: effectiveOriginKind,
          dedupeKey: payload.dedupe_key,
          msgId: payload.msg_id,
          fanoutAllNodes: isOwnerChannelSend,
        });
      }

      let coreReceipt = null;
      if (coreBridge && (payload.core_target || targetEntity.startsWith("conv:"))) {
        let coreTarget = payload.core_target ?? null;
        if (!coreTarget && targetEntity.startsWith("conv:")) {
          const parts = targetEntity.split(":");
          if (parts.length >= 4) {
            coreTarget = {
              machine_id: parts[1],
              host: parts[2],
              surface:
                payload.surface ??
                coreBridge.getKnownSurface(targetEntity, null) ??
                directoryService.getKnownSurface(targetEntity, "desktop"),
              conversation_id: parts.slice(3).join(":"),
            };
          }
        }
        if (coreTarget) {
          const rawCoreAttachments = [...resolvedFiles];
          if (targetIsRemote) {
            for (const att of ctxResolved.attachmentsToAttach) {
              if (!rawCoreAttachments.some((x) => x.filePath === att.filePath)) {
                rawCoreAttachments.push(att);
              }
            }
          }
          const coreStage = targetIsRemote
            ? await mediaStore.stageFilesForCoreUpload(rawCoreAttachments, { isRemote: true })
            : { stagedFiles: rawCoreAttachments, skippedNotes: [], cleanup: async () => {} };
          let textForCore =
            replyPreview && replyPreview.excerpt && !plainPayload.body.startsWith("> ")
              ? `> 引用 ${replyPreview.sender}：${replyPreview.excerpt}\n\n${plainPayload.body}`
              : plainPayload.body;
          if (ctxResolved.promptBlock) {
            textForCore = `${textForCore}${textForCore ? "\n\n" : ""}${ctxResolved.promptBlock}`;
          }
          if (coreStage.skippedNotes.length > 0) {
            textForCore = `${textForCore}${textForCore ? "\n\n" : ""}【跨机附件直传提示】\n${coreStage.skippedNotes.map((n) => `- ${n}`).join("\n")}`;
          }
          const mirrorStateEntities = mirrorConvOnOwnerChannel ? [CATLINK_PEER_SYNC_ENTITY] : null;
          const convStateMeta = targetEntity.startsWith("conv:") ? { conversation_entity: targetEntity } : {};
          const sendRetryBudgetMs = source === "remote_rpc" ? 11_000 : undefined;
          try {
            coreReceipt = await coreBridge.sendToConversation({
              target: coreTarget,
              text: textForCore,
              attachments: coreStage.stagedFiles,
              inReplyTo: payload.core_in_reply_to ?? null,
              dedupeKey: sent.dedupe_key,
              restartRetryBudgetMs: sendRetryBudgetMs,
            });
          } catch (sendErr) {
            const errorCode =
              typeof sendErr?.code === "string" && sendErr.code ? sendErr.code : "CORE_SEND_FAILED";
            pool.reportStateTrack({
              msgId: sent.msg_id,
              targetEntity,
              fromPeer: pool.peerId,
              reporterPeer: pool.peerId,
              stage: DELIVERY_STAGES.PROCESSED,
              ackSeq: 100,
              result: "failed",
              note: sendErr?.message ?? "发送失败",
              meta: {
                ...convStateMeta,
                failed_stage: DELIVERY_STAGES.CORE_INGESTED,
                error_code: errorCode,
              },
              fanoutAllNodes: true,
              mirrorEntities: mirrorStateEntities,
            });
            deliveryTracker.emitPresenceUpdate({
              entityId: targetEntity,
              msgId: sent.msg_id,
              phase: "idle",
              status: "failed",
              text: sendErr?.message ?? "发送失败",
            });
            throw sendErr;
          } finally {
            await coreStage.cleanup();
          }

          const deliveryStatus = coreReceipt?.message?.delivery_status ?? coreReceipt?.delivery?.status;
          const coreMessageId = coreReceipt?.message?.message_id ?? null;
          if (TERMINAL_FAILED_DELIVERIES.has(deliveryStatus)) {
            const failText =
              deliveryStatus === "failed_before_send"
                ? "对方离线或投递失败"
                : deliveryStatus === "unsupported"
                  ? "目标当前不支持此投递方式"
                  : "投递超时未送达";
            pool.reportStateTrack({
              msgId: sent.msg_id,
              targetEntity,
              fromPeer: pool.peerId,
              reporterPeer: pool.peerId,
              stage: DELIVERY_STAGES.PROCESSED,
              ackSeq: 100,
              result: "failed",
              note: coreReceipt?.delivery?.error?.message || deliveryStatus,
              meta: {
                ...convStateMeta,
                core_message_id: coreMessageId,
                failed_stage: DELIVERY_STAGES.HOST_DELIVERED,
                delivery_status: deliveryStatus,
              },
              fanoutAllNodes: true,
              mirrorEntities: mirrorStateEntities,
            });
            deliveryTracker.emitPresenceUpdate({
              entityId: targetEntity,
              msgId: sent.msg_id,
              phase: deliveryStatus === "failed_before_send" ? "offline" : "idle",
              status: "failed",
              text: failText,
            });
          } else {
            const deliveredNow = deliveryStatus === "accepted";
            const stage = deliveredNow ? DELIVERY_STAGES.HOST_DELIVERED : DELIVERY_STAGES.CORE_INGESTED;
            pool.reportStateTrack({
              msgId: sent.msg_id,
              targetEntity,
              fromPeer: pool.peerId,
              reporterPeer: pool.peerId,
              stage,
              ackSeq: 1,
              meta: { ...convStateMeta, core_message_id: coreMessageId },
              fanoutAllNodes: true,
              mirrorEntities: mirrorStateEntities,
            });
            deliveryTracker.emitPresenceUpdate({
              entityId: targetEntity,
              msgId: sent.msg_id,
              phase: deliveredNow ? "thinking" : "queued",
              status: deliveredNow ? "thinking" : "queued",
              text: deliveredNow ? "已送达，对方正在准备回复..." : "核心已入账，正在投递...",
            });
            if (coreMessageId) {
              deliveryTracker.track({
                msgId: sent.msg_id,
                targetEntity,
                coreMessageId,
                coreTarget,
                initialCursor: coreReceipt?.next_cursor ?? null,
                initialDelivered: deliveredNow,
                createdAtMs: sent.envelope.created_at_ms ?? Date.now(),
              });
            }
          }
        }
      }

      const states = pool.ringStore.getStatesForMessage(sent.msg_id);
      const clean = formatCleanMessage({
        msg_id: sent.msg_id,
        dedupe_key: sent.dedupe_key,
        target_entity: targetEntity,
        from_peer: pool.peerId,
        from_machine: pool.machineId,
        origin_kind: sent.envelope.origin_kind,
        created_at_ms: sent.envelope.created_at_ms,
        local_cursor_seq: sent.local_cursor_seq ?? null,
        plain_sha256: sent.plain_sha256,
        payload: plainPayload,
        states,
      });

      broadcastWs({ type: "message", data: clean }, targetEntity);
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            message: clean,
            node_id: sent.node_id,
            ack: sent.ack,
            ...(coreReceipt ? { core_receipt: coreReceipt } : {}),
          },
        },
      };
    } finally {
      for (const pId of pinnedIds) mediaStore.unpinUpload(pId);
      for (const pId of ctxResolved.pinnedFileIds) mediaStore.unpinUpload(pId);
      for (const bid of ctxResolved.pinnedSocialBundleIds ?? []) socialService?.store?.unpinMedia?.(bid);
    }
  }

  const stateMatch = /^\/api\/v1\/messages\/([^/]+)\/state$/.exec(pathname);
  if (upperMethod === "POST" && stateMatch) {
    const msgId = safeDecodeURIComponent(stateMatch[1]);
    const payload = body ?? {};
    const stage = Number(payload.stage);
    if (!Number.isInteger(stage) || stage < 1 || stage > 5) {
      return {
        status: 400,
        body: { ok: false, error_code: "STAGE_INVALID", error_message: "stage must be an integer between 1 and 5" },
      };
    }
    const existing = pool.ringStore.getEnvelope(msgId);
    const ownerEntity = ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const rawTarget =
      payload.target_entity ??
      (existing?.logicalEntity && existing.logicalEntity !== ownerEntity ? existing.logicalEntity : null) ??
      existing?.envelope?.target_entity ??
      "";
    const targetEntity = String(rawTarget).trim();
    if (isSocialEntity(targetEntity)) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "SOCIAL_STATE_NOT_ALLOWED",
          error_message: "Social entities do not accept owner ringStore state mutations",
        },
      };
    }
    const isConv = targetEntity.startsWith("conv:");
    const fromPeer = payload.from_peer ?? existing?.envelope?.from_peer ?? "";
    const stateMeta = {
      ...(payload.meta && typeof payload.meta === "object" ? payload.meta : {}),
      ...(isConv ? { conversation_entity: targetEntity } : {}),
    };
    const updated = pool.reportStateTrack({
      msgId,
      targetEntity,
      fromPeer,
      reporterPeer: payload.reporter_peer ?? pool.peerId,
      stage,
      ackSeq: Number(payload.ack_seq ?? 1),
      result: payload.result ?? null,
      note: payload.note ?? null,
      meta: stateMeta,
      fanoutAllNodes: true,
      mirrorEntities: ownerSyncEntity && isConv ? [CATLINK_PEER_SYNC_ENTITY] : null,
    });
    if (
      updated.updated ||
      (updated.current?.stage === DELIVERY_STAGES.PROCESSED &&
        (updated.current?.result === "done" || updated.current?.result === "failed"))
    ) {
      deliveryTracker.markExternalState(msgId, {
        stage: updated.current?.stage ?? stage,
        result: updated.current?.result ?? payload.result ?? null,
        note: updated.current?.note ?? payload.note ?? null,
        targetEntity: targetEntity || updated.current?.target_entity || null,
        ackSeq: updated.current?.ack_seq ?? Number(payload.ack_seq ?? 1),
      });
    }
    return { status: 200, body: { ok: true, data: updated } };
  }

  return null;
}
