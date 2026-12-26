import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { STAGE_NAMES, createRelayError } from "../protocol.mjs";
import { normalizeMetadataHost } from "../catlink-metadata-bridge.mjs";

export const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const TRANSFER_ENTITY_ID = "owner:transfer";
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_WS_BACKPRESSURE_BYTES = 8 * 1024 * 1024;
const MAX_WS_DUAL_PROFILE_BYTES = 512 * 1024;

/**
 * Builds WS `profile_sync` payload. Keeps dual flat+nested compatibility for <=512 KiB profiles,
 * and avoids doubling frame size (>2 MiB) for large sticker-rich profiles up to 1 MiB.
 */
export function buildProfileSyncWsData(profile, { syncVersion = 0, updatedAtMs = 0 } = {}) {
  const safeProfile = profile && typeof profile === "object" && !Array.isArray(profile) ? profile : {};
  const profileBytes = Buffer.byteLength(JSON.stringify(safeProfile), "utf8");
  if (profileBytes <= MAX_WS_DUAL_PROFILE_BYTES) {
    return {
      ...safeProfile,
      sync_version: Number(syncVersion ?? 0),
      updated_at_ms: Number(updatedAtMs ?? 0),
      profile: safeProfile,
    };
  }
  return {
    sync_version: Number(syncVersion ?? 0),
    updated_at_ms: Number(updatedAtMs ?? 0),
    profile: safeProfile,
  };
}
export const DEFAULT_MAX_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB single file
export const DEFAULT_UPLOAD_CACHE_BUDGET_BYTES = 512 * 1024 * 1024; // 512 MiB chat original media LRU cap
export const DEFAULT_TRANSFER_BUDGET_BYTES = 512 * 1024 * 1024; // 512 MiB persistent File Transfer Assistant budget
export const DEFAULT_CHAT_THUMBS_BUDGET_BYTES = 128 * 1024 * 1024; // 128 MiB persistent light thumbnail LRU cap
export const MAX_CHAT_THUMB_BYTES = 128 * 1024; // 128 KiB single thumbnail hard cap
export const MAX_CHAT_THUMB_B64_CHARS = Math.ceil((MAX_CHAT_THUMB_BYTES * 4) / 3) + 32;
export const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
export const MAX_CLIENT_DIAGNOSTICS_BYTES = 512 * 1024; // 512 KiB single client diagnostics log upload cap
export const MAX_CLIENT_DIAGNOSTICS_FILES = 20; // Rolling cap of 20 most recent diagnostics reports
export const DEFAULT_BUNDLE_CACHE_BUDGET_BYTES = 128 * 1024 * 1024; // 128 MiB strict LRU cap
export const DEFAULT_CATLINK_BUNDLE_TTL_SEC = 21_600; // 6 hours fallback TTL
export const DEFAULT_EXPORT_INLINE_MAX_BYTES = 1_258_291; // 1.2 MiB fast inline path for 5G RPC
export const MAX_CONTEXT_REFS = 6;
export const MAX_CONTEXT_REF_ITEM_BYTES = 4096;
export const MAX_CONTEXT_REFS_TOTAL_BYTES = 8192;
export const DEFAULT_DIR_CACHE_FRESH_MS = 5_000;
export const CORE_REMOTE_MAX_SINGLE_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const CORE_REMOTE_MAX_TOTAL_ATTACHMENT_BYTES = Math.floor(15.5 * 1024 * 1024);
export const CORE_REMOTE_MAX_ATTACHMENTS = 16;
export const CORE_SENSITIVE_FILE_RE =
  /(?:^|[._-])(?:env|local\.md|sqlite|sqlite-wal|sqlite-shm|pem|key|p12|pfx|credentials|secret|token)(?:$|\.)/iu;
export const ALREADY_COMPRESSED_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".mp4", ".webm", ".weba",
  ".mp3", ".ogg", ".opus", ".m4a", ".aac", ".zip", ".gz", ".7z", ".br", ".zst",
]);
export const MAX_CONCURRENT_UPLOADS = 8;
export const MAX_CONCURRENT_EXPORTS = 8;
export const LOCAL_DELIVERY_PIN_MS = 120_000;
export const DEFAULT_DELIVERY_TRACKER_TIMEOUT_MS = 600_000; // 10 min active wait budget
export const DEFAULT_DELIVERY_TRACKER_POLL_MS = 15_000; // 15s wait slice
export const DEFAULT_DELIVERY_TRACKER_SLOW_POLL_MS = 60_000; // 60s low-power long-task reconciliation interval
export const DEFAULT_DELIVERY_TRACKER_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24h persisted tracker lifetime
export const MAX_TRACKERS_PER_ENTITY = 4;
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
export const INTERNAL_TOKEN_RE = /^[A-Za-z0-9._~+/-]+=*$/u;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CHATABLE_HOSTS = new Set(["antigravity", "codex", "windsurf", "claude-code", "dsh"]);
export const OFFLINE_STATUS_CODES = new Set([
  "codex_no_ready_client",
  "codex_proxy_closed",
  "ls_process_not_found",
  "ls_host_unavailable",
]);
export const TERMINAL_FAILED_DELIVERIES = new Set(["failed_before_send", "expired", "unsupported", "rejected"]);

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

const ALLOWED_THUMB_MIMES = new Map([
  ["image/webp", { mime: "image/webp", ext: ".webp" }],
  ["image/jpeg", { mime: "image/jpeg", ext: ".jpg" }],
  ["image/jpg", { mime: "image/jpeg", ext: ".jpg" }],
  ["image/png", { mime: "image/png", ext: ".png" }],
]);

const SAFE_AUDIO_CONTAINER_EXTS = new Set([
  ".webm", ".weba", ".ogg", ".opus", ".wav", ".mp3", ".m4a", ".aac",
]);

const DOWNLOAD_ONLY_MIMES = new Map([
  [".pdf", "application/pdf"],
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".zip", "application/zip"],
  [".tar", "application/x-tar"],
  [".gz", "application/gzip"],
  [".7z", "application/x-7z-compressed"],
  [".svg", "text/plain; charset=utf-8"],
  [".html", "text/plain; charset=utf-8"],
  [".htm", "text/plain; charset=utf-8"],
]);

export function normFsPath(p) {
  const abs = path.resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export function validateChatThumbPayload(rawBuf, rawMime) {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.length === 0) {
    throw createRelayError("THUMB_INVALID", "Thumbnail payload is empty");
  }
  if (rawBuf.length > MAX_CHAT_THUMB_BYTES) {
    throw createRelayError("THUMB_TOO_LARGE", `Thumbnail exceeds ${MAX_CHAT_THUMB_BYTES} bytes limit`);
  }
  const cleanMime = String(rawMime ?? "").split(";")[0].trim().toLowerCase();
  const spec = ALLOWED_THUMB_MIMES.get(cleanMime);
  if (!spec) {
    throw createRelayError(
      "THUMB_INVALID",
      `Unsupported thumbnail Content-Type "${cleanMime || "unknown"}" (allowed: image/webp, image/jpeg, image/png)`
    );
  }
  if (spec.mime === "image/webp") {
    const ok =
      rawBuf.length >= 12 &&
      rawBuf[0] === 0x52 && rawBuf[1] === 0x49 && rawBuf[2] === 0x46 && rawBuf[3] === 0x46 &&
      rawBuf[8] === 0x57 && rawBuf[9] === 0x45 && rawBuf[10] === 0x42 && rawBuf[11] === 0x50;
    if (!ok) throw createRelayError("THUMB_INVALID", "Thumbnail bytes do not match WebP magic header");
  } else if (spec.mime === "image/jpeg") {
    const ok = rawBuf.length >= 3 && rawBuf[0] === 0xff && rawBuf[1] === 0xd8 && rawBuf[2] === 0xff;
    if (!ok) throw createRelayError("THUMB_INVALID", "Thumbnail bytes do not match JPEG magic header");
  } else if (spec.mime === "image/png") {
    const ok =
      rawBuf.length >= 8 &&
      rawBuf[0] === 0x89 && rawBuf[1] === 0x50 && rawBuf[2] === 0x4e && rawBuf[3] === 0x47 &&
      rawBuf[4] === 0x0d && rawBuf[5] === 0x0a && rawBuf[6] === 0x1a && rawBuf[7] === 0x0a;
    if (!ok) throw createRelayError("THUMB_INVALID", "Thumbnail bytes do not match PNG magic header");
  }
  return spec;
}

export function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function isLoopbackRemoteAddress(addr) {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function formatHostForUrl(host) {
  if (typeof host === "string" && host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

export function isAllowedLocalCorsOrigin(origin) {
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

export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || expected.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractBearerToken(req, urlObj = null, { allowQueryToken = false } = {}) {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  if (allowQueryToken && urlObj?.searchParams) {
    return urlObj.searchParams.get("token") ?? "";
  }
  return "";
}

export function safeDecodeURIComponent(raw) {
  try {
    return decodeURIComponent(String(raw ?? ""));
  } catch {
    throw createRelayError("URL_INVALID", "Malformed percent-encoding in URL");
  }
}

export function tryDecodeFilenameHeader(raw) {
  if (typeof raw !== "string" || !raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function sanitizeSafeFileName(rawName, fallback = "upload.bin") {
  const base = path.basename(String(rawName ?? "").trim()).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_");
  const cleaned = base.replace(/[. ]+$/, "").slice(0, 180);
  if (!cleaned || cleaned === "." || cleaned === ".." || RESERVED_WINDOWS_NAME.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

export function safeStorageExtension(safeName) {
  const ext = path.extname(String(safeName ?? "")).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ".bin";
}

export function sanitizeBundleEntryRelPath(rawRelPath) {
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

export function isPathInsideRoot(rootPath, candidatePath) {
  const r = process.platform === "win32" ? path.resolve(rootPath).toLowerCase() : path.resolve(rootPath);
  const c = process.platform === "win32" ? path.resolve(candidatePath).toLowerCase() : path.resolve(candidatePath);
  const rel = path.relative(r, c);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function normalizeExplicitMime(rawMime) {
  if (typeof rawMime !== "string") return "";
  return rawMime.split(";")[0].trim().toLowerCase();
}

export function detectMimeAndDisposition(fileName, explicitMime = null) {
  const ext = path.extname(String(fileName ?? "")).toLowerCase();
  const normExplicit = normalizeExplicitMime(explicitMime);
  if (normExplicit && SAFE_AUDIO_EXPLICIT_MIMES.has(normExplicit) && SAFE_AUDIO_CONTAINER_EXTS.has(ext)) {
    const canonical =
      normExplicit === "audio/x-wav" ? "audio/wav" : normExplicit === "audio/mp3" ? "audio/mpeg" : normExplicit;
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

export function normalizeUploadScope(rawScope) {
  return String(rawScope ?? "").trim().toLowerCase() === "transfer" ? "transfer" : "upload";
}

export function classifyTransferItemKind(mimeType) {
  const m = String(mimeType ?? "").toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("audio/")) return "voice";
  return "file";
}

export function truncateUtf8Bytes(input, maxBytes, suffix = "") {
  const text = String(input ?? "");
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    let sOut = "";
    let sUsed = 0;
    for (const ch of suffix) {
      const b = Buffer.byteLength(ch, "utf8");
      if (sUsed + b > Math.max(0, maxBytes)) break;
      sOut += ch;
      sUsed += b;
    }
    return sOut;
  }
  const budget = Math.max(0, maxBytes - suffixBytes);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return out.trimEnd() + suffix;
}

export function cleanConversationTitle(raw) {
  return String(raw ?? "")
    .replace(/\s*(?:…|\.\.\.)?\s*\[titleTruncated\]\s*$/i, "")
    .trim();
}

export function looksLikeRawConversationId(title, convId = "") {
  const t = cleanConversationTitle(title);
  if (!t) return true;
  if (t === "(无标题)" || t === "无标题" || t === "(untitled)") return true;
  if (convId && t === convId) return true;
  if (UUID_RE.test(t)) return true;
  if (/^conversation-[a-z0-9]{8,}$/i.test(t)) return true;
  if (/^conv:[^:]+:[^:]+:/i.test(t)) return true;
  if (/^[A-Za-z0-9._-]*catlink[_-]?bridge[A-Za-z0-9._-]*$/i.test(t)) return true;
  if (/^P_[A-Za-z0-9._-]+$/.test(t)) return true;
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

export function buildFriendlyFallbackTitle({ host, workspaceLabel, conversationId }) {
  const hostLabel = formatHostFriendlyLabel(host);
  const shortId = String(conversationId ?? "").replace(/^conversation-/, "").slice(0, 8);
  if (workspaceLabel) {
    return shortId ? `${hostLabel} · ${workspaceLabel} (${shortId})` : `${hostLabel} · ${workspaceLabel}`;
  }
  return shortId ? `${hostLabel} 会话 (${shortId})` : `${hostLabel} 会话`;
}

export function looksLikeFriendlyFallbackTitle(title, conversationId = "") {
  const t = cleanConversationTitle(title);
  if (!t) return true;
  if (looksLikeRawConversationId(t, conversationId)) return true;
  const shortId = String(conversationId ?? "").replace(/^conversation-/, "").slice(0, 8);
  if (shortId) {
    const escapedShort = shortId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exactWithId = new RegExp(`^.{1,48}\\s+(?:会话|·\\s*.+?)\\s*\\(${escapedShort}\\)$`, "i");
    if (exactWithId.test(t)) return true;
  }
  if (/^(?:Antigravity|Codex|Windsurf|Claude Code|DSH|会话)\s+会话(?:\s*\([a-z0-9_-]{3,12}\))?$/i.test(t)) {
    return true;
  }
  if (/^(?:Antigravity|Codex|Windsurf|Claude Code|DSH|会话)\s+·\s+.+?\s*\([a-z0-9_-]{3,12}\)$/i.test(t)) {
    return true;
  }
  return false;
}

function extractContentTypeFromPartHeaders(headersText) {
  const m = /content-type:\s*([^\r\n;]+)/i.exec(String(headersText ?? ""));
  return m ? m[1].trim().toLowerCase() : null;
}

function extractFilenameFromDisposition(headersText) {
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
 * RFC 7578 strict single-file multipart parser.
 */
export function parseMultipartSingleFile(rawBuffer, contentTypeHeader) {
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
      break;
    }
    if (rawBuffer[afterDelim] !== 0x0d || rawBuffer[afterDelim + 1] !== 0x0a) {
      break;
    }
    const partHeadersStart = afterDelim + 2;
    const sepIdx = rawBuffer.indexOf(headerSep, partHeadersStart);
    if (sepIdx === -1) break;

    const dataStart = sepIdx + 4;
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

    pos = nextDelimPos + 2;
  }

  throw createRelayError("MULTIPART_FILE_NOT_FOUND", "No file part found in multipart/form-data body");
}

export async function getDirectoryBytes(dirPath) {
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

export function formatStateEntry(st) {
  const logicalTarget =
    typeof st?.meta?.conversation_entity === "string" && st.meta.conversation_entity.trim()
      ? st.meta.conversation_entity.trim()
      : st.target_entity;
  return {
    msg_id: st.msg_id,
    target_entity: logicalTarget,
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

const MIN_CLIENT_CREATED_AT_MS = Date.UTC(2020, 0, 1);
const MAX_CLIENT_CREATED_FUTURE_SKEW_MS = 5 * 60 * 1000;
const STRICT_DECIMAL_TS_RE = /^\d{10,16}(?:\.\d+)?$/;

export function parseValidClientCreatedAtMs(raw, maxMs = Date.now()) {
  if (raw === undefined || raw === null || raw === "") return null;
  let parsed;
  if (typeof raw === "number") {
    parsed = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!STRICT_DECIMAL_TS_RE.test(trimmed)) return null;
    parsed = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(parsed)) return null;
  const ts = Math.floor(parsed);
  const safeMax = Number.isFinite(Number(maxMs)) && Number(maxMs) > 0 ? Math.floor(Number(maxMs)) : Date.now();
  if (ts < MIN_CLIENT_CREATED_AT_MS || ts > safeMax + MAX_CLIENT_CREATED_FUTURE_SKEW_MS) {
    return null;
  }
  return Math.min(ts, safeMax);
}

export function formatCleanMessage(record) {
  const payload = record.payload && typeof record.payload === "object" ? record.payload : {};
  const meta = payload.meta && typeof payload.meta === "object" ? payload.meta : {};
  const ceilingMs = Number.isFinite(Number(record.created_at_ms)) && Number(record.created_at_ms) > 0
    ? Number(record.created_at_ms)
    : Date.now();
  const clientCreatedAtMs = record.external_untrusted
    ? null
    : parseValidClientCreatedAtMs(meta.client_created_at_ms, ceilingMs);
  return {
    msg_id: record.msg_id,
    dedupe_key: record.dedupe_key,
    target_entity: record.target_entity,
    from_peer: record.from_peer,
    from_machine: record.from_machine,
    origin_kind: record.origin_kind,
    external_event_id: record.external_event_id ?? null,
    created_at_ms: record.created_at_ms,
    ...(clientCreatedAtMs !== null ? { client_created_at_ms: clientCreatedAtMs } : {}),
    local_cursor_seq: record.local_cursor_seq ?? null,
    plain_sha256: record.plain_sha256 ?? null,
    op: payload.op ?? "message",
    source: payload.source ?? record.from_peer,
    recipients: Array.isArray(payload.recipients) ? payload.recipients : [],
    in_reply_to: payload.in_reply_to ?? null,
    floor_number: record.floor_number ?? null,
    body: typeof payload.body === "string" ? payload.body : "",
    meta,
    bundle_ref: payload.bundle_ref ?? null,
    sender_display: payload.sender_display ?? {
      title: record.from_peer,
      host: "cloud_relay",
      machine_id: record.from_machine ?? "",
    },
    states: Array.isArray(record.states) ? record.states.map(formatStateEntry) : [],
    ...(record.enc_scheme ? { enc_scheme: record.enc_scheme } : {}),
    ...(record.origin_client_post_id ? { origin_client_post_id: record.origin_client_post_id } : {}),
    ...(record.historical_read_only ? { historical_read_only: true } : {}),
    ...(record.external_untrusted ? { external_untrusted: true } : {}),
  };
}

export async function readRawBodyBounded(req, maxBytes) {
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

export async function readJsonBody(req) {
  const buf = await readRawBodyBounded(req, MAX_HTTP_BODY_BYTES);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw createRelayError("HTTP_JSON_INVALID", `Invalid JSON body: ${err.message}`);
  }
}

export function writeJson(res, statusCode, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export async function streamFileWithRange(req, res, filePath, displayName, explicitMime = null, options = {}) {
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
  const etag =
    typeof options?.etagOverride === "string" && options.etagOverride.length > 0
      ? options.etagOverride
      : `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const rawInm = typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"].trim() : "";
  const bareEtag = etag.replace(/^W\//, "").replace(/^"|"$/g, "");
  const bareInm = rawInm.replace(/^W\//, "").replace(/^"|"$/g, "");
  if (rawInm && (rawInm === etag || bareInm === bareEtag)) {
    res.writeHead(304, { ETag: etag, "Referrer-Policy": "no-referrer" });
    res.end();
    return;
  }

  const encodedName = encodeURIComponent(displayName);
  const cacheControl =
    typeof options?.cacheControlOverride === "string" && options.cacheControlOverride.length > 0
      ? options.cacheControlOverride
      : "private, max-age=300";
  const commonHeaders = {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Cache-Control": cacheControl,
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

export function makeQueryParamGetter(query) {
  return (k) => {
    if (query instanceof URLSearchParams) return query.get(k);
    if (query && typeof query === "object" && query[k] !== undefined && query[k] !== null) {
      return String(query[k]);
    }
    return null;
  };
}
