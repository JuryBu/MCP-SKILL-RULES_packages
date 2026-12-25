import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createRelayError } from "../protocol.mjs";
import { decryptCbinV1ToOffset, decryptCbinV2ToOffset } from "../catlink-bin-crypto.mjs";
import { CATLINK_OWNER_ENTITY } from "../catlink-rpc.mjs";
import {
  MAX_CONCURRENT_UPLOADS,
  SHA256_HEX_RE,
  normFsPath,
  normalizeUploadScope,
  sanitizeSafeFileName,
  writeJson,
} from "./http-utils.mjs";

export const CHUNKED_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
export const CHUNKED_DEFAULT_PART_BYTES = 8 * 1024 * 1024; // 8 MiB
export const CHUNKED_MIN_PART_BYTES = 1 * 1024 * 1024; // 1 MiB (for multi-part sessions)
export const CHUNKED_MAX_PART_BYTES = 16 * 1024 * 1024; // 16 MiB
export const CHUNKED_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours (sliding window refreshed on each part)
export const CHUNKED_COMPLETED_RETAIN_MS = 10 * 60 * 1000; // 10 min idempotent complete() reply cache
export const CHUNKED_LARGE_FILE_PIN_MS = 30 * 60 * 1000; // 30 min LRU immunity for chat large uploads (slides on read)
export const CHUNKED_TRANSFER_LARGE_FILE_PIN_MS = 24 * 60 * 60 * 1000; // 24h LRU immunity for oversized transfer items
export const CHUNKED_MIN_FREE_DISK_BYTES = 512 * 1024 * 1024; // 512 MiB system safety headroom
export const CHUNKED_MAX_ACTIVE_SESSIONS = 16;
export const CHUNKED_MAX_CONCURRENT_PARTS_PER_SESSION = 6;
const CHUNKED_MAX_GLOBAL_CONCURRENT_PARTS = Math.max(4, MAX_CONCURRENT_UPLOADS - 2); // Always leave 2 slots for regular single-shot uploads
const CHUNKED_COMPLETED_MAX_ENTRIES = 128;
const CHUNKED_SWEEP_INTERVAL_MS = 60_000;
const CHUNKED_HASH_BUF_BYTES = 256 * 1024;
const CLIENT_UPLOAD_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

async function writeAllAt(handle, buf, position, shouldAbort = null) {
  let off = 0;
  let pos = position;
  while (off < buf.length) {
    if (shouldAbort && shouldAbort()) {
      throw createRelayError("HTTP_ABORTED", "Chunked part write aborted");
    }
    const { bytesWritten } = await handle.write(buf, off, buf.length - off, pos);
    if (!bytesWritten) {
      throw createRelayError("UPLOAD_WRITE_FAILED", "No progress writing chunked upload part");
    }
    off += bytesWritten;
    pos += bytesWritten;
  }
}

async function computeFileSha256Streaming(filePath, expectedBytes) {
  const handle = await fs.open(filePath, "r");
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size !== expectedBytes) {
      throw createRelayError(
        "UPLOAD_INCOMPLETE",
        `Staged file size mismatch: actual=${st.size}, expected=${expectedBytes}`
      );
    }
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(CHUNKED_HASH_BUF_BYTES, Math.max(4096, expectedBytes)));
    let pos = 0;
    while (pos < expectedBytes) {
      const toRead = Math.min(buf.length, expectedBytes - pos);
      const { bytesRead } = await handle.read(buf, 0, toRead, pos);
      if (bytesRead <= 0) {
        throw createRelayError("UPLOAD_INCOMPLETE", `Unexpected EOF verifying chunked file at offset ${pos}`);
      }
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest("hex");
  } finally {
    await handle.close().catch(() => {});
  }
}

function rejectAndCloseSocket(req, res, status, bodyObj) {
  if (res.writableEnded || res.destroyed) return;
  res.setHeader("Connection", "close");
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(bodyObj), () => {
    try {
      req.resume();
      res.socket?.end();
      const forceTimer = setTimeout(() => {
        try {
          res.socket?.destroy();
        } catch {}
      }, 250);
      forceTimer.unref?.();
    } catch {}
  });
}

function drainStreamBounded(req, maxDrainBytes) {
  if (req.readableEnded) return Promise.resolve({ ok: true, reason: "ended" });
  if (req.aborted || req.destroyed || req.errored) return Promise.resolve({ ok: false, reason: "aborted" });
  return new Promise((resolve) => {
    let drained = 0;
    let done = false;
    const finish = (ok, reason) => {
      if (done) return;
      done = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onErr);
      req.off("aborted", onErr);
      req.off("close", onClose);
      resolve({ ok, reason });
    };
    const onData = (chunk) => {
      drained += chunk.length;
      if (drained > maxDrainBytes) {
        req.pause();
        finish(false, "oversize");
      }
    };
    const onEnd = () => finish(true, "ended");
    const onErr = () => finish(false, "aborted");
    const onClose = () => {
      if (!req.complete) finish(false, "aborted");
      else finish(true, "ended");
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onErr);
    req.once("aborted", onErr);
    req.once("close", onClose);
    req.resume();
  });
}

/**
 * Bounded, streaming, out-of-order concurrent chunked upload coordinator for CatLink v3.1.9.
 * Enables unlimited-feeling large file uploads (up to 4 GiB) over unchanged 64 MiB cloud relay
 * nodes (via 8 MiB sliding-window CBIN parts + immediate 0x25 release) and direct LAN HTTP pwrite,
 * while keeping V8 heap usage strictly flat (< 1 MiB per concurrent part).
 */
export class ChunkedUploadManager {
  #pool;
  #mediaStore;
  #ownerSyncEntity;
  #maxTotalBytes;
  #minPartBytes;
  #maxPartBytes;
  #ttlMs;
  #minFreeDiskBytes;
  #sessions = new Map(); // uploadId -> session
  #byClientUploadId = new Map(); // clientUploadId -> uploadId
  #pendingInitByClientId = new Map(); // clientUploadId -> Promise<initResult>
  #pendingInitCount = 0;
  #pendingReservedBytes = 0;
  #globalActivePartOps = 0;
  #completedByUploadId = new Map(); // uploadId -> { result, completedAtMs }
  #recentlyCancelledUploads = new Map(); // uploadId -> cancelledAtMs (for late 5G import-part bundle cleanup)
  #sweepTimer = null;
  #closed = false;

  constructor({
    pool,
    mediaStore,
    ownerSyncEntity = null,
    maxTotalBytes = CHUNKED_MAX_TOTAL_BYTES,
    minPartBytes = CHUNKED_MIN_PART_BYTES,
    maxPartBytes = CHUNKED_MAX_PART_BYTES,
    ttlMs = CHUNKED_UPLOAD_TTL_MS,
    minFreeDiskBytes = CHUNKED_MIN_FREE_DISK_BYTES,
  }) {
    this.#pool = pool;
    this.#mediaStore = mediaStore;
    this.#ownerSyncEntity = ownerSyncEntity;
    const parsedMaxTotal = Number(maxTotalBytes);
    this.#maxTotalBytes = Number.isFinite(parsedMaxTotal) && parsedMaxTotal >= 1024 ? Math.floor(parsedMaxTotal) : CHUNKED_MAX_TOTAL_BYTES;
    const parsedMinPart = Number(minPartBytes);
    this.#minPartBytes = Number.isFinite(parsedMinPart) && parsedMinPart >= 1024 ? Math.floor(parsedMinPart) : CHUNKED_MIN_PART_BYTES;
    const parsedMaxPart = Number(maxPartBytes);
    this.#maxPartBytes = Math.max(
      this.#minPartBytes,
      Number.isFinite(parsedMaxPart) && parsedMaxPart >= 1024 ? Math.floor(parsedMaxPart) : CHUNKED_MAX_PART_BYTES
    );
    const parsedTtl = Number(ttlMs);
    this.#ttlMs = Number.isFinite(parsedTtl) && parsedTtl >= 10_000 ? Math.floor(parsedTtl) : CHUNKED_UPLOAD_TTL_MS;
    const parsedMinFree = Number(minFreeDiskBytes);
    this.#minFreeDiskBytes =
      Number.isFinite(parsedMinFree) && parsedMinFree >= 0 ? Math.floor(parsedMinFree) : CHUNKED_MIN_FREE_DISK_BYTES;

    this.#startSweepTimer();
  }

  #startSweepTimer() {
    if (this.#sweepTimer) return;
    this.#sweepTimer = setInterval(() => {
      void this.sweepExpired().catch(() => {});
    }, CHUNKED_SWEEP_INTERVAL_MS);
    this.#sweepTimer.unref?.();
  }

  resetForStart() {
    this.#closed = false;
    this.#startSweepTimer();
  }

  get activeSessionCount() {
    return this.#sessions.size;
  }

  #expectedPartBytes(session, partIndex) {
    if (partIndex === session.totalParts - 1) {
      return session.totalBytes - partIndex * session.partSize;
    }
    return session.partSize;
  }

  #listSortedReceivedParts(session) {
    return [...session.receivedParts.keys()].sort((a, b) => a - b);
  }

  #reservedRemainingBytes() {
    let sum = this.#pendingReservedBytes;
    for (const s of this.#sessions.values()) {
      if (s.cancelled) continue;
      // On non-sparse filesystems (Windows NTFS), writing at high offset allocates [0, maxWrittenEnd) on disk,
      // already deducted from fs.statfs().bavail. Using max(writtenSum, maxWrittenEnd) avoids double-charging.
      let writtenSum = 0;
      for (const p of s.receivedParts.values()) writtenSum += p.bytes;
      const alreadyAllocated = Math.max(writtenSum, s.maxWrittenEnd ?? 0);
      sum += Math.max(0, s.totalBytes - alreadyAllocated);
    }
    return sum;
  }

  #pruneCompletedCache(now = Date.now()) {
    for (const [uid, entry] of this.#completedByUploadId.entries()) {
      if (now - entry.completedAtMs > CHUNKED_COMPLETED_RETAIN_MS) {
        this.#completedByUploadId.delete(uid);
      }
    }
    while (this.#completedByUploadId.size > CHUNKED_COMPLETED_MAX_ENTRIES) {
      const oldestKey = this.#completedByUploadId.keys().next().value;
      if (!oldestKey) break;
      this.#completedByUploadId.delete(oldestKey);
    }
    for (const [uid, ts] of this.#recentlyCancelledUploads.entries()) {
      if (now - ts > CHUNKED_COMPLETED_RETAIN_MS) {
        this.#recentlyCancelledUploads.delete(uid);
      }
    }
    while (this.#recentlyCancelledUploads.size > CHUNKED_COMPLETED_MAX_ENTRIES) {
      const oldestKey = this.#recentlyCancelledUploads.keys().next().value;
      if (!oldestKey) break;
      this.#recentlyCancelledUploads.delete(oldestKey);
    }
  }

  #rememberCancelledUpload(uploadId) {
    this.#recentlyCancelledUploads.set(uploadId, Date.now());
    this.#pruneCompletedCache();
  }

  async #cleanupStagingFile(session) {
    this.#mediaStore.deleteActiveTempPath(session.normStagingPath);
    await fs.unlink(session.stagingPath).catch(() => {});
  }

  async sweepExpired(now = Date.now()) {
    this.#pruneCompletedCache(now);
    const expired = [];
    // Synchronously mark & detach all expired idle sessions BEFORE awaiting unlink to avoid cross-await races
    for (const session of [...this.#sessions.values()]) {
      if (now > session.expiresAtMs && session.activePartOps === 0 && !session.completing) {
        session.cancelled = true;
        this.#sessions.delete(session.uploadId);
        this.#rememberCancelledUpload(session.uploadId);
        if (session.clientUploadId && this.#byClientUploadId.get(session.clientUploadId) === session.uploadId) {
          this.#byClientUploadId.delete(session.clientUploadId);
        }
        expired.push(session);
      }
    }
    if (expired.length > 0) {
      await Promise.allSettled(expired.map((s) => this.#cleanupStagingFile(s)));
    }
    return expired.length;
  }

  async handleInit(body) {
    if (this.#closed) {
      throw createRelayError("GATEWAY_CLOSED", "Gateway is closing");
    }
    await this.sweepExpired();
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};

    const rawClientId =
      typeof payload.client_upload_id === "string" && payload.client_upload_id.trim()
        ? payload.client_upload_id.trim()
        : null;
    if (rawClientId && !CLIENT_UPLOAD_ID_RE.test(rawClientId)) {
      return {
        status: 400,
        body: { ok: false, error_code: "UPLOAD_INVALID", error_message: "Invalid client_upload_id format" },
      };
    }

    const totalBytes = Number(payload.total_bytes);
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
      return {
        status: 400,
        body: { ok: false, error_code: "UPLOAD_INVALID", error_message: "total_bytes must be a positive safe integer" },
      };
    }
    if (totalBytes > this.#maxTotalBytes) {
      return {
        status: 413,
        body: {
          ok: false,
          error_code: "FILE_TOO_LARGE",
          error_message: `total_bytes (${totalBytes}) exceeds chunked upload limit (${this.#maxTotalBytes})`,
        },
      };
    }

    const rawPartSize =
      payload.part_size !== undefined && payload.part_size !== null
        ? Number(payload.part_size)
        : Math.min(CHUNKED_DEFAULT_PART_BYTES, Math.max(this.#minPartBytes, totalBytes));
    if (!Number.isSafeInteger(rawPartSize) || rawPartSize <= 0 || rawPartSize > this.#maxPartBytes) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "UPLOAD_INVALID",
          error_message: `part_size must be an integer in [1, ${this.#maxPartBytes}]`,
        },
      };
    }

    const expectedTotalParts = Math.ceil(totalBytes / rawPartSize);
    const totalParts =
      payload.total_parts !== undefined && payload.total_parts !== null
        ? Number(payload.total_parts)
        : expectedTotalParts;
    if (!Number.isSafeInteger(totalParts) || totalParts <= 0 || totalParts !== expectedTotalParts) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "UPLOAD_INVALID",
          error_message: `total_parts (${totalParts}) does not match ceil(total_bytes / part_size) (${expectedTotalParts})`,
        },
      };
    }
    if (totalParts > 1 && rawPartSize < this.#minPartBytes) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "UPLOAD_INVALID",
          error_message: `Multi-part uploads require part_size >= ${this.#minPartBytes} bytes`,
        },
      };
    }
    if (totalParts === 1 && rawPartSize < totalBytes) {
      return {
        status: 400,
        body: { ok: false, error_code: "UPLOAD_INVALID", error_message: "Single-part part_size must be >= total_bytes" },
      };
    }

    const scope = normalizeUploadScope(payload.scope);
    const safeName = sanitizeSafeFileName(payload.filename ?? payload.name ?? "upload.bin", "upload.bin");
    const explicitMime =
      typeof payload.mime_type === "string" && payload.mime_type.trim()
        ? payload.mime_type.trim()
        : typeof payload.mime === "string" && payload.mime.trim()
          ? payload.mime.trim()
          : null;
    const rawFileSha =
      typeof payload.file_sha256 === "string" && payload.file_sha256.trim()
        ? payload.file_sha256.trim().toLowerCase()
        : null;
    if (rawFileSha && !SHA256_HEX_RE.test(rawFileSha)) {
      return {
        status: 400,
        body: { ok: false, error_code: "UPLOAD_INVALID", error_message: "file_sha256 must be a valid 64-hex string" },
      };
    }

    // Coalesce concurrent init calls sharing the same client_upload_id to prevent TOCTOU orphan sessions
    if (rawClientId && this.#pendingInitByClientId.has(rawClientId)) {
      await this.#pendingInitByClientId.get(rawClientId).catch(() => {});
    }

    // Idempotent resume on matching client_upload_id
    if (rawClientId) {
      const existingId = this.#byClientUploadId.get(rawClientId);
      const existing = existingId ? this.#sessions.get(existingId) : null;
      if (existing && !existing.cancelled) {
        const sameParams =
          existing.totalBytes === totalBytes &&
          existing.partSize === rawPartSize &&
          existing.totalParts === totalParts &&
          existing.scope === scope &&
          existing.filename === safeName &&
          (!explicitMime || !existing.mimeType || existing.mimeType === explicitMime) &&
          (existing.fileSha256 ?? null) === (rawFileSha ?? null);
        if (!sameParams) {
          return {
            status: 409,
            body: {
              ok: false,
              error_code: "UPLOAD_CONFLICT",
              error_message: "client_upload_id already active with different upload parameters",
            },
          };
        }
        existing.expiresAtMs = Date.now() + this.#ttlMs;
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              upload_id: existing.uploadId,
              part_size: existing.partSize,
              total_parts: existing.totalParts,
              received_parts: this.#listSortedReceivedParts(existing),
              expires_at_ms: existing.expiresAtMs,
              resumed: true,
              handled_machine: this.#pool.machineId,
              handled_peer: this.#pool.peerId,
            },
          },
        };
      }
    }

    if (this.#sessions.size + this.#pendingInitCount >= CHUNKED_MAX_ACTIVE_SESSIONS) {
      return {
        status: 429,
        body: {
          ok: false,
          error_code: "UPLOAD_BUSY",
          error_message: `Too many active chunked upload sessions (max ${CHUNKED_MAX_ACTIVE_SESSIONS})`,
        },
      };
    }

    const createSessionPromise = (async () => {
      this.#pendingInitCount += 1;
      this.#pendingReservedBytes += totalBytes;
      let reservedDeducted = false;
      const releasePending = () => {
        if (reservedDeducted) return;
        reservedDeducted = true;
        this.#pendingInitCount = Math.max(0, this.#pendingInitCount - 1);
        this.#pendingReservedBytes = Math.max(0, this.#pendingReservedBytes - totalBytes);
      };

      try {
        const targetRoot = scope === "transfer" ? this.#mediaStore.transferRoot : this.#mediaStore.uploadRoot;
        await fs.mkdir(targetRoot, { recursive: true });

        // Verify disk free headroom before allocating staging session
        if (typeof fs.statfs === "function") {
          try {
            const stfs = await fs.statfs(targetRoot);
            const availBytes = Number(stfs.bavail) * Number(stfs.bsize);
            // #reservedRemainingBytes() already includes this init's totalBytes via #pendingReservedBytes
            const neededBytes = this.#reservedRemainingBytes() + this.#minFreeDiskBytes;
            if (Number.isFinite(availBytes) && availBytes < neededBytes) {
              return {
                status: 507,
                body: {
                  ok: false,
                  error_code: "INSUFFICIENT_STORAGE",
                  error_message: `Insufficient free disk space (available=${availBytes}, required_with_headroom=${neededBytes})`,
                  available_bytes: availBytes,
                  required_bytes: neededBytes,
                },
              };
            }
          } catch {
            // Non-fatal if filesystem does not expose statfs
          }
        }

        if (this.#closed) {
          throw createRelayError("GATEWAY_CLOSED", "Gateway is closing");
        }

        const uploadId = `cu_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
        const stagingPath = path.join(targetRoot, `chunked_${uploadId}.tmp.${process.pid}.partfile`);
        const normStagingPath = normFsPath(stagingPath);
        this.#mediaStore.addActiveTempPath(normStagingPath);

        let initHandle = null;
        try {
          initHandle = await fs.open(stagingPath, "wx", 0o600);
          await initHandle.close();
          initHandle = null;
        } catch (err) {
          if (initHandle) await initHandle.close().catch(() => {});
          this.#mediaStore.deleteActiveTempPath(normStagingPath);
          await fs.unlink(stagingPath).catch(() => {});
          throw err;
        }

        const now = Date.now();
        const session = {
          uploadId,
          clientUploadId: rawClientId,
          filename: safeName,
          mimeType: explicitMime,
          scope,
          totalBytes,
          partSize: rawPartSize,
          totalParts,
          fileSha256: rawFileSha,
          stagingPath,
          normStagingPath,
          receivedParts: new Map(),
          inflightParts: new Set(),
          maxWrittenEnd: 0,
          activePartOps: 0,
          completing: false,
          cancelled: false,
          createdAtMs: now,
          expiresAtMs: now + this.#ttlMs,
        };
        this.#sessions.set(uploadId, session);
        if (rawClientId) {
          this.#byClientUploadId.set(rawClientId, uploadId);
        }
        releasePending();

        return {
          status: 200,
          body: {
            ok: true,
            data: {
              upload_id: uploadId,
              part_size: session.partSize,
              total_parts: session.totalParts,
              received_parts: [],
              expires_at_ms: session.expiresAtMs,
              handled_machine: this.#pool.machineId,
              handled_peer: this.#pool.peerId,
            },
          },
        };
      } finally {
        releasePending();
      }
    })();

    if (rawClientId) {
      this.#pendingInitByClientId.set(rawClientId, createSessionPromise);
    }
    try {
      return await createSessionPromise;
    } finally {
      if (rawClientId && this.#pendingInitByClientId.get(rawClientId) === createSessionPromise) {
        this.#pendingInitByClientId.delete(rawClientId);
      }
    }
  }

  /**
   * Streaming HTTP direct part upload (`PUT /api/v1/files/uploads/:upload_id/parts/:part_index`).
   * Writes directly to `part_index * part_size` via positioned `pwrite` with constant low heap usage.
   */
  async handleHttpPartPut(req, res, uploadId, rawPartIndex) {
    const partIndex = Number(rawPartIndex);
    const session = this.#sessions.get(uploadId);
    if (!session || session.cancelled) {
      rejectAndCloseSocket(req, res, 404, {
        ok: false,
        error_code: "UPLOAD_NOT_FOUND",
        error_message: `Upload session not found: ${uploadId}`,
      });
      return;
    }
    if (!Number.isSafeInteger(partIndex) || partIndex < 0 || partIndex >= session.totalParts) {
      rejectAndCloseSocket(req, res, 400, {
        ok: false,
        error_code: "PART_INDEX_INVALID",
        error_message: `part_index ${rawPartIndex} out of range [0, ${session.totalParts - 1}]`,
      });
      return;
    }
    if (session.completing) {
      rejectAndCloseSocket(req, res, 409, {
        ok: false,
        error_code: "UPLOAD_COMPLETING",
        error_message: "Upload session is completing",
      });
      return;
    }

    const rawExpectedSha = String(req.headers["x-part-sha256"] ?? "").trim().toLowerCase();
    if (rawExpectedSha && !SHA256_HEX_RE.test(rawExpectedSha)) {
      rejectAndCloseSocket(req, res, 400, {
        ok: false,
        error_code: "UPLOAD_INVALID",
        error_message: "X-Part-Sha256 must be a valid 64-hex string",
      });
      return;
    }

    const expectedBytes = this.#expectedPartBytes(session, partIndex);
    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > expectedBytes) {
      rejectAndCloseSocket(req, res, 413, {
        ok: false,
        error_code: "PART_TOO_LARGE",
        error_message: `Part ${partIndex} Content-Length (${declaredLen}) exceeds expected ${expectedBytes} bytes`,
      });
      return;
    }

    const already = session.receivedParts.get(partIndex);
    if (already) {
      if (rawExpectedSha && already.sha256 !== rawExpectedSha) {
        rejectAndCloseSocket(req, res, 409, {
          ok: false,
          error_code: "PART_CONFLICT",
          error_message: `Part ${partIndex} already received with a different SHA-256`,
        });
        return;
      }
      session.activePartOps += 1;
      try {
        const drainRes = await drainStreamBounded(req, expectedBytes + 64 * 1024);
        if (!drainRes.ok) {
          if (drainRes.reason === "oversize") {
            rejectAndCloseSocket(req, res, 413, {
              ok: false,
              error_code: "PART_TOO_LARGE",
              error_message: `Duplicate part ${partIndex} exceeded expected ${expectedBytes} bytes`,
            });
          } else {
            rejectAndCloseSocket(req, res, 400, {
              ok: false,
              error_code: "HTTP_ABORTED",
              error_message: "Duplicate part upload aborted before completion",
            });
          }
          return;
        }
        if (session.cancelled) {
          writeJson(res, 404, { ok: false, error_code: "UPLOAD_NOT_FOUND", error_message: "Upload session cancelled" });
          return;
        }
        session.expiresAtMs = Date.now() + this.#ttlMs;
        writeJson(res, 200, {
          ok: true,
          data: {
            part_index: partIndex,
            bytes: already.bytes,
            sha256: already.sha256,
            received_count: session.receivedParts.size,
            total_parts: session.totalParts,
            deduplicated: true,
            handled_machine: this.#pool.machineId,
            handled_peer: this.#pool.peerId,
          },
        });
        return;
      } finally {
        session.activePartOps = Math.max(0, session.activePartOps - 1);
        if (session.cancelled && session.activePartOps === 0) {
          await this.#cleanupStagingFile(session);
        }
      }
    }

    if (session.inflightParts.has(partIndex)) {
      rejectAndCloseSocket(req, res, 409, {
        ok: false,
        error_code: "PART_IN_PROGRESS",
        error_message: `Part ${partIndex} is already uploading`,
      });
      return;
    }
    if (
      session.activePartOps >= CHUNKED_MAX_CONCURRENT_PARTS_PER_SESSION ||
      this.#globalActivePartOps >= CHUNKED_MAX_GLOBAL_CONCURRENT_PARTS ||
      !this.#mediaStore.tryAcquireUploadSlot(MAX_CONCURRENT_UPLOADS)
    ) {
      rejectAndCloseSocket(req, res, 429, {
        ok: false,
        error_code: "UPLOAD_BUSY",
        error_message: "Too many concurrent part uploads",
      });
      return;
    }

    session.inflightParts.add(partIndex);
    session.activePartOps += 1;
    this.#globalActivePartOps += 1;
    let handle = null;
    const baseOffset = partIndex * session.partSize;
    const hash = crypto.createHash("sha256");
    let writtenBytes = 0;

    try {
      handle = await fs.open(session.stagingPath, "r+");
      if (session.cancelled) {
        rejectAndCloseSocket(req, res, 404, {
          ok: false,
          error_code: "UPLOAD_NOT_FOUND",
          error_message: "Upload session cancelled",
        });
        return;
      }
      if (req.aborted || req.destroyed || req.errored) {
        throw createRelayError("HTTP_ABORTED", "Part upload disconnected before stream attach");
      }

      if (!req.readableEnded) {
        await new Promise((resolve, reject) => {
          let settled = false;
          let failing = false;
          let aborted = false;
          let ended = false;
          let writeChain = Promise.resolve();

          const cleanupListeners = () => {
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onErr);
            req.off("aborted", onAbort);
            req.off("close", onClose);
          };

          const fail = (err) => {
            if (settled || failing) return;
            failing = true;
            aborted = true;
            cleanupListeners();
            try {
              req.pause();
            } catch {}
            // ALWAYS drain in-flight libuv pwrite before rejecting so finally() never closes an active FileHandle or races next retry!
            writeChain
              .catch(() => {})
              .finally(() => {
                if (settled) return;
                settled = true;
                reject(err);
              });
          };

          const onErr = (err) => fail(err);
          const onAbort = () => fail(createRelayError("HTTP_ABORTED", "Part upload aborted by client"));
          const onClose = () => {
            if (!req.complete && !ended) {
              fail(createRelayError("HTTP_ABORTED", "Part upload socket closed prematurely"));
            }
          };
          const onData = (chunk) => {
            if (settled || failing) return;
            if (session.cancelled) {
              fail(createRelayError("UPLOAD_NOT_FOUND", "Upload session cancelled"));
              return;
            }
            if (writtenBytes + chunk.length > expectedBytes) {
              fail(createRelayError("PART_TOO_LARGE", `Part ${partIndex} exceeded expected ${expectedBytes} bytes`));
              return;
            }
            const writeOffset = baseOffset + writtenBytes;
            writtenBytes += chunk.length;
            if (baseOffset + writtenBytes > session.maxWrittenEnd) {
              session.maxWrittenEnd = baseOffset + writtenBytes;
            }
            hash.update(chunk);
            req.pause();
            writeChain = writeChain
              .then(() => writeAllAt(handle, chunk, writeOffset, () => aborted || session.cancelled))
              .then(() => {
                if (!settled && !failing && !ended) req.resume();
              })
              .catch((wErr) => fail(wErr));
          };
          const onEnd = () => {
            if (settled || failing) return;
            ended = true;
            cleanupListeners();
            writeChain.then(() => {
              if (settled || failing) return;
              settled = true;
              resolve();
            }, fail);
          };

          req.on("data", onData);
          req.once("end", onEnd);
          req.once("error", onErr);
          req.once("aborted", onAbort);
          req.once("close", onClose);
          if (req.readableEnded) {
            onEnd();
          }
        });
      }

      await handle.close();
      handle = null;

      if (session.cancelled) {
        writeJson(res, 404, { ok: false, error_code: "UPLOAD_NOT_FOUND", error_message: "Upload session cancelled" });
        return;
      }
      if (writtenBytes !== expectedBytes) {
        writeJson(res, 400, {
          ok: false,
          error_code: "PART_SIZE_MISMATCH",
          error_message: `Part ${partIndex} size mismatch: received=${writtenBytes}, expected=${expectedBytes}`,
        });
        return;
      }
      const actualSha = hash.digest("hex");
      if (rawExpectedSha && actualSha !== rawExpectedSha) {
        writeJson(res, 422, {
          ok: false,
          error_code: "PART_SHA256_MISMATCH",
          error_message: `Part ${partIndex} SHA-256 mismatch`,
        });
        return;
      }

      session.receivedParts.set(partIndex, { bytes: writtenBytes, sha256: actualSha });
      session.expiresAtMs = Date.now() + this.#ttlMs;
      writeJson(res, 200, {
        ok: true,
        data: {
          part_index: partIndex,
          bytes: writtenBytes,
          sha256: actualSha,
          received_count: session.receivedParts.size,
          total_parts: session.totalParts,
          handled_machine: this.#pool.machineId,
          handled_peer: this.#pool.peerId,
        },
      });
    } catch (err) {
      if (err?.code === "PART_TOO_LARGE") {
        rejectAndCloseSocket(req, res, 413, {
          ok: false,
          error_code: "PART_TOO_LARGE",
          error_message: err.message,
        });
        return;
      }
      if (err?.code === "UPLOAD_NOT_FOUND") {
        rejectAndCloseSocket(req, res, 404, {
          ok: false,
          error_code: "UPLOAD_NOT_FOUND",
          error_message: err.message,
        });
        return;
      }
      throw err;
    } finally {
      if (handle) await handle.close().catch(() => {});
      session.inflightParts.delete(partIndex);
      session.activePartOps = Math.max(0, session.activePartOps - 1);
      this.#globalActivePartOps = Math.max(0, this.#globalActivePartOps - 1);
      this.#mediaStore.releaseUploadSlot();
      if (session.cancelled && session.activePartOps === 0) {
        await this.#cleanupStagingFile(session);
      }
    }
  }

  /**
   * 5G cloud-relayed part import (`POST /api/v1/files/uploads/:upload_id/import-part`).
   * Downloads 8-16 MiB CBIN bundle, verifies & decrypts straight into staging offset, and
   * IMMEDIATELY sends `0x25 releaseBundle` so cloud RAM/disk peak stays bounded (<= 24 MiB).
   */
  async handleImportPart(uploadId, body) {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const session = this.#sessions.get(uploadId);
    if (!session || session.cancelled) {
      // If a concurrent 5G import-part arrives right after DELETE /uploads/:id, release its cloud bundle immediately.
      const lateBundleId = typeof payload.bundle_id === "string" ? payload.bundle_id.trim() : "";
      if (lateBundleId && this.#recentlyCancelledUploads.has(uploadId)) {
        const lateNodeId =
          typeof payload.preferred_node_id === "string" && payload.preferred_node_id.trim()
            ? payload.preferred_node_id.trim()
            : typeof payload.node_id === "string" && payload.node_id.trim()
              ? payload.node_id.trim()
              : null;
        try {
          this.#pool.releaseBundle({
            bundleId: lateBundleId,
            nodeId: lateNodeId,
            namespace: this.#pool.isTenantMode ? "tenant" : null,
          });
        } catch {}
      }
      return { status: 404, body: { ok: false, error_code: "UPLOAD_NOT_FOUND", error_message: `Upload session not found: ${uploadId}` } };
    }
    const partIndex = Number(payload.part_index);
    if (!Number.isSafeInteger(partIndex) || partIndex < 0 || partIndex >= session.totalParts) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "PART_INDEX_INVALID",
          error_message: `part_index ${payload.part_index} out of range [0, ${session.totalParts - 1}]`,
        },
      };
    }
    if (session.completing) {
      return { status: 409, body: { ok: false, error_code: "UPLOAD_COMPLETING", error_message: "Upload session is completing" } };
    }

    const bundleId = typeof payload.bundle_id === "string" ? payload.bundle_id.trim() : "";
    const plainSha = typeof payload.plain_sha256 === "string" ? payload.plain_sha256.trim().toLowerCase() : "";
    const rawBundleSha =
      typeof payload.bundle_sha256 === "string" && payload.bundle_sha256.trim()
        ? payload.bundle_sha256.trim().toLowerCase()
        : typeof payload.sha256 === "string" && payload.sha256.trim()
          ? payload.sha256.trim().toLowerCase()
          : null;
    if (!bundleId || bundleId.includes("|") || bundleId.includes("\0") || !SHA256_HEX_RE.test(plainSha)) {
      return {
        status: 400,
        body: { ok: false, error_code: "IMPORT_BUNDLE_INVALID", error_message: "Valid bundle_id and 64-hex plain_sha256 are required" },
      };
    }
    if (rawBundleSha && !SHA256_HEX_RE.test(rawBundleSha)) {
      return {
        status: 400,
        body: { ok: false, error_code: "IMPORT_BUNDLE_INVALID", error_message: "bundle_sha256 / sha256 must be valid 64-hex" },
      };
    }

    const expectedPlainBytes = this.#expectedPartBytes(session, partIndex);
    if (payload.plain_bytes !== undefined && payload.plain_bytes !== null) {
      const declaredPlain = Number(payload.plain_bytes);
      if (!Number.isSafeInteger(declaredPlain) || declaredPlain !== expectedPlainBytes) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "PART_SIZE_MISMATCH",
            error_message: `Declared plain_bytes (${declaredPlain}) does not match expected part size (${expectedPlainBytes})`,
          },
        };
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
        body: { ok: false, error_code: "NAMESPACE_FORBIDDEN", error_message: "Owner host cannot access tenant bundle namespace" },
      };
    }
    if (explicitNs === "owner" && this.#pool.isTenantMode) {
      return {
        status: 403,
        body: { ok: false, error_code: "NAMESPACE_FORBIDDEN", error_message: "Tenant host cannot access owner bundle namespace" },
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
          if (decodedKey.length === 32) rawKeyHex = decodedKey.toString("hex");
        }
      }
      if (!/^[a-f0-9]{64}$/.test(rawKeyHex)) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "IMPORT_BUNDLE_INVALID",
            error_message: "file_key_hex (64 lowercase hex) is required for CBIN-V2 import-part",
          },
        };
      }
      fileKeyHex = rawKeyHex;
    }

    const preferredNodeId =
      typeof payload.preferred_node_id === "string" && payload.preferred_node_id.trim()
        ? payload.preferred_node_id.trim()
        : typeof payload.node_id === "string" && payload.node_id.trim()
          ? payload.node_id.trim()
          : null;

    // Idempotent hit: part already written -> still release cloud bundle immediately; reject conflicting SHA!
    const already = session.receivedParts.get(partIndex);
    if (already) {
      const released = this.#pool.releaseBundle({ bundleId, nodeId: preferredNodeId, namespace: bundleNamespace });
      if (already.sha256 !== plainSha) {
        return {
          status: 409,
          body: {
            ok: false,
            error_code: "PART_CONFLICT",
            error_message: `Part ${partIndex} already received with a different plain_sha256`,
            bundle_released: released,
          },
        };
      }
      session.expiresAtMs = Date.now() + this.#ttlMs;
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            part_index: partIndex,
            bytes: already.bytes,
            plain_sha256: already.sha256,
            received_count: session.receivedParts.size,
            total_parts: session.totalParts,
            bundle_released: released,
            deduplicated: true,
            handled_machine: this.#pool.machineId,
            handled_peer: this.#pool.peerId,
          },
        },
      };
    }

    if (session.inflightParts.has(partIndex)) {
      return { status: 409, body: { ok: false, error_code: "PART_IN_PROGRESS", error_message: `Part ${partIndex} is already importing` } };
    }
    if (
      session.activePartOps >= CHUNKED_MAX_CONCURRENT_PARTS_PER_SESSION ||
      this.#globalActivePartOps >= CHUNKED_MAX_GLOBAL_CONCURRENT_PARTS ||
      !this.#mediaStore.tryAcquireUploadSlot(MAX_CONCURRENT_UPLOADS)
    ) {
      return { status: 429, body: { ok: false, error_code: "UPLOAD_BUSY", error_message: "Too many concurrent uploads" } };
    }

    session.inflightParts.add(partIndex);
    session.activePartOps += 1;
    this.#globalActivePartOps += 1;
    const declaredTotalBytes = Number(payload.total_bytes);
    const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const tmpCbinPath = path.join(
      this.#mediaStore.bundleWorkDir,
      `imp_${uploadId}_p${partIndex}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}.cbin`
    );
    const normTmpCbin = normFsPath(tmpCbinPath);
    this.#mediaStore.addActiveTempPath(normTmpCbin);
    let downloadedNodeId = null;
    let bundleReleased = false;

    try {
      await fs.mkdir(this.#mediaStore.bundleWorkDir, { recursive: true });
      const dlRes = await this.#pool.downloadBundle({
        bundleId,
        outFilePath: tmpCbinPath,
        preferredNodeId,
        expectedSha256: rawBundleSha,
        totalBytes: Number.isFinite(declaredTotalBytes) && declaredTotalBytes > 0 ? declaredTotalBytes : null,
        releaseAfterDownload: false,
        namespace: bundleNamespace,
      });
      downloadedNodeId = dlRes.nodeId ?? preferredNodeId;

      if (session.cancelled) {
        this.#pool.releaseBundle({ bundleId, nodeId: downloadedNodeId, namespace: bundleNamespace });
        bundleReleased = true;
        return { status: 404, body: { ok: false, error_code: "UPLOAD_NOT_FOUND", error_message: "Upload session cancelled" } };
      }

      const targetOffset = partIndex * session.partSize;
      let decRes;
      if (useCbinV2) {
        decRes = await decryptCbinV2ToOffset({
          inputPath: tmpCbinPath,
          targetPath: session.stagingPath,
          targetOffset,
          expectedPlainBytes,
          fileKeyHex,
          bundleId,
          expectedBundleSha256: rawBundleSha,
          expectedPlainSha256: plainSha,
          maxPlainBytes: this.#maxPartBytes,
        });
      } else {
        const key32 = this.#pool.deriveEntityKey(ownerEntity);
        decRes = await decryptCbinV1ToOffset({
          inputPath: tmpCbinPath,
          targetPath: session.stagingPath,
          targetOffset,
          expectedPlainBytes,
          key32,
          bundleId,
          expectedBundleSha256: rawBundleSha,
          expectedPlainSha256: plainSha,
          maxPlainBytes: this.#maxPartBytes,
        });
      }

      const released = this.#pool.releaseBundle({ bundleId, nodeId: downloadedNodeId, namespace: bundleNamespace });
      bundleReleased = true;
      if (session.cancelled) {
        return { status: 404, body: { ok: false, error_code: "UPLOAD_NOT_FOUND", error_message: "Upload session cancelled" } };
      }

      if (targetOffset + decRes.plainBytes > session.maxWrittenEnd) {
        session.maxWrittenEnd = targetOffset + decRes.plainBytes;
      }
      session.receivedParts.set(partIndex, { bytes: decRes.plainBytes, sha256: decRes.plainSha256 });
      session.expiresAtMs = Date.now() + this.#ttlMs;
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            part_index: partIndex,
            bytes: decRes.plainBytes,
            plain_sha256: decRes.plainSha256,
            received_count: session.receivedParts.size,
            total_parts: session.totalParts,
            bundle_released: released,
            source_node_id: dlRes.nodeId,
            handled_machine: this.#pool.machineId,
            handled_peer: this.#pool.peerId,
          },
        },
      };
    } catch (err) {
      // Immediately release permanently corrupt/mismatched downloaded bundles so they do not linger for 6h TTL
      const isBadBundle =
        err?.code === "CBIN_SHA256_MISMATCH" ||
        err?.code === "CBIN_DECRYPT_FAILED" ||
        err?.code === "CBIN_FORMAT_INVALID" ||
        err?.code === "CBIN_TOO_LARGE" ||
        err?.code === "CBIN_NONCE_INVALID" ||
        err?.code === "CBIN_INVALID_BUNDLE_ID" ||
        err?.code === "PART_SIZE_MISMATCH";
      if (!bundleReleased && downloadedNodeId && isBadBundle) {
        try {
          this.#pool.releaseBundle({ bundleId, nodeId: downloadedNodeId, namespace: bundleNamespace });
        } catch {}
      }
      throw err;
    } finally {
      session.inflightParts.delete(partIndex);
      session.activePartOps = Math.max(0, session.activePartOps - 1);
      this.#globalActivePartOps = Math.max(0, this.#globalActivePartOps - 1);
      this.#mediaStore.releaseUploadSlot();
      this.#mediaStore.deleteActiveTempPath(normTmpCbin);
      await fs.unlink(tmpCbinPath).catch(() => {});
      if (session.cancelled && session.activePartOps === 0) {
        await this.#cleanupStagingFile(session);
      }
    }
  }

  async handleComplete(uploadId) {
    this.#pruneCompletedCache();
    const cachedDone = this.#completedByUploadId.get(uploadId);
    if (cachedDone) {
      return { status: 200, body: { ok: true, data: cachedDone.result } };
    }

    const session = this.#sessions.get(uploadId);
    if (!session || session.cancelled) {
      return { status: 404, body: { ok: false, error_code: "UPLOAD_NOT_FOUND", error_message: `Upload session not found: ${uploadId}` } };
    }
    if (session.completing) {
      return { status: 409, body: { ok: false, error_code: "UPLOAD_COMPLETING", error_message: "Upload session is already completing" } };
    }
    if (session.inflightParts.size > 0 || session.activePartOps > 0) {
      return {
        status: 409,
        body: { ok: false, error_code: "UPLOAD_PARTS_IN_FLIGHT", error_message: "Wait for all in-flight parts to finish before completing" },
      };
    }

    if (session.receivedParts.size < session.totalParts) {
      const missingParts = [];
      for (let i = 0; i < session.totalParts; i += 1) {
        if (!session.receivedParts.has(i)) {
          missingParts.push(i);
          if (missingParts.length >= 64) break;
        }
      }
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "UPLOAD_INCOMPLETE",
          error_message: `Upload incomplete (${session.receivedParts.size}/${session.totalParts} parts received)`,
          received_count: session.receivedParts.size,
          total_parts: session.totalParts,
          missing_parts: missingParts,
        },
      };
    }

    session.completing = true;
    try {
      const actualSha = await computeFileSha256Streaming(session.stagingPath, session.totalBytes);
      if (session.fileSha256 && actualSha !== session.fileSha256) {
        session.completing = false;
        return {
          status: 422,
          body: {
            ok: false,
            error_code: "FILE_SHA256_MISMATCH",
            error_message: `Assembled file SHA-256 mismatch (expected ${session.fileSha256}, got ${actualSha})`,
          },
        };
      }

      const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
      const pinDurationMs =
        session.scope === "transfer" ? CHUNKED_TRANSFER_LARGE_FILE_PIN_MS : CHUNKED_LARGE_FILE_PIN_MS;
      const stored = await this.#mediaStore.commitStoredFile({
        fileId,
        safeName: session.filename,
        tmpPath: session.stagingPath,
        bytes: session.totalBytes,
        sha256: actualSha,
        explicitMime: session.mimeType,
        scope: session.scope,
        pinUntilMs: Date.now() + pinDurationMs,
        unlinkTmpOnRenameError: false,
      });

      this.#mediaStore.deleteActiveTempPath(session.normStagingPath);
      this.#sessions.delete(uploadId);
      if (session.clientUploadId && this.#byClientUploadId.get(session.clientUploadId) === uploadId) {
        this.#byClientUploadId.delete(session.clientUploadId);
      }

      const resultData = {
        ...stored,
        handled_machine: this.#pool.machineId,
        handled_peer: this.#pool.peerId,
      };
      this.#completedByUploadId.set(uploadId, { result: resultData, completedAtMs: Date.now() });
      this.#pruneCompletedCache();
      return { status: 200, body: { ok: true, data: resultData } };
    } catch (err) {
      session.completing = false;
      // If staging file is gone after a partial failure, evict zombie session so client_upload_id is not stuck for 2h
      const stillOnDisk = await fs.stat(session.stagingPath).then((s) => s.isFile()).catch(() => false);
      if (!stillOnDisk) {
        session.cancelled = true;
        this.#sessions.delete(uploadId);
        if (session.clientUploadId && this.#byClientUploadId.get(session.clientUploadId) === uploadId) {
          this.#byClientUploadId.delete(session.clientUploadId);
        }
        this.#mediaStore.deleteActiveTempPath(session.normStagingPath);
      }
      throw err;
    }
  }

  async handleCancel(uploadId) {
    const session = this.#sessions.get(uploadId);
    if (!session) {
      return { status: 404, body: { ok: false, error_code: "UPLOAD_NOT_FOUND", error_message: `Upload session not found: ${uploadId}` } };
    }
    if (session.completing) {
      return { status: 409, body: { ok: false, error_code: "UPLOAD_COMPLETING", error_message: "Cannot cancel upload while completing" } };
    }
    session.cancelled = true;
    this.#sessions.delete(uploadId);
    this.#rememberCancelledUpload(uploadId);
    if (session.clientUploadId && this.#byClientUploadId.get(session.clientUploadId) === uploadId) {
      this.#byClientUploadId.delete(session.clientUploadId);
    }
    if (session.activePartOps === 0) {
      await this.#cleanupStagingFile(session);
    }
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          cancelled: true,
          upload_id: uploadId,
          handled_machine: this.#pool.machineId,
          handled_peer: this.#pool.peerId,
        },
      },
    };
  }

  async close() {
    this.#closed = true;
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    const pending = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#byClientUploadId.clear();
    this.#completedByUploadId.clear();
    for (const s of pending) {
      s.cancelled = true;
    }
    // Brief grace window for in-flight libuv pwrite handles to close cleanly on Windows before unlink
    const deadline = Date.now() + 500;
    while (pending.some((s) => s.activePartOps > 0 || s.completing) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await Promise.allSettled(
      pending
        .filter((s) => s.activePartOps === 0 && !s.completing)
        .map((s) => this.#cleanupStagingFile(s))
    );
  }
}
