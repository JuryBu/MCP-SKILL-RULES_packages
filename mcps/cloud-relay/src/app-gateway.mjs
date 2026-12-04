import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { DELIVERY_STAGES, ORIGIN_KINDS, STAGE_NAMES, createRelayError } from "./protocol.mjs";
import { extractPureDataBundle } from "./pure-data-bundle.mjs";
import {
  CATLINK_OP_PREF_SYNC,
  CATLINK_OP_READ_SYNC,
  CATLINK_OWNER_ENTITY,
  computeSyncProof,
} from "./catlink-rpc.mjs";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_WS_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB single file
const DEFAULT_UPLOAD_CACHE_BUDGET_BYTES = 128 * 1024 * 1024; // 128 MiB strict LRU cap (anti-bloat)
const DEFAULT_BUNDLE_CACHE_BUDGET_BYTES = 128 * 1024 * 1024; // 128 MiB strict LRU cap (anti-bloat)
const MAX_CONCURRENT_UPLOADS = 4;
const LOCAL_DELIVERY_PIN_MS = 120_000; // Protect just-delivered local attachments from immediate LRU eviction
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const INTERNAL_TOKEN_RE = /^[A-Za-z0-9._~+/-]+=*$/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;

const SAFE_INLINE_MIMES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".ico", "image/x-icon"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
]);

const DOWNLOAD_ONLY_MIMES = new Map([
  [".pdf", "application/pdf"], // attachment + CSP sandbox prevents same-origin active PDF script risk
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".zip", "application/zip"],
  [".tar", "application/x-tar"],
  [".gz", "application/gzip"],
  [".7z", "application/x-7z-compressed"],
  [".svg", "text/plain; charset=utf-8"], // prevent active SVG XSS
  [".html", "text/plain; charset=utf-8"],
  [".htm", "text/plain; charset=utf-8"],
]);

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function isLoopbackRemoteAddress(addr) {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function formatHostForUrl(host) {
  if (typeof host === "string" && host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function isAllowedLocalCorsOrigin(origin) {
  if (typeof origin !== "string" || origin.length === 0) return false;
  if (origin === "tauri://localhost") return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "tauri:") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      hostname === "::1" ||
      hostname === "tauri.localhost"
    );
  } catch {
    return false;
  }
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || expected.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req, urlObj = null, { allowQueryToken = false } = {}) {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  if (allowQueryToken && urlObj?.searchParams) {
    return urlObj.searchParams.get("token") ?? "";
  }
  return "";
}

function safeDecodeURIComponent(raw) {
  try {
    return decodeURIComponent(String(raw ?? ""));
  } catch {
    throw createRelayError("URL_INVALID", "Malformed percent-encoding in URL");
  }
}

function tryDecodeFilenameHeader(raw) {
  if (typeof raw !== "string" || !raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function sanitizeSafeFileName(rawName, fallback = "upload.bin") {
  const base = path.basename(String(rawName ?? "").trim()).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_");
  const cleaned = base.replace(/[. ]+$/, "").slice(0, 180);
  if (!cleaned || cleaned === "." || cleaned === ".." || RESERVED_WINDOWS_NAME.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function safeStorageExtension(safeName) {
  const ext = path.extname(String(safeName ?? "")).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ".bin";
}

function sanitizeBundleEntryRelPath(rawRelPath) {
  const normalized = String(rawRelPath ?? "").replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || normalized.includes("\u0000")) return null;
  const parts = normalized.split("/");
  if (parts.length === 0 || parts.length > 16) return null;
  const cleanParts = [];
  for (const seg of parts) {
    if (!seg || seg === "." || seg === ".." || /[\u0000-\u001f\u007f<>:"|?*]/.test(seg) || RESERVED_WINDOWS_NAME.test(seg)) {
      return null;
    }
    cleanParts.push(seg);
  }
  return cleanParts.join("/");
}

function isPathInsideRoot(rootPath, candidatePath) {
  const r = process.platform === "win32" ? path.resolve(rootPath).toLowerCase() : path.resolve(rootPath);
  const c = process.platform === "win32" ? path.resolve(candidatePath).toLowerCase() : path.resolve(candidatePath);
  const rel = path.relative(r, c);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function detectMimeAndDisposition(fileName) {
  const ext = path.extname(String(fileName ?? "")).toLowerCase();
  if (SAFE_INLINE_MIMES.has(ext)) {
    return { mime: SAFE_INLINE_MIMES.get(ext), inline: true };
  }
  if (DOWNLOAD_ONLY_MIMES.has(ext)) {
    return { mime: DOWNLOAD_ONLY_MIMES.get(ext), inline: false };
  }
  return { mime: "application/octet-stream", inline: false };
}

function extractFilenameFromDisposition(headersText) {
  // RFC 5987 filename*=UTF-8''... takes precedence for UTF-8/CJK filenames
  const extMatch = /content-disposition:\s*[^\r\n]*filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(headersText);
  if (extMatch) {
    return sanitizeSafeFileName(tryDecodeFilenameHeader(extMatch[1].trim().replace(/^"|"$/g, "")), "upload.bin");
  }
  const quotedMatch = /content-disposition:\s*[^\r\n]*filename\s*=\s*"([^"]+)"/i.exec(headersText);
  if (quotedMatch) {
    return sanitizeSafeFileName(quotedMatch[1], "upload.bin");
  }
  const bareMatch = /content-disposition:\s*[^\r\n]*filename\s*=\s*([^;\s\r\n]+)/i.exec(headersText);
  if (bareMatch) {
    return sanitizeSafeFileName(bareMatch[1], "upload.bin");
  }
  return null;
}

/**
 * RFC 7578 strict single-file multipart parser:
 * Validates boundary token grammar (1..70 chars) and matches only line-aligned
 * `\r\n--boundary(\r\n|--)` delimiters so arbitrary `--boundary` bytes inside
 * binary files do not truncate payloads.
 */
function parseMultipartSingleFile(rawBuffer, contentTypeHeader) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentTypeHeader ?? ""));
  if (!m) {
    throw createRelayError("MULTIPART_BOUNDARY_MISSING", "Missing multipart boundary");
  }
  const boundary = (m[1] ?? m[2] ?? "").trim();
  if (boundary.length < 1 || boundary.length > 70 || /[\r\n\u0000]/.test(boundary)) {
    throw createRelayError("MULTIPART_BOUNDARY_INVALID", "Invalid multipart boundary");
  }

  const firstDelim = Buffer.from(`--${boundary}`, "utf8");
  const lineDelim = Buffer.from(`\r\n--${boundary}`, "utf8");
  const headerSep = Buffer.from("\r\n\r\n", "utf8");

  let pos = rawBuffer.indexOf(firstDelim);
  if (pos === -1 || (pos > 0 && !(pos >= 2 && rawBuffer[pos - 2] === 0x0d && rawBuffer[pos - 1] === 0x0a))) {
    throw createRelayError("MULTIPART_FILE_NOT_FOUND", "Start boundary not found");
  }

  while (pos !== -1) {
    const afterDelim = pos + firstDelim.length;
    if (rawBuffer[afterDelim] === 0x2d && rawBuffer[afterDelim + 1] === 0x2d) {
      break; // closing --boundary--
    }
    if (rawBuffer[afterDelim] !== 0x0d || rawBuffer[afterDelim + 1] !== 0x0a) {
      break;
    }
    const partHeadersStart = afterDelim + 2;
    const sepIdx = rawBuffer.indexOf(headerSep, partHeadersStart);
    if (sepIdx === -1) break;

    const dataStart = sepIdx + 4;
    // Scan forward for a properly terminated `\r\n--boundary(\r\n|--)` delimiter
    let searchFrom = dataStart;
    let nextDelimPos = -1;
    while (searchFrom < rawBuffer.length) {
      const idx = rawBuffer.indexOf(lineDelim, searchFrom);
      if (idx === -1) break;
      const tail = idx + lineDelim.length;
      const isNextPart = rawBuffer[tail] === 0x0d && rawBuffer[tail + 1] === 0x0a;
      const isClosing = rawBuffer[tail] === 0x2d && rawBuffer[tail + 1] === 0x2d;
      if (isNextPart || isClosing) {
        nextDelimPos = idx;
        break;
      }
      searchFrom = idx + 1;
    }
    if (nextDelimPos === -1) break;

    const headersText = rawBuffer.subarray(partHeadersStart, sepIdx).toString("utf8");
    const filename = extractFilenameFromDisposition(headersText);
    if (filename) {
      return {
        filename,
        data: rawBuffer.subarray(dataStart, nextDelimPos),
      };
    }

    pos = nextDelimPos + 2; // advance to `--boundary`
  }

  throw createRelayError("MULTIPART_FILE_NOT_FOUND", "No file part found in multipart/form-data body");
}

async function getDirectoryBytes(dirPath) {
  let total = 0;
  let files = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const sub = await getDirectoryBytes(full);
        total += sub.bytes;
        files += sub.files;
      } else if (entry.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        if (st) {
          total += st.size;
          files += 1;
        }
      }
    }
  } catch {
    // directory may not exist yet
  }
  return { bytes: total, files };
}

export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, body]);
}

export function decodeWsFrames(state, chunk) {
  state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);
  const frames = [];

  while (state.buffer.length >= 2) {
    const b0 = state.buffer[0];
    const b1 = state.buffer[1];
    const fin = Boolean(b0 & 0x80);
    const opcode = b0 & 0x0f;
    const masked = Boolean(b1 & 0x80);
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (state.buffer.length < 4) break;
      payloadLen = state.buffer.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (state.buffer.length < 10) break;
      const bigLen = state.buffer.readBigUInt64BE(2);
      if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
        throw createRelayError("WS_FRAME_TOO_LARGE", `WebSocket frame exceeds ${MAX_WS_FRAME_BYTES} bytes`);
      }
      payloadLen = Number(bigLen);
      offset = 10;
    }

    if (payloadLen > MAX_WS_FRAME_BYTES) {
      throw createRelayError("WS_FRAME_TOO_LARGE", `WebSocket frame exceeds ${MAX_WS_FRAME_BYTES} bytes`);
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = offset + maskLen + payloadLen;
    if (state.buffer.length < totalLen) break;

    const payload = Buffer.allocUnsafe(payloadLen);
    if (masked) {
      const maskStart = offset;
      const dataStart = offset + 4;
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = state.buffer[dataStart + i] ^ state.buffer[maskStart + (i & 3)];
      }
    } else {
      state.buffer.copy(payload, 0, offset, offset + payloadLen);
    }

    state.buffer = state.buffer.subarray(totalLen);
    frames.push({ fin, opcode, masked, payload });
  }

  return frames;
}

function formatStateEntry(st) {
  return {
    msg_id: st.msg_id,
    target_entity: st.target_entity,
    from_peer: st.from_peer,
    reporter_peer: st.reporter_peer,
    stage: st.stage,
    stage_name: STAGE_NAMES[st.stage] ?? "UNKNOWN",
    ack_seq: st.ack_seq,
    result: st.result ?? null,
    note: st.note ?? null,
    meta: st.meta ?? {},
    updated_at_ms: st.updated_at_ms,
  };
}

export function formatCleanMessage(record) {
  const payload = record.payload && typeof record.payload === "object" ? record.payload : {};
  return {
    msg_id: record.msg_id,
    dedupe_key: record.dedupe_key,
    target_entity: record.target_entity,
    from_peer: record.from_peer,
    from_machine: record.from_machine,
    origin_kind: record.origin_kind,
    external_event_id: record.external_event_id ?? null,
    created_at_ms: record.created_at_ms,
    local_cursor_seq: record.local_cursor_seq ?? null,
    plain_sha256: record.plain_sha256 ?? null,
    op: payload.op ?? "message",
    source: payload.source ?? record.from_peer,
    recipients: Array.isArray(payload.recipients) ? payload.recipients : [],
    in_reply_to: payload.in_reply_to ?? null,
    floor_number: record.floor_number ?? null,
    body: typeof payload.body === "string" ? payload.body : "",
    meta: payload.meta && typeof payload.meta === "object" ? payload.meta : {},
    bundle_ref: payload.bundle_ref ?? null,
    sender_display: payload.sender_display ?? {
      title: record.from_peer,
      host: "cloud_relay",
      machine_id: record.from_machine ?? "",
    },
    states: Array.isArray(record.states) ? record.states.map(formatStateEntry) : [],
  };
}

async function readRawBodyBounded(req, maxBytes) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(createRelayError("HTTP_BODY_TOO_LARGE", `Request body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total));
    });
    req.on("error", fail);
    req.on("aborted", () => fail(createRelayError("HTTP_ABORTED", "Request aborted by client")));
  });
}

async function readJsonBody(req) {
  const buf = await readRawBodyBounded(req, MAX_HTTP_BODY_BYTES);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw createRelayError("HTTP_JSON_INVALID", `Invalid JSON body: ${err.message}`);
  }
}

function writeJson(res, statusCode, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function streamFileWithRange(req, res, filePath, displayName) {
  let st;
  try {
    st = await fs.stat(filePath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      writeJson(res, 404, { ok: false, error_code: "FILE_NOT_FOUND", error_message: "File not found" });
      return;
    }
    throw err;
  }
  if (!st.isFile()) {
    writeJson(res, 404, { ok: false, error_code: "FILE_NOT_FOUND", error_message: "File not found" });
    return;
  }
  const { mime, inline } = detectMimeAndDisposition(displayName);
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  const encodedName = encodeURIComponent(displayName);
  const commonHeaders = {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Cache-Control": "private, max-age=300",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodedName}`,
  };

  let streamOpts;
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (!match[1] && !match[2])) {
      res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
      res.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : Math.max(0, st.size - Number(match[2] || 0));
    const end = match[2] && match[1] ? Math.min(st.size - 1, Number(match[2])) : st.size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= st.size) {
      res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...commonHeaders,
      "Content-Range": `bytes ${start}-${end}/${st.size}`,
      "Content-Length": String(end - start + 1),
    });
    streamOpts = { start, end };
  } else {
    res.writeHead(200, {
      ...commonHeaders,
      "Content-Length": String(st.size),
    });
    streamOpts = undefined;
  }

  const readStream = fsSync.createReadStream(filePath, streamOpts);
  const onResClose = () => {
    if (!readStream.destroyed) readStream.destroy();
  };
  res.once("close", onResClose);
  try {
    await pipeline(readStream, res);
  } catch (err) {
    if (err?.code !== "ERR_STREAM_PREMATURE_CLOSE" && err?.code !== "ECONNRESET" && err?.code !== "EPIPE") {
      if (!res.headersSent) {
        writeJson(res, 500, { ok: false, error_code: "FILE_STREAM_ERROR", error_message: "Failed to stream file" });
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  } finally {
    res.off("close", onResClose);
    if (!readStream.destroyed) readStream.destroy();
  }
}

export class LocalAppGateway {
  #pool;
  #authToken;
  #internalToken;
  #host;
  #port;
  #bundleWorkDir;
  #uploadRoot;
  #bundleCacheRoot;
  #maxUploadBytes;
  #uploadCacheBudgetBytes;
  #bundleCacheBudgetBytes;
  #coreBridge;
  #pairingProvider;
  #ownerSyncEntity;
  #allowedStagedRoots;
  #server = null;
  #httpSockets = new Set();
  #wsClients = new Set();
  #poolHandlers = [];
  #boundAddress = null;
  #closed = false;
  #closingPromise = null;
  #uploadedFiles = new Map(); // file_id -> meta (mirrored to ringStore SQLite for restart persistence)
  #bundleCacheMeta = new Map(); // safeBundleKey -> { dir, bytes, lastUsedMs }
  #inflightBundleDownloads = new Map(); // bundleId -> Promise<dir>
  #inflightOutboundDeliveries = new Map(); // delivery_id -> Promise<receiptObj>
  #pinnedUploadCounts = new Map(); // file_id -> refCount
  #pinnedBundleCounts = new Map(); // safeKey -> refCount
  #activeUploads = 0;
  #activeDeliveryTrackers = new Set(); // AbortController

  constructor({
    pool,
    authToken,
    internalToken = null,
    host = "127.0.0.1",
    port = 0,
    bundleWorkDir = os.tmpdir(),
    uploadRoot = null,
    bundleCacheRoot = null,
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    uploadCacheBudgetBytes = DEFAULT_UPLOAD_CACHE_BUDGET_BYTES,
    bundleCacheBudgetBytes = DEFAULT_BUNDLE_CACHE_BUDGET_BYTES,
    coreBridge = null,
    pairingProvider = null,
    ownerSyncEntity = null,
    allowedStagedRoots = null,
  }) {
    if (!pool) {
      throw createRelayError("GATEWAY_CONFIG_INVALID", "LocalAppGateway requires a CloudRelayPool instance");
    }
    if (!isLoopbackHost(host)) {
      throw createRelayError(
        "GATEWAY_NON_LOOPBACK_FORBIDDEN",
        `LocalAppGateway must bind to loopback only (got ${host})`
      );
    }
    if (typeof authToken !== "string" || authToken.length < 8) {
      throw createRelayError("GATEWAY_TOKEN_INVALID", "LocalAppGateway requires an authToken (>= 8 chars)");
    }
    if (internalToken !== null && internalToken !== undefined && internalToken !== "") {
      if (
        typeof internalToken !== "string" ||
        internalToken.length < 24 ||
        internalToken.length > 1024 ||
        !INTERNAL_TOKEN_RE.test(internalToken)
      ) {
        throw createRelayError(
          "GATEWAY_INTERNAL_TOKEN_INVALID",
          "internalToken must be 24..1024 chars matching [A-Za-z0-9._~+/-=]"
        );
      }
      if (timingSafeTokenEqual(internalToken, authToken)) {
        throw createRelayError(
          "GATEWAY_INTERNAL_TOKEN_REUSED",
          "internalToken must be strictly separate from client authToken"
        );
      }
      this.#internalToken = internalToken;
    } else {
      this.#internalToken = null;
    }

    this.#pool = pool;
    this.#authToken = authToken;
    this.#host = host;
    this.#port = Number(port);
    this.#bundleWorkDir = bundleWorkDir;
    this.#uploadRoot = uploadRoot ? path.resolve(uploadRoot) : path.join(bundleWorkDir, "catlink-uploads");
    this.#bundleCacheRoot = bundleCacheRoot
      ? path.resolve(bundleCacheRoot)
      : path.join(bundleWorkDir, "catlink-bundle-cache");
    this.#maxUploadBytes = Math.max(1024, Number(maxUploadBytes) || DEFAULT_MAX_UPLOAD_BYTES);
    this.#uploadCacheBudgetBytes = Math.max(
      this.#maxUploadBytes,
      Number(uploadCacheBudgetBytes) || DEFAULT_UPLOAD_CACHE_BUDGET_BYTES
    );
    this.#bundleCacheBudgetBytes = Math.max(
      4 * 1024 * 1024,
      Number(bundleCacheBudgetBytes) || DEFAULT_BUNDLE_CACHE_BUDGET_BYTES
    );
    this.#coreBridge = coreBridge ?? null;
    this.#pairingProvider = typeof pairingProvider === "function" ? pairingProvider : null;
    this.#ownerSyncEntity = ownerSyncEntity ?? null;
    this.#allowedStagedRoots = Array.isArray(allowedStagedRoots)
      ? allowedStagedRoots.filter((r) => typeof r === "string" && r.length > 0).map((r) => path.resolve(r))
      : null;
  }

  get address() {
    return this.#boundAddress;
  }

  get baseUrl() {
    if (!this.#boundAddress) return null;
    return `http://${formatHostForUrl(this.#boundAddress.address)}:${this.#boundAddress.port}`;
  }

  get wsUrl() {
    if (!this.#boundAddress) return null;
    return `ws://${formatHostForUrl(this.#boundAddress.address)}:${this.#boundAddress.port}/api/v1/ws`;
  }

  get uploadRoot() {
    return this.#uploadRoot;
  }

  #pinUpload(fileId) {
    this.#pinnedUploadCounts.set(fileId, (this.#pinnedUploadCounts.get(fileId) ?? 0) + 1);
  }

  #unpinUpload(fileId) {
    const next = (this.#pinnedUploadCounts.get(fileId) ?? 1) - 1;
    if (next <= 0) this.#pinnedUploadCounts.delete(fileId);
    else this.#pinnedUploadCounts.set(fileId, next);
  }

  #pinBundle(safeKey) {
    this.#pinnedBundleCounts.set(safeKey, (this.#pinnedBundleCounts.get(safeKey) ?? 0) + 1);
  }

  #unpinBundle(safeKey) {
    const next = (this.#pinnedBundleCounts.get(safeKey) ?? 1) - 1;
    if (next <= 0) this.#pinnedBundleCounts.delete(safeKey);
    else this.#pinnedBundleCounts.set(safeKey, next);
  }

  /**
   * Reconciles SQLite cache tables with on-disk uploadRoot & bundleCacheRoot on startup:
   * - Restores valid uploaded files & bundle preview dirs so restart NEVER breaks previews;
   * - Immediately deletes leftover *.tmp.* / *.v2 / untracked orphan files so disk never bloats;
   * - Enforces LRU budgets immediately.
   */
  async #reconcileCachesOnStartup() {
    await fs.mkdir(this.#uploadRoot, { recursive: true });
    await fs.mkdir(this.#bundleCacheRoot, { recursive: true });

    this.#uploadedFiles.clear();
    const persistedUploads = this.#pool.ringStore.listUploadCacheEntries();
    const knownUploadPaths = new Set();
    for (const item of persistedUploads) {
      if (!isPathInsideRoot(this.#uploadRoot, item.filePath)) {
        this.#pool.ringStore.deleteUploadCacheEntry(item.file_id);
        continue;
      }
      const st = await fs.stat(item.filePath).catch(() => null);
      if (!st || !st.isFile()) {
        this.#pool.ringStore.deleteUploadCacheEntry(item.file_id);
        continue;
      }
      const hydrated = { ...item, bytes: st.size };
      this.#uploadedFiles.set(item.file_id, hydrated);
      knownUploadPaths.add(
        process.platform === "win32" ? path.resolve(item.filePath).toLowerCase() : path.resolve(item.filePath)
      );
    }

    // Sweep orphan files & leftover .tmp files in uploadRoot
    const diskUploadEntries = await fs.readdir(this.#uploadRoot, { withFileTypes: true }).catch(() => []);
    for (const ent of diskUploadEntries) {
      const full = path.join(this.#uploadRoot, ent.name);
      const norm = process.platform === "win32" ? path.resolve(full).toLowerCase() : path.resolve(full);
      if (ent.name.includes(".tmp.") || !knownUploadPaths.has(norm)) {
        await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }
    }

    this.#bundleCacheMeta.clear();
    const persistedBundles = this.#pool.ringStore.listBundleCacheEntries();
    const knownBundleDirs = new Set();
    for (const item of persistedBundles) {
      if (!isPathInsideRoot(this.#bundleCacheRoot, item.dir)) {
        this.#pool.ringStore.deleteBundleCacheEntry(item.cacheKey);
        continue;
      }
      const st = await fs.stat(item.dir).catch(() => null);
      if (!st || !st.isDirectory()) {
        this.#pool.ringStore.deleteBundleCacheEntry(item.cacheKey);
        continue;
      }
      const dirStats = await getDirectoryBytes(item.dir);
      this.#bundleCacheMeta.set(item.cacheKey, {
        dir: item.dir,
        bytes: dirStats.bytes,
        lastUsedMs: item.lastUsedMs,
      });
      knownBundleDirs.add(
        process.platform === "win32" ? path.resolve(item.dir).toLowerCase() : path.resolve(item.dir)
      );
    }

    // Sweep orphan bundle preview folders & leftover archives
    const diskBundleEntries = await fs.readdir(this.#bundleCacheRoot, { withFileTypes: true }).catch(() => []);
    for (const ent of diskBundleEntries) {
      const full = path.join(this.#bundleCacheRoot, ent.name);
      const norm = process.platform === "win32" ? path.resolve(full).toLowerCase() : path.resolve(full);
      if (ent.name.includes(".tmp.") || ent.name.endsWith(".v2") || !knownBundleDirs.has(norm)) {
        await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }
    }

    await this.#enforceUploadCacheBudget();
    await this.#enforceBundleCacheBudget();
  }

  async start() {
    if (this.#server && this.#boundAddress) return this.#boundAddress;
    this.#closed = false;
    await this.#reconcileCachesOnStartup();

    const srv = http.createServer((req, res) => {
      this.handleClientHttpRequest(req, res, { source: "local_http" }).catch((err) => {
        this.#writeHttpError(res, err);
      });
    });
    srv.headersTimeout = 30_000;
    srv.requestTimeout = 120_000;

    srv.on("connection", (socket) => {
      this.#httpSockets.add(socket);
      socket.once("close", () => this.#httpSockets.delete(socket));
    });

    srv.on("upgrade", (req, socket, head) => {
      this.handleClientWsUpgrade(req, socket, head, { source: "local_http" });
    });

    this.#bindPoolEvents();

    try {
      await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(this.#port, this.#host, () => {
          srv.off("error", reject);
          this.#server = srv;
          this.#boundAddress = srv.address();
          resolve();
        });
      });
    } catch (err) {
      this.#unbindPoolEvents();
      this.#server = null;
      this.#boundAddress = null;
      try {
        srv.close();
      } catch {}
      throw err;
    }

    return this.#boundAddress;
  }

  #writeHttpError(res, err, { internalOutbound = false } = {}) {
    if (res.headersSent) return;
    let status = 500;
    if (internalOutbound && ["FILE_EMPTY", "FILE_TOO_LARGE", "ATTACHMENT_VERIFY_FAILED"].includes(err?.code)) {
      status = 422;
    } else if (err?.code === "HTTP_BODY_TOO_LARGE" || err?.code === "FILE_TOO_LARGE") {
      status = 413;
    } else if (err?.code === "UPLOAD_BUSY") {
      status = 429;
    } else if (
      err?.code === "HTTP_JSON_INVALID" ||
      err?.code === "URL_INVALID" ||
      err?.code === "FILE_EMPTY" ||
      err?.code === "MULTIPART_BOUNDARY_MISSING" ||
      err?.code === "MULTIPART_BOUNDARY_INVALID" ||
      err?.code === "MULTIPART_FILE_NOT_FOUND"
    ) {
      status = 400;
    } else if (err?.code === "ATTACHMENT_VERIFY_FAILED") {
      status = 422;
    }
    writeJson(res, status, {
      ok: false,
      error_code: err?.code ?? "INTERNAL_ERROR",
      error_message: err?.message ?? "Internal gateway error",
    });
  }

  broadcastExternalEvent(type, data, targetEntity = null) {
    this.#broadcastWs({ type, data }, targetEntity);
  }

  #unbindPoolEvents() {
    for (const { eventName, handler } of this.#poolHandlers) {
      this.#pool.off(eventName, handler);
    }
    this.#poolHandlers = [];
  }

  #bindPoolEvents() {
    this.#unbindPoolEvents();
    const bind = (eventName, handler) => {
      this.#pool.on(eventName, handler);
      this.#poolHandlers.push({ eventName, handler });
    };

    bind("message", (record) => {
      const op = record?.payload?.op;
      if (
        op === "catlink_rpc" ||
        op === "catlink_rpc_reply" ||
        op === CATLINK_OP_READ_SYNC ||
        op === CATLINK_OP_PREF_SYNC
      ) {
        return;
      }
      const states = this.#pool.ringStore.getStatesForMessage(record.msg_id);
      const isOwnerOutbound = op === "owner_outbound";
      const logicalTarget =
        isOwnerOutbound && typeof record?.payload?.meta?.conversation_entity === "string"
          ? record.payload.meta.conversation_entity
          : record.target_entity;
      const clean = formatCleanMessage({ ...record, target_entity: logicalTarget, states });
      this.#broadcastWs({ type: "message", data: clean }, clean.target_entity);
      if (isOwnerOutbound) {
        this.#broadcastWs({ type: "owner_notification", data: clean }, "owner:inbox");
      }
    });

    bind("state_update", (state) => {
      const formatted = formatStateEntry(state);
      this.#broadcastWs({ type: "state_update", data: formatted }, formatted.target_entity);
    });

    bind("topology_updated", (manifest) => {
      this.#broadcastWs({
        type: "topology_updated",
        data: {
          epoch: manifest.epoch,
          nodes: manifest.nodes,
          updated_at_ms: manifest.updated_at_ms,
        },
      });
    });

    bind("drain_notice", ({ nodeId, notice }) => {
      this.#broadcastWs({ type: "drain_notice", data: { node_id: nodeId, ...notice } });
    });

    bind("peer_presence", (presence) => {
      this.#broadcastWs({ type: "peer_presence", data: presence });
    });

    bind("range_sync_complete", (summary) => {
      this.#broadcastWs({ type: "range_sync_complete", data: summary });
    });
  }

  #broadcastWs(eventObj, targetEntity = null) {
    if (this.#wsClients.size === 0) return;
    const frame = encodeWsFrame(0x1, JSON.stringify(eventObj));
    for (const client of this.#wsClients) {
      if (client.socket.destroyed || !client.socket.writable) continue;
      if (client.socket.writableLength > MAX_WS_BACKPRESSURE_BYTES) {
        try {
          client.socket.destroy();
        } catch {}
        this.#wsClients.delete(client);
        continue;
      }
      if (targetEntity && client.entities && client.entities.size > 0 && !client.entities.has(targetEntity)) {
        continue;
      }
      try {
        client.socket.write(frame);
      } catch {
        // Closed client will be removed on close event.
      }
    }
  }

  async #enforceUploadCacheBudget() {
    let totalBytes = 0;
    for (const item of this.#uploadedFiles.values()) {
      totalBytes += item.bytes;
    }
    if (totalBytes <= this.#uploadCacheBudgetBytes) return;
    const now = Date.now();
    const sorted = [...this.#uploadedFiles.values()].sort((a, b) => a.lastUsedMs - b.lastUsedMs);
    for (const item of sorted) {
      if (totalBytes <= this.#uploadCacheBudgetBytes) break;
      if ((this.#pinnedUploadCounts.get(item.file_id) ?? 0) > 0) continue;
      if ((item.pinUntilMs ?? 0) > now) continue;
      this.#uploadedFiles.delete(item.file_id);
      this.#pool.ringStore.deleteUploadCacheEntry(item.file_id);
      await fs.unlink(item.filePath).catch(() => {});
      totalBytes -= item.bytes;
    }
  }

  async #enforceBundleCacheBudget() {
    let totalBytes = 0;
    for (const item of this.#bundleCacheMeta.values()) {
      totalBytes += item.bytes;
    }
    if (totalBytes <= this.#bundleCacheBudgetBytes) return;
    const sorted = [...this.#bundleCacheMeta.entries()].sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs);
    for (const [key, item] of sorted) {
      if (totalBytes <= this.#bundleCacheBudgetBytes) break;
      if ((this.#pinnedBundleCounts.get(key) ?? 0) > 0) continue;
      this.#bundleCacheMeta.delete(key);
      this.#pool.ringStore.deleteBundleCacheEntry(key);
      await fs.rm(item.dir, { recursive: true, force: true }).catch(() => {});
      totalBytes -= item.bytes;
    }
  }

  async #commitStoredFile({ fileId, safeName, tmpPath, bytes, sha256, pinUntilMs = 0 }) {
    const ext = safeStorageExtension(safeName);
    const destPath = path.join(this.#uploadRoot, `${fileId}${ext}`);
    const { mime } = detectMimeAndDisposition(safeName);
    try {
      await fs.rename(tmpPath, destPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }

    const now = Date.now();
    const meta = {
      file_id: fileId,
      name: safeName,
      mime_type: mime,
      bytes,
      sha256,
      filePath: destPath,
      created_at_ms: now,
      lastUsedMs: now,
      pinUntilMs,
    };
    this.#uploadedFiles.set(fileId, meta);
    this.#pool.ringStore.upsertUploadCacheEntry(meta);
    await this.#enforceUploadCacheBudget();
    return {
      file_id: meta.file_id,
      name: meta.name,
      mime_type: meta.mime_type,
      bytes: meta.bytes,
      sha256: meta.sha256,
      preview_url: `/api/v1/files/${meta.file_id}`,
    };
  }

  async #storeUploadedBuffer(dataBuffer, originalName, { pinUntilMs = 0 } = {}) {
    if (dataBuffer.length <= 0) {
      throw createRelayError("FILE_EMPTY", "Uploaded file is empty");
    }
    if (dataBuffer.length > this.#maxUploadBytes) {
      throw createRelayError("FILE_TOO_LARGE", `File exceeds max upload limit (${this.#maxUploadBytes} bytes)`);
    }
    const safeName = sanitizeSafeFileName(originalName, "upload.bin");
    const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
    const sha256 = crypto.createHash("sha256").update(dataBuffer).digest("hex");
    await fs.mkdir(this.#uploadRoot, { recursive: true });
    const tmpPath = path.join(this.#uploadRoot, `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
    try {
      await fs.writeFile(tmpPath, dataBuffer);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
    return await this.#commitStoredFile({
      fileId,
      safeName,
      tmpPath,
      bytes: dataBuffer.length,
      sha256,
      pinUntilMs,
    });
  }

  /**
   * True streaming upload for raw binary POST /api/v1/files/upload:
   * Streams directly to a .tmp file while incrementally computing SHA-256 and enforcing maxUploadBytes,
   * keeping heap usage ~64 KiB even for 64 MiB uploads.
   */
  async #storeUploadedStream(req, originalName) {
    const safeName = sanitizeSafeFileName(originalName, "upload.bin");
    const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
    await fs.mkdir(this.#uploadRoot, { recursive: true });
    const tmpPath = path.join(this.#uploadRoot, `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);

    const hash = crypto.createHash("sha256");
    let totalBytes = 0;
    const writeStream = fsSync.createWriteStream(tmpPath, { flags: "wx" });

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          writeStream.destroy();
          reject(err);
        };
        writeStream.on("error", fail);
        req.on("error", fail);
        req.on("aborted", () => fail(createRelayError("HTTP_ABORTED", "Upload aborted by client")));
        req.on("data", (chunk) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > this.#maxUploadBytes) {
            fail(createRelayError("FILE_TOO_LARGE", `File exceeds max upload limit (${this.#maxUploadBytes} bytes)`));
            req.destroy();
            return;
          }
          hash.update(chunk);
          if (!writeStream.write(chunk)) {
            req.pause();
            writeStream.once("drain", () => {
              if (!settled) req.resume();
            });
          }
        });
        req.on("end", () => {
          if (settled) return;
          writeStream.end(() => {
            if (settled) return;
            settled = true;
            resolve();
          });
        });
      });

      if (totalBytes <= 0) {
        await fs.unlink(tmpPath).catch(() => {});
        throw createRelayError("FILE_EMPTY", "Uploaded file is empty");
      }

      return await this.#commitStoredFile({
        fileId,
        safeName,
        tmpPath,
        bytes: totalBytes,
        sha256: hash.digest("hex"),
      });
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  /**
   * Single-fd streaming copy of a staged attachment from communication-core:
   * Eliminates full-file Buffer OOM and TOCTOU symlink swaps between stat/hash/copy.
   */
  async #copyVerifiedStagedAttachment(att) {
    if (!this.#allowedStagedRoots || this.#allowedStagedRoots.length === 0) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", "allowedStagedRoots must be configured to accept staged attachments");
    }
    const stagedPath = typeof att.staged_path === "string" ? att.staged_path : "";
    if (!stagedPath) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", "Attachment staged_path is required on loopback");
    }
    const expectedBytes = Number(att.bytes);
    if (!Number.isInteger(expectedBytes) || expectedBytes <= 0) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment bytes must be a positive integer for ${att.name ?? "file"}`);
    }
    if (expectedBytes > this.#maxUploadBytes) {
      throw createRelayError("FILE_TOO_LARGE", `Staged attachment exceeds max upload limit (${this.#maxUploadBytes} bytes)`);
    }
    const expectedSha = typeof att.sha256 === "string" ? att.sha256.trim().toLowerCase() : "";
    if (!SHA256_HEX_RE.test(expectedSha)) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Valid 64-hex sha256 is required for ${att.name ?? "file"}`);
    }

    let realStaged;
    try {
      realStaged = await fs.realpath(stagedPath);
    } catch {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Staged attachment not accessible: ${att.name ?? "file"}`);
    }

    let rootAllowed = false;
    for (const root of this.#allowedStagedRoots) {
      const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
      if (isPathInsideRoot(realRoot, realStaged)) {
        rootAllowed = true;
        break;
      }
    }
    if (!rootAllowed) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", "Staged attachment outside allowed roots");
    }

    const safeName = sanitizeSafeFileName(att.name ?? path.basename(realStaged), "attachment.bin");
    const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
    await fs.mkdir(this.#uploadRoot, { recursive: true });
    const tmpPath = path.join(this.#uploadRoot, `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);

    const openFlags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0);
    let handle = null;
    try {
      handle = await fs.open(realStaged, openFlags);
      const [openedStat, linkStat] = await Promise.all([handle.stat(), fs.lstat(realStaged)]);
      if (
        !openedStat.isFile() ||
        !linkStat.isFile() ||
        openedStat.dev !== linkStat.dev ||
        openedStat.ino !== linkStat.ino ||
        openedStat.size !== expectedBytes
      ) {
        throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment size/identity mismatch for ${safeName}`);
      }

      const hash = crypto.createHash("sha256");
      let copiedBytes = 0;
      const readStream = handle.createReadStream({ autoClose: false });
      const writeStream = fsSync.createWriteStream(tmpPath, { flags: "wx" });
      await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          readStream.destroy();
          writeStream.destroy();
          reject(err);
        };
        readStream.on("error", fail);
        writeStream.on("error", fail);
        readStream.on("data", (chunk) => {
          if (settled) return;
          copiedBytes += chunk.length;
          if (copiedBytes > expectedBytes) {
            fail(createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment grew during read: ${safeName}`));
            return;
          }
          hash.update(chunk);
          if (!writeStream.write(chunk)) {
            readStream.pause();
            writeStream.once("drain", () => {
              if (!settled) readStream.resume();
            });
          }
        });
        readStream.on("end", () => {
          if (settled) return;
          writeStream.end(() => {
            if (settled) return;
            settled = true;
            resolve();
          });
        });
      });

      const actualSha = hash.digest("hex");
      if (copiedBytes !== expectedBytes || actualSha !== expectedSha) {
        throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment SHA-256 mismatch for ${safeName}`);
      }

      return await this.#commitStoredFile({
        fileId,
        safeName,
        tmpPath,
        bytes: copiedBytes,
        sha256: actualSha,
      });
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async #ensureBundleExtracted(bundleId, preferredNodeId = null) {
    const safeKey = crypto.createHash("sha256").update(String(bundleId), "utf8").digest("hex").slice(0, 32);
    const cached = this.#bundleCacheMeta.get(safeKey);
    if (cached) {
      const exists = await fs.stat(cached.dir).then((s) => s.isDirectory()).catch(() => false);
      if (exists) {
        cached.lastUsedMs = Date.now();
        this.#pool.ringStore.touchBundleCacheEntry(safeKey, cached.lastUsedMs);
        return { safeKey, dir: cached.dir };
      }
      this.#bundleCacheMeta.delete(safeKey);
      this.#pool.ringStore.deleteBundleCacheEntry(safeKey);
    }
    if (this.#inflightBundleDownloads.has(safeKey)) {
      return await this.#inflightBundleDownloads.get(safeKey);
    }

    const task = (async () => {
      const outDir = path.join(this.#bundleCacheRoot, safeKey);
      const tmpDir = path.join(this.#bundleCacheRoot, `${safeKey}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
      const tmpArchive = path.join(this.#bundleCacheRoot, `${safeKey}_${crypto.randomBytes(4).toString("hex")}.v2`);
      await fs.mkdir(tmpDir, { recursive: true });
      try {
        await this.#pool.downloadBundle({
          bundleId,
          outFilePath: tmpArchive,
          preferredNodeId,
          releaseAfterDownload: false,
        });
        await extractPureDataBundle({ bundlePath: tmpArchive, outDir: tmpDir });
        // Atomically replace any leftover target dir so restart never hits EEXIST
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
        await fs.rename(tmpDir, outDir);
        const stats = await getDirectoryBytes(outDir);
        const now = Date.now();
        this.#bundleCacheMeta.set(safeKey, {
          dir: outDir,
          bytes: stats.bytes,
          lastUsedMs: now,
        });
        this.#pool.ringStore.upsertBundleCacheEntry(safeKey, outDir, stats.bytes, now);
        await this.#enforceBundleCacheBudget();
        return { safeKey, dir: outDir };
      } catch (err) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      } finally {
        await fs.unlink(tmpArchive).catch(() => {});
      }
    })();

    this.#inflightBundleDownloads.set(safeKey, task);
    try {
      return await task;
    } finally {
      this.#inflightBundleDownloads.delete(safeKey);
    }
  }

  #getOutboundReceipt(deliveryId) {
    return this.#pool.ringStore.getOutboundReceipt(deliveryId);
  }

  #saveOutboundReceipt(deliveryId, receiptObj, routeKey = null) {
    return this.#pool.ringStore.saveOutboundReceipt(deliveryId, receiptObj, { routeKey });
  }

  async #handleOwnerOutboundPost(req, res) {
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      writeJson(res, 403, { ok: false, error_code: "LOOPBACK_ONLY", error_message: "Internal endpoint is loopback only" });
      return;
    }
    if (!this.#internalToken) {
      writeJson(res, 503, {
        ok: false,
        error_code: "INTERNAL_BRIDGE_UNCONFIGURED",
        error_message: "Internal owner-outbound token is not configured",
      });
      return;
    }
    const token = extractBearerToken(req, null, { allowQueryToken: false });
    if (!timingSafeTokenEqual(token, this.#internalToken)) {
      writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Invalid internal Bearer token" });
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

    // Fast idempotent replay check
    const existing = this.#getOutboundReceipt(deliveryId);
    if (existing) {
      writeJson(res, 200, existing);
      return;
    }

    // Deduplicate concurrent identical delivery_id requests
    if (this.#inflightOutboundDeliveries.has(deliveryId)) {
      const sharedReceipt = await this.#inflightOutboundDeliveries.get(deliveryId);
      writeJson(res, 200, sharedReceipt);
      return;
    }

    const task = this.#processOwnerOutbound({ deliveryId, messageId, body });
    this.#inflightOutboundDeliveries.set(deliveryId, task);
    try {
      const receiptObj = await task;
      writeJson(res, 200, receiptObj);
    } finally {
      this.#inflightOutboundDeliveries.delete(deliveryId);
    }
  }

  async #processOwnerOutbound({ deliveryId, messageId, body }) {
    const existing = this.#getOutboundReceipt(deliveryId);
    if (existing) return existing;

    const stagedFilesForBundle = [];
    const safeAttachmentsMeta = [];
    const storedFileIdsForRollback = [];

    try {
      if (Array.isArray(body.attachments)) {
        for (const att of body.attachments) {
          if (!att || typeof att !== "object") continue;
          const stored = await this.#copyVerifiedStagedAttachment(att);
          storedFileIdsForRollback.push(stored.file_id);
          this.#pinUpload(stored.file_id);
          const storedRecord = this.#uploadedFiles.get(stored.file_id);
          stagedFilesForBundle.push({ name: stored.name, filePath: storedRecord.filePath });
          safeAttachmentsMeta.push({
            file_id: stored.file_id,
            name: stored.name,
            mime_type: stored.mime_type,
            bytes: stored.bytes,
            sha256: stored.sha256,
            preview_url: stored.preview_url,
          });
        }
      }

      let bundleRef = null;
      if (stagedFilesForBundle.length > 0 && this.#pool.getAuthenticatedNodeIds().length > 0) {
        try {
          const uploaded = await this.#pool.uploadBundle({
            files: stagedFilesForBundle,
            workDir: this.#bundleWorkDir,
            targetEntity: this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY,
            expectedReceivers: [],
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
      const logicalEntity =
        src.machine_id && src.host && src.conversation_id
          ? `conv:${src.machine_id}:${src.host}:${src.conversation_id}`
          : "owner:inbox";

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
      // Collision-free SHA-256 msg_id eliminates 32-char prefix collision data loss
      let persistedMsgId = `msg_out_${crypto.createHash("sha256").update(deliveryId, "utf8").digest("hex").slice(0, 32)}`;
      let localCursorSeq = null;
      const nowMs = Date.now();
      const cloudTargetEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;

      if (this.#pool.getAuthenticatedNodeIds().length > 0) {
        const sent = await this.#pool.sendMessage({
          targetEntity: cloudTargetEntity,
          logicalEntity,
          payload: plainPayload,
          originKind: ORIGIN_KINDS.AGENT_PEER,
          dedupeKey,
          msgId: persistedMsgId,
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
      this.#saveOutboundReceipt(deliveryId, receiptObj, routeKey);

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
      this.#broadcastWs({ type: "message", data: clean }, logicalEntity);
      this.#broadcastWs({ type: "owner_notification", data: clean }, "owner:inbox");

      return receiptObj;
    } catch (err) {
      // Roll back already-copied attachments from this failed outbound request so zero orphans leak
      for (const fid of storedFileIdsForRollback) {
        const rec = this.#uploadedFiles.get(fid);
        this.#uploadedFiles.delete(fid);
        this.#pool.ringStore.deleteUploadCacheEntry(fid);
        if (rec?.filePath) {
          await fs.unlink(rec.filePath).catch(() => {});
        }
      }
      throw err;
    } finally {
      for (const fid of storedFileIdsForRollback) {
        this.#unpinUpload(fid);
      }
    }
  }

  #handleOwnerOutboundGet(req, res, deliveryId) {
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      writeJson(res, 403, { ok: false, error_code: "LOOPBACK_ONLY", error_message: "Internal endpoint is loopback only" });
      return;
    }
    if (!this.#internalToken) {
      writeJson(res, 503, { ok: false, error_code: "INTERNAL_BRIDGE_UNCONFIGURED", error_message: "Not configured" });
      return;
    }
    const token = extractBearerToken(req, null, { allowQueryToken: false });
    if (!timingSafeTokenEqual(token, this.#internalToken)) {
      writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Invalid internal Bearer token" });
      return;
    }
    const existing = this.#getOutboundReceipt(deliveryId);
    if (existing) {
      writeJson(res, 200, existing);
      return;
    }
    writeJson(res, 404, { status: "not_found", delivery_id: deliveryId });
  }

  /**
   * Non-blocking bounded tracker that follows a core-accepted message via communication_wait
   * to advance the 5-stage progress rail to stage 4 (HOST_DELIVERED) and stage 5 (PROCESSED).
   */
  #trackCoreMessageDelivery({ msgId, targetEntity, coreMessageId, initialCursor = null }) {
    if (!this.#coreBridge || !coreMessageId || this.#closed) return;
    const ac = new AbortController();
    this.#activeDeliveryTrackers.add(ac);
    (async () => {
      let cursor = initialCursor;
      const deadline = Date.now() + 30_000;
      let sentStage4 = false;
      try {
        while (!this.#closed && !ac.signal.aborted && Date.now() < deadline) {
          const remaining = Math.min(10_000, Math.max(1_000, deadline - Date.now()));
          const res = await this.#coreBridge.waitForMessageStatus({
            messageId: coreMessageId,
            afterCursor: cursor,
            waitMs: remaining,
            signal: ac.signal,
          });
          cursor = res?.next_cursor ?? cursor;
          const deliveryStatus = res?.message?.delivery_status ?? res?.delivery?.status ?? null;
          const processing = res?.message?.processing ?? null;

          if (!sentStage4 && deliveryStatus === "accepted") {
            sentStage4 = true;
            this.#pool.reportStateTrack({
              msgId,
              targetEntity,
              fromPeer: this.#pool.peerId,
              reporterPeer: this.#pool.peerId,
              stage: DELIVERY_STAGES.HOST_DELIVERED,
              ackSeq: 1,
              meta: { core_message_id: coreMessageId },
            });
          }

          if (processing === "processing") {
            this.#pool.reportStateTrack({
              msgId,
              targetEntity,
              fromPeer: this.#pool.peerId,
              reporterPeer: this.#pool.peerId,
              stage: DELIVERY_STAGES.PROCESSED,
              ackSeq: 1,
              result: "processing",
              note: res?.message?.processing_note ?? null,
              meta: { core_message_id: coreMessageId },
            });
          } else if (processing === "done" || processing === "failed") {
            this.#pool.reportStateTrack({
              msgId,
              targetEntity,
              fromPeer: this.#pool.peerId,
              reporterPeer: this.#pool.peerId,
              stage: DELIVERY_STAGES.PROCESSED,
              ackSeq: 2,
              result: processing,
              note: res?.message?.processing_note ?? null,
              meta: { core_message_id: coreMessageId },
            });
            return;
          } else if (deliveryStatus === "failed_before_send" || deliveryStatus === "expired") {
            this.#pool.reportStateTrack({
              msgId,
              targetEntity,
              fromPeer: this.#pool.peerId,
              reporterPeer: this.#pool.peerId,
              stage: DELIVERY_STAGES.PROCESSED,
              ackSeq: 2,
              result: "failed",
              note: deliveryStatus,
              meta: { core_message_id: coreMessageId },
            });
            return;
          }
          if (res?.timed_out) {
            // brief check ended; continue until overall 30s budget
          }
        }
      } catch {
        // Best-effort tracker; never crash gateway on core restart or abort
      } finally {
        this.#activeDeliveryTrackers.delete(ac);
      }
    })();
  }

  handleClientWsUpgrade(req, socket, head, { source = "local_http" } = {}) {
    socket.on("error", () => {});
    if (req.headers.origin && source === "local_http" && !isAllowedLocalCorsOrigin(req.headers.origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    let urlObj;
    try {
      urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (urlObj.pathname !== "/api/v1/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = extractBearerToken(req, urlObj, { allowQueryToken: true });
    if (!timingSafeTokenEqual(token, this.#authToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
    const wsKey = req.headers["sec-websocket-key"];
    if (upgrade !== "websocket" || typeof wsKey !== "string" || !wsKey) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto.createHash("sha1").update(wsKey + WS_MAGIC_GUID).digest("base64");
    try {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    } catch {
      socket.destroy();
      return;
    }

    const client = {
      socket,
      entities: null,
      decoderState: { buffer: Buffer.alloc(0) },
    };
    this.#wsClients.add(client);

    const safeWrite = (buf) => {
      if (socket.destroyed || !socket.writable) return;
      try {
        socket.write(buf);
      } catch {}
    };

    const removeClient = () => {
      this.#wsClients.delete(client);
    };
    socket.once("close", removeClient);
    socket.once("error", removeClient);

    const processChunk = (chunk) => {
      if (!chunk || chunk.length === 0) return;
      let frames;
      try {
        frames = decodeWsFrames(client.decoderState, chunk);
      } catch {
        safeWrite(encodeWsFrame(0x8, Buffer.alloc(0)));
        socket.destroy();
        return;
      }

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          safeWrite(encodeWsFrame(0x8, Buffer.alloc(0)));
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          safeWrite(encodeWsFrame(0xA, frame.payload));
          continue;
        }
        if (frame.opcode === 0x1) {
          let cmd;
          try {
            cmd = JSON.parse(frame.payload.toString("utf8"));
          } catch {
            continue;
          }
          if (cmd?.type === "ping") {
            safeWrite(encodeWsFrame(0x1, JSON.stringify({ type: "pong", ts_ms: Date.now() })));
          } else if (cmd?.type === "subscribe") {
            const list = Array.isArray(cmd.entities) ? cmd.entities.filter((x) => typeof x === "string") : [];
            client.entities = list.length > 0 ? new Set(list) : null;
            safeWrite(encodeWsFrame(0x1, JSON.stringify({ type: "subscribed", entities: list })));
          }
        }
      }
    };

    socket.on("data", processChunk);
    if (head && head.length > 0) {
      processChunk(head);
    }

    const hello = {
      type: "hello",
      data: this.#pool.getPoolStatus(),
    };
    safeWrite(encodeWsFrame(0x1, JSON.stringify(hello)));
  }

  /**
   * Unified JSON API router shared by local HTTP, optional LAN TLS, and remote 5G CatLinkRpcResponder.
   * Enforces least-privilege restrictions when `context.source !== "local_http"`.
   */
  async dispatchInternal({
    method = "GET",
    path: reqPath = "/",
    query = {},
    body = null,
    authToken = "",
    context = { source: "local_http" },
  } = {}) {
    const source = context?.source ?? "local_http";
    const isLocalHttp = source === "local_http";
    const upperMethod = String(method).toUpperCase();
    const pathname = String(reqPath).split("?")[0];
    const getParam = (k) => {
      if (query instanceof URLSearchParams) return query.get(k);
      if (query && typeof query === "object" && query[k] !== undefined && query[k] !== null) {
        return String(query[k]);
      }
      return null;
    };

    if (upperMethod === "GET" && pathname === "/api/v1/health") {
      return {
        status: 200,
        body: {
          ok: true,
          service: "cloud-relay-app-gateway",
          version: "1.1",
          epoch: this.#pool.epoch,
        },
      };
    }

    if (!timingSafeTokenEqual(authToken, this.#authToken)) {
      return {
        status: 401,
        body: { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" },
      };
    }

    if (upperMethod === "GET" && pathname === "/api/v1/status") {
      return { status: 200, body: { ok: true, data: this.#pool.getPoolStatus() } };
    }

    if (upperMethod === "GET" && pathname === "/api/v1/nodes") {
      const status = this.#pool.getPoolStatus();
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            epoch: status.epoch,
            nodes: status.nodes,
            manifest_nodes: status.manifest_nodes,
          },
        },
      };
    }

    if (upperMethod === "GET" && pathname === "/api/v1/contacts") {
      return { status: 200, body: { ok: true, data: this.#pool.getContacts() } };
    }

    if (upperMethod === "POST" && pathname === "/api/v1/contacts") {
      if (!isLocalHttp) {
        return { status: 403, body: { ok: false, error_code: "LOCAL_ONLY", error_message: "Contacts write is local-only" } };
      }
      const saved = this.#pool.saveContacts(body ?? {});
      return { status: 200, body: { ok: true, data: saved } };
    }

    if (upperMethod === "GET" && pathname === "/api/v1/directory") {
      const forceRefresh = getParam("refresh") === "1" || getParam("refresh") === "true";
      const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
      const summaries = this.#pool.listEntitySummaries({ ownerEntity });
      const summaryById = new Map(summaries.map((s) => [s.entity_id, s]));
      const prefs = this.#pool.listConversationPrefs();
      const prefById = new Map(prefs.map((p) => [p.entity_id, p]));

      let coreDir = { conversations: [], boards: [] };
      if (this.#coreBridge) {
        try {
          coreDir = await this.#coreBridge.getDirectory({ forceRefresh });
        } catch {
          coreDir = { conversations: [], boards: [] };
        }
      }

      const enrich = (item) => {
        const sum = summaryById.get(item.entity_id);
        const pref = prefById.get(item.entity_id);
        return {
          ...item,
          unread_count: sum?.unread_count ?? item.unread_count ?? 0,
          read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
          muted: pref?.muted ?? sum?.muted ?? false,
          pinned: pref?.pinned ?? sum?.pinned ?? false,
          last_message: sum?.last_message ?? null,
        };
      };

      const inboxSum = summaryById.get("owner:inbox");
      const inboxPref = prefById.get("owner:inbox");
      const inbox = [
        {
          entity_id: "owner:inbox",
          kind: "inbox",
          title: "主人通知收件箱",
          unread_count: inboxSum?.unread_count ?? 0,
          read_cursor_seq: inboxPref?.read_cursor_seq ?? inboxSum?.read_cursor_seq ?? 0,
          muted: inboxPref?.muted ?? false,
          pinned: inboxPref ? inboxPref.pinned : true,
          last_message: inboxSum?.last_message ?? null,
        },
      ];

      const poolStatus = this.#pool.getPoolStatus();
      const devices = [
        {
          device_id: this.#pool.peerId,
          machine_id: this.#pool.machineId,
          title: this.#pool.machineId === "development" ? "开发机" : this.#pool.machineId,
          role: "desktop",
          online: true,
          link_mode: "local",
          rtt_ms: 1,
          remote_desktop_ready: false,
        },
        ...(Array.isArray(poolStatus.lan_peers)
          ? poolStatus.lan_peers.map((lp) => ({
              device_id: lp.peer_id ?? lp.machine_id,
              machine_id: lp.machine_id,
              title: lp.machine_id === "training" ? "训练机" : lp.machine_id,
              role: "desktop",
              online: Boolean(lp.connected),
              link_mode: lp.connected ? "lan_19443" : "cloud_443",
              rtt_ms: lp.rtt_ms ?? null,
              remote_desktop_ready: false,
            }))
          : []),
      ];

      return {
        status: 200,
        body: {
          ok: true,
          data: {
            owner_peer_id: ownerEntity,
            local_machine_id: this.#pool.machineId,
            updated_at_ms: Date.now(),
            sections: {
              inbox,
              boards: coreDir.boards.map(enrich),
              conversations: coreDir.conversations.map(enrich),
              devices,
            },
            ring_summaries: summaries,
          },
        },
      };
    }

    if (upperMethod === "GET" && pathname === "/api/v1/conversations/state") {
      return {
        status: 200,
        body: { ok: true, data: { prefs: this.#pool.listConversationPrefs() } },
      };
    }

    const readMatch = /^\/api\/v1\/conversations\/([^/]+)\/read$/.exec(pathname);
    if (upperMethod === "POST" && readMatch) {
      const rawEntityId = safeDecodeURIComponent(readMatch[1]);
      const entityId = rawEntityId === CATLINK_OWNER_ENTITY ? "owner:inbox" : rawEntityId;
      const payload = body ?? {};
      let readCursorSeq = Number(payload.read_cursor_seq);
      if (!Number.isFinite(readCursorSeq) || readCursorSeq <= 0) {
        const summaries = this.#pool.listEntitySummaries({
          ownerEntity: this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY,
        });
        const found = summaries.find((s) => s.entity_id === entityId);
        readCursorSeq = found?.max_cursor_seq ?? 0;
      }
      const pref = this.#pool.updateConversationPref(entityId, { readCursorSeq });
      this.#broadcastWs({ type: "read_sync", data: pref }, entityId);
      if (this.#ownerSyncEntity && this.#pool.getAuthenticatedNodeIds().length > 0) {
        const syncProof = computeSyncProof(this.#authToken, CATLINK_OP_READ_SYNC, entityId, pref.read_cursor_seq);
        void this.#pool
          .sendMessage({
            targetEntity: this.#ownerSyncEntity,
            originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
            dedupeKey: `read-sync:${entityId}:${pref.read_cursor_seq}`,
            payload: {
              op: CATLINK_OP_READ_SYNC,
              source: this.#pool.peerId,
              recipients: [this.#ownerSyncEntity],
              body: "",
              meta: { ...pref, sync_proof: syncProof },
            },
          })
          .catch(() => {});
      }
      return { status: 200, body: { ok: true, data: pref } };
    }

    const muteMatch = /^\/api\/v1\/conversations\/([^/]+)\/mute$/.exec(pathname);
    if (upperMethod === "POST" && muteMatch) {
      const rawEntityId = safeDecodeURIComponent(muteMatch[1]);
      const entityId = rawEntityId === CATLINK_OWNER_ENTITY ? "owner:inbox" : rawEntityId;
      const payload = body ?? {};
      const patch = {};
      if (typeof payload.muted === "boolean") patch.muted = payload.muted;
      if (typeof payload.pinned === "boolean") patch.pinned = payload.pinned;
      const pref = this.#pool.updateConversationPref(entityId, patch);
      this.#broadcastWs({ type: "conversation_pref_updated", data: pref }, entityId);
      if (this.#ownerSyncEntity && this.#pool.getAuthenticatedNodeIds().length > 0) {
        const syncProof = computeSyncProof(this.#authToken, CATLINK_OP_PREF_SYNC, entityId, pref.updated_at_ms);
        void this.#pool
          .sendMessage({
            targetEntity: this.#ownerSyncEntity,
            originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
            dedupeKey: `pref-sync:${entityId}:${pref.updated_at_ms}`,
            payload: {
              op: CATLINK_OP_PREF_SYNC,
              source: this.#pool.peerId,
              recipients: [this.#ownerSyncEntity],
              body: "",
              meta: { ...pref, sync_proof: syncProof },
            },
          })
          .catch(() => {});
      }
      return { status: 200, body: { ok: true, data: pref } };
    }

    if (upperMethod === "GET" && pathname === "/api/v1/storage/stats") {
      const [uploadStats, bundleCacheStats] = await Promise.all([
        getDirectoryBytes(this.#uploadRoot),
        getDirectoryBytes(this.#bundleCacheRoot),
      ]);
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            ring_store: this.#pool.ringStore.getStats(),
            uploads_cache: {
              ...uploadStats,
              budget_bytes: this.#uploadCacheBudgetBytes,
              tracked_items: this.#uploadedFiles.size,
            },
            bundle_preview_cache: {
              ...bundleCacheStats,
              budget_bytes: this.#bundleCacheBudgetBytes,
              tracked_items: this.#bundleCacheMeta.size,
            },
          },
        },
      };
    }

    if (upperMethod === "POST" && pathname === "/api/v1/storage/clear-cache") {
      let clearedBytes = 0;
      const pinnedPaths = new Set();

      for (const [fid, item] of [...this.#uploadedFiles.entries()]) {
        if ((this.#pinnedUploadCounts.get(fid) ?? 0) > 0) {
          pinnedPaths.add(
            process.platform === "win32" ? path.resolve(item.filePath).toLowerCase() : path.resolve(item.filePath)
          );
          continue;
        }
        clearedBytes += item.bytes;
        this.#uploadedFiles.delete(fid);
        this.#pool.ringStore.deleteUploadCacheEntry(fid);
        await fs.unlink(item.filePath).catch(() => {});
      }

      // Sweep any remaining untracked files on disk inside uploadRoot
      const diskUploads = await fs.readdir(this.#uploadRoot, { withFileTypes: true }).catch(() => []);
      for (const ent of diskUploads) {
        const full = path.join(this.#uploadRoot, ent.name);
        const norm = process.platform === "win32" ? path.resolve(full).toLowerCase() : path.resolve(full);
        if (pinnedPaths.has(norm)) continue;
        const st = await fs.stat(full).catch(() => null);
        if (st?.isFile()) clearedBytes += st.size;
        await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }

      const pinnedDirs = new Set();
      for (const [key, item] of [...this.#bundleCacheMeta.entries()]) {
        if ((this.#pinnedBundleCounts.get(key) ?? 0) > 0) {
          pinnedDirs.add(
            process.platform === "win32" ? path.resolve(item.dir).toLowerCase() : path.resolve(item.dir)
          );
          continue;
        }
        clearedBytes += item.bytes;
        this.#bundleCacheMeta.delete(key);
        this.#pool.ringStore.deleteBundleCacheEntry(key);
        await fs.rm(item.dir, { recursive: true, force: true }).catch(() => {});
      }

      const diskBundles = await fs.readdir(this.#bundleCacheRoot, { withFileTypes: true }).catch(() => []);
      for (const ent of diskBundles) {
        const full = path.join(this.#bundleCacheRoot, ent.name);
        const norm = process.platform === "win32" ? path.resolve(full).toLowerCase() : path.resolve(full);
        if (pinnedDirs.has(norm)) continue;
        const dirInfo = ent.isDirectory() ? await getDirectoryBytes(full) : { bytes: (await fs.stat(full).catch(() => null))?.size ?? 0 };
        clearedBytes += dirInfo.bytes;
        await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }

      return { status: 200, body: { ok: true, data: { cleared_bytes: clearedBytes } } };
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
      if (!this.#pairingProvider) {
        return {
          status: 503,
          body: {
            ok: false,
            error_code: "PAIRING_NOT_CONFIGURED",
            error_message: "Pairing provider is not configured on this gateway",
          },
        };
      }
      const pairData = await this.#pairingProvider({
        cloudNodes: this.#pool.getEffectiveCloudNodes(),
        epoch: this.#pool.epoch,
      });
      return { status: 200, body: { ok: true, data: pairData } };
    }

    const boardPostsMatch = /^\/api\/v1\/boards\/([^/]+)\/([^/]+)\/posts$/.exec(pathname);
    if (boardPostsMatch) {
      if (!this.#coreBridge) {
        return {
          status: 503,
          body: { ok: false, error_code: "CORE_BRIDGE_UNAVAILABLE", error_message: "Core bridge not configured" },
        };
      }
      const machineId = safeDecodeURIComponent(boardPostsMatch[1]);
      const boardId = safeDecodeURIComponent(boardPostsMatch[2]);
      if (upperMethod === "GET") {
        const afterSeq = Number(getParam("after_seq") ?? 0);
        const limit = Number(getParam("limit") ?? 50);
        const res = await this.#coreBridge.readBoardPosts({ machineId, boardId, afterSeq, limit });
        return { status: 200, body: { ok: true, data: res } };
      }
      if (upperMethod === "POST") {
        const payload = body ?? {};
        const files = [];
        const pinnedIds = [];
        if (Array.isArray(payload.file_ids)) {
          for (const fid of payload.file_ids) {
            const f = this.#uploadedFiles.get(String(fid));
            if (!f) {
              return {
                status: 400,
                body: { ok: false, error_code: "UPLOADED_FILE_NOT_FOUND", error_message: `Unknown or evicted file_id: ${fid}` },
              };
            }
            const now = Date.now();
            f.lastUsedMs = now;
            f.pinUntilMs = Math.max(f.pinUntilMs ?? 0, now + LOCAL_DELIVERY_PIN_MS);
            this.#pool.ringStore.touchUploadCacheEntry(f.file_id, f.lastUsedMs, f.pinUntilMs);
            this.#pinUpload(f.file_id);
            pinnedIds.push(f.file_id);
            files.push({ path: f.filePath, name: f.name });
          }
        }
        try {
          const res = await this.#coreBridge.postBoardMessage({
            machineId,
            boardId,
            body: String(payload.body ?? ""),
            mentions: Array.isArray(payload.mentions) ? payload.mentions : [],
            files,
            clientPostId: payload.client_post_id ?? null,
          });
          return { status: 200, body: { ok: true, data: res } };
        } finally {
          for (const fid of pinnedIds) this.#unpinUpload(fid);
        }
      }
    }

    if (upperMethod === "GET" && pathname === "/api/v1/messages") {
      const requestedEntity = getParam("target_entity") || null;
      const sinceCursor = Number(getParam("since_cursor") ?? 0);
      const beforeParam = getParam("before_cursor");
      const beforeCursor = beforeParam !== null && beforeParam !== "" ? Number(beforeParam) : null;
      const limit = Number(getParam("limit") ?? 50);
      const order = getParam("order") === "desc" ? "desc" : "asc";
      const latest = getParam("latest") === "1" || getParam("latest") === "true";

      // Transparent support for board:<machine>:<boardId> via unified /api/v1/messages
      const boardMatch = requestedEntity ? /^board:([^:]+):(.+)$/.exec(requestedEntity) : null;
      if (boardMatch && this.#coreBridge) {
        const boardRes = await this.#coreBridge.readBoardPosts({
          machineId: boardMatch[1],
          boardId: boardMatch[2],
          afterSeq: Math.max(0, sinceCursor),
          limit,
        });
        const posts = Array.isArray(boardRes.posts) ? boardRes.posts : [];
        const converted = posts.map((p) =>
          formatCleanMessage({
            msg_id: p.post_id,
            dedupe_key: p.post_id,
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
              meta: p.attachments?.length ? { attachments: p.attachments } : {},
              sender_display: {
                title: p.author_title,
                host: p.author_host,
                machine_id: p.author_machine,
              },
            },
            states: [],
          })
        );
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

      const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
      const isInboxQuery = requestedEntity === "owner:inbox" || requestedEntity === ownerEntity;
      const queryTarget = isInboxQuery ? ownerEntity : requestedEntity;
      const matchLogicalEntity = Boolean(requestedEntity && !isInboxQuery);

      const rows = this.#pool.queryMessages({
        targetEntity: queryTarget,
        matchLogicalEntity,
        excludeSystemControl: true,
        sinceCursor,
        beforeCursor,
        limit,
        order,
        latest,
      });

      const formattedMessages = rows.map((r) => {
        const displayTarget =
          isInboxQuery
            ? r.target_entity
            : r.payload?.op === "owner_outbound" && r.logical_entity
              ? r.logical_entity
              : r.target_entity;
        return formatCleanMessage({ ...r, target_entity: displayTarget });
      });

      const cursors = rows.map((r) => r.local_cursor_seq).filter((n) => Number.isFinite(n));
      const oldestCursor = cursors.length > 0 ? Math.min(...cursors) : null;
      const newestCursor = cursors.length > 0 ? Math.max(...cursors) : sinceCursor;
      const hasMore =
        oldestCursor !== null
          ? this.#pool.hasOlderMessages({
              targetEntity: queryTarget,
              matchLogicalEntity,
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
      const targetEntity = payload.target_entity;
      if (typeof targetEntity !== "string" || !targetEntity) {
        return {
          status: 400,
          body: { ok: false, error_code: "TARGET_ENTITY_REQUIRED", error_message: "target_entity is required" },
        };
      }

      // Remote RPC & LAN TLS clients are strictly forbidden from referencing arbitrary host file paths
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
        for (const f of payload.files) {
          if (!f || typeof f.filePath !== "string" || !f.filePath) continue;
          const abs = path.resolve(f.filePath);
          const allowedRoots = [
            this.#uploadRoot,
            this.#bundleWorkDir,
            os.tmpdir(),
            ...(this.#allowedStagedRoots ?? []),
          ];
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
          const meta = this.#uploadedFiles.get(String(fid));
          if (!meta) {
            for (const pId of pinnedIds) this.#unpinUpload(pId);
            return {
              status: 400,
              body: { ok: false, error_code: "UPLOADED_FILE_NOT_FOUND", error_message: `Unknown file_id: ${fid}` },
            };
          }
          const now = Date.now();
          meta.lastUsedMs = now;
          meta.pinUntilMs = Math.max(meta.pinUntilMs ?? 0, now + LOCAL_DELIVERY_PIN_MS);
          this.#pool.ringStore.touchUploadCacheEntry(meta.file_id, meta.lastUsedMs, meta.pinUntilMs);
          this.#pinUpload(meta.file_id);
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
          });
        }
      }

      try {
        // Transparent routing for board:<machine>:<boardId> via POST /api/v1/messages
        const boardMatch = /^board:([^:]+):(.+)$/.exec(targetEntity);
        if (boardMatch && this.#coreBridge) {
          const boardPostRes = await this.#coreBridge.postBoardMessage({
            machineId: boardMatch[1],
            boardId: boardMatch[2],
            body: typeof payload.body === "string" ? payload.body : "",
            mentions: Array.isArray(payload.mentions) ? payload.mentions : [],
            files: resolvedFiles.map((f) => ({ path: f.filePath, name: f.name })),
            clientPostId: payload.dedupe_key ?? null,
          });
          const floor = Number(boardPostRes?.post?.seq ?? boardPostRes?.seq ?? 0);
          const cleanBoardMsg = formatCleanMessage({
            msg_id: boardPostRes?.post?.post_id ?? `board_${boardMatch[2]}_${floor || Date.now()}`,
            dedupe_key: payload.dedupe_key ?? null,
            target_entity: targetEntity,
            from_peer: this.#pool.peerId,
            from_machine: this.#pool.machineId,
            origin_kind: ORIGIN_KINDS.HUMAN_OWNER,
            created_at_ms: Date.now(),
            local_cursor_seq: floor || null,
            floor_number: floor || null,
            payload: {
              op: "board_post",
              body: typeof payload.body === "string" ? payload.body : "",
              recipients: [targetEntity],
              meta: attachmentMetaList.length > 0 ? { attachments: attachmentMetaList } : {},
              sender_display: payload.sender_display ?? {
                title: "主人",
                host: "catlink",
                machine_id: this.#pool.machineId,
              },
            },
            states: [],
          });
          this.#broadcastWs({ type: "message", data: cleanBoardMsg }, targetEntity);
          return {
            status: 200,
            body: {
              ok: true,
              data: { message: cleanBoardMsg, board_receipt: boardPostRes },
            },
          };
        }

        let bundleRef = payload.bundle_ref ?? null;
        if (resolvedFiles.length > 0 && this.#pool.getAuthenticatedNodeIds().length > 0) {
          const uploaded = await this.#pool.uploadBundle({
            files: resolvedFiles.map((f) => ({ name: f.name, filePath: f.filePath })),
            workDir: this.#bundleWorkDir,
            targetEntity,
            expectedReceivers: Array.isArray(payload.expected_receivers) ? payload.expected_receivers : [],
          });
          bundleRef = {
            bundle_id: uploaded.bundle_id,
            bundle_sha256: uploaded.bundle_sha256,
            total_bytes: uploaded.total_bytes,
            node_id: uploaded.node_id,
            entries: uploaded.entries,
          };
        }

        const plainPayload = {
          op: payload.op ?? "message",
          source: payload.source ?? this.#pool.peerId,
          recipients: Array.isArray(payload.recipients) ? payload.recipients : [targetEntity],
          in_reply_to: payload.in_reply_to ?? null,
          body: typeof payload.body === "string" ? payload.body : "",
          meta: {
            ...(payload.meta && typeof payload.meta === "object" ? payload.meta : {}),
            ...(attachmentMetaList.length > 0 ? { attachments: attachmentMetaList } : {}),
          },
          bundle_ref: bundleRef,
          sender_display: payload.sender_display ?? {
            title: this.#pool.peerId,
            host: "cloud_app",
            machine_id: this.#pool.machineId,
          },
        };

        let sent;
        if (this.#pool.getAuthenticatedNodeIds().length > 0) {
          sent = await this.#pool.sendMessage({
            targetEntity,
            payload: plainPayload,
            originKind: payload.origin_kind ?? ORIGIN_KINDS.HUMAN_OWNER,
            dedupeKey: payload.dedupe_key,
            msgId: payload.msg_id,
          });
        } else if (this.#coreBridge && (payload.core_target || targetEntity.startsWith("conv:"))) {
          sent = this.#pool.storeLocalMessage({
            targetEntity,
            payload: plainPayload,
            originKind: payload.origin_kind ?? ORIGIN_KINDS.HUMAN_OWNER,
            dedupeKey: payload.dedupe_key,
            msgId: payload.msg_id,
          });
        } else {
          sent = await this.#pool.sendMessage({
            targetEntity,
            payload: plainPayload,
            originKind: payload.origin_kind ?? ORIGIN_KINDS.HUMAN_OWNER,
            dedupeKey: payload.dedupe_key,
            msgId: payload.msg_id,
          });
        }

        // Transparent forward to communication-core when targeting a real host conversation
        let coreReceipt = null;
        if (this.#coreBridge && (payload.core_target || targetEntity.startsWith("conv:"))) {
          let coreTarget = payload.core_target ?? null;
          if (!coreTarget && targetEntity.startsWith("conv:")) {
            const parts = targetEntity.split(":");
            if (parts.length >= 4) {
              coreTarget = {
                machine_id: parts[1],
                host: parts[2],
                surface: payload.surface ?? this.#coreBridge.getKnownSurface(targetEntity, "desktop"),
                conversation_id: parts.slice(3).join(":"),
              };
            }
          }
          if (coreTarget) {
            coreReceipt = await this.#coreBridge.sendToConversation({
              target: coreTarget,
              text: plainPayload.body,
              attachments: resolvedFiles,
              inReplyTo: payload.core_in_reply_to ?? null,
              dedupeKey: sent.dedupe_key,
            });
            const deliveryStatus = coreReceipt?.message?.delivery_status ?? coreReceipt?.delivery?.status;
            const stage =
              deliveryStatus === "accepted" ? DELIVERY_STAGES.HOST_DELIVERED : DELIVERY_STAGES.CORE_INGESTED;
            const coreMessageId = coreReceipt?.message?.message_id ?? null;
            this.#pool.reportStateTrack({
              msgId: sent.msg_id,
              targetEntity,
              fromPeer: this.#pool.peerId,
              reporterPeer: this.#pool.peerId,
              stage,
              ackSeq: 1,
              meta: { core_message_id: coreMessageId },
            });
            if (coreMessageId && deliveryStatus !== "failed_before_send") {
              this.#trackCoreMessageDelivery({
                msgId: sent.msg_id,
                targetEntity,
                coreMessageId,
                initialCursor: coreReceipt?.next_cursor ?? null,
              });
            }
          }
        }

        const states = this.#pool.ringStore.getStatesForMessage(sent.msg_id);
        const clean = formatCleanMessage({
          msg_id: sent.msg_id,
          dedupe_key: sent.dedupe_key,
          target_entity: targetEntity,
          from_peer: this.#pool.peerId,
          from_machine: this.#pool.machineId,
          origin_kind: sent.envelope.origin_kind,
          created_at_ms: sent.envelope.created_at_ms,
          local_cursor_seq: sent.local_cursor_seq ?? null,
          plain_sha256: sent.plain_sha256,
          payload: plainPayload,
          states,
        });

        this.#broadcastWs({ type: "message", data: clean }, targetEntity);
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
        for (const pId of pinnedIds) this.#unpinUpload(pId);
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
      const existing = this.#pool.ringStore.getEnvelope(msgId);
      const targetEntity = payload.target_entity ?? existing?.envelope?.target_entity ?? "";
      const fromPeer = payload.from_peer ?? existing?.envelope?.from_peer ?? "";
      const updated = this.#pool.reportStateTrack({
        msgId,
        targetEntity,
        fromPeer,
        reporterPeer: payload.reporter_peer ?? this.#pool.peerId,
        stage,
        ackSeq: Number(payload.ack_seq ?? 1),
        result: payload.result ?? null,
        note: payload.note ?? null,
        meta: payload.meta ?? {},
      });
      return { status: 200, body: { ok: true, data: updated } };
    }

    // Host-admin operations restricted strictly to local_http
    if (!isLocalHttp && (
      pathname === "/api/v1/nodes/add" ||
      pathname === "/api/v1/nodes/replace" ||
      pathname === "/api/v1/nodes/drain" ||
      pathname === "/api/v1/cluster/drain" ||
      pathname === "/api/v1/webhooks" ||
      pathname === "/api/v1/bundles/download" ||
      pathname === "/api/v1/entities/pin" ||
      pathname === "/api/v1/subscriptions" ||
      pathname === "/api/v1/tombstones"
    )) {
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
          body: {
            ok: false,
            error_code: "NODE_DESCRIPTOR_INVALID",
            error_message: "node_id, endpoints[], and cert_sha256 are required",
          },
        };
      }
      const result = await this.#pool.addNode(node, { targetNodeId: payload.target_node_id ?? null });
      return { status: 200, body: { ok: true, data: result } };
    }

    if (upperMethod === "POST" && pathname === "/api/v1/nodes/replace") {
      const payload = body ?? {};
      if (!payload.old_node_id || !payload.new_node) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "REPLACE_PARAMS_INVALID",
            error_message: "old_node_id and new_node are required",
          },
        };
      }
      const result = await this.#pool.replaceNode({
        oldNodeId: payload.old_node_id,
        newNode: payload.new_node,
        targetNodeId: payload.target_node_id ?? null,
      });
      return { status: 200, body: { ok: true, data: result } };
    }

    if (upperMethod === "POST" && pathname === "/api/v1/webhooks") {
      const payload = body ?? {};
      if (!payload.hook_token || !payload.target_entity) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "WEBHOOK_PARAMS_INVALID",
            error_message: "hook_token and target_entity are required",
          },
        };
      }
      const result = await this.#pool.registerWebhook({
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
      const result = await this.#pool.drainNode({
        oldNodeId: payload.old_node_id,
        targetNodeId: payload.target_node_id ?? null,
      });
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
        : path.join(this.#bundleWorkDir, `dl_${Date.now()}_${crypto.randomBytes(6).toString("hex")}.v2`);
      await fs.mkdir(path.dirname(tempBundlePath), { recursive: true });
      try {
        const dlRes = await this.#pool.downloadBundle({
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
      const result = await this.#pool.triggerRangeSyncAll({
        entities: Array.isArray(payload.entities) ? payload.entities : undefined,
      });
      return { status: 200, body: { ok: true, data: result } };
    }

    if (upperMethod === "POST" && pathname === "/api/v1/entities/pin") {
      const payload = body ?? {};
      if (!payload.entity_id) {
        return {
          status: 400,
          body: { ok: false, error_code: "ENTITY_ID_REQUIRED", error_message: "entity_id is required" },
        };
      }
      const result = await this.#pool.setEntityPin({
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
        return {
          status: 400,
          body: { ok: false, error_code: "SUBSCRIPTIONS_INVALID", error_message: "entities[] is required" },
        };
      }
      const result = await this.#pool.updateSubscriptions(payload.entities, {
        accessTokens: payload.access_tokens ?? null,
      });
      return { status: 200, body: { ok: true, data: result } };
    }

    if (upperMethod === "POST" && pathname === "/api/v1/tombstones") {
      const payload = body ?? {};
      const normalizedKind = payload.kind === "msg" ? "message" : payload.kind;
      if ((normalizedKind !== "entity" && normalizedKind !== "message") || !payload.target_id) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "TOMBSTONE_PARAMS_INVALID",
            error_message: "kind ('entity'|'message') and target_id are required",
          },
        };
      }
      const result = await this.#pool.addTombstone({
        kind: normalizedKind,
        targetId: payload.target_id,
        targetNodeId: payload.target_node_id ?? null,
      });
      return { status: 200, body: { ok: true, data: result } };
    }

    return {
      status: 404,
      body: { ok: false, error_code: "NOT_FOUND", error_message: `No route for ${upperMethod} ${pathname}` },
    };
  }

  async handleClientHttpRequest(req, res, { source = "local_http" } = {}) {
    const isLocalHttp = source === "local_http";
    let urlObj;
    try {
      urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      writeJson(res, 400, { ok: false, error_code: "URL_INVALID", error_message: "Malformed request URL" });
      return;
    }
    const method = req.method ?? "GET";
    const pathname = urlObj.pathname;

    // Strict hostname-parsed localhost CORS support for browser/Tauri UI clients.
    const origin = req.headers.origin;
    if (isAllowedLocalCorsOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Filename, X-File-Name, X-Mime-Type, Range");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Internal loopback-only communication-core owner-outbound bridge endpoints (NEVER exposed on LAN TLS)
    if (isLocalHttp && method === "POST" && pathname === "/internal/owner-outbound") {
      try {
        await this.#handleOwnerOutboundPost(req, res);
      } catch (err) {
        this.#writeHttpError(res, err, { internalOutbound: true });
      }
      return;
    }
    const internalGetMatch = isLocalHttp ? /^\/internal\/owner-outbound\/([^/]+)$/.exec(pathname) : null;
    if (method === "GET" && internalGetMatch) {
      this.#handleOwnerOutboundGet(req, res, safeDecodeURIComponent(internalGetMatch[1]));
      return;
    }

    // Binary streaming endpoints (upload + preview/download with Range)
    if (method === "POST" && pathname === "/api/v1/files/upload") {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      if (this.#activeUploads >= MAX_CONCURRENT_UPLOADS) {
        writeJson(res, 429, { ok: false, error_code: "UPLOAD_BUSY", error_message: "Too many concurrent uploads" });
        return;
      }
      this.#activeUploads += 1;
      try {
        const contentType = String(req.headers["content-type"] ?? "");
        const headerFilename = tryDecodeFilenameHeader(
          req.headers["x-filename"] ?? req.headers["x-file-name"] ?? ""
        );
        const filename = urlObj.searchParams.get("filename") || headerFilename || "upload.bin";
        let stored;
        if (contentType.toLowerCase().includes("multipart/form-data")) {
          const rawBuf = await readRawBodyBounded(req, this.#maxUploadBytes + 64 * 1024);
          const parsed = parseMultipartSingleFile(rawBuf, contentType);
          stored = await this.#storeUploadedBuffer(parsed.data, parsed.filename);
        } else {
          stored = await this.#storeUploadedStream(req, filename);
        }
        writeJson(res, 200, { ok: true, data: stored });
      } finally {
        this.#activeUploads -= 1;
      }
      return;
    }

    const fileGetMatch = /^\/api\/v1\/files\/([a-zA-Z0-9_-]{8,64})$/.exec(pathname);
    if (method === "GET" && fileGetMatch) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: true });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      const fileId = fileGetMatch[1];
      const meta = this.#uploadedFiles.get(fileId);
      if (!meta) {
        writeJson(res, 404, { ok: false, error_code: "FILE_NOT_FOUND", error_message: "File not found or evicted" });
        return;
      }
      meta.lastUsedMs = Date.now();
      this.#pool.ringStore.touchUploadCacheEntry(fileId, meta.lastUsedMs, meta.pinUntilMs ?? 0);
      this.#pinUpload(fileId);
      try {
        await streamFileWithRange(req, res, meta.filePath, meta.name);
      } finally {
        this.#unpinUpload(fileId);
      }
      return;
    }

    const bundleEntryMatch = /^\/api\/v1\/bundles\/([^/]+)\/entries\/(.+)$/.exec(pathname);
    if (method === "GET" && bundleEntryMatch) {
      const token = extractBearerToken(req, urlObj, { allowQueryToken: true });
      if (!timingSafeTokenEqual(token, this.#authToken)) {
        writeJson(res, 401, { ok: false, error_code: "UNAUTHORIZED", error_message: "Missing or invalid Bearer token" });
        return;
      }
      const bundleId = safeDecodeURIComponent(bundleEntryMatch[1]);
      const rawEntryName = safeDecodeURIComponent(bundleEntryMatch[2]);
      const safeRelPath = sanitizeBundleEntryRelPath(rawEntryName);
      if (!safeRelPath) {
        writeJson(res, 400, { ok: false, error_code: "ENTRY_NAME_INVALID", error_message: "Invalid bundle entry path" });
        return;
      }
      const { safeKey, dir: extractedDir } = await this.#ensureBundleExtracted(
        bundleId,
        urlObj.searchParams.get("node_id") || null
      );
      const targetPath = path.resolve(extractedDir, ...safeRelPath.split("/"));
      if (!isPathInsideRoot(extractedDir, targetPath)) {
        writeJson(res, 400, { ok: false, error_code: "ENTRY_PATH_FORBIDDEN", error_message: "Path traversal blocked" });
        return;
      }
      this.#pinBundle(safeKey);
      try {
        await streamFileWithRange(req, res, targetPath, path.basename(safeRelPath));
      } finally {
        this.#unpinBundle(safeKey);
      }
      return;
    }

    // Standard JSON API endpoints (query token forbidden on JSON APIs to prevent URL log leakage)
    const token = extractBearerToken(req, urlObj, { allowQueryToken: false });
    const body = method === "POST" ? await readJsonBody(req) : null;
    const result = await this.dispatchInternal({
      method,
      path: pathname,
      query: urlObj.searchParams,
      body,
      authToken: token,
      context: { source },
    });
    writeJson(res, result.status, result.body);
  }

  async close() {
    if (this.#closingPromise) return await this.#closingPromise;
    if (this.#closed) return;
    this.#closed = true;

    this.#closingPromise = (async () => {
      for (const ac of [...this.#activeDeliveryTrackers]) {
        try {
          ac.abort();
        } catch {}
      }
      this.#activeDeliveryTrackers.clear();

      this.#unbindPoolEvents();

      const closeSockets = [];
      for (const client of [...this.#wsClients]) {
        this.#wsClients.delete(client);
        const sock = client.socket;
        if (!sock.destroyed) {
          try {
            sock.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          } catch {}
          closeSockets.push(
            new Promise((resolve) => {
              const t = setTimeout(resolve, 150);
              sock.once("close", () => {
                clearTimeout(t);
                resolve();
              });
              sock.destroy();
            })
          );
        }
      }

      for (const sock of [...this.#httpSockets]) {
        this.#httpSockets.delete(sock);
        if (!sock.destroyed) {
          closeSockets.push(
            new Promise((resolve) => {
              const t = setTimeout(resolve, 150);
              sock.once("close", () => {
                clearTimeout(t);
                resolve();
              });
              sock.destroy();
            })
          );
        }
      }

      await Promise.allSettled(closeSockets);

      if (this.#server) {
        const srv = this.#server;
        this.#server = null;
        await new Promise((resolve) => {
          srv.close(() => resolve());
        });
      }
      this.#boundAddress = null;
    })();

    return await this.#closingPromise;
  }
}
