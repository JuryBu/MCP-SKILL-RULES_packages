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
  CATLINK_OP_PROFILE_SYNC,
  CATLINK_OP_READ_SYNC,
  CATLINK_OWNER_ENTITY,
  computeSyncProof,
  computeSyncProofV2,
  mapGatewayErrorToStatus,
  validateProfileSyncPayload,
} from "./catlink-rpc.mjs";
import { extractWorkspaceLabel, normalizeMetadataHost, splitWorkspaceLabels } from "./catlink-metadata-bridge.mjs";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_WS_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB single file
const DEFAULT_UPLOAD_CACHE_BUDGET_BYTES = 128 * 1024 * 1024; // 128 MiB strict LRU cap (anti-bloat)
const DEFAULT_BUNDLE_CACHE_BUDGET_BYTES = 128 * 1024 * 1024; // 128 MiB strict LRU cap (anti-bloat)
const MAX_CONCURRENT_UPLOADS = 4;
const LOCAL_DELIVERY_PIN_MS = 120_000; // Protect just-delivered local attachments from immediate LRU eviction
const DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS = 600_000; // 10 min bounded tracker budget
const DEFAULT_DELIVERY_TRACKER_POLL_MS = 15_000; // 15s wait slice
const MAX_TRACKERS_PER_ENTITY = 4;
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const INTERNAL_TOKEN_RE = /^[A-Za-z0-9._~+/-]+=*$/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHATABLE_HOSTS = new Set(["antigravity", "codex", "windsurf", "claude-code", "dsh"]);
const OFFLINE_STATUS_CODES = new Set([
  "codex_no_ready_client",
  "codex_proxy_closed",
  "ls_process_not_found",
  "ls_host_unavailable",
]);
const TERMINAL_FAILED_DELIVERIES = new Set(["failed_before_send", "expired", "unsupported", "rejected"]);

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
  [".weba", "audio/webm"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".opus", "audio/ogg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
]);

const SAFE_AUDIO_EXPLICIT_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/aac",
]);

const SAFE_AUDIO_CONTAINER_EXTS = new Set([
  ".webm",
  ".weba",
  ".ogg",
  ".opus",
  ".wav",
  ".mp3",
  ".m4a",
  ".aac",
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

function normalizeExplicitMime(rawMime) {
  if (typeof rawMime !== "string") return "";
  return rawMime.split(";")[0].trim().toLowerCase();
}

function detectMimeAndDisposition(fileName, explicitMime = null) {
  const ext = path.extname(String(fileName ?? "")).toLowerCase();
  const normExplicit = normalizeExplicitMime(explicitMime);
  if (normExplicit && SAFE_AUDIO_EXPLICIT_MIMES.has(normExplicit) && SAFE_AUDIO_CONTAINER_EXTS.has(ext)) {
    const canonical = normExplicit === "audio/x-wav" ? "audio/wav" : normExplicit === "audio/mp3" ? "audio/mpeg" : normExplicit;
    return { mime: canonical, inline: true };
  }
  if (SAFE_INLINE_MIMES.has(ext)) {
    return { mime: SAFE_INLINE_MIMES.get(ext), inline: true };
  }
  if (DOWNLOAD_ONLY_MIMES.has(ext)) {
    return { mime: DOWNLOAD_ONLY_MIMES.get(ext), inline: false };
  }
  return { mime: "application/octet-stream", inline: false };
}

function cleanConversationTitle(raw) {
  return String(raw ?? "")
    .replace(/\s*(?:…|\.\.\.)?\s*\[titleTruncated\]\s*$/i, "")
    .trim();
}

function looksLikeRawConversationId(title, convId = "") {
  const t = cleanConversationTitle(title);
  if (!t) return true;
  if (t === "(无标题)" || t === "无标题" || t === "(untitled)") return true;
  if (convId && t === convId) return true;
  if (UUID_RE.test(t)) return true;
  if (/^conversation-[a-z0-9]{8,}$/i.test(t)) return true;
  if (/^conv:[^:]+:[^:]+:/i.test(t)) return true;
  if (/^[a-z]+-[a-z]+(?:-[a-z0-9]+)?$/.test(t) && t.length <= 28) return true;
  return false;
}

function formatHostFriendlyLabel(host) {
  const h = normalizeMetadataHost(host);
  if (h === "antigravity") return "Antigravity";
  if (h === "codex") return "Codex";
  if (h === "windsurf") return "Windsurf";
  if (h === "claude-code") return "Claude Code";
  if (h === "dsh") return "DSH";
  return host ? String(host) : "会话";
}

function buildFriendlyFallbackTitle({ host, workspaceLabel, conversationId }) {
  const hostLabel = formatHostFriendlyLabel(host);
  const shortId = String(conversationId ?? "").replace(/^conversation-/, "").slice(0, 8);
  if (workspaceLabel) {
    return shortId ? `${hostLabel} · ${workspaceLabel} (${shortId})` : `${hostLabel} · ${workspaceLabel}`;
  }
  return shortId ? `${hostLabel} 会话 (${shortId})` : `${hostLabel} 会话`;
}

function extractContentTypeFromPartHeaders(headersText) {
  const m = /content-type:\s*([^\r\n;]+)/i.exec(String(headersText ?? ""));
  return m ? m[1].trim().toLowerCase() : null;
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
        contentType: extractContentTypeFromPartHeaders(headersText),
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

async function streamFileWithRange(req, res, filePath, displayName, explicitMime = null) {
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
  const { mime, inline } = detectMimeAndDisposition(displayName, explicitMime);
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
  #metadataBridge;
  #deliveryTrackerTimeoutMs;
  #deliveryTrackerPollMs;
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
  #activeEntityTrackers = new Map(); // entityId -> Array<{ msgId, coreMessageId, ac, complete }>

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
    metadataBridge = null,
    deliveryTrackerTimeoutMs = DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS,
    deliveryTrackerPollMs = DEFAULT_DELIVERY_TRACKER_POLL_MS,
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
    this.#metadataBridge = metadataBridge ?? null;
    this.#deliveryTrackerTimeoutMs = Math.max(
      2_000,
      Number(deliveryTrackerTimeoutMs) || DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS
    );
    this.#deliveryTrackerPollMs = Math.max(
      250,
      Math.min(45_000, Number(deliveryTrackerPollMs) || DEFAULT_DELIVERY_TRACKER_POLL_MS)
    );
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
    // Idempotently backfill logical_entity for legacy pre-v1.2 owner_outbound rows so old replies don't pollute owner:inbox
    try {
      this.#pool.backfillOwnerLogicalEntities(this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY);
    } catch {}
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
    const status = mapGatewayErrorToStatus(err, { internalOutbound });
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
        op === CATLINK_OP_PREF_SYNC ||
        op === CATLINK_OP_PROFILE_SYNC
      ) {
        return;
      }
      const states = this.#pool.ringStore.getStatesForMessage(record.msg_id);
      const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
      const isOwnerOutbound = op === "owner_outbound";
      let logicalTarget =
        isOwnerOutbound && typeof record?.payload?.meta?.conversation_entity === "string"
          ? record.payload.meta.conversation_entity
          : record.target_entity;
      if (logicalTarget === ownerEntity) {
        logicalTarget = "owner:inbox";
      }
      const clean = formatCleanMessage({ ...record, target_entity: logicalTarget, states });
      // v1.2: Emit a SINGLE event per message so owner:inbox never double-counts unread or double-pops desktop notifications!
      if (logicalTarget === "owner:inbox") {
        this.#broadcastWs({ type: "owner_notification", data: clean }, "owner:inbox");
      } else {
        this.#broadcastWs({ type: "message", data: clean }, clean.target_entity);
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

  async #commitStoredFile({ fileId, safeName, tmpPath, bytes, sha256, pinUntilMs = 0, explicitMime = null }) {
    const ext = safeStorageExtension(safeName);
    const destPath = path.join(this.#uploadRoot, `${fileId}${ext}`);
    const { mime } = detectMimeAndDisposition(safeName, explicitMime);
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

  async #storeUploadedBuffer(dataBuffer, originalName, { pinUntilMs = 0, explicitMime = null } = {}) {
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
      explicitMime,
    });
  }

  /**
   * True streaming upload for raw binary POST /api/v1/files/upload:
   * Streams directly to a .tmp file while incrementally computing SHA-256 and enforcing maxUploadBytes,
   * keeping heap usage ~64 KiB even for 64 MiB uploads.
   */
  async #storeUploadedStream(req, originalName, { explicitMime = null } = {}) {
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
        explicitMime,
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
        explicitMime: typeof att.mime_type === "string" ? att.mime_type : null,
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
      // v1.2: Emit single canonical WS event per outbound: owner:inbox gets ONLY owner_notification (no double unread!),
      // while assigned conv:/board: gets ONLY message (never mirrored into owner:inbox!).
      if (logicalEntity === "owner:inbox") {
        this.#broadcastWs({ type: "owner_notification", data: clean }, "owner:inbox");
      } else {
        this.#broadcastWs({ type: "message", data: clean }, logicalEntity);
        if (logicalEntity.startsWith("conv:")) {
          this.#completeActiveTrackersForEntity(logicalEntity, { replyCreatedAtMs: nowMs, note: "对方已回复" });
        }
      }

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

  #emitPresenceUpdate({ entityId, msgId = null, phase = "idle", status = null, text = "", note = null }) {
    if (!entityId) return;
    const now = Date.now();
    this.#broadcastWs(
      {
        type: "presence_update",
        data: {
          entity_id: entityId,
          target_entity: entityId,
          phase,
          status: status ?? phase,
          text: typeof text === "string" ? text : "",
          note: note ?? (text || null),
          msg_id: msgId,
          last_msg_id: msgId,
          updated_at_ms: now,
        },
      },
      entityId
    );
  }

  #completeActiveTrackersForEntity(entityId, { replyCreatedAtMs = Date.now(), note = "对方已回复" } = {}) {
    const list = this.#activeEntityTrackers.get(entityId);
    if (!list || list.length === 0) return;
    // Only auto-complete messages sent BEFORE (or within 2s of) this reply; never prematurely finish a newer burst M2!
    const toComplete = [];
    const remaining = [];
    for (const entry of list) {
      if (entry.createdAtMs <= replyCreatedAtMs + 2_000) {
        toComplete.push(entry);
      } else {
        remaining.push(entry);
      }
    }
    if (remaining.length > 0) {
      this.#activeEntityTrackers.set(entityId, remaining);
    } else {
      this.#activeEntityTrackers.delete(entityId);
    }
    const suppressIdle = remaining.length > 0;
    for (const entry of toComplete) {
      try {
        entry.complete({ result: "done", note, phase: "idle", text: "", suppressIdle });
      } catch {}
    }
  }

  /**
   * Non-blocking bounded tracker that follows a core-accepted message via communication_wait(until="any")
   * to advance the 5-stage progress rail to stage 4 (HOST_DELIVERED) and stage 5 (PROCESSED),
   * and broadcasts lightweight `presence_update` WS events (`thinking`, `typing`, `done_no_reply`, `offline`, `idle`).
   */
  #trackCoreMessageDelivery({
    msgId,
    targetEntity,
    coreMessageId,
    coreTarget = null,
    initialCursor = null,
    initialDelivered = false,
    createdAtMs = Date.now(),
  }) {
    if (!this.#coreBridge || !coreMessageId || this.#closed) return;
    const ac = new AbortController();
    this.#activeDeliveryTrackers.add(ac);

    let finished = false;
    let sentStage4 = Boolean(initialDelivered);
    let processingAckSeq = 0;

    const removeSelfFromEntityMap = () => {
      const curList = this.#activeEntityTrackers.get(targetEntity);
      if (!curList) return 0;
      const idx = curList.indexOf(trackerEntry);
      if (idx >= 0) curList.splice(idx, 1);
      if (curList.length === 0) {
        this.#activeEntityTrackers.delete(targetEntity);
        return 0;
      }
      return curList.length;
    };

    const ensureStage4 = () => {
      if (sentStage4) return;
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
    };

    const complete = ({ result = "done", note = null, phase = "idle", text = "", suppressIdle = false } = {}) => {
      if (finished) return;
      finished = true;
      const othersRemaining = removeSelfFromEntityMap();
      if (result === "done") ensureStage4();
      this.#pool.reportStateTrack({
        msgId,
        targetEntity,
        fromPeer: this.#pool.peerId,
        reporterPeer: this.#pool.peerId,
        stage: DELIVERY_STAGES.PROCESSED,
        ackSeq: Math.max(processingAckSeq + 100, 100),
        result,
        note,
        meta: { core_message_id: coreMessageId },
      });
      if (!(phase === "idle" && (suppressIdle || othersRemaining > 0))) {
        this.#emitPresenceUpdate({
          entityId: targetEntity,
          msgId,
          phase,
          status: result,
          text,
          note,
        });
      }
      try {
        ac.abort();
      } catch {}
    };

    const trackerEntry = { msgId, coreMessageId, createdAtMs, ac, complete };
    const entityList = this.#activeEntityTrackers.get(targetEntity) ?? [];
    entityList.push(trackerEntry);
    while (entityList.length > MAX_TRACKERS_PER_ENTITY) {
      const oldest = entityList.shift();
      try {
        oldest?.ac.abort();
      } catch {}
    }
    this.#activeEntityTrackers.set(targetEntity, entityList);

    (async () => {
      let cursor = initialCursor;
      const deadline = Date.now() + this.#deliveryTrackerTimeoutMs;
      let consecutiveIdleProbes = 0;
      let idleHintEmitted = false;
      let emptyLoopStreak = 0;
      let transientErrorStreak = 0;

      const sleepAbortable = (ms) =>
        new Promise((resolve) => {
          if (ac.signal.aborted || this.#closed) return resolve();
          const t = setTimeout(resolve, ms);
          t.unref?.();
          ac.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true }
          );
        });

      const processEvents = (events) => {
        for (const ev of events) {
          if (!ev || typeof ev !== "object" || finished) continue;
          const kind = ev.kind;
          const data = ev.data && typeof ev.data === "object" ? ev.data : {};

          if (kind === "delivery") {
            const st = data.status;
            if (st === "accepted") {
              ensureStage4();
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: "thinking",
                status: "thinking",
                text: "已送达，对方正在准备回复...",
              });
            } else if (TERMINAL_FAILED_DELIVERIES.has(st)) {
              complete({
                result: "failed",
                note: data.error?.message || st,
                phase: st === "failed_before_send" ? "offline" : "idle",
                text:
                  st === "failed_before_send"
                    ? "对方离线或投递失败"
                    : st === "unsupported"
                      ? "目标当前不支持此投递方式"
                      : "投递超时未送达",
              });
              return true;
            } else if (st === "unknown") {
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: "queued",
                status: "unknown",
                text: "投递结果确认中...",
              });
            }
          } else if (kind === "processing") {
            const proc = data.processing;
            const note = typeof data.note === "string" && data.note.trim() ? data.note.trim() : null;
            if (proc === "processing") {
              ensureStage4();
              processingAckSeq += 1;
              consecutiveIdleProbes = 0;
              idleHintEmitted = false;
              this.#pool.reportStateTrack({
                msgId,
                targetEntity,
                fromPeer: this.#pool.peerId,
                reporterPeer: this.#pool.peerId,
                stage: DELIVERY_STAGES.PROCESSED,
                ackSeq: processingAckSeq,
                result: "processing",
                note,
                meta: { core_message_id: coreMessageId },
              });
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: "typing",
                status: "processing",
                text: note || "对方正在处理中...",
                note,
              });
            } else if (proc === "done") {
              // Preserve done_no_reply badge when processing completed without an immediate outbound reply
              complete({
                result: "done",
                note,
                phase: "done_no_reply",
                text: note || "已阅并处理完成",
              });
              return true;
            } else if (proc === "failed") {
              complete({
                result: "failed",
                note: note || "处理失败",
                phase: "idle",
                text: note || "处理失败",
              });
              return true;
            }
          } else if (kind === "reply") {
            complete({ result: "done", note: "对方已回复", phase: "idle", text: "" });
            return true;
          }
        }
        return finished;
      };

      try {
        while (!this.#closed && !ac.signal.aborted && !finished && Date.now() < deadline) {
          const pollSlice = idleHintEmitted
            ? Math.min(30_000, this.#deliveryTrackerPollMs * 2)
            : this.#deliveryTrackerPollMs;
          const remaining = Math.min(pollSlice, Math.max(250, deadline - Date.now()));
          let res;
          try {
            res = await this.#coreBridge.waitForMessageStatus({
              messageId: coreMessageId,
              afterCursor: cursor,
              waitMs: remaining,
              until: "any",
              signal: ac.signal,
            });
            transientErrorStreak = 0;
          } catch (err) {
            if (finished || ac.signal.aborted || this.#closed) return;
            transientErrorStreak += 1;
            if (transientErrorStreak >= 3) {
              throw err;
            }
            await sleepAbortable(Math.min(3_000, 600 * transientErrorStreak));
            continue;
          }
          if (finished || ac.signal.aborted) return;
          cursor = res?.next_cursor ?? cursor;

          const events = Array.isArray(res?.events) ? res.events : [];
          if (events.length > 0) {
            consecutiveIdleProbes = 0;
            emptyLoopStreak = 0;
            if (processEvents(events)) return;
            continue;
          }

          // Backwards-compatible fallback for mocks returning top-level `res.message`
          const legacyDelivery = res?.message?.delivery_status ?? res?.delivery?.status ?? null;
          const legacyProc = res?.message?.processing ?? null;
          const legacyNote = res?.message?.processing_note ?? null;
          if (legacyDelivery || (legacyProc && legacyProc !== "pending")) {
            emptyLoopStreak = 0;
            const synth = [];
            if (legacyDelivery) synth.push({ kind: "delivery", data: { status: legacyDelivery } });
            if (legacyProc && legacyProc !== "pending") {
              synth.push({ kind: "processing", data: { processing: legacyProc, note: legacyNote } });
            }
            if (synth.length > 0 && processEvents(synth)) return;
          }

          // Prevent hot busy-spin if wait returns immediately with timed_out:false & no terminal progress
          if (!res?.timed_out) {
            emptyLoopStreak += 1;
            await sleepAbortable(Math.min(2_000, 300 * emptyLoopStreak));
            continue;
          }
          emptyLoopStreak = 0;

          // When wait slice timed out with no new events, probe target conversation live status
          if (coreTarget && !finished && !ac.signal.aborted) {
            const statusRes = await this.#coreBridge
              .getConversationStatus({ target: coreTarget, signal: ac.signal })
              .catch(() => null);
            if (finished || ac.signal.aborted) return;

            const isOffline =
              statusRes &&
              (statusRes.host_online === false ||
                statusRes.conversation_exists === false ||
                statusRes.can_deliver === false ||
                OFFLINE_STATUS_CODES.has(statusRes.code));

            if (isOffline) {
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: "offline",
                status: "offline",
                text: "对方当前不在线",
              });
              consecutiveIdleProbes += 1;
              if (consecutiveIdleProbes >= 2 && !sentStage4) {
                return;
              }
            } else if (statusRes?.conversation_running === true) {
              consecutiveIdleProbes = 0;
              idleHintEmitted = false;
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: processingAckSeq > 0 ? "typing" : "thinking",
                status: processingAckSeq > 0 ? "processing" : "thinking",
                text: processingAckSeq > 0 ? "对方正在处理中..." : "对方正在思考中...",
              });
            } else if (sentStage4 && statusRes?.conversation_running === "unknown") {
              // Keepalive gentle hint when host status is tri-state "unknown" so UI doesn't prematurely timeout to idle
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId,
                phase: processingAckSeq > 0 ? "typing" : "thinking",
                status: "thinking",
                text: "已送达，等待对方响应...",
              });
            } else if (sentStage4 && statusRes && statusRes.conversation_running === false) {
              consecutiveIdleProbes += 1;
              if (consecutiveIdleProbes >= 2) {
                const msgSnap = await this.#coreBridge
                  .getMessageStatus({ messageId: coreMessageId, signal: ac.signal })
                  .catch(() => null);
                const finalProc = msgSnap?.message?.processing ?? null;
                const snapDelivery = msgSnap?.delivery?.status ?? msgSnap?.message?.delivery_status ?? null;
                if (finalProc === "done" || finalProc === "failed") {
                  complete({
                    result: finalProc,
                    note: msgSnap?.message?.processing_note ?? null,
                    phase: finalProc === "done" ? "done_no_reply" : "idle",
                    text: finalProc === "done" ? msgSnap?.message?.processing_note || "已阅并处理完成" : "处理失败",
                  });
                  return;
                }
                if (TERMINAL_FAILED_DELIVERIES.has(snapDelivery)) {
                  complete({ result: "failed", note: snapDelivery, phase: "idle", text: "投递失败" });
                  return;
                }
                // Emit done_no_reply hint WITHOUT killing tracker so delayed replies still auto-complete Stage 5!
                if (!idleHintEmitted) {
                  idleHintEmitted = true;
                  this.#emitPresenceUpdate({
                    entityId: targetEntity,
                    msgId,
                    phase: "done_no_reply",
                    status: "done_no_reply",
                    text: "对方已收到消息，当前暂无新回复",
                  });
                }
              }
            }
          }
        }

        if (!finished && !this.#closed && !ac.signal.aborted) {
          const othersRemaining = removeSelfFromEntityMap();
          if (othersRemaining === 0) {
            this.#emitPresenceUpdate({
              entityId: targetEntity,
              msgId,
              phase: "idle",
              status: "timeout",
              text: "",
            });
          }
        }
      } catch {
        // Best-effort tracker; on terminal error reset presence to idle if no newer tracker is active
        if (!finished && !this.#closed && !ac.signal.aborted) {
          const othersRemaining = removeSelfFromEntityMap();
          if (othersRemaining === 0) {
            this.#emitPresenceUpdate({
              entityId: targetEntity,
              msgId,
              phase: "idle",
              status: "error",
              text: "",
            });
          }
        }
      } finally {
        this.#activeDeliveryTrackers.delete(ac);
        removeSelfFromEntityMap();
      }
    })();
  }

  /**
   * Builds fused directory conversations (communication-core contacts + live hosts + bindings
   * + optional memory-store metadata cache) with zero raw UUID titles and clean workspace labels.
   */
  async #buildEnrichedDirectory({ forceRefresh = false } = {}) {
    const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const rawSummaries = this.#pool.listEntitySummaries({ ownerEntity });
    const summaryById = new Map(rawSummaries.map((s) => [s.entity_id, s]));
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

    if (this.#metadataBridge) {
      const cached = this.#metadataBridge.getCachedEntries();
      const shouldWaitCold = (cached.length === 0 && !this.#metadataBridge.isInCooldown()) || forceRefresh;
      if (shouldWaitCold) {
        let timer = null;
        try {
          await Promise.race([
            this.#metadataBridge.refresh({ force: forceRefresh }).catch(() => {}),
            new Promise((r) => {
              timer = setTimeout(r, cached.length === 0 ? 1_200 : 400);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    }

    const convById = new Map();
    const enrichConv = (item) => {
      const sum = summaryById.get(item.entity_id);
      const pref = prefById.get(item.entity_id);
      // Only consult local memory-store metadata for local-machine conversations (never cross-match training machine IDs!)
      const isLocalMachine = !item.machine_id || item.machine_id === this.#pool.machineId;
      const meta = isLocalMachine ? this.#metadataBridge?.lookup(item.host, item.conversation_id) ?? null : null;

      const rawWs = item.workspace || meta?.workspace || null;
      const splitFromRaw = splitWorkspaceLabels(rawWs);
      const wsLabel =
        (item.workspace_label ? extractWorkspaceLabel(item.workspace_label) : null) ||
        (meta?.workspace_label ? extractWorkspaceLabel(meta.workspace_label) : null) ||
        splitFromRaw[0] ||
        null;

      const sumSenderTitle =
        sum?.last_message?.sender_display?.title &&
        sum.last_message.sender_display.title !== "主人" &&
        !looksLikeRawConversationId(sum.last_message.sender_display.title, item.conversation_id)
          ? cleanConversationTitle(sum.last_message.sender_display.title)
          : null;

      const metaTitle = meta?.title ? cleanConversationTitle(meta.title) : "";
      const itemTitle = item.title ? cleanConversationTitle(item.title) : "";
      const itemAlias = item.alias ? cleanConversationTitle(item.alias) : "";

      let resolvedTitle = itemAlias || null;
      if (!resolvedTitle && metaTitle && !looksLikeRawConversationId(metaTitle, item.conversation_id)) {
        resolvedTitle = metaTitle;
      }
      if (!resolvedTitle && itemTitle && !looksLikeRawConversationId(itemTitle, item.conversation_id)) {
        resolvedTitle = itemTitle;
      }
      if (!resolvedTitle && sumSenderTitle) {
        resolvedTitle = sumSenderTitle;
      }
      if (!resolvedTitle) {
        resolvedTitle = buildFriendlyFallbackTitle({
          host: item.host,
          workspaceLabel: wsLabel,
          conversationId: item.conversation_id,
        });
      }

      const lastActivityMs =
        Math.max(
          Number(item.last_active_at || item.last_activity_ms || 0),
          Number(meta?.last_active_at || 0),
          Number(sum?.last_created_at_ms || 0)
        ) || null;
      const srcKind = item.source_kind || item.source || (meta ? "recent_live" : "binding");
      const { related_workspaces: rawRelated, ...safeItem } = item;
      const combinedRelated = [
        ...splitFromRaw.slice(1),
        ...(Array.isArray(rawRelated) ? rawRelated : []),
        ...(Array.isArray(meta?.related_workspaces) ? meta.related_workspaces : []),
      ];
      const relatedLabels = [...new Set(combinedRelated.flatMap((w) => splitWorkspaceLabels(w)).filter((w) => w && w !== wsLabel))];

      return {
        ...safeItem,
        title: resolvedTitle,
        // Expose clean project folder label in `workspace` (never leak local username absolute paths!)
        workspace: wsLabel || null,
        workspace_label: wsLabel || null,
        ...(relatedLabels.length > 0 ? { related_workspaces: relatedLabels } : {}),
        last_active_at: lastActivityMs,
        last_activity_ms: lastActivityMs,
        source: srcKind,
        source_kind: srcKind,
        unread_count: sum?.unread_count ?? item.unread_count ?? 0,
        read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
        muted: pref?.muted ?? sum?.muted ?? false,
        pinned: pref?.pinned ?? sum?.pinned ?? false,
        last_message: sum?.last_message ?? null,
      };
    };

    for (const c of coreDir.conversations) {
      const enriched = enrichConv(c);
      convById.set(enriched.entity_id, enriched);
    }

    // Merge recent live local conversations sorted by activity (even before any core binding exists!)
    if (this.#metadataBridge) {
      const metaEntries = [...this.#metadataBridge.getCachedEntries()].sort(
        (a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0)
      );
      let added = 0;
      for (const m of metaEntries) {
        if (convById.has(m.entity_id)) continue;
        if (added >= 80) break;
        convById.set(m.entity_id, enrichConv({ ...m, kind: "conversation", source: "recent_live" }));
        added += 1;
      }
    }

    const conversations = [...convById.values()].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.last_activity_ms ?? 0) - (a.last_activity_ms ?? 0);
    });

    const enrichBoard = (item) => {
      const sum = summaryById.get(item.entity_id);
      const pref = prefById.get(item.entity_id);
      const lastActivityMs = Math.max(Number(item.last_active_at || 0), Number(sum?.last_created_at_ms || 0)) || null;
      return {
        ...item,
        source: "board",
        source_kind: "board",
        last_active_at: lastActivityMs,
        last_activity_ms: lastActivityMs,
        unread_count: sum?.unread_count ?? item.unread_count ?? 0,
        read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
        muted: pref?.muted ?? sum?.muted ?? false,
        pinned: pref?.pinned ?? sum?.pinned ?? false,
        last_message: sum?.last_message ?? null,
      };
    };

    // Sanitize ring_summaries so unindexed historical entities NEVER leak bare UUIDs as fallback titles
    const summaries = rawSummaries.map((s) => {
      const enrichedConv = convById.get(s.entity_id);
      if (enrichedConv) {
        return {
          ...s,
          title: enrichedConv.title,
          workspace: enrichedConv.workspace,
          machine_id: enrichedConv.machine_id,
          host: enrichedConv.host,
        };
      }
      if (s.entity_id === "owner:inbox") {
        return { ...s, title: "主人通知收件箱" };
      }
      if (typeof s.entity_id === "string" && s.entity_id.startsWith("conv:")) {
        const parts = s.entity_id.split(":");
        const mId = parts[1] || this.#pool.machineId;
        const hName = parts[2] || "antigravity";
        const cId = parts.slice(3).join(":");
        const rawSender = s.last_message?.sender_display?.title;
        const friendly =
          rawSender && rawSender !== "主人" && !looksLikeRawConversationId(rawSender, cId)
            ? cleanConversationTitle(rawSender)
            : buildFriendlyFallbackTitle({ host: hName, workspaceLabel: null, conversationId: cId });
        return { ...s, title: friendly, machine_id: mId, host: hName, conversation_id: cId };
      }
      return s;
    });

    const workspaceCounts = new Map();
    const bumpWs = (ws) => {
      if (!ws) return;
      workspaceCounts.set(ws, (workspaceCounts.get(ws) ?? 0) + 1);
    };
    for (const c of conversations) {
      bumpWs(c.workspace);
      if (Array.isArray(c.related_workspaces)) {
        for (const rw of c.related_workspaces) bumpWs(rw);
      }
    }
    const workspaces = [...workspaceCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([ws]) => ws);

    const recent = conversations.filter((c) => c.source_kind === "recent_live").slice(0, 30);

    return {
      ownerEntity,
      summaries,
      summaryById,
      prefById,
      conversations,
      recent,
      boards: coreDir.boards.map(enrichBoard),
      workspaces,
    };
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
          version: "1.2",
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
      const {
        ownerEntity,
        summaries,
        summaryById,
        prefById,
        conversations,
        recent,
        boards,
        workspaces,
      } = await this.#buildEnrichedDirectory({ forceRefresh });

      const inboxSum = summaryById.get("owner:inbox");
      const inboxPref = prefById.get("owner:inbox");
      const inbox = [
        {
          entity_id: "owner:inbox",
          kind: "inbox",
          source: "inbox",
          source_kind: "inbox",
          title: "主人通知收件箱",
          unread_count: inboxSum?.unread_count ?? 0,
          read_cursor_seq: inboxPref?.read_cursor_seq ?? inboxSum?.read_cursor_seq ?? 0,
          muted: inboxPref?.muted ?? false,
          pinned: inboxPref ? inboxPref.pinned : true,
          last_message: inboxSum?.last_message ?? null,
          last_activity_ms: inboxSum?.last_created_at_ms ?? null,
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
            workspaces,
            sections: {
              inbox,
              boards,
              conversations,
              recent,
              devices,
            },
            ring_summaries: summaries,
          },
        },
      };
    }

    if (upperMethod === "GET" && pathname === "/api/v1/conversations/search") {
      const q = (getParam("q") ?? "").trim();
      const qLower = q.toLowerCase();
      const qTokens = qLower.split(/\s+/).filter(Boolean);
      const machineFilter = (getParam("machine_id") ?? "").trim().toLowerCase();
      const rawHostFilter = (getParam("host") ?? "").trim();
      const hostFilter =
        rawHostFilter && rawHostFilter.toLowerCase() !== "all" ? normalizeMetadataHost(rawHostFilter) : "";
      const wsFilter = (getParam("workspace") ?? "").trim().toLowerCase();
      const searchBodyFlag = getParam("search_body") === "1" || getParam("search_body") === "true";
      const limit = Math.max(1, Math.min(100, Number(getParam("limit") ?? 30) || 30));

      const dir = await this.#buildEnrichedDirectory({ forceRefresh: false });
      const candidates = new Map();
      const upsertCandidate = (raw, extraSnippet = null) => {
        if (!raw?.entity_id) return;
        const prev = candidates.get(raw.entity_id);
        const ws = raw.workspace_label || raw.workspace || prev?.workspace || null;
        const rawRel = [
          ...(Array.isArray(prev?.related_workspaces) ? prev.related_workspaces : []),
          ...(Array.isArray(raw.related_workspaces) ? raw.related_workspaces : []),
        ];
        const relLabels = [...new Set(rawRel.map((w) => extractWorkspaceLabel(w) || w).filter(Boolean))];
        const alias = raw.alias || prev?.alias || null;
        const cleanRawTitle = raw.title ? cleanConversationTitle(raw.title) : "";
        const title = alias
          ? cleanConversationTitle(alias)
          : prev?.source_kind === "shared_contact" &&
              prev?.title &&
              !looksLikeRawConversationId(prev.title, prev.conversation_id)
            ? prev.title
            : cleanRawTitle && !looksLikeRawConversationId(cleanRawTitle, raw.conversation_id)
              ? cleanRawTitle
              : prev?.title ||
                buildFriendlyFallbackTitle({
                  host: raw.host ?? prev?.host,
                  workspaceLabel: ws,
                  conversationId: raw.conversation_id ?? prev?.conversation_id,
                });
        const lastMs = Math.max(
          Number(raw.last_activity_ms || raw.last_active_at || 0),
          Number(prev?.last_activity_ms || 0)
        ) || null;
        candidates.set(raw.entity_id, {
          entity_id: raw.entity_id,
          conversation_id: raw.conversation_id || prev?.conversation_id || raw.entity_id,
          title,
          machine_id: raw.machine_id || prev?.machine_id || this.#pool.machineId,
          host: normalizeMetadataHost(raw.host || prev?.host || "antigravity"),
          workspace: ws,
          workspace_label: ws,
          ...(relLabels.length > 0 ? { related_workspaces: relLabels } : {}),
          alias: raw.alias || prev?.alias || null,
          note: raw.note || prev?.note || null,
          group: raw.group || prev?.group || null,
          source: prev?.source === "shared_contact" ? "shared_contact" : raw.source || raw.source_kind || prev?.source || "recent_live",
          source_kind: prev?.source_kind === "shared_contact" ? "shared_contact" : raw.source_kind || raw.source || prev?.source_kind || "recent_live",
          online: raw.online ?? prev?.online ?? null,
          running: raw.running ?? prev?.running ?? null,
          last_activity_ms: lastMs,
          last_active_at: lastMs,
          snippet: extraSnippet || raw.snippet || raw.match_snippet || prev?.snippet || null,
        });
      };

      for (const c of dir.conversations) upsertCandidate(c);
      if (this.#metadataBridge) {
        for (const m of this.#metadataBridge.getCachedEntries()) {
          upsertCandidate({
            ...m,
            workspace: m.workspace_label || extractWorkspaceLabel(m.workspace),
            source: "recent_live",
            source_kind: "recent_live",
          });
        }
      }

      if (qLower) {
        const localHits = this.#pool.searchLocalMessages({ query: qLower, limit: 40 });
        for (const lh of localHits) {
          if (!lh.entity_id.startsWith("conv:")) continue;
          const parts = lh.entity_id.split(":");
          upsertCandidate(
            {
              entity_id: lh.entity_id,
              machine_id: parts[1] || this.#pool.machineId,
              host: parts[2] || lh.sender_display?.host || "antigravity",
              conversation_id: parts.slice(3).join(":"),
              title: lh.sender_display?.title || null,
              last_activity_ms: lh.last_active_at,
              source: "recent_live",
              source_kind: "recent_live",
            },
            lh.match_snippet
          );
        }
      }

      const scoreAndFilter = () => {
        const scored = [];
        for (const item of candidates.values()) {
          if (machineFilter && machineFilter !== "all" && String(item.machine_id).toLowerCase() !== machineFilter) {
            continue;
          }
          if (hostFilter && normalizeMetadataHost(item.host) !== hostFilter) {
            continue;
          }
          if (wsFilter && wsFilter !== "all") {
            const wsPool = [
              String(item.workspace ?? ""),
              String(item.group ?? ""),
              ...(Array.isArray(item.related_workspaces) ? item.related_workspaces.map(String) : []),
            ]
              .join("\n")
              .toLowerCase();
            if (!wsPool.includes(wsFilter)) continue;
          }
          let score = 0;
          if (qTokens.length > 0) {
            const titleL = String(item.title ?? "").toLowerCase();
            const aliasL = String(item.alias ?? "").toLowerCase();
            const noteL = String(item.note ?? "").toLowerCase();
            const wsL = [
              String(item.workspace ?? ""),
              String(item.group ?? ""),
              ...(Array.isArray(item.related_workspaces) ? item.related_workspaces.map(String) : []),
            ]
              .join(" ")
              .toLowerCase();
            const cidL = String(item.conversation_id ?? "").toLowerCase();
            const snipL = String(item.snippet ?? "").toLowerCase();
            const combined = `${titleL} ${aliasL} ${noteL} ${wsL} ${cidL} ${snipL}`;
            if (!qTokens.every((tok) => combined.includes(tok))) continue;

            if (titleL === qLower || aliasL === qLower) score += 120;
            else if (titleL.startsWith(qLower) || aliasL.startsWith(qLower)) score += 90;
            else if (qTokens.every((tok) => titleL.includes(tok) || aliasL.includes(tok))) score += 65;
            else if (qTokens.every((tok) => noteL.includes(tok) || wsL.includes(tok))) score += 45;
            else if (qTokens.some((tok) => snipL.includes(tok))) score += 35;
            else score += 25;
          }
          if (item.source_kind === "shared_contact") score += 15;
          if (item.running) score += 10;
          scored.push({ item, score });
        }
        scored.sort((a, b) => b.score - a.score || (b.item.last_activity_ms ?? 0) - (a.item.last_activity_ms ?? 0));
        return scored.map((s) => s.item);
      };

      let matched = scoreAndFilter();
      // Bounded full-archive body search via memory-store ONLY when explicitly requested (`search_body=1`)
      if (
        this.#metadataBridge &&
        searchBodyFlag &&
        q.length >= 2 &&
        (!machineFilter || machineFilter === "all" || machineFilter === this.#pool.machineId.toLowerCase())
      ) {
        const bodyHits = await this.#metadataBridge
          .searchBody({
            query: q,
            host: hostFilter || null,
            deadlineMs: 4_500,
            limit: Math.min(20, limit),
          })
          .catch(() => []);
        if (bodyHits.length > 0) {
          for (const bh of bodyHits) {
            upsertCandidate(
              {
                ...bh,
                workspace: bh.workspace_label || extractWorkspaceLabel(bh.workspace),
                source: "recent_live",
                source_kind: "recent_live",
              },
              bh.match_snippet
            );
          }
          matched = scoreAndFilter();
        }
      }

      const hits = matched.slice(0, limit);
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            hits,
            items: hits,
            total: matched.length,
            workspaces: dir.workspaces,
          },
        },
      };
    }

    if (upperMethod === "GET" && pathname === "/api/v1/profile/sync") {
      const saved = this.#pool.getOwnerProfileSync();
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
      const profileObj = isWrapped ? payload.profile : payload;
      const forceReplace = isWrapped ? Boolean(payload.replace) : true;
      const updatedAtMs = Number(payload.updated_at_ms ?? profileObj?.updated_at_ms ?? Date.now()) || Date.now();
      validateProfileSyncPayload(profileObj);

      const saved = this.#pool.saveOwnerProfileSync({
        profile: profileObj,
        updatedAtMs,
        forceReplace,
        validateMerged: validateProfileSyncPayload,
      });
      const responseData = {
        applied: saved.applied,
        sync_version: Number(saved.current.version ?? 0),
        updated_at_ms: Number(saved.current.updated_at_ms ?? 0),
        profile: saved.current.profile,
      };
      if (saved.applied) {
        // Broadcast dual-compatible flat + wrapped payload so both UI App.tsx and explicit wrappers work seamlessly
        this.#broadcastWs(
          {
            type: "profile_sync",
            data: {
              ...responseData.profile,
              sync_version: responseData.sync_version,
              updated_at_ms: responseData.updated_at_ms,
              profile: responseData.profile,
            },
          },
          null
        );
        if (this.#ownerSyncEntity && this.#pool.getAuthenticatedNodeIds().length > 0) {
          // Always broadcast authoritative full snapshot with replace=true & payload-bound v2 HMAC proof
          const syncProofV2 = computeSyncProofV2(
            this.#authToken,
            CATLINK_OP_PROFILE_SYNC,
            "profile",
            String(responseData.updated_at_ms),
            { profile: responseData.profile, replace: true }
          );
          void this.#pool
            .sendMessage({
              targetEntity: this.#ownerSyncEntity,
              originKind: ORIGIN_KINDS.SYSTEM_CONTROL,
              dedupeKey: `profile-sync:${responseData.updated_at_ms}:${responseData.sync_version}`,
              payload: {
                op: CATLINK_OP_PROFILE_SYNC,
                source: this.#pool.peerId,
                recipients: [this.#ownerSyncEntity],
                body: JSON.stringify(responseData.profile),
                meta: {
                  version: responseData.sync_version,
                  updated_at_ms: responseData.updated_at_ms,
                  replace: true,
                  sync_proof: syncProofV2,
                  sync_proof_v2: syncProofV2,
                },
              },
            })
            .catch(() => {});
        }
      }
      return { status: 200, body: { ok: true, data: responseData } };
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
        const syncProofV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_READ_SYNC, entityId, pref.read_cursor_seq, {
          read_cursor_seq: pref.read_cursor_seq,
        });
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
              meta: { ...pref, sync_proof: syncProof, sync_proof_v2: syncProofV2 },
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
        const syncProofV2 = computeSyncProofV2(this.#authToken, CATLINK_OP_PREF_SYNC, entityId, pref.updated_at_ms, {
          muted: pref.muted,
          pinned: pref.pinned,
        });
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
              meta: { ...pref, sync_proof: syncProof, sync_proof_v2: syncProofV2 },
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
              for (const pId of pinnedIds) this.#unpinUpload(pId);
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
      const unassignedOnly = isInboxQuery && getParam("include_all") !== "1" && getParam("include_all") !== "true";

      const rows = this.#pool.queryMessages({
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

        // Resolve CatLink in_reply_to quote context from local ringStore (safe across both local & core replies)
        let replyPreview =
          payload.meta && typeof payload.meta === "object" && payload.meta.reply_preview
            ? payload.meta.reply_preview
            : null;
        if (!replyPreview && typeof payload.in_reply_to === "string" && payload.in_reply_to.trim()) {
          const orig = this.#pool.getMessageById(payload.in_reply_to.trim());
          if (orig?.payload) {
            const excerpt = String(orig.payload.body ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
            replyPreview = {
              msg_id: orig.msg_id,
              sender: orig.payload.sender_display?.title || orig.from_peer || "对方",
              excerpt: excerpt || (orig.payload.meta?.attachments?.length ? "[附件]" : ""),
              core_message_id: orig.payload.meta?.core_message_id ?? null,
            };
          }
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
            ...(replyPreview ? { reply_preview: replyPreview } : {}),
          },
          bundle_ref: bundleRef,
          sender_display: payload.sender_display ?? {
            title: this.#pool.peerId,
            host: "cloud_app",
            machine_id: this.#pool.machineId,
          },
        };

        const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
        const resolvedLogicalEntity = targetEntity === ownerEntity ? "owner:inbox" : null;

        let sent;
        if (this.#pool.getAuthenticatedNodeIds().length > 0) {
          sent = await this.#pool.sendMessage({
            targetEntity,
            logicalEntity: resolvedLogicalEntity,
            payload: plainPayload,
            originKind: payload.origin_kind ?? ORIGIN_KINDS.HUMAN_OWNER,
            dedupeKey: payload.dedupe_key,
            msgId: payload.msg_id,
          });
        } else if (this.#coreBridge && (payload.core_target || targetEntity.startsWith("conv:"))) {
          sent = this.#pool.storeLocalMessage({
            targetEntity,
            logicalEntity: resolvedLogicalEntity,
            payload: plainPayload,
            originKind: payload.origin_kind ?? ORIGIN_KINDS.HUMAN_OWNER,
            dedupeKey: payload.dedupe_key,
            msgId: payload.msg_id,
          });
        } else {
          sent = await this.#pool.sendMessage({
            targetEntity,
            logicalEntity: resolvedLogicalEntity,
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
            const textForCore =
              replyPreview && replyPreview.excerpt && !plainPayload.body.startsWith("> ")
                ? `> 引用 ${replyPreview.sender}：${replyPreview.excerpt}\n\n${plainPayload.body}`
                : plainPayload.body;
            try {
              coreReceipt = await this.#coreBridge.sendToConversation({
                target: coreTarget,
                text: textForCore,
                attachments: resolvedFiles,
                inReplyTo: payload.core_in_reply_to ?? null,
                dedupeKey: sent.dedupe_key,
              });
            } catch (sendErr) {
              // Mark stored message as failed so no ghost pending bubble lingers on UI
              this.#pool.reportStateTrack({
                msgId: sent.msg_id,
                targetEntity,
                fromPeer: this.#pool.peerId,
                reporterPeer: this.#pool.peerId,
                stage: DELIVERY_STAGES.PROCESSED,
                ackSeq: 100,
                result: "failed",
                note: sendErr?.message ?? "发送失败",
              });
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId: sent.msg_id,
                phase: "idle",
                status: "failed",
                text: sendErr?.message ?? "发送失败",
              });
              throw sendErr;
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
              this.#pool.reportStateTrack({
                msgId: sent.msg_id,
                targetEntity,
                fromPeer: this.#pool.peerId,
                reporterPeer: this.#pool.peerId,
                stage: DELIVERY_STAGES.PROCESSED,
                ackSeq: 100,
                result: "failed",
                note: coreReceipt?.delivery?.error?.message || deliveryStatus,
                meta: { core_message_id: coreMessageId },
              });
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId: sent.msg_id,
                phase: deliveryStatus === "failed_before_send" ? "offline" : "idle",
                status: "failed",
                text: failText,
              });
            } else {
              const deliveredNow = deliveryStatus === "accepted";
              const stage = deliveredNow ? DELIVERY_STAGES.HOST_DELIVERED : DELIVERY_STAGES.CORE_INGESTED;
              this.#pool.reportStateTrack({
                msgId: sent.msg_id,
                targetEntity,
                fromPeer: this.#pool.peerId,
                reporterPeer: this.#pool.peerId,
                stage,
                ackSeq: 1,
                meta: { core_message_id: coreMessageId },
              });
              this.#emitPresenceUpdate({
                entityId: targetEntity,
                msgId: sent.msg_id,
                phase: deliveredNow ? "thinking" : "queued",
                status: deliveredNow ? "thinking" : "queued",
                text: deliveredNow ? "已送达，对方正在准备回复..." : "核心已入账，正在投递...",
              });
              if (coreMessageId) {
                this.#trackCoreMessageDelivery({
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
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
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
        const explicitHeaderMime = String(req.headers["x-mime-type"] ?? "");
        const headerFilename = tryDecodeFilenameHeader(
          req.headers["x-filename"] ?? req.headers["x-file-name"] ?? ""
        );
        const filename = urlObj.searchParams.get("filename") || headerFilename || "upload.bin";
        let stored;
        if (contentType.toLowerCase().includes("multipart/form-data")) {
          const rawBuf = await readRawBodyBounded(req, this.#maxUploadBytes + 64 * 1024);
          const parsed = parseMultipartSingleFile(rawBuf, contentType);
          stored = await this.#storeUploadedBuffer(parsed.data, parsed.filename, {
            explicitMime: explicitHeaderMime || parsed.contentType || null,
          });
        } else {
          stored = await this.#storeUploadedStream(req, filename, {
            explicitMime: explicitHeaderMime || contentType || null,
          });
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
        await streamFileWithRange(req, res, meta.filePath, meta.name, meta.mime_type);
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
    const body = method === "POST" || method === "PUT" ? await readJsonBody(req) : null;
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
      this.#activeEntityTrackers.clear();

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
