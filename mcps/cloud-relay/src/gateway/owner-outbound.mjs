import crypto from "node:crypto";
import fs from "node:fs/promises";
import { ORIGIN_KINDS, createRelayError } from "../protocol.mjs";
import { CATLINK_OWNER_ENTITY } from "../catlink-rpc.mjs";
import { normalizeMetadataHost } from "../catlink-metadata-bridge.mjs";
import {
  OWNER_OUTBOUND_MAX_ATTACHMENTS,
  OWNER_OUTBOUND_MAX_FILE_BYTES,
  OWNER_OUTBOUND_MAX_TOTAL_BYTES,
  OWNER_OUTBOUND_UNIQUE_COPY_PIN_MS,
} from "./media-store.mjs";
import {
  CHATABLE_HOSTS,
  extractBearerToken,
  formatCleanMessage,
  isLoopbackRemoteAddress,
  readJsonBody,
  timingSafeTokenEqual,
  writeJson,
} from "./http-utils.mjs";

const OWNER_OUTBOUND_SEND_TIMEOUT_MS = 4_500;
const OWNER_OUTBOUND_BUNDLE_TIMEOUT_MS = 12_000;
const OWNER_OUTBOUND_BUNDLE_IDLE_TIMEOUT_MS = 8_000;
const OWNER_OUTBOUND_BUNDLE_FINISH_TIMEOUT_MS = 6_000;
const OWNER_OUTBOUND_ATTACHMENT_PIN_MS = 30 * 60 * 1000;
const OWNER_OUTBOUND_RECONCILE_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000];
const OWNER_OUTBOUND_MAX_PENDING_RECONCILES = 256;
const OWNER_OUTBOUND_FALLBACK_RSYNC_COOLDOWN_MS = 30_000;
const OWNER_OUTBOUND_MAX_SYNC_THUMB_BYTES = 128 * 1024;
const OWNER_OUTBOUND_SKIP_CLOUD_BUNDLE_BYTES = 56 * 1024 * 1024; // 56 MiB aligned with routes-messages & 64 MiB cloud cap
const OWNER_OUTBOUND_SKIP_CLOUD_BUNDLE_MAX_FILES = 4; // >4 attachments skip monolithic cloud pre-upload; clients fetch per file_id
const OWNER_OUTBOUND_ATTACHMENT_CONCURRENCY = 4;

async function runBoundedAttachmentWorkers(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  let firstError = null;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const workers = [];
  for (let w = 0; w < workerCount; w += 1) {
    workers.push(
      (async () => {
        while (true) {
          if (firstError) return;
          const idx = nextIdx;
          nextIdx += 1;
          if (idx >= items.length) return;
          try {
            results[idx] = await workerFn(items[idx], idx);
          } catch (err) {
            if (!firstError) firstError = err;
            return;
          }
        }
      })()
    );
  }
  await Promise.allSettled(workers);
  if (firstError) throw firstError;
  return results;
}
const TRANSIENT_ATTEMPT_CODES = new Set([
  "NO_ACTIVE_CLOUD_NODES",
  "REQUEST_TIMEOUT",
  "CONNECTION_CLOSED",
  "NOT_AUTHENTICATED",
  "NODE_DRAINING",
  "SOCKET_CLOSED",
  "STORAGE_ERROR",
]);

function isTransientCloudSendError(err) {
  const code = typeof err?.code === "string" ? err.code : "";
  if (!code) return false;
  if (TRANSIENT_ATTEMPT_CODES.has(code)) return true;
  if (code === "ALL_CLOUD_NODES_FAILED") {
    const attempts = Array.isArray(err?.attempts) ? err.attempts : null;
    if (!attempts || attempts.length === 0) return true;
    return attempts.some((a) => TRANSIENT_ATTEMPT_CODES.has(a?.code));
  }
  return false;
}

/**
 * Loopback-only internal bridge accepting outbound notifications/replies from `communication-core`
 * (`POST /internal/owner-outbound` & `GET /internal/owner-outbound/:deliveryId`).
 */
export class CatLinkOwnerOutboundBridge {
  #pool;
  #mediaStore;
  #deliveryTracker;
  #broadcastWs;
  #peerSync;
  #internalToken;
  #ownerSyncEntity;
  #bundleWorkDir;
  #catlinkBundleTtlSec;
  #inflightDeliveries = new Map();
  #reconcileTimers = new Map();
  #closed = false;
  #abortController = new AbortController();
  #lastFallbackRsyncAtMs = 0;

  constructor({
    pool,
    mediaStore,
    deliveryTracker,
    broadcastWs,
    peerSync = null,
    internalToken = null,
    ownerSyncEntity = null,
    bundleWorkDir,
    catlinkBundleTtlSec,
  }) {
    this.#pool = pool;
    this.#mediaStore = mediaStore;
    this.#deliveryTracker = deliveryTracker;
    this.#broadcastWs = broadcastWs;
    this.#peerSync = peerSync;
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

  resetForStart() {
    this.#closed = false;
    this.#abortController = new AbortController();
  }

  close() {
    this.#closed = true;
    try {
      this.#abortController.abort();
    } catch {}
    for (const timer of this.#reconcileTimers.values()) {
      clearTimeout(timer);
    }
    this.#reconcileTimers.clear();
  }

  #triggerFallbackRangeSyncThrottled() {
    if (this.#closed || typeof this.#pool.triggerRangeSyncAll !== "function") return;
    const now = Date.now();
    if (now - this.#lastFallbackRsyncAtMs < OWNER_OUTBOUND_FALLBACK_RSYNC_COOLDOWN_MS) return;
    this.#lastFallbackRsyncAtMs = now;
    if (this.#pool.getAuthenticatedNodeIds().length === 0) return;
    this.#pool.triggerRangeSyncAll().catch(() => {});
  }

  #scheduleCloudReconcile(msgId, attempt = 0, thumbFileIds = []) {
    if (this.#closed || !msgId || this.#reconcileTimers.has(msgId)) return;
    if (typeof this.#pool.repushStoredEnvelope !== "function") return;
    if (attempt >= OWNER_OUTBOUND_RECONCILE_BACKOFF_MS.length) {
      this.#triggerFallbackRangeSyncThrottled();
      return;
    }
    if (this.#reconcileTimers.size >= OWNER_OUTBOUND_MAX_PENDING_RECONCILES) {
      const oldestKey = this.#reconcileTimers.keys().next().value;
      if (oldestKey !== undefined) {
        clearTimeout(this.#reconcileTimers.get(oldestKey));
        this.#reconcileTimers.delete(oldestKey);
        this.#triggerFallbackRangeSyncThrottled();
      }
    }
    const delayMs = OWNER_OUTBOUND_RECONCILE_BACKOFF_MS[attempt];
    const timer = setTimeout(() => {
      this.#reconcileTimers.delete(msgId);
      if (this.#closed || this.#pool.getAuthenticatedNodeIds().length === 0) return;
      this.#pool
        .repushStoredEnvelope(msgId, {
          fanoutAllNodes: true,
          timeoutMs: OWNER_OUTBOUND_SEND_TIMEOUT_MS,
          signal: this.#abortController.signal,
        })
        .then((res) => {
          if (this.#closed || !res || res.deterministicRejected || res.reason === "NOT_FOUND" || res.reason === "TOMBSTONED") {
            return;
          }
          const hasTransientFailures = Array.isArray(res.failedTransientNodes) && res.failedTransientNodes.length > 0;
          if (!res.ok || hasTransientFailures) {
            this.#scheduleCloudReconcile(msgId, attempt + 1, thumbFileIds);
          } else if (thumbFileIds.length > 0) {
            this.#broadcastOutboundThumbs(thumbFileIds);
          }
        })
        .catch(() => {
          if (!this.#closed) {
            this.#scheduleCloudReconcile(msgId, attempt + 1, thumbFileIds);
          }
        });
    }, delayMs);
    timer.unref?.();
    this.#reconcileTimers.set(msgId, timer);
  }

  #broadcastOutboundThumbs(thumbFileIds) {
    if (!this.#peerSync || !Array.isArray(thumbFileIds) || thumbFileIds.length === 0 || this.#closed) return;
    for (const fid of thumbFileIds) {
      const thumbEntry = this.#mediaStore.getChatThumb(fid);
      if (!thumbEntry?.filePath || Number(thumbEntry.bytes ?? 0) > OWNER_OUTBOUND_MAX_SYNC_THUMB_BYTES) continue;
      this.#mediaStore.pinThumb(fid);
      void fs
        .readFile(thumbEntry.filePath)
        .then((rawBuf) => {
          if (!this.#closed) {
            return this.#peerSync.broadcastTransferThumb(fid, rawBuf, thumbEntry.mime_type);
          }
          return false;
        })
        .catch(() => {})
        .finally(() => {
          this.#mediaStore.unpinThumb(fid);
        });
    }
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
    if (this.#closed) {
      writeJson(res, 503, {
        ok: false,
        error_code: "GATEWAY_CLOSED",
        error_message: "CatLink owner-outbound bridge is shutting down",
      });
      return;
    }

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
    const pinnedFileIds = [];
    const generatedThumbIdsForRollback = [];
    const thumbFileIdsToBroadcast = [];
    let totalAttachmentBytes = 0;
    let hasOriginOnlyAttachment = false;

    try {
      if (body.attachments !== undefined && body.attachments !== null && !Array.isArray(body.attachments)) {
        throw createRelayError("OWNER_OUTBOUND_INVALID", "attachments must be an array");
      }
      if (Array.isArray(body.attachments) && body.attachments.length > 0) {
        if (body.attachments.length > OWNER_OUTBOUND_MAX_ATTACHMENTS) {
          throw createRelayError(
            "ATTACHMENT_LIMIT_EXCEEDED",
            `Too many attachments (${body.attachments.length} > max ${OWNER_OUTBOUND_MAX_ATTACHMENTS})`
          );
        }
        const topCleanupAfterAccepted = body.cleanup_after_accepted === true;
        const maxSingleBytes = this.#mediaStore.maxStagedAttachmentBytes ?? OWNER_OUTBOUND_MAX_FILE_BYTES;
        const effectiveAttachments = [];
        let declaredTotalBytes = 0;
        for (const att of body.attachments) {
          if (!att || typeof att !== "object" || Array.isArray(att)) {
            throw createRelayError("OWNER_OUTBOUND_INVALID", "Each attachment entry must be a JSON object");
          }
          const b = Number(att.bytes);
          if (!Number.isSafeInteger(b) || b <= 0) {
            throw createRelayError("ATTACHMENT_VERIFY_FAILED", "Attachment bytes must be a positive integer");
          }
          if (b > maxSingleBytes) {
            throw createRelayError(
              "FILE_TOO_LARGE",
              `Staged attachment exceeds max staged limit (${maxSingleBytes} bytes)`
            );
          }
          declaredTotalBytes += b;
          if (declaredTotalBytes > OWNER_OUTBOUND_MAX_TOTAL_BYTES) {
            throw createRelayError(
              "ATTACHMENT_TOTAL_TOO_LARGE",
              `Total outbound attachments size (${declaredTotalBytes} bytes) exceeds limit (${OWNER_OUTBOUND_MAX_TOTAL_BYTES} bytes)`
            );
          }
          effectiveAttachments.push(
            topCleanupAfterAccepted && att.cleanup_after_accepted !== true
              ? { ...att, cleanup_after_accepted: true }
              : att
          );
        }

        const processed = await runBoundedAttachmentWorkers(
          effectiveAttachments,
          OWNER_OUTBOUND_ATTACHMENT_CONCURRENCY,
          async (effectiveAtt) => {
            const stored = await this.#mediaStore.copyVerifiedStagedAttachment(effectiveAtt, {
              pinUntilMs: receivedAtMs + OWNER_OUTBOUND_ATTACHMENT_PIN_MS,
              uniqueCopyPinMs: OWNER_OUTBOUND_UNIQUE_COPY_PIN_MS,
              allowDirectOrigin: true,
            });
            storedFileIdsForRollback.push(stored.file_id);
            const isOriginOnly = stored.storage_mode === "origin_only";
            let stagedEntry = null;
            let hasThumb = false;
            if (!isOriginOnly) {
              this.#mediaStore.pinUpload(stored.file_id);
              pinnedFileIds.push(stored.file_id);
              const storedRecord = this.#mediaStore.getUploadedFile(stored.file_id);
              if (storedRecord?.filePath) {
                stagedEntry = { name: stored.name, filePath: storedRecord.filePath };
                hasThumb = Boolean(this.#mediaStore.getChatThumb(stored.file_id));
                if (!hasThumb && typeof this.#mediaStore.generateChatThumbFromFile === "function") {
                  const generated = await this.#mediaStore
                    .generateChatThumbFromFile(stored.file_id, storedRecord.filePath, stored.mime_type)
                    .catch(() => null);
                  if (generated) {
                    hasThumb = true;
                    generatedThumbIdsForRollback.push(stored.file_id);
                  }
                }
              }
            }
            return {
              stored,
              isOriginOnly,
              stagedEntry,
              hasThumb,
            };
          }
        );

        for (const item of processed) {
          if (!item) continue;
          const { stored, isOriginOnly, stagedEntry, hasThumb } = item;
          totalAttachmentBytes += Number(stored.bytes ?? 0) || 0;
          if (totalAttachmentBytes > OWNER_OUTBOUND_MAX_TOTAL_BYTES) {
            throw createRelayError(
              "ATTACHMENT_TOTAL_TOO_LARGE",
              `Total outbound attachments size (${totalAttachmentBytes} bytes) exceeds limit (${OWNER_OUTBOUND_MAX_TOTAL_BYTES} bytes)`
            );
          }
          if (isOriginOnly) {
            hasOriginOnlyAttachment = true;
          } else if (stagedEntry) {
            stagedFilesForBundle.push(stagedEntry);
          }
          if (hasThumb) {
            thumbFileIdsToBroadcast.push(stored.file_id);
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
      const shouldPreUploadBundle =
        !hasOriginOnlyAttachment &&
        stagedFilesForBundle.length > 0 &&
        stagedFilesForBundle.length <= OWNER_OUTBOUND_SKIP_CLOUD_BUNDLE_MAX_FILES &&
        totalAttachmentBytes <= OWNER_OUTBOUND_SKIP_CLOUD_BUNDLE_BYTES &&
        !this.#pool.isTenantMode &&
        this.#pool.getAuthenticatedNodeIds().length > 0;
      if (shouldPreUploadBundle) {
        try {
          const uploaded = await this.#pool.uploadBundle({
            files: stagedFilesForBundle,
            workDir: this.#bundleWorkDir,
            targetEntity: this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY,
            expectedReceivers: [],
            ttlSec: this.#catlinkBundleTtlSec,
            timeoutMs: OWNER_OUTBOUND_BUNDLE_TIMEOUT_MS,
            idleTimeoutMs: OWNER_OUTBOUND_BUNDLE_IDLE_TIMEOUT_MS,
            finishTimeoutMs: OWNER_OUTBOUND_BUNDLE_FINISH_TIMEOUT_MS,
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
      let cloudSync = "synced";

      if (this.#pool.getAuthenticatedNodeIds().length > 0) {
        try {
          const sent = await this.#pool.sendMessage({
            targetEntity: cloudTargetEntity,
            logicalEntity,
            payload: plainPayload,
            originKind: ORIGIN_KINDS.AGENT_PEER,
            dedupeKey,
            msgId: persistedMsgId,
            fanoutAllNodes: true,
            timeoutMs: OWNER_OUTBOUND_SEND_TIMEOUT_MS,
          });
          persistedMsgId = sent.msg_id;
          localCursorSeq = sent.local_cursor_seq ?? null;
        } catch (err) {
          const persisted =
            !this.#closed && !this.#pool.ringStore.isClosed && isTransientCloudSendError(err)
              ? this.#pool.ringStore.getEnvelope(persistedMsgId)
              : null;
          if (!persisted) {
            throw err;
          }
          // Envelope is already durably stored in local ringStore (and may already be in flight to peers);
          // preserve attachments, record outbound_receipts, broadcast local WS, and reconcile cloud asynchronously.
          persistedMsgId = persisted.envelope?.msg_id || persistedMsgId;
          localCursorSeq = persisted.localCursorSeq ?? null;
          cloudSync = "pending_local";
        }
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
        cloudSync = "pending_local";
      }

      const receiptObj = {
        status: "accepted",
        message_id: messageId,
        delivery_id: deliveryId,
        receipt_id: `rcpt_${persistedMsgId}`,
        persisted_at: new Date(nowMs).toISOString(),
        ...(cloudSync !== "synced" ? { cloud_sync: cloudSync } : {}),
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

      if (cloudSync === "pending_local" && this.#pool.getAuthenticatedNodeIds().length > 0) {
        this.#scheduleCloudReconcile(persistedMsgId, 0, thumbFileIdsToBroadcast);
      } else if (cloudSync === "synced") {
        this.#broadcastOutboundThumbs(thumbFileIdsToBroadcast);
      }

      return receiptObj;
    } catch (err) {
      await this.#mediaStore.rollbackUploadedFiles(storedFileIdsForRollback);
      for (const tid of generatedThumbIdsForRollback) {
        const thumb = this.#mediaStore.getChatThumb?.(tid);
        if (thumb) {
          this.#mediaStore.dropStaleThumb?.(tid);
          await fs.unlink(thumb.filePath).catch(() => {});
        }
      }
      throw err;
    } finally {
      for (const fid of pinnedFileIds) {
        this.#mediaStore.unpinUpload(fid);
      }
    }
  }
}
