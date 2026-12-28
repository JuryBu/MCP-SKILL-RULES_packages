import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { createRelayError } from "../protocol.mjs";
import { decryptCbinV1ToFile, decryptCbinV2ToFile, encryptFileToCbinV1, encryptFileToCbinV2 } from "../catlink-bin-crypto.mjs";
import { CATLINK_OWNER_ENTITY } from "../catlink-rpc.mjs";
import {
  CHUNKED_DEFAULT_PART_BYTES,
  CHUNKED_MAX_PART_BYTES,
  ChunkedUploadManager,
} from "./chunked-upload-manager.mjs";
import { REHYDRATE_PREWARM_PIN_MS } from "./media-store.mjs";
import {
  ALREADY_COMPRESSED_EXTS,
  DEFAULT_EXPORT_INLINE_MAX_BYTES,
  MAX_CHAT_THUMB_B64_CHARS,
  MAX_CHAT_THUMB_BYTES,
  MAX_CONCURRENT_EXPORTS,
  MAX_CONCURRENT_UPLOADS,
  SHA256_HEX_RE,
  STRICT_BASE64_RE,
  TRANSFER_ENTITY_ID,
  classifyTransferItemKind,
  isPathInsideRoot,
  normFsPath,
  normalizeUploadScope,
  parseMultipartSingleFile,
  readRawBodyBounded,
  safeDecodeURIComponent,
  sanitizeBundleEntryRelPath,
  sanitizeSafeFileName,
  streamFileWithRange,
  tryDecodeFilenameHeader,
  writeJson,
} from "./http-utils.mjs";

const gzipAsync = promisify(zlib.gzip);
const ORIGIN_REHYDRATE_ERROR_CODES = new Set([
  "ORIGIN_FILE_MODIFIED",
  "ORIGIN_FILE_MISSING",
  "ORIGIN_FILE_FORBIDDEN",
]);

function mapOriginFailureStatus(code) {
  if (code === "ORIGIN_FILE_MODIFIED") return 409;
  if (code === "ORIGIN_FILE_FORBIDDEN") return 403;
  return 404;
}

/**
 * HTTP binary streaming & JSON/5G RPC route handlers layered over `CatLinkMediaStore`:
 * - `GET /api/v1/transfer/items` & `DELETE /api/v1/transfer/files/:id`
 * - `POST /api/v1/files/import-bundle` & `POST /api/v1/files/:id/export-bundle`
 * - `PUT /api/v1/files/:id/thumb` (JSON/RPC & raw binary)
 * - `POST /api/v1/files/upload` (streaming raw & multipart), `GET /api/v1/files/:id`, `GET /api/v1/bundles/:id/entries/:name`
 */
export class CatLinkMediaRoutes {
  #pool;
  #mediaStore;
  #ownerSyncEntity;
  #catlinkBundleTtlSec;
  #peerSync;
  #chunkedUploads;

  constructor({
    pool,
    mediaStore,
    ownerSyncEntity = null,
    catlinkBundleTtlSec,
    peerSync = null,
    chunkedUploadOptions = null,
  }) {
    this.#pool = pool;
    this.#mediaStore = mediaStore;
    this.#ownerSyncEntity = ownerSyncEntity;
    this.#catlinkBundleTtlSec = catlinkBundleTtlSec;
    this.#peerSync = peerSync ?? null;
    const chunkOpts = chunkedUploadOptions && typeof chunkedUploadOptions === "object" ? chunkedUploadOptions : {};
    this.#chunkedUploads = new ChunkedUploadManager({
      pool,
      mediaStore,
      ownerSyncEntity,
      ...chunkOpts,
    });
  }

  get chunkedUploads() {
    return this.#chunkedUploads;
  }

  resetForStart() {
    this.#chunkedUploads.resetForStart();
  }

  async close() {
    await this.#chunkedUploads.close();
  }

  async handleChunkedInit(body) {
    return await this.#chunkedUploads.handleInit(body);
  }

  async handleHttpChunkedPartPut(req, res, uploadId, rawPartIndex) {
    return await this.#chunkedUploads.handleHttpPartPut(req, res, uploadId, rawPartIndex);
  }

  async handleChunkedImportPart(uploadId, body) {
    return await this.#chunkedUploads.handleImportPart(uploadId, body);
  }

  async handleChunkedComplete(uploadId) {
    return await this.#chunkedUploads.handleComplete(uploadId);
  }

  async handleChunkedCancel(uploadId) {
    return await this.#chunkedUploads.handleCancel(uploadId);
  }

  setPeerSync(peerSync) {
    this.#peerSync = peerSync ?? null;
  }

  async #buildOriginFailureResponse(fileId, failure, { includeThumbHint = true } = {}) {
    const code = String(failure?.code || failure?.reason || "ORIGIN_FILE_MISSING");
    const status = Number(failure?.status) || mapOriginFailureStatus(code);
    const hasThumb = includeThumbHint
      ? failure?.has_thumb === true || (await this.#mediaStore.hasLiveThumbOnDisk(fileId))
      : false;
    const sourceMachine = typeof failure?.source_machine === "string" && failure.source_machine ? failure.source_machine : "";
    return {
      status,
      body: {
        ok: false,
        error_code: code,
        error_message:
          typeof failure?.message === "string" && failure.message
            ? failure.message
            : code === "ORIGIN_FILE_MODIFIED"
              ? "Original file on host computer has been modified since it was sent"
              : code === "ORIGIN_FILE_FORBIDDEN"
                ? "Original file on host computer failed security verification"
                : "Original file on host computer has been moved or deleted",
        ...(sourceMachine ? { source_machine: sourceMachine } : {}),
        ...(hasThumb ? { has_thumb: true, thumb_url: `/api/v1/files/${fileId}?variant=thumb` } : {}),
      },
    };
  }

  listTransferItems({ limit = 50, includeTombstones = false, directOnly = false } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const transferMessages = this.#pool.queryMessages({
      targetEntity: TRANSFER_ENTITY_ID,
      matchLogicalEntity: true,
      excludeSystemControl: true,
      includeStates: false,
      limit: Math.min(200, safeLimit * 2),
      order: "desc",
      latest: true,
    });

    const msgByFileId = new Map();
    const attMetaByFileId = new Map();
    const textItems = [];
    for (const m of transferMessages) {
      const atts = Array.isArray(m.payload?.meta?.attachments) ? m.payload.meta.attachments : [];
      for (const a of atts) {
        if (a?.file_id && !msgByFileId.has(a.file_id)) {
          msgByFileId.set(a.file_id, m);
          attMetaByFileId.set(a.file_id, a);
        }
      }
      const bodyStr = typeof m.payload?.body === "string" ? m.payload.body.trim() : "";
      if (atts.length === 0 && bodyStr) {
        const firstLine = bodyStr.split(/\r?\n/)[0].trim().slice(0, 60);
        const fromMachine = m.from_machine || this.#pool.machineId;
        textItems.push({
          item_id: m.msg_id,
          msg_id: m.msg_id,
          kind: "text",
          name: firstLine || "文本备忘",
          body_preview: bodyStr.slice(0, 200),
          created_at_ms: m.created_at_ms,
          from_machine: fromMachine,
          source_machine: fromMachine,
          source_peer: m.from_peer || "",
          local_cached: true,
        });
      }
    }

    const remoteCatalog = this.#peerSync?.collectRemoteTransferCatalog?.() ?? null;
    const fileById = new Map();
    let usedBytes = 0;
    for (const f of this.#mediaStore.listAllUploadedFiles()) {
      if (normalizeUploadScope(f.scope) !== "transfer") continue;
      if (this.#pool.isTransferFileTombstoned(f.file_id)) continue;
      usedBytes += f.bytes;
      const linkedMsg = msgByFileId.get(f.file_id);
      const linkedAtt = attMetaByFileId.get(f.file_id);
      const remoteMeta = remoteCatalog?.get(f.file_id) ?? null;
      const sourceMachine = String(
        linkedAtt?.source_machine || remoteMeta?.source_machine || linkedMsg?.from_machine || this.#pool.machineId
      );
      const sourcePeer = String(
        linkedAtt?.source_peer || remoteMeta?.source_peer || linkedMsg?.from_peer || this.#pool.peerId
      );
      const hasThumb = Boolean(this.#mediaStore.getChatThumb(f.file_id) || linkedAtt?.has_thumb || remoteMeta?.has_thumb);
      fileById.set(f.file_id, {
        item_id: f.file_id,
        ...(linkedMsg ? { msg_id: linkedMsg.msg_id } : remoteMeta?.msg_id ? { msg_id: remoteMeta.msg_id } : {}),
        file_id: f.file_id,
        kind: classifyTransferItemKind(f.mime_type),
        name: f.name,
        bytes: f.bytes,
        mime_type: f.mime_type,
        sha256: f.sha256,
        scope: "transfer",
        preview_url: `/api/v1/files/${f.file_id}`,
        ...(hasThumb ? { thumb_url: `/api/v1/files/${f.file_id}?variant=thumb`, has_thumb: true } : {}),
        created_at_ms: f.created_at_ms,
        from_machine: sourceMachine,
        source_machine: sourceMachine,
        source_peer: sourcePeer,
        local_cached: true,
      });
    }

    if (!directOnly && remoteCatalog) {
      for (const [fid, rf] of remoteCatalog.entries()) {
        if (fileById.has(fid) || this.#pool.isTransferFileTombstoned(fid)) continue;
        if (rf.source_machine === this.#pool.machineId) continue;
        const hasThumb = Boolean(this.#mediaStore.getChatThumb(fid) || rf.has_thumb);
        fileById.set(fid, {
          item_id: fid,
          ...(rf.msg_id ? { msg_id: rf.msg_id } : {}),
          file_id: fid,
          kind: classifyTransferItemKind(rf.mime_type),
          name: rf.name,
          bytes: rf.bytes,
          mime_type: rf.mime_type,
          sha256: rf.sha256,
          scope: "transfer",
          preview_url: `/api/v1/files/${fid}`,
          ...(hasThumb ? { thumb_url: `/api/v1/files/${fid}?variant=thumb`, has_thumb: true } : {}),
          created_at_ms: rf.created_at_ms,
          from_machine: rf.source_machine,
          source_machine: rf.source_machine,
          source_peer: rf.source_peer || "",
          local_cached: false,
        });
      }
    }

    const fileItems = [...fileById.values()];
    const combined = [...fileItems, ...textItems]
      .sort((a, b) => (b.created_at_ms ?? 0) - (a.created_at_ms ?? 0))
      .slice(0, safeLimit);

    let regularUsedBytes = 0;
    let oversizedUsedBytes = 0;
    const cutoff = this.#mediaStore.regularCutoffBytes;
    for (const item of fileItems) {
      if (item.local_cached === false) continue;
      if ((item.bytes ?? 0) > cutoff) oversizedUsedBytes += item.bytes ?? 0;
      else regularUsedBytes += item.bytes ?? 0;
    }

    return {
      items: combined,
      files: fileItems.sort((a, b) => (b.created_at_ms ?? 0) - (a.created_at_ms ?? 0)).slice(0, safeLimit),
      total: fileItems.length + textItems.length,
      used_bytes: usedBytes,
      regular_used_bytes: regularUsedBytes,
      oversized_used_bytes: oversizedUsedBytes,
      budget_bytes: this.#mediaStore.transferBudgetBytes,
      oversized_budget_bytes: this.#mediaStore.resolveOversizedBudgetBytes("transfer"),
      ...(includeTombstones ? { tombstones: this.#pool.listTransferTombstones({ limit: 500 }) } : {}),
    };
  }

  async deleteTransferFile(fileId) {
    const meta = this.#mediaStore.getUploadedFile(fileId);
    const hasLocalTransfer = Boolean(meta && normalizeUploadScope(meta.scope) === "transfer");
    const remoteCatalog = this.#peerSync?.collectRemoteTransferCatalog?.();
    const hasRemoteTransfer = Boolean(remoteCatalog?.has(fileId));

    if (!hasLocalTransfer && !hasRemoteTransfer) {
      return {
        status: 404,
        body: { ok: false, error_code: "TRANSFER_FILE_NOT_FOUND", error_message: `Transfer file not found: ${fileId}` },
      };
    }
    if (hasLocalTransfer && this.#mediaStore.isUploadPinned(fileId)) {
      return {
        status: 409,
        body: { ok: false, error_code: "FILE_IN_USE", error_message: `Transfer file ${fileId} is currently in use` },
      };
    }
    let freedBytes = 0;
    if (hasLocalTransfer) {
      freedBytes = meta.bytes;
      await this.#mediaStore.deleteUploadedFile(fileId);
    }
    const localThumb = this.#mediaStore.getChatThumb(fileId);
    if (localThumb) {
      this.#mediaStore.dropStaleThumb(fileId);
      await fs.unlink(localThumb.filePath).catch(() => {});
    }
    if (this.#peerSync) {
      await this.#peerSync.broadcastTransferDelete(fileId, Date.now());
    } else {
      this.#pool.upsertTransferTombstone(fileId, Date.now(), this.#pool.machineId);
    }
    return {
      status: 200,
      body: { ok: true, data: { deleted: true, file_id: fileId, freed_bytes: freedBytes } },
    };
  }

  async handleImportBundle(body) {
    const payload = body ?? {};
    const bundleId = typeof payload.bundle_id === "string" ? payload.bundle_id.trim() : "";
    const plainSha = typeof payload.plain_sha256 === "string" ? payload.plain_sha256.trim().toLowerCase() : "";
    const rawBundleSha =
      typeof payload.bundle_sha256 === "string" && payload.bundle_sha256.trim()
        ? payload.bundle_sha256.trim().toLowerCase()
        : typeof payload.sha256 === "string" && payload.sha256.trim()
          ? payload.sha256.trim().toLowerCase()
          : null;
    if (!bundleId || !SHA256_HEX_RE.test(plainSha)) {
      return {
        status: 400,
        body: { ok: false, error_code: "IMPORT_BUNDLE_INVALID", error_message: "bundle_id and valid 64-hex plain_sha256 are required" },
      };
    }
    if (rawBundleSha && !SHA256_HEX_RE.test(rawBundleSha)) {
      return {
        status: 400,
        body: { ok: false, error_code: "IMPORT_BUNDLE_INVALID", error_message: "bundle_sha256 / sha256 must be a valid 64-hex string when provided" },
      };
    }
    if (!this.#mediaStore.tryAcquireUploadSlot(MAX_CONCURRENT_UPLOADS)) {
      return { status: 429, body: { ok: false, error_code: "UPLOAD_BUSY", error_message: "Too many concurrent uploads" } };
    }

    const scope = normalizeUploadScope(payload.scope);
    const targetRoot = scope === "transfer" ? this.#mediaStore.transferRoot : this.#mediaStore.uploadRoot;
    const safeName = sanitizeSafeFileName(payload.name ?? "mobile-upload.bin", "mobile-upload.bin");
    const explicitMime =
      typeof payload.mime_type === "string" && payload.mime_type.trim()
        ? payload.mime_type.trim()
        : typeof payload.mime === "string" && payload.mime.trim()
          ? payload.mime.trim()
          : null;
    const preferredNodeId = typeof payload.node_id === "string" && payload.node_id.trim() ? payload.node_id.trim() : null;
    const declaredTotalBytes = Number(payload.total_bytes);
    const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const explicitNs = typeof payload.namespace === "string" && payload.namespace.trim() ? payload.namespace.trim() : null;
    if (explicitNs && explicitNs !== "tenant" && explicitNs !== "owner") {
      this.#mediaStore.releaseUploadSlot();
      return {
        status: 403,
        body: { ok: false, error_code: "NAMESPACE_FORBIDDEN", error_message: `Disallowed bundle namespace: ${explicitNs}` },
      };
    }
    if (explicitNs === "tenant" && !this.#pool.isTenantMode) {
      this.#mediaStore.releaseUploadSlot();
      return {
        status: 403,
        body: { ok: false, error_code: "NAMESPACE_FORBIDDEN", error_message: "Owner host cannot access tenant bundle namespace" },
      };
    }
    const useCbinV2 = Number(payload.cbin_version) === 2 || explicitNs === "tenant" || this.#pool.isTenantMode;
    const bundleNamespace = this.#pool.isTenantMode ? "tenant" : null;
    let fileKeyHex = null;
    if (useCbinV2) {
      let rawKeyHex = "";
      if (typeof payload.file_key_hex === "string" && payload.file_key_hex.trim()) {
        rawKeyHex = payload.file_key_hex.trim().toLowerCase();
      } else if (typeof payload.file_key_b64 === "string" && payload.file_key_b64.trim()) {
        const b64 = payload.file_key_b64.trim();
        if (/^[A-Za-z0-9+/]{43}=$/.test(b64)) {
          const decodedKey = Buffer.from(b64, "base64");
          if (decodedKey.length === 32) {
            rawKeyHex = decodedKey.toString("hex");
          }
        }
      }
      if (!/^[a-f0-9]{64}$/.test(rawKeyHex)) {
        this.#mediaStore.releaseUploadSlot();
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "IMPORT_BUNDLE_INVALID",
            error_message: "file_key_hex (64 lowercase hex) is required for CBIN-V2 tenant bundle import",
          },
        };
      }
      fileKeyHex = rawKeyHex;
    }

    const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
    const tmpCbinPath = path.join(this.#mediaStore.bundleWorkDir, `imp_${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.cbin`);
    const tmpPlainPath = path.join(targetRoot, `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
    const normTmpCbin = normFsPath(tmpCbinPath);
    const normTmpPlain = normFsPath(tmpPlainPath);

    this.#mediaStore.addActiveTempPath(normTmpCbin);
    this.#mediaStore.addActiveTempPath(normTmpPlain);
    try {
      await fs.mkdir(this.#mediaStore.bundleWorkDir, { recursive: true });
      await fs.mkdir(targetRoot, { recursive: true });

      const dlRes = await this.#pool.downloadBundle({
        bundleId,
        outFilePath: tmpCbinPath,
        preferredNodeId,
        expectedSha256: rawBundleSha,
        totalBytes: Number.isFinite(declaredTotalBytes) && declaredTotalBytes > 0 ? declaredTotalBytes : null,
        releaseAfterDownload: false,
        namespace: bundleNamespace,
      });

      let decRes;
      if (useCbinV2) {
        decRes = await decryptCbinV2ToFile({
          inputPath: tmpCbinPath,
          outputPath: tmpPlainPath,
          fileKeyHex,
          bundleId,
          expectedPlainSha256: plainSha,
          maxPlainBytes: this.#mediaStore.maxUploadBytes,
        });
      } else {
        const key32 = this.#pool.deriveEntityKey(ownerEntity);
        decRes = await decryptCbinV1ToFile({
          inputPath: tmpCbinPath,
          outputPath: tmpPlainPath,
          key32,
          bundleId,
          expectedPlainSha256: plainSha,
          maxPlainBytes: this.#mediaStore.maxUploadBytes,
        });
      }

      const stored = await this.#mediaStore.commitStoredFile({
        fileId,
        safeName,
        tmpPath: tmpPlainPath,
        bytes: decRes.plainBytes,
        sha256: decRes.plainSha256,
        explicitMime,
        scope,
      });

      const released = this.#pool.releaseBundle({ bundleId, nodeId: dlRes.nodeId, namespace: bundleNamespace });
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            ...stored,
            bundle_released: released,
            source_node_id: dlRes.nodeId,
            handled_machine: this.#pool.machineId,
            handled_peer: this.#pool.peerId,
          },
        },
      };
    } catch (err) {
      await fs.unlink(tmpPlainPath).catch(() => {});
      throw err;
    } finally {
      this.#mediaStore.releaseUploadSlot();
      this.#mediaStore.deleteActiveTempPath(normTmpCbin);
      this.#mediaStore.deleteActiveTempPath(normTmpPlain);
      await fs.unlink(tmpCbinPath).catch(() => {});
    }
  }

  async handleJsonThumbPut({ fileId, body, getParam }) {
    const b64 =
      typeof body === "string"
        ? body
        : typeof body?.data_b64 === "string"
          ? body.data_b64
          : typeof body?.thumb_b64 === "string"
            ? body.thumb_b64
            : "";
    const compactB64 = b64.replace(/\s+/g, "");
    if (!compactB64) {
      return { status: 400, body: { ok: false, error_code: "THUMB_INVALID", error_message: "data_b64 is required for JSON/RPC thumb upload" } };
    }
    if (!STRICT_BASE64_RE.test(compactB64)) {
      return { status: 400, body: { ok: false, error_code: "THUMB_INVALID", error_message: "Malformed base64 payload in data_b64" } };
    }
    if (compactB64.length > MAX_CHAT_THUMB_B64_CHARS) {
      return { status: 413, body: { ok: false, error_code: "THUMB_TOO_LARGE", error_message: `Thumbnail exceeds ${MAX_CHAT_THUMB_BYTES} bytes limit` } };
    }
    const rawBuf = Buffer.from(compactB64, "base64");
    const rawMime =
      (typeof body === "object" && body !== null ? body.mime_type ?? body.content_type : null) ??
      getParam("mime_type") ??
      getParam("content_type") ??
      "image/webp";
    const stored = await this.#mediaStore.storeChatThumb(fileId, rawBuf, rawMime);
    const linked = this.#mediaStore.getUploadedFile(fileId) || this.#mediaStore.getFileOriginRef?.(fileId);
    if (this.#peerSync && linked) {
      void this.#peerSync.broadcastTransferThumb(fileId, rawBuf, stored.mime_type).catch(() => {});
    }
    return { status: 200, body: { ok: true, data: stored } };
  }

  async handleExportBundle({ fileId, body, getParam, source, context }) {
    const payload = body ?? {};
    const variant = String(payload.variant ?? getParam("variant") ?? "").trim().toLowerCase();
    const directOnly =
      payload.direct_only === true || getParam("direct_only") === "1" || getParam("direct_only") === "true";
    const sourceMachineHint =
      typeof payload.source_machine === "string" && payload.source_machine.trim()
        ? payload.source_machine.trim()
        : String(getParam("source_machine") ?? "").trim();

    const rawRangeOffset = payload.range_offset ?? getParam("range_offset");
    const rawRangeLength = payload.range_length ?? getParam("range_length");
    const isRanged =
      (rawRangeOffset !== undefined && rawRangeOffset !== null && rawRangeOffset !== "") ||
      (rawRangeLength !== undefined && rawRangeLength !== null && rawRangeLength !== "");
    let rangeOffset = 0;
    let rangeLength = null;
    if (isRanged) {
      if (variant === "thumb") {
        return {
          status: 400,
          body: { ok: false, error_code: "RANGE_INVALID", error_message: "Range export is not supported for variant=thumb" },
        };
      }
      if (rawRangeOffset !== undefined && rawRangeOffset !== null && rawRangeOffset !== "") {
        rangeOffset = Number(rawRangeOffset);
        if (!Number.isSafeInteger(rangeOffset) || rangeOffset < 0) {
          return {
            status: 400,
            body: { ok: false, error_code: "RANGE_INVALID", error_message: `Invalid range_offset: ${rawRangeOffset}` },
          };
        }
      }
      if (rawRangeLength !== undefined && rawRangeLength !== null && rawRangeLength !== "") {
        rangeLength = Number(rawRangeLength);
        if (!Number.isSafeInteger(rangeLength) || rangeLength <= 0 || rangeLength > CHUNKED_MAX_PART_BYTES) {
          return {
            status: 400,
            body: {
              ok: false,
              error_code: "RANGE_INVALID",
              error_message: `range_length must be an integer in [1, ${CHUNKED_MAX_PART_BYTES}]`,
            },
          };
        }
      } else {
        rangeLength = CHUNKED_DEFAULT_PART_BYTES;
      }
    }

    const explicitNs = typeof payload.namespace === "string" && payload.namespace.trim() ? payload.namespace.trim() : null;
    if (explicitNs && explicitNs !== "tenant" && explicitNs !== "owner") {
      return {
        status: 403,
        body: { ok: false, error_code: "NAMESPACE_FORBIDDEN", error_message: `Disallowed bundle namespace: ${explicitNs}` },
      };
    }
    if (explicitNs === "tenant" && !this.#pool.isTenantMode) {
      return {
        status: 403,
        body: { ok: false, error_code: "NAMESPACE_FORBIDDEN", error_message: "Owner host cannot export to tenant bundle namespace" },
      };
    }
    if (explicitNs === "owner" && this.#pool.isTenantMode) {
      return {
        status: 403,
        body: { ok: false, error_code: "NAMESPACE_FORBIDDEN", error_message: "Tenant host cannot export to owner bundle namespace" },
      };
    }

    const forceBundle = Boolean(payload.force_bundle);
    const requestedInlineMax =
      payload.inline_max_bytes !== undefined ? Number(payload.inline_max_bytes) : DEFAULT_EXPORT_INLINE_MAX_BYTES;
    const inlineMaxBytes = Number.isFinite(requestedInlineMax)
      ? Math.max(0, Math.min(DEFAULT_EXPORT_INLINE_MAX_BYTES, Math.floor(requestedInlineMax)))
      : DEFAULT_EXPORT_INLINE_MAX_BYTES;

    if (this.#pool.isTransferFileTombstoned(fileId)) {
      return { status: 404, body: { ok: false, error_code: "FILE_NOT_FOUND", error_message: `Transfer file deleted: ${fileId}` } };
    }

    if (variant === "thumb") {
      let thumb = this.#mediaStore.getChatThumb(fileId);
      let remoteThumbErr = null;
      if (!thumb && !directOnly && this.#peerSync) {
        try {
          thumb = await this.#peerSync.ensureRemoteTransferFile(fileId, {
            variant: "thumb",
            sourceMachineHint,
          });
        } catch (err) {
          const code = err?.code;
          if (
            code === "SOURCE_MACHINE_OFFLINE" ||
            code === "PEER_RPC_TIMEOUT" ||
            code === "NO_ACTIVE_CLOUD_NODES" ||
            code === "ALL_CLOUD_NODES_FAILED" ||
            code === "CONNECTION_CLOSED"
          ) {
            remoteThumbErr = err;
          } else {
            thumb = null;
          }
        }
      }
      if (thumb) {
        this.#mediaStore.pinThumb(fileId);
        try {
          const st = await fs.stat(thumb.filePath).catch(() => null);
          if (st && st.isFile()) {
            this.#mediaStore.touchChatThumb(fileId);
            const rawBuf = await fs.readFile(thumb.filePath);
            return {
              status: 200,
              body: {
                ok: true,
                data: {
                  mode: "inline",
                  variant: "thumb",
                  encoding: "raw",
                  data_b64: rawBuf.toString("base64"),
                  bytes: rawBuf.length,
                  plain_bytes: rawBuf.length,
                  plain_sha256: thumb.sha256,
                  mime_type: thumb.mime_type,
                  mime: thumb.mime_type,
                  name: path.basename(thumb.filePath),
                  file_id: fileId,
                },
              },
            };
          }
          this.#mediaStore.dropStaleThumb(fileId);
        } finally {
          this.#mediaStore.unpinThumb(fileId);
        }
      }
      // Never fall back to origin rehydration, remote full originals, or CBIN cloud bundle uploads for thumb requests.
      if (directOnly) {
        return { status: 404, body: { ok: false, error_code: "THUMB_NOT_FOUND", error_message: `Thumbnail not available: ${fileId}` } };
      }
      const localOrig = this.#mediaStore.getUploadedFile(fileId);
      if (localOrig) {
        this.#mediaStore.pinUpload(fileId);
        try {
          const localOrigStat = await fs.stat(localOrig.filePath).catch(() => null);
          if (!localOrigStat || !localOrigStat.isFile()) {
            this.#mediaStore.dropStaleUpload(fileId);
          } else if (!forceBundle && localOrigStat.size <= inlineMaxBytes) {
            this.#mediaStore.touchUploadedFile(fileId);
            const rawBuf = await fs.readFile(localOrig.filePath);
            const ext = path.extname(localOrig.name).toLowerCase();
            let outBuf = rawBuf;
            let encoding = "raw";
            if (!ALREADY_COMPRESSED_EXTS.has(ext) && rawBuf.length >= 1024) {
              const gz = await gzipAsync(rawBuf, { level: 6 });
              if (gz.length < rawBuf.length) {
                outBuf = gz;
                encoding = "gzip";
              }
            }
            return {
              status: 200,
              body: {
                ok: true,
                data: {
                  mode: "inline",
                  variant: "original-fallback",
                  encoding,
                  data_b64: outBuf.toString("base64"),
                  bytes: rawBuf.length,
                  plain_bytes: rawBuf.length,
                  plain_sha256: localOrig.sha256,
                  mime_type: localOrig.mime_type,
                  mime: localOrig.mime_type,
                  name: localOrig.name,
                  file_id: localOrig.file_id,
                },
              },
            };
          }
        } finally {
          this.#mediaStore.unpinUpload(fileId);
        }
      }
      if (remoteThumbErr) throw remoteThumbErr;
      return { status: 404, body: { ok: false, error_code: "THUMB_NOT_FOUND", error_message: `Thumbnail not available: ${fileId}` } };
    }

    if (!this.#mediaStore.tryAcquireExportSlot(MAX_CONCURRENT_EXPORTS)) {
      return { status: 429, body: { ok: false, error_code: "EXPORT_BUSY", error_message: "Too many concurrent file exports" } };
    }

    let pinnedForExport = false;
    try {
      let meta = this.#mediaStore.getUploadedFile(fileId);
      let wasRehydrated = false;
      if (meta) {
        this.#mediaStore.pinUpload(fileId);
        pinnedForExport = true;
        const existingStat = await fs.stat(meta.filePath).catch(() => null);
        if (!existingStat || !existingStat.isFile()) {
          this.#mediaStore.unpinUpload(fileId);
          pinnedForExport = false;
          this.#mediaStore.dropStaleUpload(fileId);
          meta = null;
        }
      }
      const useCbinV2 = this.#pool.isTenantMode || Number(payload.cbin_version) === 2 || explicitNs === "tenant";
      const bundleNamespace = this.#pool.isTenantMode ? "tenant" : null;
      const singleBundleMaxPlain = useCbinV2
        ? Math.min(this.#mediaStore.maxUploadBytes, 32 * 1024 * 1024)
        : this.#mediaStore.maxUploadBytes;

      if (!meta && typeof this.#mediaStore.probeOriginFastMetadata === "function") {
        const originRef = typeof this.#mediaStore.getFileOriginRef === "function" ? this.#mediaStore.getFileOriginRef(fileId) : null;
        // Fast path A: Un-ranged discovery on uncached oversized origin-indexed files (>64 MiB).
        // Security-verify Phase 1 + 64 KiB head digest, return 413 FILE_TOO_LARGE_USE_RANGE immediately,
        // and kick off background single-flight full-SHA-256 rehydration so subsequent 8 MiB slices hit cache.
        if (!isRanged && originRef && originRef.bytes > singleBundleMaxPlain) {
          const probe = await this.#mediaStore.probeOriginFastMetadata(fileId, { needFirstByte: false });
          if (probe?.ok && probe.ref) {
            if (typeof this.#mediaStore.rehydrateFromOrigin === "function") {
              void this.#mediaStore.rehydrateFromOrigin(fileId, { pinMs: REHYDRATE_PREWARM_PIN_MS }).catch(() => {});
            }
            const effectiveMaxRange = Math.min(CHUNKED_MAX_PART_BYTES, singleBundleMaxPlain);
            const effectiveDefaultRange = Math.min(CHUNKED_DEFAULT_PART_BYTES, effectiveMaxRange);
            return {
              status: 413,
              body: {
                ok: false,
                error_code: "FILE_TOO_LARGE_USE_RANGE",
                error_message: `File (${probe.ref.bytes} bytes) exceeds single-bundle limit (${singleBundleMaxPlain} bytes); retry with range_offset and range_length (<= ${effectiveMaxRange})`,
                file_total_bytes: probe.ref.bytes,
                max_single_bundle_bytes: singleBundleMaxPlain,
                max_range_bytes: effectiveMaxRange,
                default_range_bytes: effectiveDefaultRange,
              },
            };
          }
          if (probe && ORIGIN_REHYDRATE_ERROR_CODES.has(probe.code || probe.reason)) {
            return await this.#buildOriginFailureResponse(fileId, probe, { includeThumbHint: true });
          }
        }
        // Fast path B: Android 5G player 1-byte probe (range_offset=0, range_length=1, 22s timeout) on uncached origin-indexed files.
        // Verifies full Phase 1 guards + 64 KiB head_sha256 before returning the 1-byte CBIN bundle in <50ms,
        // and triggers background single-flight full-SHA-256 rehydration for all real multi-byte slices.
        if (isRanged && rangeOffset === 0 && rangeLength === 1 && originRef && originRef.head_sha256) {
          if (this.#pool.getAuthenticatedNodeIds().length === 0) {
            return {
              status: 503,
              body: { ok: false, error_code: "NO_ACTIVE_CLOUD_NODES", error_message: "No authenticated cloud relay node available for bundle export" },
            };
          }
          const probe = await this.#mediaStore.probeOriginFastMetadata(fileId, { needFirstByte: true });
          if (probe?.ok && probe.ref && Buffer.isBuffer(probe.firstByte) && probe.firstByte.length === 1) {
            const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
            const verifiedCallerPeer =
              source === "remote_rpc" && typeof context?.callerPeerId === "string" && context.callerPeerId.trim()
                ? context.callerPeerId.trim()
                : "";
            const receiverPeer =
              verifiedCallerPeer ||
              (typeof payload.receiver_peer === "string" && payload.receiver_peer.trim()) ||
              "P_owner_android";
            const preferredNodeId =
              typeof payload.preferred_node_id === "string" && payload.preferred_node_id.trim()
                ? payload.preferred_node_id.trim()
                : typeof payload.node_id === "string" && payload.node_id.trim()
                  ? payload.node_id.trim()
                  : null;
            const bundleId = `cbin_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
            const tmpOneBytePath = path.join(
              this.#mediaStore.bundleWorkDir,
              `probe1b_${bundleId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.bin`
            );
            const tmpCbinPath = path.join(
              this.#mediaStore.bundleWorkDir,
              `exp_${bundleId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.cbin`
            );
            const normTmpOneByte = normFsPath(tmpOneBytePath);
            const normTmpCbin = normFsPath(tmpCbinPath);
            this.#mediaStore.addActiveTempPath(normTmpOneByte);
            this.#mediaStore.addActiveTempPath(normTmpCbin);
            try {
              await fs.mkdir(this.#mediaStore.bundleWorkDir, { recursive: true });
              await fs.writeFile(tmpOneBytePath, probe.firstByte);
              const effectiveMaxPlain = Math.min(CHUNKED_MAX_PART_BYTES, singleBundleMaxPlain);
              let enc;
              if (useCbinV2) {
                enc = await encryptFileToCbinV2({
                  inputPath: tmpOneBytePath,
                  outputPath: tmpCbinPath,
                  bundleId,
                  maxPlainBytes: effectiveMaxPlain,
                  rangeOffset: 0,
                  rangeLength: 1,
                });
              } else {
                const key32 = this.#pool.deriveEntityKey(ownerEntity);
                enc = await encryptFileToCbinV1({
                  inputPath: tmpOneBytePath,
                  outputPath: tmpCbinPath,
                  key32,
                  bundleId,
                  maxPlainBytes: effectiveMaxPlain,
                  rangeOffset: 0,
                  rangeLength: 1,
                });
              }
              const uploaded = await this.#pool.uploadBundle({
                bundlePath: tmpCbinPath,
                bundleSha256: enc.bundleSha256,
                totalBytes: enc.totalBytes,
                bundleId,
                targetEntity: ownerEntity,
                expectedReceivers: [receiverPeer],
                preferredNodeId,
                namespace: bundleNamespace,
                ttlSec: this.#catlinkBundleTtlSec,
                idleTimeoutMs: 15_000,
              });
              if (typeof this.#mediaStore.rehydrateFromOrigin === "function") {
                void this.#mediaStore.rehydrateFromOrigin(fileId, { pinMs: REHYDRATE_PREWARM_PIN_MS }).catch(() => {});
              }
              return {
                status: 200,
                body: {
                  ok: true,
                  data: {
                    mode: "bundle",
                    format: useCbinV2 ? "cbin-v2" : "cbin-v1",
                    ...(useCbinV2
                      ? {
                          cbin_version: 2,
                          file_key_hex: enc.fileKeyHex,
                          ...(bundleNamespace ? { namespace: bundleNamespace } : {}),
                        }
                      : {}),
                    bundle_id: uploaded.bundle_id,
                    node_id: uploaded.node_id,
                    total_bytes: uploaded.total_bytes,
                    plain_bytes: enc.plainBytes,
                    bundle_sha256: uploaded.bundle_sha256,
                    sha256: uploaded.bundle_sha256,
                    plain_sha256: enc.plainSha256,
                    chunk_plain_size: enc.chunkPlainSize,
                    expected_receiver: receiverPeer,
                    mime_type: probe.ref.mime_type,
                    mime: probe.ref.mime_type,
                    name: probe.ref.name,
                    file_id: probe.ref.file_id,
                    handled_machine: this.#pool.machineId,
                    handled_peer: this.#pool.peerId,
                    rehydrated: true,
                    probe_fast_path: true,
                    is_partial: true,
                    range_offset: 0,
                    range_length: enc.plainBytes,
                    file_total_bytes: probe.ref.bytes,
                    file_sha256: probe.ref.sha256,
                    has_more: probe.ref.bytes > enc.plainBytes,
                  },
                },
              };
            } finally {
              this.#mediaStore.deleteActiveTempPath(normTmpOneByte);
              this.#mediaStore.deleteActiveTempPath(normTmpCbin);
              await fs.unlink(tmpOneBytePath).catch(() => {});
              await fs.unlink(tmpCbinPath).catch(() => {});
            }
          }
          if (probe && ORIGIN_REHYDRATE_ERROR_CODES.has(probe.code || probe.reason)) {
            return await this.#buildOriginFailureResponse(fileId, probe, { includeThumbHint: true });
          }
        }
      }

      if (!meta && typeof this.#mediaStore.rehydrateFromOrigin === "function") {
        const rehyd = await this.#mediaStore.rehydrateFromOrigin(fileId, { pinOnSuccess: true });
        if (rehyd?.ok && rehyd.meta) {
          meta = rehyd.meta;
          pinnedForExport = true;
          wasRehydrated = Boolean(rehyd.rehydrated);
        } else if (rehyd && ORIGIN_REHYDRATE_ERROR_CODES.has(rehyd.code || rehyd.reason)) {
          return await this.#buildOriginFailureResponse(fileId, rehyd, { includeThumbHint: true });
        }
      }
      if (!meta && !directOnly && this.#peerSync) {
        try {
          meta = await this.#peerSync.ensureRemoteTransferFile(fileId, {
            variant: "original",
            sourceMachineHint,
          });
          if (meta) {
            this.#mediaStore.pinUpload(fileId);
            pinnedForExport = true;
          }
        } catch (err) {
          if (ORIGIN_REHYDRATE_ERROR_CODES.has(err?.code)) {
            return await this.#buildOriginFailureResponse(fileId, err, { includeThumbHint: true });
          }
          throw err;
        }
      }
      if (!meta) {
        if (await this.#mediaStore.hasLiveThumbOnDisk(fileId)) {
          return {
            status: 410,
            body: {
              ok: false,
              error_code: "ORIGINAL_EVICTED",
              has_thumb: true,
              thumb_url: `/api/v1/files/${fileId}?variant=thumb`,
              error_message: `Original file evicted under storage budget; thumbnail still available: ${fileId}`,
            },
          };
        }
        return { status: 404, body: { ok: false, error_code: "FILE_NOT_FOUND", error_message: `File not found or evicted: ${fileId}` } };
      }

      const refreshPinUntilMs =
        meta.bytes > this.#mediaStore.regularCutoffBytes || (meta.pinUntilMs ?? 0) > Date.now()
          ? Date.now() + 30 * 60 * 1000
          : 0;
      this.#mediaStore.touchUploadedFile(fileId, refreshPinUntilMs > 0 ? { pinUntilMs: refreshPinUntilMs } : undefined);

      const st = await fs.stat(meta.filePath).catch(() => null);
      if (!st || !st.isFile()) {
        this.#mediaStore.dropStaleUpload(fileId);
        if (await this.#mediaStore.hasLiveThumbOnDisk(fileId)) {
          return {
            status: 410,
            body: {
              ok: false,
              error_code: "ORIGINAL_EVICTED",
              has_thumb: true,
              thumb_url: `/api/v1/files/${fileId}?variant=thumb`,
              error_message: `Original file missing on disk; thumbnail still available: ${fileId}`,
            },
          };
        }
        return { status: 404, body: { ok: false, error_code: "FILE_NOT_FOUND", error_message: `File missing on disk: ${fileId}` } };
      }

      if (isRanged && rangeOffset >= st.size) {
        return {
          status: 416,
          body: {
            ok: false,
            error_code: "RANGE_NOT_SATISFIABLE",
            error_message: `range_offset (${rangeOffset}) out of bounds for file size ${st.size}`,
            file_total_bytes: st.size,
          },
        };
      }

      if (!isRanged && !forceBundle && st.size <= inlineMaxBytes) {
        const rawBuf = await fs.readFile(meta.filePath);
        const ext = path.extname(meta.name).toLowerCase();
        let outBuf = rawBuf;
        let encoding = "raw";
        if (!ALREADY_COMPRESSED_EXTS.has(ext) && rawBuf.length >= 1024) {
          const gz = await gzipAsync(rawBuf, { level: 6 });
          if (gz.length < rawBuf.length) {
            outBuf = gz;
            encoding = "gzip";
          }
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              mode: "inline",
              encoding,
              data_b64: outBuf.toString("base64"),
              bytes: rawBuf.length,
              plain_bytes: rawBuf.length,
              plain_sha256: meta.sha256,
              mime_type: meta.mime_type,
              mime: meta.mime_type,
              name: meta.name,
              file_id: meta.file_id,
              ...(wasRehydrated ? { rehydrated: true } : {}),
            },
          },
        };
      }

      if (!isRanged && st.size > singleBundleMaxPlain) {
        const effectiveMaxRange = Math.min(CHUNKED_MAX_PART_BYTES, singleBundleMaxPlain);
        const effectiveDefaultRange = Math.min(CHUNKED_DEFAULT_PART_BYTES, effectiveMaxRange);
        return {
          status: 413,
          body: {
            ok: false,
            error_code: "FILE_TOO_LARGE_USE_RANGE",
            error_message: `File (${st.size} bytes) exceeds single-bundle limit (${singleBundleMaxPlain} bytes); retry with range_offset and range_length (<= ${effectiveMaxRange})`,
            file_total_bytes: st.size,
            max_single_bundle_bytes: singleBundleMaxPlain,
            max_range_bytes: effectiveMaxRange,
            default_range_bytes: effectiveDefaultRange,
          },
        };
      }

      if (this.#pool.getAuthenticatedNodeIds().length === 0) {
        return {
          status: 503,
          body: { ok: false, error_code: "NO_ACTIVE_CLOUD_NODES", error_message: "No authenticated cloud relay node available for bundle export" },
        };
      }
      const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
      const verifiedCallerPeer =
        source === "remote_rpc" && typeof context?.callerPeerId === "string" && context.callerPeerId.trim()
          ? context.callerPeerId.trim()
          : "";
      const receiverPeer =
        verifiedCallerPeer ||
        (typeof payload.receiver_peer === "string" && payload.receiver_peer.trim()) ||
        "P_owner_android";
      const preferredNodeId =
        typeof payload.preferred_node_id === "string" && payload.preferred_node_id.trim()
          ? payload.preferred_node_id.trim()
          : typeof payload.node_id === "string" && payload.node_id.trim()
            ? payload.node_id.trim()
            : null;
      const bundleId = `cbin_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
      const tmpCbinPath = path.join(this.#mediaStore.bundleWorkDir, `exp_${bundleId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.cbin`);
      const normTmpCbin = normFsPath(tmpCbinPath);
      this.#mediaStore.addActiveTempPath(normTmpCbin);
      try {
        await fs.mkdir(this.#mediaStore.bundleWorkDir, { recursive: true });
        let enc;
        const effectiveMaxPlain = isRanged ? Math.min(CHUNKED_MAX_PART_BYTES, singleBundleMaxPlain) : singleBundleMaxPlain;
        if (useCbinV2) {
          enc = await encryptFileToCbinV2({
            inputPath: meta.filePath,
            outputPath: tmpCbinPath,
            bundleId,
            maxPlainBytes: effectiveMaxPlain,
            ...(isRanged ? { rangeOffset, rangeLength } : {}),
          });
        } else {
          const key32 = this.#pool.deriveEntityKey(ownerEntity);
          enc = await encryptFileToCbinV1({
            inputPath: meta.filePath,
            outputPath: tmpCbinPath,
            key32,
            bundleId,
            maxPlainBytes: effectiveMaxPlain,
            ...(isRanged ? { rangeOffset, rangeLength } : {}),
          });
        }
        const uploaded = await this.#pool.uploadBundle({
          bundlePath: tmpCbinPath,
          bundleSha256: enc.bundleSha256,
          totalBytes: enc.totalBytes,
          bundleId,
          targetEntity: ownerEntity,
          expectedReceivers: [receiverPeer],
          preferredNodeId,
          namespace: bundleNamespace,
          ttlSec: this.#catlinkBundleTtlSec,
          idleTimeoutMs: 15_000,
        });
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              mode: "bundle",
              ...(variant === "thumb" ? { variant: "original-fallback" } : {}),
              format: useCbinV2 ? "cbin-v2" : "cbin-v1",
              ...(useCbinV2
                ? {
                    cbin_version: 2,
                    file_key_hex: enc.fileKeyHex,
                    ...(bundleNamespace ? { namespace: bundleNamespace } : {}),
                  }
                : {}),
              bundle_id: uploaded.bundle_id,
              node_id: uploaded.node_id,
              total_bytes: uploaded.total_bytes,
              plain_bytes: enc.plainBytes,
              bundle_sha256: uploaded.bundle_sha256,
              sha256: uploaded.bundle_sha256,
              plain_sha256: enc.plainSha256,
              chunk_plain_size: enc.chunkPlainSize,
              expected_receiver: receiverPeer,
              mime_type: meta.mime_type,
              mime: meta.mime_type,
              name: meta.name,
              file_id: meta.file_id,
              handled_machine: this.#pool.machineId,
              handled_peer: this.#pool.peerId,
              ...(wasRehydrated ? { rehydrated: true } : {}),
              ...(isRanged
                ? {
                    is_partial: true,
                    range_offset: rangeOffset,
                    range_length: enc.plainBytes,
                    file_total_bytes: st.size,
                    file_sha256: meta.sha256,
                    has_more: rangeOffset + enc.plainBytes < st.size,
                  }
                : {}),
            },
          },
        };
      } finally {
        this.#mediaStore.deleteActiveTempPath(normTmpCbin);
        await fs.unlink(tmpCbinPath).catch(() => {});
      }
    } finally {
      this.#mediaStore.releaseExportSlot();
      if (pinnedForExport) this.#mediaStore.unpinUpload(fileId);
    }
  }

  async handleHttpFileUpload(req, res, urlObj) {
    if (!this.#mediaStore.tryAcquireUploadSlot(MAX_CONCURRENT_UPLOADS)) {
      writeJson(res, 429, { ok: false, error_code: "UPLOAD_BUSY", error_message: "Too many concurrent uploads" });
      return;
    }
    try {
      const contentType = String(req.headers["content-type"] ?? "");
      const explicitHeaderMime = String(req.headers["x-mime-type"] ?? "");
      const headerFilename = tryDecodeFilenameHeader(req.headers["x-filename"] ?? req.headers["x-file-name"] ?? "");
      const filename = urlObj.searchParams.get("filename") || headerFilename || "upload.bin";
      const uploadScope = normalizeUploadScope(urlObj.searchParams.get("scope") ?? req.headers["x-catlink-scope"] ?? "upload");
      let stored;
      if (contentType.toLowerCase().includes("multipart/form-data")) {
        const rawBuf = await readRawBodyBounded(req, this.#mediaStore.maxUploadBytes + 64 * 1024);
        const parsed = parseMultipartSingleFile(rawBuf, contentType);
        stored = await this.#mediaStore.storeUploadedBuffer(parsed.data, parsed.filename, {
          explicitMime: explicitHeaderMime || parsed.contentType || null,
          scope: uploadScope,
        });
      } else {
        stored = await this.#mediaStore.storeUploadedStream(req, filename, {
          explicitMime: explicitHeaderMime || contentType || null,
          scope: uploadScope,
        });
      }
      writeJson(res, 200, {
        ok: true,
        data: {
          ...stored,
          handled_machine: this.#pool.machineId,
          handled_peer: this.#pool.peerId,
        },
      });
    } finally {
      this.#mediaStore.releaseUploadSlot();
    }
  }

  async handleHttpBinaryThumbPut(req, res, fileId) {
    const contentType = String(req.headers["content-type"] ?? "");
    const explicitHeaderMime = String(req.headers["x-mime-type"] ?? "");
    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_CHAT_THUMB_BYTES) {
      res.setHeader("Connection", "close");
      writeJson(res, 413, {
        ok: false,
        error_code: "THUMB_TOO_LARGE",
        error_message: `Thumbnail exceeds ${MAX_CHAT_THUMB_BYTES} bytes limit`,
      });
      req.resume();
      return;
    }
    let hardRejected = false;
    const rawBuf = await new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let overflow = false;
      let settled = false;
      const doneErr = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      req.on("data", (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > MAX_CHAT_THUMB_BYTES) {
          overflow = true;
          chunks.length = 0;
          if (total > MAX_CHAT_THUMB_BYTES * 4) {
            hardRejected = true;
            settled = true;
            res.setHeader("Connection", "close");
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                ok: false,
                error_code: "THUMB_TOO_LARGE",
                error_message: `Thumbnail exceeds ${MAX_CHAT_THUMB_BYTES} bytes limit`,
              }),
              () => {
                try {
                  req.resume();
                  res.socket?.end();
                  const forceTimer = setTimeout(() => {
                    try { res.socket?.destroy(); } catch {}
                  }, 250);
                  forceTimer.unref?.();
                } catch {}
              }
            );
            resolve(null);
          }
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (settled) return;
        settled = true;
        if (overflow) {
          reject(createRelayError("THUMB_TOO_LARGE", `Thumbnail exceeds ${MAX_CHAT_THUMB_BYTES} bytes limit`));
          return;
        }
        resolve(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total));
      });
      req.on("error", doneErr);
      req.on("aborted", () => doneErr(createRelayError("HTTP_ABORTED", "Request aborted by client")));
    });
    if (hardRejected || rawBuf === null) return;
    const stored = await this.#mediaStore.storeChatThumb(fileId, rawBuf, explicitHeaderMime || contentType);
    const linked = this.#mediaStore.getUploadedFile(fileId) || this.#mediaStore.getFileOriginRef?.(fileId);
    if (this.#peerSync && linked) {
      void this.#peerSync.broadcastTransferThumb(fileId, rawBuf, stored.mime_type).catch(() => {});
    }
    writeJson(res, 200, { ok: true, data: stored });
  }

  async handleHttpFileGet(req, res, urlObj, fileId) {
    const variant = String(urlObj.searchParams.get("variant") ?? "").trim().toLowerCase();
    const directOnly = urlObj.searchParams.get("direct_only") === "1" || urlObj.searchParams.get("direct_only") === "true";
    const sourceMachineHint = String(urlObj.searchParams.get("source_machine") ?? "").trim();
    if (this.#pool.isTransferFileTombstoned(fileId)) {
      writeJson(res, 404, { ok: false, error_code: "FILE_NOT_FOUND", error_message: "Transfer file has been deleted" });
      return;
    }
    if (variant === "thumb") {
      let thumb = this.#mediaStore.getChatThumb(fileId);
      let remoteThumbErr = null;
      if (!thumb && !directOnly && this.#peerSync) {
        try {
          thumb = await this.#peerSync.ensureRemoteTransferFile(fileId, {
            variant: "thumb",
            sourceMachineHint,
          });
        } catch (err) {
          const code = err?.code;
          if (
            code === "SOURCE_MACHINE_OFFLINE" ||
            code === "PEER_RPC_TIMEOUT" ||
            code === "NO_ACTIVE_CLOUD_NODES" ||
            code === "ALL_CLOUD_NODES_FAILED" ||
            code === "CONNECTION_CLOSED"
          ) {
            remoteThumbErr = err;
          } else {
            thumb = null;
          }
        }
      }
      if (thumb) {
        this.#mediaStore.pinThumb(fileId);
        try {
          const st = await fs.stat(thumb.filePath).catch(() => null);
          if (st && st.isFile()) {
            this.#mediaStore.touchChatThumb(fileId);
            res.setHeader("X-CatLink-Variant", "thumb");
            await streamFileWithRange(req, res, thumb.filePath, path.basename(thumb.filePath), thumb.mime_type);
            return;
          }
          this.#mediaStore.dropStaleThumb(fileId);
        } finally {
          this.#mediaStore.unpinThumb(fileId);
        }
      }
      // For cross-Bridge direct_only thumb fetches, never fall back to streaming huge originals.
      // For local UI thumb requests, only fall back to an ALREADY-LOCAL cached original (never trigger remote original fetch).
      if (directOnly) {
        writeJson(res, 404, { ok: false, error_code: "THUMB_NOT_FOUND", error_message: "Thumbnail not available" });
        return;
      }
      const fallbackMeta = this.#mediaStore.getUploadedFile(fileId);
      if (!fallbackMeta) {
        if (remoteThumbErr) throw remoteThumbErr;
        writeJson(res, 404, { ok: false, error_code: "THUMB_NOT_FOUND", error_message: "Thumbnail not available" });
        return;
      }
      const fbStat = await fs.stat(fallbackMeta.filePath).catch(() => null);
      if (!fbStat || !fbStat.isFile()) {
        this.#mediaStore.dropStaleUpload(fileId);
        if (remoteThumbErr) throw remoteThumbErr;
        writeJson(res, 404, { ok: false, error_code: "FILE_NOT_FOUND", error_message: "File not found or evicted" });
        return;
      }
      this.#mediaStore.touchUploadedFile(fileId);
      this.#mediaStore.pinUpload(fileId);
      try {
        res.setHeader("X-CatLink-Variant", "original-fallback");
        await streamFileWithRange(req, res, fallbackMeta.filePath, fallbackMeta.name, fallbackMeta.mime_type);
      } finally {
        this.#mediaStore.unpinUpload(fileId);
      }
      return;
    }

    let meta = this.#mediaStore.getUploadedFile(fileId);
    let wasRehydrated = false;
    let pinnedForGet = false;
    try {
      let origStat = null;
      if (meta) {
        this.#mediaStore.pinUpload(fileId);
        pinnedForGet = true;
        origStat = await fs.stat(meta.filePath).catch(() => null);
        if (!origStat || !origStat.isFile()) {
          this.#mediaStore.unpinUpload(fileId);
          pinnedForGet = false;
          this.#mediaStore.dropStaleUpload(fileId);
          meta = null;
          origStat = null;
        }
      }
      if (!meta && typeof this.#mediaStore.rehydrateFromOrigin === "function") {
        const rehyd = await this.#mediaStore.rehydrateFromOrigin(fileId, { pinOnSuccess: true });
        if (rehyd?.ok && rehyd.meta) {
          meta = rehyd.meta;
          pinnedForGet = true;
          wasRehydrated = Boolean(rehyd.rehydrated);
          origStat = await fs.stat(meta.filePath).catch(() => null);
        } else if (rehyd && ORIGIN_REHYDRATE_ERROR_CODES.has(rehyd.code || rehyd.reason)) {
          const failRes = await this.#buildOriginFailureResponse(fileId, rehyd, { includeThumbHint: true });
          writeJson(res, failRes.status, failRes.body);
          return;
        }
      }
      if (!meta && !directOnly && this.#peerSync) {
        try {
          meta = await this.#peerSync.ensureRemoteTransferFile(fileId, {
            variant: "original",
            sourceMachineHint,
          });
        } catch (err) {
          if (ORIGIN_REHYDRATE_ERROR_CODES.has(err?.code)) {
            const failRes = await this.#buildOriginFailureResponse(fileId, err, { includeThumbHint: true });
            writeJson(res, failRes.status, failRes.body);
            return;
          }
          throw err;
        }
        if (meta) {
          this.#mediaStore.pinUpload(fileId);
          pinnedForGet = true;
          origStat = await fs.stat(meta.filePath).catch(() => null);
        }
      }
      if (!meta || !origStat || !origStat.isFile()) {
        if (meta) this.#mediaStore.dropStaleUpload(fileId);
        if (await this.#mediaStore.hasLiveThumbOnDisk(fileId)) {
          writeJson(res, 410, {
            ok: false,
            error_code: "ORIGINAL_EVICTED",
            has_thumb: true,
            thumb_url: `/api/v1/files/${fileId}?variant=thumb`,
            error_message: "Original media was evicted under storage budget; thumbnail is still available",
          });
          return;
        }
        writeJson(res, 404, { ok: false, error_code: "FILE_NOT_FOUND", error_message: "File not found or evicted" });
        return;
      }
      const refreshGetPinUntilMs =
        meta.bytes > this.#mediaStore.regularCutoffBytes || (meta.pinUntilMs ?? 0) > Date.now()
          ? Date.now() + 30 * 60 * 1000
          : 0;
      this.#mediaStore.touchUploadedFile(
        fileId,
        refreshGetPinUntilMs > 0 ? { pinUntilMs: refreshGetPinUntilMs } : undefined
      );
      if (wasRehydrated) {
        res.setHeader("X-CatLink-Rehydrated", "1");
      }
      await streamFileWithRange(req, res, meta.filePath, meta.name, meta.mime_type);
    } finally {
      if (pinnedForGet) this.#mediaStore.unpinUpload(fileId);
    }
  }

  async handleHttpBundleEntryGet(req, res, urlObj, rawBundleId, rawEntryPath) {
    const bundleId = safeDecodeURIComponent(rawBundleId);
    const rawEntryName = safeDecodeURIComponent(rawEntryPath);
    const safeRelPath = sanitizeBundleEntryRelPath(rawEntryName);
    if (!safeRelPath) {
      writeJson(res, 400, { ok: false, error_code: "ENTRY_NAME_INVALID", error_message: "Invalid bundle entry path" });
      return;
    }
    const { safeKey, dir: extractedDir } = await this.#mediaStore.ensureBundleExtracted(
      bundleId,
      urlObj.searchParams.get("node_id") || null
    );
    const targetPath = path.resolve(extractedDir, ...safeRelPath.split("/"));
    if (!isPathInsideRoot(extractedDir, targetPath)) {
      writeJson(res, 400, { ok: false, error_code: "ENTRY_PATH_FORBIDDEN", error_message: "Path traversal blocked" });
      return;
    }
    this.#mediaStore.pinBundle(safeKey);
    try {
      await streamFileWithRange(req, res, targetPath, path.basename(safeRelPath));
    } finally {
      this.#mediaStore.unpinBundle(safeKey);
    }
  }
}
