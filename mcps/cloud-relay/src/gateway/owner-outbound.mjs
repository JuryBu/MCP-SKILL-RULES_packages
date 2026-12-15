import crypto from "node:crypto";
import { ORIGIN_KINDS } from "../protocol.mjs";
import { CATLINK_OWNER_ENTITY } from "../catlink-rpc.mjs";
import { normalizeMetadataHost } from "../catlink-metadata-bridge.mjs";
import {
  CHATABLE_HOSTS,
  extractBearerToken,
  formatCleanMessage,
  isLoopbackRemoteAddress,
  readJsonBody,
  timingSafeTokenEqual,
  writeJson,
} from "./http-utils.mjs";

/**
 * Loopback-only internal bridge accepting outbound notifications/replies from `communication-core`
 * (`POST /internal/owner-outbound` & `GET /internal/owner-outbound/:deliveryId`).
 */
export class CatLinkOwnerOutboundBridge {
  #pool;
  #mediaStore;
  #deliveryTracker;
  #broadcastWs;
  #internalToken;
  #ownerSyncEntity;
  #bundleWorkDir;
  #catlinkBundleTtlSec;
  #inflightDeliveries = new Map();

  constructor({
    pool,
    mediaStore,
    deliveryTracker,
    broadcastWs,
    internalToken = null,
    ownerSyncEntity = null,
    bundleWorkDir,
    catlinkBundleTtlSec,
  }) {
    this.#pool = pool;
    this.#mediaStore = mediaStore;
    this.#deliveryTracker = deliveryTracker;
    this.#broadcastWs = broadcastWs;
    this.#internalToken = internalToken;
    this.#ownerSyncEntity = ownerSyncEntity;
    this.#bundleWorkDir = bundleWorkDir;
    this.#catlinkBundleTtlSec = catlinkBundleTtlSec;
  }

  #getReceipt(deliveryId) {
    return this.#pool.ringStore.getOutboundReceipt(deliveryId);
  }

  #saveReceipt(deliveryId, receiptObj, routeKey = null) {
    return this.#pool.ringStore.saveOutboundReceipt(deliveryId, receiptObj, { routeKey });
  }

  #checkAuth(req, res) {
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      writeJson(res, 403, { ok: false, error_code: "LOOPBACK_ONLY", error_message: "Internal endpoint is loopback only" });
      return false;
    }
    if (!this.#internalToken) {
      writeJson(res, 503, {
        ok: false,
        error_code: "INTERNAL_BRIDGE_UNCONFIGURED",
        error_message: "Internal owner-outbound token is not configured",
      });
      return false;
    }
    const token = extractBearerToken(req, null, { allowQueryToken: false });
    if (!timingSafeTokenEqual(token, this.#internalToken)) {
      writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Invalid internal Bearer token" });
      return false;
    }
    return true;
  }

  async handlePost(req, res) {
    if (!this.#checkAuth(req, res)) return;

    const body = await readJsonBody(req);
    const deliveryId = typeof body.delivery_id === "string" ? body.delivery_id.trim() : "";
    const messageId = typeof body.message_id === "string" ? body.message_id.trim() : "";
    if (!deliveryId || !messageId || typeof body.text !== "string") {
      writeJson(res, 400, {
        ok: false,
        error_code: "OWNER_OUTBOUND_INVALID",
        error_message: "message_id, delivery_id, and text are required",
      });
      return;
    }

    const existing = this.#getReceipt(deliveryId);
    if (existing) {
      writeJson(res, 200, existing);
      return;
    }

    if (this.#inflightDeliveries.has(deliveryId)) {
      const sharedReceipt = await this.#inflightDeliveries.get(deliveryId);
      writeJson(res, 200, sharedReceipt);
      return;
    }

    const task = this.#processOutbound({ deliveryId, messageId, body });
    this.#inflightDeliveries.set(deliveryId, task);
    try {
      const receiptObj = await task;
      writeJson(res, 200, receiptObj);
    } finally {
      this.#inflightDeliveries.delete(deliveryId);
    }
  }

  handleGet(req, res, deliveryId) {
    if (!this.#checkAuth(req, res)) return;
    const existing = this.#getReceipt(deliveryId);
    if (existing) {
      writeJson(res, 200, existing);
      return;
    }
    writeJson(res, 404, { status: "not_found", delivery_id: deliveryId });
  }

  async #processOutbound({ deliveryId, messageId, body }) {
    const existing = this.#getReceipt(deliveryId);
    if (existing) return existing;

    const receivedAtMs = Date.now();
    const stagedFilesForBundle = [];
    const safeAttachmentsMeta = [];
    const storedFileIdsForRollback = [];

    try {
      if (Array.isArray(body.attachments)) {
        for (const att of body.attachments) {
          if (!att || typeof att !== "object") continue;
          const stored = await this.#mediaStore.copyVerifiedStagedAttachment(att);
          storedFileIdsForRollback.push(stored.file_id);
          this.#mediaStore.pinUpload(stored.file_id);
          const storedRecord = this.#mediaStore.getUploadedFile(stored.file_id);
          stagedFilesForBundle.push({ name: stored.name, filePath: storedRecord.filePath });
          let hasThumb = Boolean(this.#mediaStore.getChatThumb(stored.file_id));
          if (!hasThumb && typeof this.#mediaStore.generateChatThumbFromFile === "function") {
            const generated = await this.#mediaStore
              .generateChatThumbFromFile(stored.file_id, storedRecord.filePath, stored.mime_type)
              .catch(() => null);
            if (generated) hasThumb = true;
          }
          safeAttachmentsMeta.push({
            file_id: stored.file_id,
            name: stored.name,
            mime_type: stored.mime_type,
            bytes: stored.bytes,
            sha256: stored.sha256,
            preview_url: stored.preview_url,
            source_machine: this.#pool.machineId,
            source_peer: this.#pool.peerId,
            created_at_ms: stored.created_at_ms ?? receivedAtMs,
            ...(hasThumb ? { has_thumb: true } : {}),
          });
        }
      }

      let bundleRef = null;
      if (stagedFilesForBundle.length > 0 && !this.#pool.isTenantMode && this.#pool.getAuthenticatedNodeIds().length > 0) {
        try {
          const uploaded = await this.#pool.uploadBundle({
            files: stagedFilesForBundle,
            workDir: this.#bundleWorkDir,
            targetEntity: this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY,
            expectedReceivers: [],
            ttlSec: this.#catlinkBundleTtlSec,
          });
          bundleRef = {
            bundle_id: uploaded.bundle_id,
            bundle_sha256: uploaded.bundle_sha256,
            total_bytes: uploaded.total_bytes,
            node_id: uploaded.node_id,
            entries: uploaded.entries,
          };
        } catch {
          // Cloud upload optional if offline; local file_id remains persisted and downloadable on LAN/desktop
        }
      }

      const src = body.source && typeof body.source === "object" ? body.source : {};
      const targetSurface = body.target_surface === "group" ? "group" : "private";
      const routeKey = typeof body.route_key === "string" && body.route_key.trim() ? body.route_key.trim() : null;
      const normSrcHost = normalizeMetadataHost(src.host ?? "");
      let logicalEntity = "owner:inbox";
      if (src.machine_id && src.conversation_id && CHATABLE_HOSTS.has(normSrcHost)) {
        logicalEntity = `conv:${src.machine_id}:${normSrcHost}:${src.conversation_id}`;
      } else if (src.machine_id && src.conversation_id && normSrcHost === "board") {
        logicalEntity = `board:${src.machine_id}:${src.conversation_id}`;
      }

      const plainPayload = {
        op: "owner_outbound",
        source: src.conversation_id
          ? `${src.host ?? "agent"}/${src.surface ?? "desktop"}/${src.conversation_id}`
          : "communication-core",
        recipients: [this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY],
        in_reply_to: body.in_reply_to ?? null,
        body: body.text,
        meta: {
          core_message_id: messageId,
          core_delivery_id: deliveryId,
          route_key: routeKey,
          target_surface: targetSurface,
          formatted_summary: body.formatted_summary ?? null,
          attachments: safeAttachmentsMeta,
          conversation_entity: logicalEntity,
        },
        bundle_ref: bundleRef,
        sender_display: {
          title: src.title || src.conversation_id || (targetSurface === "group" ? "群组通知" : "对话通知"),
          host: src.host || "agent",
          machine_id: src.machine_id || this.#pool.machineId,
        },
      };

      const dedupeKey = `owner-outbound:${deliveryId}`;
      let persistedMsgId = `msg_out_${crypto.createHash("sha256").update(deliveryId, "utf8").digest("hex").slice(0, 32)}`;
      let localCursorSeq = null;
      const nowMs = receivedAtMs;
      const cloudTargetEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;

      if (this.#pool.getAuthenticatedNodeIds().length > 0) {
        const sent = await this.#pool.sendMessage({
          targetEntity: cloudTargetEntity,
          logicalEntity,
          payload: plainPayload,
          originKind: ORIGIN_KINDS.AGENT_PEER,
          dedupeKey,
          msgId: persistedMsgId,
          fanoutAllNodes: true,
        });
        persistedMsgId = sent.msg_id;
        localCursorSeq = sent.local_cursor_seq ?? null;
      } else {
        const localStored = this.#pool.storeLocalMessage({
          targetEntity: cloudTargetEntity,
          logicalEntity,
          payload: plainPayload,
          originKind: ORIGIN_KINDS.AGENT_PEER,
          dedupeKey,
          msgId: persistedMsgId,
          fromMachine: src.machine_id || this.#pool.machineId,
          createdAtMs: nowMs,
        });
        persistedMsgId = localStored.msg_id;
        localCursorSeq = localStored.local_cursor_seq ?? null;
      }

      const receiptObj = {
        status: "accepted",
        message_id: messageId,
        delivery_id: deliveryId,
        receipt_id: `rcpt_${persistedMsgId}`,
        persisted_at: new Date(nowMs).toISOString(),
      };
      this.#saveReceipt(deliveryId, receiptObj, routeKey);

      const clean = formatCleanMessage({
        msg_id: persistedMsgId,
        dedupe_key: dedupeKey,
        target_entity: logicalEntity,
        from_peer: src.conversation_id || this.#pool.peerId,
        from_machine: src.machine_id || this.#pool.machineId,
        origin_kind: ORIGIN_KINDS.AGENT_PEER,
        created_at_ms: nowMs,
        local_cursor_seq: localCursorSeq,
        payload: plainPayload,
        states: [],
      });

      if (logicalEntity === "owner:inbox") {
        this.#broadcastWs({ type: "owner_notification", data: clean }, "owner:inbox");
      } else {
        this.#broadcastWs({ type: "message", data: clean }, logicalEntity);
        if (logicalEntity.startsWith("conv:")) {
          this.#deliveryTracker.completeForEntity(logicalEntity, { replyCreatedAtMs: nowMs, note: "对方已回复" });
        }
      }

      return receiptObj;
    } catch (err) {
      await this.#mediaStore.rollbackUploadedFiles(storedFileIdsForRollback);
      throw err;
    } finally {
      for (const fid of storedFileIdsForRollback) {
        this.#mediaStore.unpinUpload(fid);
      }
    }
  }
}
