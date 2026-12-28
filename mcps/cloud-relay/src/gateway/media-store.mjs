import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createRelayError } from "../protocol.mjs";
import { CHUNKED_MAX_TOTAL_BYTES, CHUNKED_MIN_FREE_DISK_BYTES } from "./chunked-upload-manager.mjs";

const execFileAsync = promisify(execFile);
const AUTO_THUMB_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/bmp"]);
const AUTO_THUMB_DIRECT_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const AUTO_THUMB_DIRECT_MAX_BYTES = 64 * 1024; // <= 64 KiB valid images store directly without spawning encoder
const AUTO_THUMB_MAX_SOURCE_BYTES = 25 * 1024 * 1024; // 25 MiB safety cap for server-side thumbnailing
const DEFAULT_OLDER_IMAGES_MIN_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_CLEAR_UPLOADS_MIN_AGE_MS = 365 * 24 * 60 * 60 * 1000; // 365 days
const ALLOWED_CLEAR_UPLOADS_MODES = new Set(["none", "older_images", "all_uploads"]);
const MAX_CONCURRENT_REHYDRATES = 4;
const REHYDRATE_PIN_MS = 30 * 60 * 1000; // 30 minutes protection after on-demand rehydration
export const REHYDRATE_PREWARM_PIN_MS = 5 * 60 * 1000; // 5 minutes initial protection for Fast Path background prewarm
export const OWNER_OUTBOUND_UNIQUE_COPY_PIN_MS = 24 * 60 * 60 * 1000; // 24 hours protection for non-rehydratable unique outbound copies
const REHYDRATE_MIN_FREE_DISK_BYTES = 64 * 1024 * 1024; // 64 MiB free-space floor on uploadRoot for regular files
const DEFAULT_MAX_FILE_ORIGIN_REFS = 10_000;
const ORIGIN_HEAD_DIGEST_BYTES = 64 * 1024; // 64 KiB prefix SHA-256 for zero-copy 1-byte probe verification
const VERIFY_HASH_BUF_BYTES = 256 * 1024;
const FILE_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const TRANSIENT_SOURCE_KINDS = new Set(["temp", "ephemeral", "transient"]);

export const OWNER_OUTBOUND_MAX_ATTACHMENTS = 32;
export const OWNER_OUTBOUND_MAX_FILE_BYTES = CHUNKED_MAX_TOTAL_BYTES; // 4 GiB
export const OWNER_OUTBOUND_MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB
export const OWNER_OUTBOUND_DIRECT_ORIGIN_THRESHOLD_BYTES = 64 * 1024 * 1024; // 64 MiB

function resolveThumbFfmpeg(bundleWorkDir = "") {
  const candidates = [];
  if (process.env.CATLINK_FFMPEG_PATH) candidates.push(process.env.CATLINK_FFMPEG_PATH);
  if (bundleWorkDir) {
    candidates.push(path.join(bundleWorkDir, "tools", "ffmpeg", "ffmpeg.exe"));
    candidates.push(path.join(bundleWorkDir, "tools", "ffmpeg.exe"));
    candidates.push(path.join(bundleWorkDir, "remote", "apollo", "ffmpeg.exe"));
    candidates.push(path.join(bundleWorkDir, "remote", "tools", "ffmpeg.exe"));
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe"));
  }
  for (const c of candidates) {
    if (c && fsSync.existsSync(c)) return c;
  }
  return null;
}

async function renderChatThumbWithFfmpeg(srcPath, ffmpegBin, tmpDir, timeoutMs = 6000) {
  const tiers = [
    { dim: 480, q: 4 },
    { dim: 360, q: 6 },
  ];
  for (const tier of tiers) {
    const outPath = path.join(tmpDir, `cth_${tier.dim}_${crypto.randomBytes(4).toString("hex")}.jpg`);
    try {
      await execFileAsync(
        ffmpegBin,
        [
          "-y",
          "-v", "error",
          "-i", srcPath,
          "-frames:v", "1",
          "-vf", `scale='min(${tier.dim},iw)':'min(${tier.dim},ih)':force_original_aspect_ratio=decrease`,
          "-q:v", String(tier.q),
          outPath,
        ],
        { timeout: timeoutMs, windowsHide: true }
      );
      const buf = await fs.readFile(outPath);
      await fs.unlink(outPath).catch(() => {});
      if (buf.length > 0 && buf.length <= MAX_CHAT_THUMB_BYTES) {
        return { buf, mime: "image/jpeg" };
      }
    } catch {
      await fs.unlink(outPath).catch(() => {});
    }
  }
  return null;
}

async function renderChatThumbWithWindowsDotNet(srcPath, tmpDir, timeoutMs = 8000) {
  if (process.platform !== "win32") return null;
  const outPath = path.join(tmpDir, `cth_win_${crypto.randomBytes(4).toString("hex")}.jpg`);
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$srcPath = $env:CATLINK_TH_SRC
$dstPath = $env:CATLINK_TH_DST
$maxBytes = [int]$env:CATLINK_TH_MAX
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
if ($null -eq $codec) { throw 'no_jpeg_codec' }
$bytes = [System.IO.File]::ReadAllBytes($srcPath)
$ms = New-Object System.IO.MemoryStream(,$bytes)
$img = [System.Drawing.Image]::FromStream($ms)
$saved = $false
try {
  $w = $img.Width; $h = $img.Height
  if ($w -le 0 -or $h -le 0) { throw 'bad_dim' }
  $tiers = @(@(480, 80), @(400, 72), @(320, 62), @(256, 52))
  foreach ($tier in $tiers) {
    $dim = [double]$tier[0]; $qual = [long]$tier[1]
    $scale = [Math]::Min(1.0, [Math]::Min($dim / [double]$w, $dim / [double]$h))
    $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))
    $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))
    $bmp = New-Object System.Drawing.Bitmap($nw, $nh, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $outMs = New-Object System.IO.MemoryStream
    try {
      $gfx.Clear([System.Drawing.Color]::White)
      $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $gfx.DrawImage($img, 0, 0, $nw, $nh)
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $qual)
      $bmp.Save($outMs, $codec, $ep)
      if ($outMs.Length -gt 0 -and $outMs.Length -le $maxBytes) {
        [System.IO.File]::WriteAllBytes($dstPath, $outMs.ToArray())
        $saved = $true
        break
      }
    } finally {
      $outMs.Dispose(); $ep.Dispose(); $gfx.Dispose(); $bmp.Dispose()
    }
  }
} finally {
  $img.Dispose(); $ms.Dispose()
}
if (-not $saved) { exit 2 }
`.trim();
  try {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: {
          ...process.env,
          CATLINK_TH_SRC: srcPath,
          CATLINK_TH_DST: outPath,
          CATLINK_TH_MAX: String(MAX_CHAT_THUMB_BYTES),
        },
      }
    );
    const buf = await fs.readFile(outPath);
    if (buf.length > 0 && buf.length <= MAX_CHAT_THUMB_BYTES) {
      return { buf, mime: "image/jpeg" };
    }
  } catch {
    return null;
  } finally {
    await fs.unlink(outPath).catch(() => {});
  }
  return null;
}
import { extractPureDataBundle } from "../pure-data-bundle.mjs";
import {
  CORE_REMOTE_MAX_ATTACHMENTS,
  CORE_REMOTE_MAX_SINGLE_ATTACHMENT_BYTES,
  CORE_REMOTE_MAX_TOTAL_ATTACHMENT_BYTES,
  CORE_SENSITIVE_FILE_RE,
  DEFAULT_BUNDLE_CACHE_BUDGET_BYTES,
  DEFAULT_CHAT_THUMBS_BUDGET_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_TRANSFER_BUDGET_BYTES,
  DEFAULT_UPLOAD_CACHE_BUDGET_BYTES,
  MAX_CHAT_THUMB_BYTES,
  SHA256_HEX_RE,
  detectMimeAndDisposition,
  getDirectoryBytes,
  isPathInsideRoot,
  normFsPath,
  normalizeUploadScope,
  safeStorageExtension,
  sanitizeSafeFileName,
  validateChatThumbPayload,
} from "./http-utils.mjs";

/**
 * Bounded disk & SQLite storage engine for CatLink media caches:
 * - `uploads/` (512 MiB LRU chat originals)
 * - `transfer/` (512 MiB persistent File Transfer Assistant)
 * - `chat-thumbs/` (128 MiB persistent light thumbnails, immune to clear-cache)
 * - `preview-cache/` (128 MiB extracted cloud bundle previews)
 */
const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kube", "ntds"]);
const SENSITIVE_EXACT_FILENAMES = new Set([
  "mcp_config.json",
  "config.toml",
  "active-service.config.json",
  "cloud-relay.json",
  "facade-registry.json",
  "auth.json",
  "auth.toml",
  "credentials",
  "credentials.json",
  "credentials.toml",
  "token.json",
  "tokens.json",
  "cookie.json",
  "cookies.json",
  "cookies.sqlite",
  "cookies.db",
  ".netrc",
  ".npmrc",
  ".git-credentials",
  "id_rsa",
  "id_rsa.pub",
  "id_ed25519",
  "id_ed25519.pub",
  "id_ecdsa",
  "id_ecdsa.pub",
]);
const SENSITIVE_SUFFIXES = [
  ".private.json",
  ".connection.json",
  ".registry.json",
  ".local.md",
  ".kdbx",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
];
const SENSITIVE_DB_SUFFIXES = [".sqlite", ".sqlite3", ".db", ".vscdb", ".redb"];

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isUncOrDevicePath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath) return true;
  if (
    rawPath.startsWith("\\\\") ||
    rawPath.startsWith("//") ||
    rawPath.startsWith("\\/") ||
    rawPath.startsWith("/\\")
  ) {
    return true;
  }
  const lower = rawPath.toLowerCase();
  if (lower.startsWith("\\\\?\\unc\\") || lower.startsWith("\\\\.\\")) return true;
  if (/^[a-z]:/.test(lower)) {
    if (lower.slice(2).includes(":")) return true;
  } else if (process.platform === "win32" && lower.includes(":")) {
    return true;
  }
  return false;
}

export function isCleanLocalAbsolutePath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath || rawPath !== rawPath.trim() || hasControlChars(rawPath)) {
    return false;
  }
  if (isUncOrDevicePath(rawPath)) return false;
  if (process.platform === "win32") {
    return /^[a-zA-Z]:[\\/]/.test(rawPath);
  }
  return path.isAbsolute(rawPath);
}

function waitStreamClosed(stream, timeoutMs = 500) {
  if (!stream || stream.closed || (stream.destroyed && !stream.readable && !stream.writable)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    stream.once("close", finish);
  });
}

async function copyFileHandleToTmpWithSha256({ handle, tmpPath, expectedBytes, overflowErrorFactory, signal = null }) {
  if (signal?.aborted) {
    throw createRelayError("MEDIA_STORE_CLOSED", "Media store is closing");
  }
  const hash = crypto.createHash("sha256");
  const headHash = crypto.createHash("sha256");
  let headRemaining = Math.min(ORIGIN_HEAD_DIGEST_BYTES, expectedBytes);
  let copiedBytes = 0;
  let errorSource = null;
  let grewDuringRead = false;
  const readStream = handle.createReadStream({ autoClose: false });
  const writeStream = fsSync.createWriteStream(tmpPath, { flags: "wx" });

  await new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => fail(createRelayError("MEDIA_STORE_CLOSED", "Media store is closing"), "aborted");
    const detachAbort = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const fail = (err, source) => {
      if (settled) return;
      settled = true;
      detachAbort();
      errorSource = source;
      if (err && typeof err === "object") {
        err._copyPhase = source;
      }
      readStream.destroy();
      writeStream.destroy();
      Promise.all([waitStreamClosed(readStream), waitStreamClosed(writeStream)]).then(() => reject(err));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    readStream.on("error", (err) => fail(err, "read"));
    writeStream.on("error", (err) => fail(err, "write"));
    readStream.on("data", (chunk) => {
      if (settled) return;
      copiedBytes += chunk.length;
      if (copiedBytes > expectedBytes) {
        grewDuringRead = true;
        fail(overflowErrorFactory(), "overflow");
        return;
      }
      hash.update(chunk);
      if (headRemaining > 0) {
        const take = Math.min(headRemaining, chunk.length);
        headHash.update(take === chunk.length ? chunk : chunk.subarray(0, take));
        headRemaining -= take;
      }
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
        Promise.all([waitStreamClosed(writeStream), waitStreamClosed(readStream)]).then(() => {
          if (settled) return;
          settled = true;
          detachAbort();
          resolve();
        });
      });
    });
  });

  return {
    copiedBytes,
    sha256: hash.digest("hex"),
    headSha256: headHash.digest("hex"),
    grewDuringRead,
    errorSource,
  };
}

async function verifyFileHandleSha256({ handle, expectedBytes, overflowErrorFactory }) {
  const hash = crypto.createHash("sha256");
  const headHash = crypto.createHash("sha256");
  let headRemaining = Math.min(ORIGIN_HEAD_DIGEST_BYTES, expectedBytes);
  const buf = Buffer.allocUnsafe(Math.min(VERIFY_HASH_BUF_BYTES, Math.max(4096, expectedBytes)));
  let readBytes = 0;
  while (readBytes < expectedBytes) {
    const toRead = Math.min(buf.length, expectedBytes - readBytes);
    const { bytesRead } = await handle.read(buf, 0, toRead, readBytes);
    if (bytesRead <= 0) break;
    const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
    hash.update(slice);
    if (headRemaining > 0) {
      const take = Math.min(headRemaining, bytesRead);
      headHash.update(take === bytesRead ? slice : slice.subarray(0, take));
      headRemaining -= take;
    }
    readBytes += bytesRead;
  }
  if (readBytes === expectedBytes) {
    const extraBuf = Buffer.allocUnsafe(1);
    const { bytesRead: extraRead } = await handle.read(extraBuf, 0, 1, readBytes);
    if (extraRead > 0) {
      throw overflowErrorFactory();
    }
  }
  return {
    readBytes,
    sha256: hash.digest("hex"),
    headSha256: headHash.digest("hex"),
  };
}

/**
 * Sensitive credential/private/database path blacklist aligned 1:1 with
 * communication-core Plan 16 (`auth.rs::is_sensitive_path`).
 */
export function isSensitiveAttachmentPath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim() || hasControlChars(filePath)) return true;
  if (isUncOrDevicePath(filePath)) return true;
  const normalized = filePath.replace(/\\/g, "/");
  const segs = normalized
    .split("/")
    .map((s) => s.toLowerCase())
    .filter(Boolean);
  if (segs.length === 0) return true;

  for (const seg of segs) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) return true;
  }
  for (let i = 0; i + 1 < segs.length; i += 1) {
    if (
      (segs[i] === ".gemini" && segs[i + 1] === "private") ||
      (segs[i] === "system32" && segs[i + 1] === "config")
    ) {
      return true;
    }
  }
  for (let i = 0; i + 2 < segs.length; i += 1) {
    if (
      (segs[i] === "google" && segs[i + 1] === "chrome" && segs[i + 2] === "user data") ||
      (segs[i] === "microsoft" && segs[i + 1] === "edge" && segs[i + 2] === "user data")
    ) {
      return true;
    }
  }

  const base = segs[segs.length - 1];
  if (!base) return true;
  let dbStem = base;
  for (const walSuffix of ["-wal", "-shm", "-journal"]) {
    if (base.endsWith(walSuffix)) {
      dbStem = base.slice(0, -walSuffix.length);
      break;
    }
  }
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (SENSITIVE_EXACT_FILENAMES.has(base)) return true;
  if (base.startsWith("normal-board-deployment")) return true;
  for (const sfx of SENSITIVE_SUFFIXES) {
    if (base.endsWith(sfx)) return true;
  }
  for (const sfx of SENSITIVE_DB_SUFFIXES) {
    if (dbStem.endsWith(sfx)) return true;
  }
  return false;
}

export class CatLinkMediaStore {
  #pool;
  #bundleWorkDir;
  #uploadRoot;
  #transferRoot;
  #chatThumbsRoot;
  #bundleCacheRoot;
  #maxUploadBytes;
  #uploadCacheBudgetBytes;
  #oversizedUploadBudgetBytes;
  #transferBudgetBytes;
  #oversizedTransferBudgetBytes;
  #chatThumbsBudgetBytes;
  #bundleCacheBudgetBytes;
  #allowedStagedRoots;
  #extraManagedRoots;
  #skipTempOriginRefs;
  #tempOriginRoots;
  #maxFileOriginRefs;
  #maxStagedAttachmentBytes;
  #directOriginThresholdBytes;

  #uploadedFiles = new Map();
  #chatThumbs = new Map();
  #bundleCacheMeta = new Map();
  #inflightBundleDownloads = new Map();
  #inflightRehydrates = new Map();
  #pinnedUploadCounts = new Map();
  #pinnedThumbCounts = new Map();
  #pinnedBundleCounts = new Map();
  #activeTempPaths = new Set();
  #thumbWriteQueues = new Map();
  #budgetLocks = new Map();
  #activeUploads = 0;
  #activeExports = 0;
  #activeThumbWrites = 0;
  #activeRehydrates = 0;
  #inflightDiskWriteBytes = 0;
  #closed = false;
  #closeAbortController = new AbortController();
  #lruTouchSeq = 0;

  constructor({
    pool,
    bundleWorkDir,
    uploadRoot,
    transferRoot,
    chatThumbsRoot,
    bundleCacheRoot,
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    uploadCacheBudgetBytes = DEFAULT_UPLOAD_CACHE_BUDGET_BYTES,
    oversizedUploadBudgetBytes = null,
    transferBudgetBytes = DEFAULT_TRANSFER_BUDGET_BYTES,
    oversizedTransferBudgetBytes = null,
    chatThumbsBudgetBytes = DEFAULT_CHAT_THUMBS_BUDGET_BYTES,
    bundleCacheBudgetBytes = DEFAULT_BUNDLE_CACHE_BUDGET_BYTES,
    allowedStagedRoots = null,
    extraManagedRoots = null,
    skipTempOriginRefs = true,
    tempOriginRoots = null,
    maxFileOriginRefs = null,
    maxStagedAttachmentBytes = null,
    directOriginThresholdBytes = null,
  }) {
    this.#pool = pool;
    this.#bundleWorkDir = bundleWorkDir;
    this.#uploadRoot = path.resolve(uploadRoot);
    this.#transferRoot = path.resolve(transferRoot);
    this.#chatThumbsRoot = path.resolve(chatThumbsRoot);
    this.#bundleCacheRoot = path.resolve(bundleCacheRoot);
    this.#maxUploadBytes = Math.max(1024, Number(maxUploadBytes) || DEFAULT_MAX_UPLOAD_BYTES);
    this.#uploadCacheBudgetBytes = Math.max(
      this.#maxUploadBytes,
      Number(uploadCacheBudgetBytes) || DEFAULT_UPLOAD_CACHE_BUDGET_BYTES
    );
    this.#oversizedUploadBudgetBytes =
      Number.isFinite(Number(oversizedUploadBudgetBytes)) && Number(oversizedUploadBudgetBytes) > 0
        ? Math.floor(Number(oversizedUploadBudgetBytes))
        : null;
    this.#transferBudgetBytes = Math.max(
      this.#maxUploadBytes,
      Number(transferBudgetBytes) || DEFAULT_TRANSFER_BUDGET_BYTES
    );
    this.#oversizedTransferBudgetBytes =
      Number.isFinite(Number(oversizedTransferBudgetBytes)) && Number(oversizedTransferBudgetBytes) > 0
        ? Math.floor(Number(oversizedTransferBudgetBytes))
        : null;
    this.#chatThumbsBudgetBytes = Math.max(
      MAX_CHAT_THUMB_BYTES,
      Number(chatThumbsBudgetBytes) || DEFAULT_CHAT_THUMBS_BUDGET_BYTES
    );
    this.#bundleCacheBudgetBytes = Math.max(
      4 * 1024 * 1024,
      Number(bundleCacheBudgetBytes) || DEFAULT_BUNDLE_CACHE_BUDGET_BYTES
    );
    this.#allowedStagedRoots = allowedStagedRoots;
    this.#extraManagedRoots = Array.isArray(extraManagedRoots)
      ? extraManagedRoots.filter((r) => typeof r === "string" && r.trim().length > 0).map((r) => path.resolve(r))
      : [];
    this.#skipTempOriginRefs = skipTempOriginRefs !== false;
    this.#tempOriginRoots = Array.isArray(tempOriginRoots)
      ? tempOriginRoots.filter((r) => typeof r === "string" && r.trim().length > 0).map((r) => path.resolve(r))
      : null;
    this.#maxFileOriginRefs =
      Number.isFinite(Number(maxFileOriginRefs)) && Number(maxFileOriginRefs) >= 10
        ? Math.min(100_000, Math.floor(Number(maxFileOriginRefs)))
        : DEFAULT_MAX_FILE_ORIGIN_REFS;
    this.#maxStagedAttachmentBytes =
      Number.isFinite(Number(maxStagedAttachmentBytes)) && Number(maxStagedAttachmentBytes) >= 1024
        ? Math.floor(Number(maxStagedAttachmentBytes))
        : Math.max(this.#maxUploadBytes, OWNER_OUTBOUND_MAX_FILE_BYTES);
    this.#directOriginThresholdBytes =
      Number.isFinite(Number(directOriginThresholdBytes)) && Number(directOriginThresholdBytes) >= 1024
        ? Math.floor(Number(directOriginThresholdBytes))
        : Math.min(this.#maxUploadBytes, OWNER_OUTBOUND_DIRECT_ORIGIN_THRESHOLD_BYTES);
  }

  get uploadRoot() { return this.#uploadRoot; }
  get transferRoot() { return this.#transferRoot; }
  get chatThumbsRoot() { return this.#chatThumbsRoot; }
  get bundleCacheRoot() { return this.#bundleCacheRoot; }
  get bundleWorkDir() { return this.#bundleWorkDir; }
  get maxUploadBytes() { return this.#maxUploadBytes; }
  get maxStagedAttachmentBytes() { return this.#maxStagedAttachmentBytes; }
  get directOriginThresholdBytes() { return this.#directOriginThresholdBytes; }
  get regularCutoffBytes() { return Math.min(this.#maxUploadBytes, 64 * 1024 * 1024); }
  get uploadCacheBudgetBytes() { return this.#uploadCacheBudgetBytes; }
  get oversizedUploadBudgetBytes() { return this.#oversizedUploadBudgetBytes; }
  get transferBudgetBytes() { return this.#transferBudgetBytes; }
  get oversizedTransferBudgetBytes() { return this.#oversizedTransferBudgetBytes; }

  resolveOversizedBudgetBytes(scope = "upload") {
    const normScope = normalizeUploadScope(scope);
    const budget = normScope === "transfer" ? this.#transferBudgetBytes : this.#uploadCacheBudgetBytes;
    const explicit = normScope === "transfer" ? this.#oversizedTransferBudgetBytes : this.#oversizedUploadBudgetBytes;
    if (explicit !== null) return explicit;
    if (budget < 16 * 1024 * 1024) return 0;
    const defaultProdPool = budget >= 512 * 1024 * 1024 ? 4 * 1024 * 1024 * 1024 : 0;
    return Math.min(4 * 1024 * 1024 * 1024, Math.max(budget * 4, defaultProdPool));
  }
  get allowedStagedRoots() { return this.#allowedStagedRoots; }

  #nextTouchSeq() {
    this.#lruTouchSeq += 1;
    return this.#lruTouchSeq;
  }

  tryAcquireUploadSlot(maxConcurrent) {
    if (this.#activeUploads >= maxConcurrent) return false;
    this.#activeUploads += 1;
    return true;
  }
  releaseUploadSlot() {
    this.#activeUploads = Math.max(0, this.#activeUploads - 1);
  }
  tryAcquireExportSlot(maxConcurrent) {
    if (this.#activeExports >= maxConcurrent) return false;
    this.#activeExports += 1;
    return true;
  }
  releaseExportSlot() {
    this.#activeExports = Math.max(0, this.#activeExports - 1);
  }
  addActiveTempPath(normPath) { this.#activeTempPaths.add(normPath); }
  deleteActiveTempPath(normPath) { this.#activeTempPaths.delete(normPath); }

  getUploadedFile(fileId) { return this.#uploadedFiles.get(String(fileId ?? "")) ?? null; }
  listAllUploadedFiles() { return this.#uploadedFiles.values(); }
  getChatThumb(fileId) { return this.#chatThumbs.get(String(fileId ?? "")) ?? null; }
  isUploadPinned(fileId) { return (this.#pinnedUploadCounts.get(fileId) ?? 0) > 0; }

  touchUploadedFile(fileId, { pinUntilMs = 0 } = {}) {
    const meta = this.#uploadedFiles.get(String(fileId ?? ""));
    if (!meta) return null;
    const now = Date.now();
    meta.lastUsedMs = now;
    meta.touchSeq = this.#nextTouchSeq();
    if (pinUntilMs > 0) meta.pinUntilMs = Math.max(meta.pinUntilMs ?? 0, pinUntilMs);
    this.#pool.ringStore.touchUploadCacheEntry(meta.file_id, meta.lastUsedMs, meta.pinUntilMs ?? 0);
    return meta;
  }

  touchChatThumb(fileId) {
    const thumb = this.#chatThumbs.get(String(fileId ?? ""));
    if (!thumb) return null;
    thumb.lastUsedMs = Date.now();
    thumb.touchSeq = this.#nextTouchSeq();
    this.#pool.ringStore.touchChatThumbEntry(fileId, thumb.lastUsedMs);
    return thumb;
  }

  dropStaleUpload(fileId) {
    this.#uploadedFiles.delete(fileId);
    this.#pool.ringStore.deleteUploadCacheEntry(fileId);
  }

  dropStaleThumb(fileId) {
    this.#chatThumbs.delete(fileId);
    this.#pool.ringStore.deleteChatThumbEntry(fileId);
  }

  async deleteUploadedFile(fileId, { dropOriginRef = false } = {}) {
    const meta = this.#uploadedFiles.get(fileId);
    if (dropOriginRef) {
      try {
        if (!this.#pool.ringStore?.isClosed) {
          this.#pool.ringStore.deleteFileOriginRef(fileId);
        }
      } catch {}
    }
    if (!meta) return false;
    this.#uploadedFiles.delete(fileId);
    try {
      if (!this.#pool.ringStore?.isClosed) {
        this.#pool.ringStore.deleteUploadCacheEntry(fileId);
      }
    } catch {}
    await fs.unlink(meta.filePath).catch(() => {});
    return true;
  }

  listRecentTransferFiles(limit = 5) {
    return [...this.#uploadedFiles.values()]
      .filter((f) => normalizeUploadScope(f.scope) === "transfer")
      .sort((a, b) => (b.created_at_ms ?? 0) - (a.created_at_ms ?? 0))
      .slice(0, limit);
  }

  pinUpload(fileId) {
    this.#pinnedUploadCounts.set(fileId, (this.#pinnedUploadCounts.get(fileId) ?? 0) + 1);
  }
  unpinUpload(fileId) {
    const next = (this.#pinnedUploadCounts.get(fileId) ?? 1) - 1;
    if (next <= 0) {
      this.#pinnedUploadCounts.delete(fileId);
      const item = this.#uploadedFiles.get(fileId);
      if (
        item &&
        normalizeUploadScope(item.scope) === "transfer" &&
        !this.#pool.ringStore?.isClosed &&
        this.#pool.isTransferFileTombstoned(fileId)
      ) {
        void this.deleteUploadedFile(fileId).catch(() => {});
      }
    } else {
      this.#pinnedUploadCounts.set(fileId, next);
    }
  }
  pinThumb(fileId) {
    this.#pinnedThumbCounts.set(fileId, (this.#pinnedThumbCounts.get(fileId) ?? 0) + 1);
  }
  unpinThumb(fileId) {
    const next = (this.#pinnedThumbCounts.get(fileId) ?? 1) - 1;
    if (next <= 0) this.#pinnedThumbCounts.delete(fileId);
    else this.#pinnedThumbCounts.set(fileId, next);
  }
  pinBundle(safeKey) {
    this.#pinnedBundleCounts.set(safeKey, (this.#pinnedBundleCounts.get(safeKey) ?? 0) + 1);
  }
  unpinBundle(safeKey) {
    const next = (this.#pinnedBundleCounts.get(safeKey) ?? 1) - 1;
    if (next <= 0) this.#pinnedBundleCounts.delete(safeKey);
    else this.#pinnedBundleCounts.set(safeKey, next);
  }

  #isLiveUploadPath(normPath) {
    if (this.#activeTempPaths.has(normPath)) return true;
    for (const item of this.#uploadedFiles.values()) {
      if (normalizeUploadScope(item.scope) !== "transfer" && normFsPath(item.filePath) === normPath) return true;
    }
    return false;
  }

  #isLiveThumbPath(normPath) {
    if (this.#activeTempPaths.has(normPath)) return true;
    for (const item of this.#chatThumbs.values()) {
      if (normFsPath(item.filePath) === normPath) return true;
    }
    return false;
  }

  async hasLiveThumbOnDisk(fileId) {
    const thumb = this.#chatThumbs.get(fileId);
    if (!thumb) return false;
    const st = await fs.stat(thumb.filePath).catch(() => null);
    if (st && st.isFile()) return true;
    this.dropStaleThumb(fileId);
    return false;
  }

  #runSerializedBudget(key, fn) {
    const prev = this.#budgetLocks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tracked = next.finally(() => {
      if (this.#budgetLocks.get(key) === tracked) this.#budgetLocks.delete(key);
    });
    this.#budgetLocks.set(key, tracked);
    return next;
  }

  clearTransientState() {
    this.#activeTempPaths.clear();
  }

  async close({ timeoutMs = 5_000 } = {}) {
    this.#closed = true;
    if (!this.#closeAbortController.signal.aborted) {
      this.#closeAbortController.abort();
    }
    const inflight = [...this.#inflightRehydrates.values()].map((e) => e.promise).filter(Boolean);
    if (inflight.length > 0) {
      let timer = null;
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(100, Number(timeoutMs) || 5_000));
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    this.clearTransientState();
  }

  async rollbackUploadedFiles(fileIds) {
    for (const fid of fileIds) {
      await this.deleteUploadedFile(fid, { dropOriginRef: true });
    }
  }

  async reconcileOnStartup() {
    this.#closed = false;
    if (this.#closeAbortController.signal.aborted) {
      this.#closeAbortController = new AbortController();
    }
    await fs.mkdir(this.#uploadRoot, { recursive: true });
    await fs.mkdir(this.#transferRoot, { recursive: true });
    await fs.mkdir(this.#chatThumbsRoot, { recursive: true });
    await fs.mkdir(this.#bundleCacheRoot, { recursive: true });

    this.#uploadedFiles.clear();
    const persistedUploads = this.#pool.ringStore.listUploadCacheEntries();
    const knownUploadPaths = new Set();
    const knownTransferPaths = new Set();
    for (const item of persistedUploads) {
      const scope = normalizeUploadScope(item.scope);
      const expectedRoot = scope === "transfer" ? this.#transferRoot : this.#uploadRoot;
      if (!isPathInsideRoot(expectedRoot, item.filePath)) {
        this.#pool.ringStore.deleteUploadCacheEntry(item.file_id);
        continue;
      }
      if (scope === "transfer" && this.#pool.isTransferFileTombstoned(item.file_id)) {
        this.#pool.ringStore.deleteUploadCacheEntry(item.file_id);
        await fs.unlink(item.filePath).catch(() => {});
        continue;
      }
      const st = await fs.stat(item.filePath).catch(() => null);
      if (!st || !st.isFile()) {
        this.#pool.ringStore.deleteUploadCacheEntry(item.file_id);
        continue;
      }
      this.#uploadedFiles.set(item.file_id, { ...item, scope, bytes: st.size });
      const normPath = normFsPath(item.filePath);
      if (scope === "transfer") knownTransferPaths.add(normPath);
      else knownUploadPaths.add(normPath);
    }

    for (const [rootDir, knownSet] of [
      [this.#uploadRoot, knownUploadPaths],
      [this.#transferRoot, knownTransferPaths],
    ]) {
      const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        const full = path.join(rootDir, ent.name);
        if (ent.name.includes(".tmp.") || !knownSet.has(normFsPath(full))) {
          await fs.rm(full, { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    this.#chatThumbs.clear();
    const persistedThumbs = this.#pool.ringStore.listChatThumbEntries();
    const knownThumbPaths = new Set();
    for (const item of persistedThumbs) {
      if (!isPathInsideRoot(this.#chatThumbsRoot, item.filePath)) {
        this.#pool.ringStore.deleteChatThumbEntry(item.file_id);
        continue;
      }
      if (this.#pool.isTransferFileTombstoned(item.file_id)) {
        this.#pool.ringStore.deleteChatThumbEntry(item.file_id);
        await fs.unlink(item.filePath).catch(() => {});
        continue;
      }
      const st = await fs.stat(item.filePath).catch(() => null);
      if (!st || !st.isFile()) {
        this.#pool.ringStore.deleteChatThumbEntry(item.file_id);
        continue;
      }
      this.#chatThumbs.set(item.file_id, { ...item, bytes: st.size });
      knownThumbPaths.add(normFsPath(item.filePath));
    }
    const diskThumbEntries = await fs.readdir(this.#chatThumbsRoot, { withFileTypes: true }).catch(() => []);
    for (const ent of diskThumbEntries) {
      const full = path.join(this.#chatThumbsRoot, ent.name);
      if (ent.name.includes(".tmp.") || !knownThumbPaths.has(normFsPath(full))) {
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
      this.#bundleCacheMeta.set(item.cacheKey, { dir: item.dir, bytes: dirStats.bytes, lastUsedMs: item.lastUsedMs });
      knownBundleDirs.add(normFsPath(item.dir));
    }
    const diskBundleEntries = await fs.readdir(this.#bundleCacheRoot, { withFileTypes: true }).catch(() => []);
    for (const ent of diskBundleEntries) {
      const full = path.join(this.#bundleCacheRoot, ent.name);
      if (ent.name.includes(".tmp.") || ent.name.endsWith(".v2") || !knownBundleDirs.has(normFsPath(full))) {
        await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }
    }

    const diskWorkEntries = await fs.readdir(this.#bundleWorkDir, { withFileTypes: true }).catch(() => []);
    for (const ent of diskWorkEntries) {
      if (ent.isFile() && /^(?:(?:imp|exp)_.*\.tmp\..*\.cbin(?:\..*\.part)?|probe1b_.*\.tmp\..*\.bin)$/i.test(ent.name)) {
        await fs.unlink(path.join(this.#bundleWorkDir, ent.name)).catch(() => {});
      }
    }

    await this.#enforceUploadCacheBudget("upload");
    await this.#enforceUploadCacheBudget("transfer");
    await this.#enforceChatThumbBudget();
    await this.#enforceBundleCacheBudget();
  }

  async #enforceUploadCacheBudget(scope = "upload", { protectFileId = null } = {}) {
    const normScope = normalizeUploadScope(scope);
    return await this.#runSerializedBudget(`upload:${normScope}`, async () => {
      const budget = normScope === "transfer" ? this.#transferBudgetBytes : this.#uploadCacheBudgetBytes;
      const scopedItems = [];
      const now = Date.now();
      const isItemProtected = (item) =>
        Boolean(
          (protectFileId && item.file_id === protectFileId) ||
          (this.#pinnedUploadCounts.get(item.file_id) ?? 0) > 0 ||
          (item.pinUntilMs ?? 0) > now
        );
      for (const item of this.#uploadedFiles.values()) {
        if (normalizeUploadScope(item.scope) !== normScope) continue;
        scopedItems.push(item);
      }

      const evictBucket = async (items, bucketBudget, { keepUnpinnedReserve = false } = {}) => {
        let totalBytes = 0;
        let pinnedBytes = 0;
        let unpinnedBytes = 0;
        for (const item of items) {
          totalBytes += item.bytes;
          if (isItemProtected(item)) {
            pinnedBytes += item.bytes;
          } else {
            unpinnedBytes += item.bytes;
          }
        }
        if (totalBytes <= bucketBudget) return;
        const targetReserve =
          keepUnpinnedReserve && bucketBudget >= 16 * 1024 * 1024
            ? Math.min(Math.floor(bucketBudget * 0.25), 64 * 1024 * 1024)
            : 0;
        const unpinnedReserveBytes =
          targetReserve > 0 && bucketBudget - pinnedBytes < targetReserve ? targetReserve : 0;
        items.sort((a, b) => a.lastUsedMs - b.lastUsedMs || (a.touchSeq ?? 0) - (b.touchSeq ?? 0));
        for (const item of items) {
          if (totalBytes <= bucketBudget) break;
          if (unpinnedReserveBytes > 0 && unpinnedBytes <= unpinnedReserveBytes) break;
          if (!this.#uploadedFiles.has(item.file_id)) continue;
          if (isItemProtected(item)) continue;
          if (unpinnedReserveBytes > 0 && unpinnedBytes - item.bytes < unpinnedReserveBytes) continue;
          this.#uploadedFiles.delete(item.file_id);
          this.#pool.ringStore.deleteUploadCacheEntry(item.file_id);
          await fs.unlink(item.filePath).catch(() => {});
          totalBytes -= item.bytes;
          unpinnedBytes -= item.bytes;
        }
      };

      // Dual-bucket LRU isolation for production-sized caches (>= 16 MiB):
      // Regular chat/transfer media (<= regularCutoffBytes) keeps its full configured budget (default 512 MiB)
      // and can never be evicted by oversized chunked files (> regularCutoffBytes), which are bounded
      // by their own proportional/configured LRU pool (default 4 GiB at >= 512 MiB, or 4x custom budget).
      if (budget >= 16 * 1024 * 1024) {
        const regularCutoffBytes = this.regularCutoffBytes;
        const regularItems = [];
        const oversizedItems = [];
        for (const item of scopedItems) {
          if (item.bytes > regularCutoffBytes) oversizedItems.push(item);
          else regularItems.push(item);
        }
        await evictBucket(regularItems, budget, { keepUnpinnedReserve: true });
        if (oversizedItems.length > 0) {
          const oversizedBudget = this.resolveOversizedBudgetBytes(normScope);
          await evictBucket(oversizedItems, oversizedBudget, { keepUnpinnedReserve: false });
        }
        return;
      }

      // Preserve legacy single-bucket LRU behavior for small-budget unit tests (< 16 MiB).
      await evictBucket(scopedItems, budget, { keepUnpinnedReserve: false });
    });
  }

  async #enforceChatThumbBudget() {
    return await this.#runSerializedBudget("chat_thumbs", async () => {
      let totalBytes = 0;
      for (const item of this.#chatThumbs.values()) totalBytes += item.bytes;
      if (totalBytes <= this.#chatThumbsBudgetBytes) return;
      const sorted = [...this.#chatThumbs.values()].sort(
        (a, b) => a.lastUsedMs - b.lastUsedMs || (a.touchSeq ?? 0) - (b.touchSeq ?? 0)
      );
      for (const item of sorted) {
        if (totalBytes <= this.#chatThumbsBudgetBytes) break;
        if (!this.#chatThumbs.has(item.file_id)) continue;
        if ((this.#pinnedThumbCounts.get(item.file_id) ?? 0) > 0) continue;
        this.#chatThumbs.delete(item.file_id);
        this.#pool.ringStore.deleteChatThumbEntry(item.file_id);
        await fs.unlink(item.filePath).catch(() => {});
        totalBytes -= item.bytes;
      }
    });
  }

  async #enforceBundleCacheBudget() {
    return await this.#runSerializedBudget("bundle_cache", async () => {
      let totalBytes = 0;
      for (const item of this.#bundleCacheMeta.values()) totalBytes += item.bytes;
      if (totalBytes <= this.#bundleCacheBudgetBytes) return;
      const sorted = [...this.#bundleCacheMeta.entries()].sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs);
      for (const [key, item] of sorted) {
        if (totalBytes <= this.#bundleCacheBudgetBytes) break;
        if (!this.#bundleCacheMeta.has(key)) continue;
        if ((this.#pinnedBundleCounts.get(key) ?? 0) > 0) continue;
        this.#bundleCacheMeta.delete(key);
        this.#pool.ringStore.deleteBundleCacheEntry(key);
        await fs.rm(item.dir, { recursive: true, force: true }).catch(() => {});
        totalBytes -= item.bytes;
      }
    });
  }

  async storeChatThumb(fileId, rawBuf, rawMime) {
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(String(fileId ?? ""))) {
      throw createRelayError("THUMB_INVALID", "Invalid file_id for thumbnail");
    }
    const spec = validateChatThumbPayload(rawBuf, rawMime);
    const sha256 = crypto.createHash("sha256").update(rawBuf).digest("hex");

    const prevQueue = this.#thumbWriteQueues.get(fileId) ?? Promise.resolve();
    const runTask = prevQueue.catch(() => {}).then(async () => {
      await fs.mkdir(this.#chatThumbsRoot, { recursive: true });
      const destPath = path.join(this.#chatThumbsRoot, `${fileId}${spec.ext}`);
      const normDest = normFsPath(destPath);
      const tmpPath = path.join(
        this.#chatThumbsRoot,
        `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}${spec.ext}`
      );
      const normTmp = normFsPath(tmpPath);
      this.#activeTempPaths.add(normTmp);
      this.#activeTempPaths.add(normDest);
      this.#activeThumbWrites += 1;
      this.pinThumb(fileId);
      try {
        await fs.writeFile(tmpPath, rawBuf);
        try {
          await fs.rename(tmpPath, destPath);
        } catch (err) {
          await fs.unlink(tmpPath).catch(() => {});
          throw err;
        }
        const prev = this.#chatThumbs.get(fileId);
        const oldPathToRemove =
          prev && prev.filePath && normFsPath(prev.filePath) !== normDest ? prev.filePath : null;
        const now = Date.now();
        const entry = {
          file_id: fileId,
          mime_type: spec.mime,
          bytes: rawBuf.length,
          sha256,
          filePath: destPath,
          created_at_ms: prev?.created_at_ms ?? now,
          lastUsedMs: now,
          touchSeq: this.#nextTouchSeq(),
        };
        this.#chatThumbs.set(fileId, entry);
        this.#pool.ringStore.upsertChatThumbEntry(entry);
        if (oldPathToRemove) await fs.unlink(oldPathToRemove).catch(() => {});
        await this.#enforceChatThumbBudget();
        return {
          file_id: entry.file_id,
          mime_type: entry.mime_type,
          bytes: entry.bytes,
          sha256: entry.sha256,
          preview_url: `/api/v1/files/${entry.file_id}?variant=thumb`,
        };
      } finally {
        this.#activeTempPaths.delete(normTmp);
        this.#activeTempPaths.delete(normDest);
        this.#activeThumbWrites = Math.max(0, this.#activeThumbWrites - 1);
        this.unpinThumb(fileId);
      }
    });
    const cleanup = runTask.catch(() => {}).finally(() => {
      if (this.#thumbWriteQueues.get(fileId) === cleanup) this.#thumbWriteQueues.delete(fileId);
    });
    this.#thumbWriteQueues.set(fileId, cleanup);
    return await runTask;
  }

  /**
   * Best-effort server-side thumbnail generator for AI/owner-outbound images so 5G/mobile clients
   * can load light `chat-thumbs` (`?variant=thumb`) immediately without fetching multi-MB originals.
   */
  async generateChatThumbFromFile(fileId, filePath, rawMime) {
    const cleanMime = String(rawMime ?? "").split(";")[0].trim().toLowerCase();
    const normMime = cleanMime === "image/jpg" ? "image/jpeg" : cleanMime;
    if (!AUTO_THUMB_IMAGE_MIMES.has(normMime)) return null;
    if (!filePath || !fsSync.existsSync(filePath)) return null;

    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > AUTO_THUMB_MAX_SOURCE_BYTES) return null;

    // Small already-valid JPEG/PNG/WebP images can be stored directly without spawning an external encoder
    if (stat.size <= AUTO_THUMB_DIRECT_MAX_BYTES && AUTO_THUMB_DIRECT_MIMES.has(normMime)) {
      try {
        const rawBuf = await fs.readFile(filePath);
        return await this.storeChatThumb(fileId, rawBuf, normMime);
      } catch {
        // Fall through to re-encode if magic header/mime mismatched
      }
    }

    const tmpDir = os.tmpdir();
    const ffmpegBin = resolveThumbFfmpeg(this.#bundleWorkDir);
    let rendered = null;
    if (ffmpegBin) {
      rendered = await renderChatThumbWithFfmpeg(filePath, ffmpegBin, tmpDir).catch(() => null);
    }
    if (!rendered && process.platform === "win32") {
      rendered = await renderChatThumbWithWindowsDotNet(filePath, tmpDir).catch(() => null);
    }
    if (!rendered) return null;
    return await this.storeChatThumb(fileId, rendered.buf, rendered.mime);
  }

  async commitStoredFile({
    fileId,
    safeName,
    tmpPath,
    bytes,
    sha256,
    pinUntilMs = 0,
    explicitMime = null,
    scope = "upload",
    createdAtMs = null,
    unlinkTmpOnRenameError = true,
  }) {
    const normScope = normalizeUploadScope(scope);
    const targetRoot = normScope === "transfer" ? this.#transferRoot : this.#uploadRoot;
    await fs.mkdir(targetRoot, { recursive: true });
    const ext = safeStorageExtension(safeName);
    const destPath = path.join(targetRoot, `${fileId}${ext}`);
    const normDest = normFsPath(destPath);
    const { mime } = detectMimeAndDisposition(safeName, explicitMime);
    this.#activeTempPaths.add(normDest);
    try {
      let renameErr = null;
      const maxAttempts = unlinkTmpOnRenameError ? 1 : 3;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          await fs.rename(tmpPath, destPath);
          renameErr = null;
          break;
        } catch (err) {
          renameErr = err;
          if (attempt + 1 < maxAttempts && (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES")) {
            await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
            continue;
          }
          break;
        }
      }
      if (renameErr) {
        if (unlinkTmpOnRenameError) {
          await fs.unlink(tmpPath).catch(() => {});
        }
        throw renameErr;
      }

      const now = Date.now();
      const effectiveCreatedAtMs =
        Number.isFinite(Number(createdAtMs)) && Number(createdAtMs) > 0 ? Math.floor(Number(createdAtMs)) : now;
      const meta = {
        file_id: fileId,
        name: safeName,
        mime_type: mime,
        bytes,
        sha256,
        filePath: destPath,
        scope: normScope,
        created_at_ms: effectiveCreatedAtMs,
        lastUsedMs: now,
        touchSeq: this.#nextTouchSeq(),
        pinUntilMs,
      };
      this.#uploadedFiles.set(fileId, meta);
      try {
        this.#pool.ringStore.upsertUploadCacheEntry(meta);
      } catch (dbErr) {
        this.#uploadedFiles.delete(fileId);
        if (!unlinkTmpOnRenameError) {
          await fs.rename(destPath, tmpPath).catch(() => fs.unlink(destPath).catch(() => {}));
        } else {
          await fs.unlink(destPath).catch(() => {});
        }
        throw dbErr;
      }
      await this.#enforceUploadCacheBudget(normScope, { protectFileId: fileId });
      return {
        file_id: meta.file_id,
        name: meta.name,
        mime_type: meta.mime_type,
        bytes: meta.bytes,
        sha256: meta.sha256,
        scope: meta.scope,
        created_at_ms: meta.created_at_ms,
        preview_url: `/api/v1/files/${meta.file_id}`,
      };
    } finally {
      this.#activeTempPaths.delete(normDest);
    }
  }

  async storeUploadedBuffer(dataBuffer, originalName, { pinUntilMs = 0, explicitMime = null, scope = "upload" } = {}) {
    if (dataBuffer.length <= 0) throw createRelayError("FILE_EMPTY", "Uploaded file is empty");
    if (dataBuffer.length > this.#maxUploadBytes) {
      throw createRelayError("FILE_TOO_LARGE", `File exceeds max upload limit (${this.#maxUploadBytes} bytes)`);
    }
    const normScope = normalizeUploadScope(scope);
    const targetRoot = normScope === "transfer" ? this.#transferRoot : this.#uploadRoot;
    const safeName = sanitizeSafeFileName(originalName, "upload.bin");
    const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
    const sha256 = crypto.createHash("sha256").update(dataBuffer).digest("hex");
    await fs.mkdir(targetRoot, { recursive: true });
    const tmpPath = path.join(targetRoot, `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
    const normTmp = normFsPath(tmpPath);
    this.#activeTempPaths.add(normTmp);
    try {
      try {
        await fs.writeFile(tmpPath, dataBuffer);
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
      return await this.commitStoredFile({
        fileId,
        safeName,
        tmpPath,
        bytes: dataBuffer.length,
        sha256,
        pinUntilMs,
        explicitMime,
        scope: normScope,
      });
    } finally {
      this.#activeTempPaths.delete(normTmp);
    }
  }

  async storeUploadedStream(req, originalName, { pinUntilMs = 0, explicitMime = null, scope = "upload" } = {}) {
    const normScope = normalizeUploadScope(scope);
    const targetRoot = normScope === "transfer" ? this.#transferRoot : this.#uploadRoot;
    const safeName = sanitizeSafeFileName(originalName, "upload.bin");
    const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
    await fs.mkdir(targetRoot, { recursive: true });
    const tmpPath = path.join(targetRoot, `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
    const normTmp = normFsPath(tmpPath);
    this.#activeTempPaths.add(normTmp);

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
            writeStream.once("drain", () => { if (!settled) req.resume(); });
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

      const effectivePinUntilMs =
        Number.isFinite(Number(pinUntilMs)) && Number(pinUntilMs) > 0 ? Math.floor(Number(pinUntilMs)) : 0;
      return await this.commitStoredFile({
        fileId,
        safeName,
        tmpPath,
        bytes: totalBytes,
        sha256: hash.digest("hex"),
        pinUntilMs: effectivePinUntilMs,
        explicitMime,
        scope: normScope,
      });
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      this.#activeTempPaths.delete(normTmp);
    }
  }

  async copyVerifiedStagedAttachment(
    att,
    { pinUntilMs = 0, uniqueCopyPinMs = 0, allowDirectOrigin = true } = {}
  ) {
    const stagedPath = typeof att.staged_path === "string" ? att.staged_path.trim() : "";
    if (!stagedPath || stagedPath !== att.staged_path || hasControlChars(stagedPath) || !isCleanLocalAbsolutePath(stagedPath)) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", "Attachment staged_path must be a clean local absolute path");
    }
    const earlySafeName = sanitizeSafeFileName(att.name ?? path.basename(stagedPath), "attachment.bin");
    const expectedBytes = Number(att.bytes);
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment bytes must be a positive integer for ${earlySafeName}`);
    }
    if (expectedBytes > this.#maxStagedAttachmentBytes) {
      throw createRelayError(
        "FILE_TOO_LARGE",
        `Staged attachment exceeds max staged limit (${this.#maxStagedAttachmentBytes} bytes)`
      );
    }
    const expectedSha = typeof att.sha256 === "string" ? att.sha256.trim().toLowerCase() : "";
    if (!SHA256_HEX_RE.test(expectedSha)) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Valid 64-hex sha256 is required for ${earlySafeName}`);
    }

    let rawLinkStat;
    let realStaged;
    try {
      rawLinkStat = await fs.lstat(stagedPath);
      if (rawLinkStat.isSymbolicLink() || !rawLinkStat.isFile()) {
        throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Staged attachment must be a regular non-symlink file: ${earlySafeName}`);
      }
      realStaged = await fs.realpath(stagedPath);
    } catch (err) {
      if (err?.code === "ATTACHMENT_VERIFY_FAILED") throw err;
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Staged attachment not accessible: ${earlySafeName}`);
    }

    if (!isCleanLocalAbsolutePath(realStaged) || isSensitiveAttachmentPath(stagedPath) || isSensitiveAttachmentPath(realStaged)) {
      throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Staged attachment blocked by sensitive path policy: ${earlySafeName}`);
    }

    // Plan 16 alignment:
    // - Non-empty allowedStagedRoots keeps strict directory allowlist compatibility.
    // - Empty/unset allowedStagedRoots allows any non-sensitive local regular file (guarded by blacklist + O_NOFOLLOW + nlink===1 + sha256).
    if (Array.isArray(this.#allowedStagedRoots) && this.#allowedStagedRoots.length > 0) {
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
    }

    const safeName = sanitizeSafeFileName(att.name ?? path.basename(realStaged), "attachment.bin");
    const explicitMime = typeof att.mime_type === "string" ? att.mime_type : null;
    const fileId = `f_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
    const sourceKind = typeof att.source_kind === "string" ? att.source_kind.trim().toLowerCase() : "";
    const isTransientOrManaged =
      att.ephemeral_source === true ||
      att.cleanup_after_accepted === true ||
      TRANSIENT_SOURCE_KINDS.has(sourceKind) ||
      (await this.#isTransientOrManagedOriginPath(realStaged));
    const useDirectOrigin =
      allowDirectOrigin === true &&
      expectedBytes > this.#directOriginThresholdBytes &&
      !isTransientOrManaged &&
      !this.#pool.ringStore?.isClosed;

    const openFlags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0);
    let handle = null;
    let tmpPath = null;
    let normTmp = null;
    let reservedWriteBytes = 0;
    try {
      handle = await fs.open(realStaged, openFlags);
      const [openedStat, linkStat] = await Promise.all([
        handle.stat({ bigint: true }),
        fs.lstat(realStaged, { bigint: true }),
      ]);
      if (
        !openedStat.isFile() ||
        !linkStat.isFile() ||
        linkStat.isSymbolicLink() ||
        openedStat.dev !== linkStat.dev ||
        openedStat.ino !== linkStat.ino ||
        (typeof openedStat.nlink === "bigint" && openedStat.nlink !== 1n) ||
        openedStat.size !== BigInt(expectedBytes)
      ) {
        throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment size/identity/hardlink mismatch for ${safeName}`);
      }

      if (useDirectOrigin) {
        // Zero-copy origin-only path for oversized (>64 MiB) persistent host files:
        // stream-verify full SHA-256 + 64 KiB head digest with zero disk duplication on C:,
        // and persist into file_origin_refs for single-flight on-demand rehydration & 1-byte fast probes.
        const { readBytes, sha256: actualSha, headSha256 } = await verifyFileHandleSha256({
          handle,
          expectedBytes,
          overflowErrorFactory: () =>
            createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment grew during read: ${safeName}`),
        });
        if (readBytes !== expectedBytes || actualSha !== expectedSha) {
          throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment SHA-256 mismatch for ${safeName}`);
        }
        const now = Date.now();
        const { mime } = detectMimeAndDisposition(safeName, explicitMime);
        this.#pool.ringStore.upsertFileOriginRef(
          {
            file_id: fileId,
            origin_path: realStaged,
            name: safeName,
            mime_type: mime,
            bytes: readBytes,
            sha256: actualSha,
            head_sha256: headSha256,
            created_at_ms: now,
          },
          { maxEntries: this.#maxFileOriginRefs }
        );
        return {
          file_id: fileId,
          name: safeName,
          mime_type: mime,
          bytes: readBytes,
          sha256: actualSha,
          scope: "upload",
          created_at_ms: now,
          preview_url: `/api/v1/files/${fileId}`,
          storage_mode: "origin_only",
          origin_indexed: true,
        };
      }

      await fs.mkdir(this.#uploadRoot, { recursive: true });
      const minFreeFloor =
        expectedBytes > this.regularCutoffBytes ? CHUNKED_MIN_FREE_DISK_BYTES : REHYDRATE_MIN_FREE_DISK_BYTES;
      if (typeof fs.statfs === "function") {
        try {
          const stfs = await fs.statfs(this.#uploadRoot);
          const availBytes = Number(stfs.bavail) * Number(stfs.bsize);
          if (Number.isFinite(availBytes) && availBytes - this.#inflightDiskWriteBytes < expectedBytes + minFreeFloor) {
            throw createRelayError(
              "INSUFFICIENT_STORAGE",
              "Insufficient free disk space on host computer to cache outbound attachment"
            );
          }
        } catch (statErr) {
          if (statErr?.code === "INSUFFICIENT_STORAGE") throw statErr;
        }
      }
      reservedWriteBytes = expectedBytes;
      this.#inflightDiskWriteBytes += reservedWriteBytes;

      tmpPath = path.join(this.#uploadRoot, `${fileId}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
      normTmp = normFsPath(tmpPath);
      this.#activeTempPaths.add(normTmp);

      const { copiedBytes, sha256: actualSha, headSha256 } = await copyFileHandleToTmpWithSha256({
        handle,
        tmpPath,
        expectedBytes,
        overflowErrorFactory: () =>
          createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment grew during read: ${safeName}`),
      });

      if (copiedBytes !== expectedBytes || actualSha !== expectedSha) {
        throw createRelayError("ATTACHMENT_VERIFY_FAILED", `Attachment SHA-256 mismatch for ${safeName}`);
      }

      const nowMs = Date.now();
      let effectivePinUntilMs =
        Number.isFinite(Number(pinUntilMs)) && Number(pinUntilMs) > 0
          ? Math.floor(Number(pinUntilMs))
          : expectedBytes > this.regularCutoffBytes
            ? nowMs + REHYDRATE_PIN_MS
            : 0;
      if (isTransientOrManaged && Number.isFinite(Number(uniqueCopyPinMs)) && Number(uniqueCopyPinMs) > 0) {
        // Non-rehydratable unique copies (cleanup_after_accepted / %TEMP% / source_kind="temp")
        // receive extended SQLite-persisted LRU protection (default 24h) so mobile/desktop clients
        // can reliably fetch them even after the source temp file is deleted by communication-core.
        effectivePinUntilMs = Math.max(effectivePinUntilMs, nowMs + Math.floor(Number(uniqueCopyPinMs)));
      }
      const stored = await this.commitStoredFile({
        fileId,
        safeName,
        tmpPath,
        bytes: copiedBytes,
        sha256: actualSha,
        pinUntilMs: effectivePinUntilMs,
        explicitMime,
      });
      tmpPath = null;

      let originIndexed = false;
      if (!isTransientOrManaged) {
        try {
          if (!this.#pool.ringStore?.isClosed) {
            this.#pool.ringStore.upsertFileOriginRef(
              {
                file_id: stored.file_id,
                origin_path: realStaged,
                name: stored.name,
                mime_type: stored.mime_type,
                bytes: stored.bytes,
                sha256: stored.sha256,
                head_sha256: headSha256,
                created_at_ms: stored.created_at_ms ?? nowMs,
              },
              { maxEntries: this.#maxFileOriginRefs }
            );
            originIndexed = true;
          }
        } catch {
          // Non-fatal: cached copy in uploads/ is already durably stored
        }
      }
      return {
        ...stored,
        storage_mode: "cached",
        origin_indexed: originIndexed,
        pin_until_ms: effectivePinUntilMs,
      };
    } catch (err) {
      if (tmpPath) await fs.unlink(tmpPath).catch(() => {});
      if (err?.code === "ENOSPC" || err?.code === "EDQUOT") {
        throw createRelayError(
          "INSUFFICIENT_STORAGE",
          "Insufficient free disk space on host computer to cache outbound attachment"
        );
      }
      throw err;
    } finally {
      if (reservedWriteBytes > 0) {
        this.#inflightDiskWriteBytes = Math.max(0, this.#inflightDiskWriteBytes - reservedWriteBytes);
      }
      if (normTmp) this.#activeTempPaths.delete(normTmp);
      if (handle) await handle.close().catch(() => {});
    }
  }

  async #isManagedRootPath(realPath) {
    const managedRoots = [
      this.#uploadRoot,
      this.#transferRoot,
      this.#chatThumbsRoot,
      this.#bundleCacheRoot,
      this.#bundleWorkDir,
      ...this.#extraManagedRoots,
    ].filter(Boolean);
    for (const root of managedRoots) {
      const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
      if (isPathInsideRoot(realRoot, realPath)) return true;
    }
    return false;
  }

  async #isTransientOrManagedOriginPath(realPath) {
    if (await this.#isManagedRootPath(realPath)) return true;
    const normSegs = realPath
      .replace(/\\/g, "/")
      .split("/")
      .map((s) => s.toLowerCase())
      .filter(Boolean);
    for (let i = 0; i + 2 < normSegs.length; i += 1) {
      if (
        normSegs[i] === ".gemini" &&
        normSegs[i + 1] === "communication-core" &&
        (normSegs[i + 2] === "staging" ||
          normSegs[i + 2] === "staged" ||
          normSegs[i + 2] === "tmp" ||
          normSegs[i + 2] === "temp" ||
          normSegs[i + 2] === "outbound-staging" ||
          normSegs[i + 2] === "inbound-staging" ||
          normSegs[i + 2] === "cache")
      ) {
        return true;
      }
    }
    if (!this.#skipTempOriginRefs) return false;
    const rawTempRoots = this.#tempOriginRoots ?? [os.tmpdir(), process.env.TEMP, process.env.TMP];
    const seen = new Set();
    for (const candidate of rawTempRoots) {
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const realTemp = await fs.realpath(candidate).catch(() => path.resolve(candidate));
      const key = normFsPath(realTemp);
      if (seen.has(key)) continue;
      seen.add(key);
      if (isPathInsideRoot(realTemp, realPath)) return true;
    }
    return false;
  }

  getFileOriginRef(fileId) {
    if (this.#pool.ringStore?.isClosed) return null;
    return this.#pool.ringStore.getFileOriginRef(fileId);
  }

  /**
   * Attempts on-demand, security-verified rehydration of an evicted/cleared AI-sent attachment
   * from its persisted host origin path in `file_origin_refs`.
   * Single-flight per `file_id`, strict Plan 16 blacklist + BigInt dev/ino/nlink===1 + ancestor-symlink
   * + SHA-256 check, zero-gap pin handoff (`pinOnSuccess`), and never leaks host absolute paths.
   */
  async rehydrateFromOrigin(fileId, { pinOnSuccess = false, pinMs = REHYDRATE_PIN_MS } = {}) {
    const fid = String(fileId ?? "").trim();
    if (!FILE_ID_RE.test(fid)) return { ok: false, reason: "NO_ORIGIN_REF" };
    if (this.#closed || this.#pool.ringStore?.isClosed || this.#pool.isTransferFileTombstoned(fid)) {
      return { ok: false, reason: "NO_ORIGIN_REF" };
    }

    const existing = this.#uploadedFiles.get(fid);
    if (existing) {
      const st = await fs.stat(existing.filePath).catch(() => null);
      if (st && st.isFile()) {
        if (pinOnSuccess) this.pinUpload(fid);
        return { ok: true, meta: existing, rehydrated: false };
      }
      this.dropStaleUpload(fid);
    }

    const ref = this.#pool.ringStore.getFileOriginRef(fid);
    if (!ref) return { ok: false, reason: "NO_ORIGIN_REF" };

    const effectivePinMs =
      Number.isFinite(Number(pinMs)) && Number(pinMs) > 0 ? Math.floor(Number(pinMs)) : REHYDRATE_PIN_MS;
    let entry = this.#inflightRehydrates.get(fid);
    if (!entry) {
      entry = { promise: null, waiters: 0, shieldPinned: false };
      entry.promise = this.#rehydrateFromOriginInternal(fid, ref, {
        pinMs: effectivePinMs,
        onCommitShieldPin: () => {
          this.pinUpload(fid);
          entry.shieldPinned = true;
        },
        onCommitShieldRollback: () => {
          if (entry.shieldPinned) {
            entry.shieldPinned = false;
            this.unpinUpload(fid);
          }
        },
      });
      this.#inflightRehydrates.set(fid, entry);
    }

    entry.waiters += 1;
    try {
      const res = await entry.promise;
      if (pinOnSuccess && res?.ok && res.meta) {
        this.pinUpload(fid);
      }
      return res;
    } finally {
      entry.waiters -= 1;
      if (entry.waiters <= 0) {
        if (this.#inflightRehydrates.get(fid) === entry) {
          this.#inflightRehydrates.delete(fid);
        }
        if (entry.shieldPinned) {
          entry.shieldPinned = false;
          this.unpinUpload(fid);
        }
      }
    }
  }

  async #openAndVerifyOriginHandle(originPath, expectedBytes) {
    let rawLinkStat;
    let realOrigin;
    try {
      rawLinkStat = await fs.lstat(originPath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        return {
          ok: false,
          reason: "ORIGIN_FILE_MISSING",
          code: "ORIGIN_FILE_MISSING",
          status: 404,
          message: "Original file on host computer has been moved or deleted",
        };
      }
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer is not accessible",
      };
    }

    if (rawLinkStat.isSymbolicLink() || !rawLinkStat.isFile()) {
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer failed regular-file security verification",
      };
    }

    try {
      realOrigin = await fs.realpath(originPath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        return {
          ok: false,
          reason: "ORIGIN_FILE_MISSING",
          code: "ORIGIN_FILE_MISSING",
          status: 404,
          message: "Original file on host computer has been moved or deleted",
        };
      }
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer failed security verification",
      };
    }

    // Block post-hoc ancestor directory symlink/junction redirection
    if (normFsPath(realOrigin) !== normFsPath(originPath)) {
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file directory path changed via symbolic link or junction",
      };
    }

    if (
      !isCleanLocalAbsolutePath(realOrigin) ||
      isSensitiveAttachmentPath(realOrigin) ||
      (await this.#isManagedRootPath(realOrigin))
    ) {
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer blocked by sensitive path policy",
      };
    }

    if (Array.isArray(this.#allowedStagedRoots) && this.#allowedStagedRoots.length > 0) {
      let rootAllowed = false;
      for (const root of this.#allowedStagedRoots) {
        const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
        if (isPathInsideRoot(realRoot, realOrigin)) {
          rootAllowed = true;
          break;
        }
      }
      if (!rootAllowed) {
        return {
          ok: false,
          reason: "ORIGIN_FILE_FORBIDDEN",
          code: "ORIGIN_FILE_FORBIDDEN",
          status: 403,
          message: "Original file on host computer is outside allowed directories",
        };
      }
    }

    const openFlags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0);
    let handle = null;
    try {
      handle = await fs.open(realOrigin, openFlags);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        return {
          ok: false,
          reason: "ORIGIN_FILE_MISSING",
          code: "ORIGIN_FILE_MISSING",
          status: 404,
          message: "Original file on host computer has been moved or deleted",
        };
      }
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer failed security verification",
      };
    }

    let openedStat;
    let linkStat;
    try {
      [openedStat, linkStat] = await Promise.all([
        handle.stat({ bigint: true }),
        fs.lstat(realOrigin, { bigint: true }),
      ]);
    } catch (err) {
      await handle.close().catch(() => {});
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        return {
          ok: false,
          reason: "ORIGIN_FILE_MISSING",
          code: "ORIGIN_FILE_MISSING",
          status: 404,
          message: "Original file on host computer has been moved or deleted",
        };
      }
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer failed identity verification",
      };
    }

    if (
      !openedStat.isFile() ||
      !linkStat.isFile() ||
      linkStat.isSymbolicLink() ||
      openedStat.dev !== linkStat.dev ||
      openedStat.ino !== linkStat.ino ||
      (typeof openedStat.nlink === "bigint" && openedStat.nlink !== 1n)
    ) {
      await handle.close().catch(() => {});
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer failed identity/hardlink verification",
      };
    }

    if (openedStat.size > BigInt(this.#maxStagedAttachmentBytes) || openedStat.size !== BigInt(expectedBytes)) {
      await handle.close().catch(() => {});
      return {
        ok: false,
        reason: "ORIGIN_FILE_MODIFIED",
        code: "ORIGIN_FILE_MODIFIED",
        status: 409,
        message: "Original file on host computer has been modified since it was sent",
      };
    }

    return { ok: true, handle, realOrigin, openedStat };
  }

  /**
   * Security-verified sub-50ms metadata/first-byte probe for uncached oversized `file_origin_refs` entries.
   * Used exclusively by `POST /api/v1/files/:id/export-bundle` for:
   * - Un-ranged `413 FILE_TOO_LARGE_USE_RANGE` discovery without blocking on multi-GiB staging, and
   * - Mobile 5G `range_offset=0, range_length=1` player probes (verifies full Phase 1 guards + 64 KiB `head_sha256`
   *   before exposing byte 0, while triggering background single-flight full-SHA-256 rehydration).
   */
  async probeOriginFastMetadata(fileId, { needFirstByte = false } = {}) {
    const fid = String(fileId ?? "").trim();
    if (!FILE_ID_RE.test(fid)) return { ok: false, reason: "NO_ORIGIN_REF" };
    if (this.#pool.ringStore?.isClosed || this.#pool.isTransferFileTombstoned(fid)) {
      return { ok: false, reason: "NO_ORIGIN_REF" };
    }
    const ref = this.#pool.ringStore.getFileOriginRef(fid);
    if (!ref) return { ok: false, reason: "NO_ORIGIN_REF" };

    const originPath = typeof ref.origin_path === "string" ? ref.origin_path.trim() : "";
    const expectedBytes = Number(ref.bytes);
    const expectedSha = typeof ref.sha256 === "string" ? ref.sha256.trim().toLowerCase() : "";
    const expectedHeadSha = typeof ref.head_sha256 === "string" ? ref.head_sha256.trim().toLowerCase() : "";

    if (
      !originPath ||
      originPath !== ref.origin_path ||
      !isCleanLocalAbsolutePath(originPath) ||
      isSensitiveAttachmentPath(originPath) ||
      !Number.isSafeInteger(expectedBytes) ||
      expectedBytes <= 0 ||
      !SHA256_HEX_RE.test(expectedSha)
    ) {
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer failed security verification",
      };
    }
    if (expectedBytes > this.#maxStagedAttachmentBytes) {
      return {
        ok: false,
        reason: "ORIGIN_FILE_MODIFIED",
        code: "ORIGIN_FILE_MODIFIED",
        status: 409,
        message: "Original file exceeds host staged attachment size limit",
      };
    }
    if (needFirstByte && !SHA256_HEX_RE.test(expectedHeadSha)) {
      return { ok: false, reason: "NO_HEAD_SHA256" };
    }

    const verified = await this.#openAndVerifyOriginHandle(originPath, expectedBytes);
    if (!verified.ok) return verified;

    const { handle } = verified;
    try {
      let firstByte = null;
      if (needFirstByte || SHA256_HEX_RE.test(expectedHeadSha)) {
        const headLen = Math.min(ORIGIN_HEAD_DIGEST_BYTES, expectedBytes);
        const headBuf = Buffer.allocUnsafe(headLen);
        let readPos = 0;
        while (readPos < headLen) {
          const { bytesRead } = await handle.read(headBuf, readPos, headLen - readPos, readPos);
          if (bytesRead <= 0) break;
          readPos += bytesRead;
        }
        if (readPos !== headLen) {
          return {
            ok: false,
            reason: "ORIGIN_FILE_MODIFIED",
            code: "ORIGIN_FILE_MODIFIED",
            status: 409,
            message: "Original file on host computer has been modified since it was sent",
          };
        }
        if (SHA256_HEX_RE.test(expectedHeadSha)) {
          const actualHeadSha = crypto.createHash("sha256").update(headBuf).digest("hex");
          if (actualHeadSha !== expectedHeadSha) {
            return {
              ok: false,
              reason: "ORIGIN_FILE_MODIFIED",
              code: "ORIGIN_FILE_MODIFIED",
              status: 409,
              message: "Original file on host computer has been modified since it was sent",
            };
          }
        }
        if (needFirstByte) {
          firstByte = Buffer.from(headBuf.subarray(0, 1));
        }
      }
      return { ok: true, ref, firstByte };
    } catch {
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer could not be read",
      };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async #rehydrateFromOriginInternal(
    fileId,
    ref,
    { pinMs = REHYDRATE_PIN_MS, onCommitShieldPin = null, onCommitShieldRollback = null } = {}
  ) {
    if (this.#closed) return { ok: false, reason: "NO_ORIGIN_REF" };
    const originPath = typeof ref.origin_path === "string" ? ref.origin_path.trim() : "";
    const expectedBytes = Number(ref.bytes);
    const expectedSha = typeof ref.sha256 === "string" ? ref.sha256.trim().toLowerCase() : "";

    if (
      !originPath ||
      originPath !== ref.origin_path ||
      !isCleanLocalAbsolutePath(originPath) ||
      isSensitiveAttachmentPath(originPath) ||
      !Number.isSafeInteger(expectedBytes) ||
      expectedBytes <= 0 ||
      !SHA256_HEX_RE.test(expectedSha)
    ) {
      return {
        ok: false,
        reason: "ORIGIN_FILE_FORBIDDEN",
        code: "ORIGIN_FILE_FORBIDDEN",
        status: 403,
        message: "Original file on host computer failed security verification",
      };
    }

    if (expectedBytes > this.#maxStagedAttachmentBytes) {
      return {
        ok: false,
        reason: "ORIGIN_FILE_MODIFIED",
        code: "ORIGIN_FILE_MODIFIED",
        status: 409,
        message: "Original file exceeds host staged attachment size limit",
      };
    }

    if (this.#activeRehydrates >= MAX_CONCURRENT_REHYDRATES) {
      throw createRelayError("EXPORT_BUSY", "Too many concurrent origin file rehydrations");
    }

    this.#activeRehydrates += 1;
    let handle = null;
    let tmpPath = null;
    let normTmp = null;
    let reservedWriteBytes = 0;
    try {
      // Phase 1: Origin file inspection & strict security verification
      const verified = await this.#openAndVerifyOriginHandle(originPath, expectedBytes);
      if (!verified.ok) {
        return verified;
      }
      handle = verified.handle;
      const realOrigin = verified.realOrigin;

      // Phase 2: Local cache staging & atomic commit (strictly sanitized error boundary; never leak host paths)
      try {
        await fs.mkdir(this.#uploadRoot, { recursive: true });
      } catch (err) {
        if (err?.code === "ENOSPC" || err?.code === "EDQUOT") {
          throw createRelayError(
            "INSUFFICIENT_STORAGE",
            "Insufficient free disk space on host computer to rehydrate original file"
          );
        }
        throw createRelayError("ORIGIN_REHYDRATE_FAILED", "Failed to prepare host cache directory for file rehydration");
      }

      const minFreeFloor =
        expectedBytes > this.regularCutoffBytes ? CHUNKED_MIN_FREE_DISK_BYTES : REHYDRATE_MIN_FREE_DISK_BYTES;
      if (typeof fs.statfs === "function") {
        try {
          const stfs = await fs.statfs(this.#uploadRoot);
          const availBytes = Number(stfs.bavail) * Number(stfs.bsize);
          if (Number.isFinite(availBytes) && availBytes - this.#inflightDiskWriteBytes < expectedBytes + minFreeFloor) {
            throw createRelayError(
              "INSUFFICIENT_STORAGE",
              "Insufficient free disk space on host computer to rehydrate original file"
            );
          }
        } catch (statErr) {
          if (statErr?.code === "INSUFFICIENT_STORAGE") throw statErr;
        }
      }
      reservedWriteBytes = expectedBytes;
      this.#inflightDiskWriteBytes += reservedWriteBytes;

      tmpPath = path.join(
        this.#uploadRoot,
        `${fileId}.rehyd.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
      );
      normTmp = normFsPath(tmpPath);
      this.#activeTempPaths.add(normTmp);

      let copyRes;
      try {
        copyRes = await copyFileHandleToTmpWithSha256({
          handle,
          tmpPath,
          expectedBytes,
          signal: this.#closeAbortController.signal,
          overflowErrorFactory: () =>
            createRelayError("ORIGIN_FILE_MODIFIED", "Original file grew during rehydration"),
        });
      } catch (copyErr) {
        await fs.unlink(tmpPath).catch(() => {});
        tmpPath = null;
        if (copyErr?.code === "MEDIA_STORE_CLOSED" || copyErr?._copyPhase === "aborted" || this.#closed) {
          return { ok: false, reason: "NO_ORIGIN_REF" };
        }
        if (copyErr?.code === "ORIGIN_FILE_MODIFIED" || copyErr?._copyPhase === "overflow") {
          return {
            ok: false,
            reason: "ORIGIN_FILE_MODIFIED",
            code: "ORIGIN_FILE_MODIFIED",
            status: 409,
            message: "Original file on host computer has been modified since it was sent",
          };
        }
        if (copyErr?._copyPhase === "read") {
          if (copyErr?.code === "ENOENT" || copyErr?.code === "ENOTDIR") {
            return {
              ok: false,
              reason: "ORIGIN_FILE_MISSING",
              code: "ORIGIN_FILE_MISSING",
              status: 404,
              message: "Original file on host computer has been moved or deleted",
            };
          }
          return {
            ok: false,
            reason: "ORIGIN_FILE_FORBIDDEN",
            code: "ORIGIN_FILE_FORBIDDEN",
            status: 403,
            message: "Original file on host computer could not be read",
          };
        }
        if (copyErr?.code === "ENOSPC" || copyErr?.code === "EDQUOT") {
          throw createRelayError(
            "INSUFFICIENT_STORAGE",
            "Insufficient free disk space on host computer to rehydrate original file"
          );
        }
        throw createRelayError("ORIGIN_REHYDRATE_FAILED", "Failed to write rehydrated file into host cache");
      }

      const { copiedBytes, sha256: actualSha } = copyRes;
      if (copiedBytes !== expectedBytes || actualSha !== expectedSha) {
        await fs.unlink(tmpPath).catch(() => {});
        tmpPath = null;
        return {
          ok: false,
          reason: "ORIGIN_FILE_MODIFIED",
          code: "ORIGIN_FILE_MODIFIED",
          status: 409,
          message: "Original file on host computer has been modified since it was sent",
        };
      }

      if (this.#closed || this.#pool.ringStore?.isClosed || this.#pool.isTransferFileTombstoned(fileId)) {
        await fs.unlink(tmpPath).catch(() => {});
        tmpPath = null;
        return { ok: false, reason: "NO_ORIGIN_REF" };
      }

      const safeName = sanitizeSafeFileName(ref.name || path.basename(realOrigin), "attachment.bin");
      const effectivePinMs =
        Number.isFinite(Number(pinMs)) && Number(pinMs) > 0 ? Math.floor(Number(pinMs)) : REHYDRATE_PIN_MS;
      onCommitShieldPin?.();
      try {
        await this.commitStoredFile({
          fileId,
          safeName,
          tmpPath,
          bytes: copiedBytes,
          sha256: actualSha,
          pinUntilMs: Date.now() + effectivePinMs,
          explicitMime: typeof ref.mime_type === "string" && ref.mime_type ? ref.mime_type : null,
          scope: "upload",
          createdAtMs: ref.created_at_ms,
          unlinkTmpOnRenameError: false,
        });
        tmpPath = null; // Moved atomically into uploadRoot
      } catch (commitErr) {
        onCommitShieldRollback?.();
        if (tmpPath) {
          await fs.unlink(tmpPath).catch(() => {});
          tmpPath = null;
        }
        if (commitErr?.code === "ENOSPC" || commitErr?.code === "EDQUOT") {
          throw createRelayError(
            "INSUFFICIENT_STORAGE",
            "Insufficient free disk space on host computer to rehydrate original file"
          );
        }
        throw createRelayError("ORIGIN_REHYDRATE_FAILED", "Failed to commit rehydrated file into host cache");
      }

      try {
        if (!this.#pool.ringStore?.isClosed) {
          this.#pool.ringStore.touchFileOriginRefRehydrated(fileId, Date.now());
        }
      } catch {}

      const hydratedMeta = this.getUploadedFile(fileId);
      if (!hydratedMeta) {
        onCommitShieldRollback?.();
        return { ok: false, reason: "NO_ORIGIN_REF" };
      }
      return { ok: true, meta: hydratedMeta, rehydrated: true };
    } catch (err) {
      if (tmpPath) await fs.unlink(tmpPath).catch(() => {});
      if (
        err?.code === "INSUFFICIENT_STORAGE" ||
        err?.code === "EXPORT_BUSY" ||
        err?.code === "ORIGIN_REHYDRATE_FAILED"
      ) {
        throw err;
      }
      throw createRelayError("ORIGIN_REHYDRATE_FAILED", "Failed to rehydrate original file on host computer");
    } finally {
      if (reservedWriteBytes > 0) {
        this.#inflightDiskWriteBytes = Math.max(0, this.#inflightDiskWriteBytes - reservedWriteBytes);
      }
      if (normTmp) this.#activeTempPaths.delete(normTmp);
      if (handle) await handle.close().catch(() => {});
      this.#activeRehydrates = Math.max(0, this.#activeRehydrates - 1);
    }
  }

  async ensureBundleExtracted(bundleId, preferredNodeId = null) {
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
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
        await fs.rename(tmpDir, outDir);
        const stats = await getDirectoryBytes(outDir);
        const now = Date.now();
        this.#bundleCacheMeta.set(safeKey, { dir: outDir, bytes: stats.bytes, lastUsedMs: now });
        this.#pool.ringStore.upsertBundleCacheEntry(safeKey, outDir, stats.bytes, now);
        this.pinBundle(safeKey);
        try {
          await this.#enforceBundleCacheBudget();
        } finally {
          this.unpinBundle(safeKey);
        }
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

  async stageFilesForCoreUpload(files, { isRemote = false } = {}) {
    if (!Array.isArray(files) || files.length === 0) {
      return { stagedFiles: [], skippedNotes: [], cleanup: async () => {} };
    }
    const stagedFiles = [];
    const skippedNotes = [];
    const tempStagePaths = [];
    let remoteTotalBytes = 0;

    const cleanup = async () => {
      for (const p of tempStagePaths) {
        this.#activeTempPaths.delete(normFsPath(p));
        await fs.unlink(p).catch(() => {});
      }
    };

    try {
      await fs.mkdir(this.#uploadRoot, { recursive: true });
      for (const f of files) {
        if (!f?.filePath) continue;
        const size = Number(f.bytes ?? 0) || (await fs.stat(f.filePath).catch(() => null))?.size || 0;
        if (isRemote) {
          if (stagedFiles.length >= CORE_REMOTE_MAX_ATTACHMENTS) {
            skippedNotes.push(`${f.name}（超出跨机单条 16 件附件上限，仅保留元数据）`);
            continue;
          }
          if (size <= 0) {
            skippedNotes.push(`${f.name}（空文件跳过跨机直传）`);
            continue;
          }
          if (size > CORE_REMOTE_MAX_SINGLE_ATTACHMENT_BYTES) {
            const refMeta = [
              f.file_id ? `file_id=${f.file_id}` : null,
              this.#pool?.machineId ? `source_machine=${this.#pool.machineId}` : null,
              f.sha256 ? `sha256=${f.sha256}` : null,
            ]
              .filter(Boolean)
              .join(", ");
            skippedNotes.push(
              `${f.name}（${(size / (1024 * 1024)).toFixed(1)} MiB 超出跨机 15 MiB 附件上限，已保留元数据${refMeta ? `：${refMeta}` : ""}）`
            );
            continue;
          }
          if (remoteTotalBytes + size > CORE_REMOTE_MAX_TOTAL_ATTACHMENT_BYTES) {
            skippedNotes.push(`${f.name}（超出跨机总附件 15.5 MiB 上限，已保留元数据）`);
            continue;
          }
          if (CORE_SENSITIVE_FILE_RE.test(f.name)) {
            skippedNotes.push(`${f.name}（命中敏感后缀保护，跳过跨机附件直传，仅保留元数据）`);
            continue;
          }
          remoteTotalBytes += size;
        }

        if (isPathInsideRoot(this.#uploadRoot, f.filePath)) {
          stagedFiles.push(f);
          continue;
        }
        const ext = safeStorageExtension(f.name);
        const stagePath = path.join(
          this.#uploadRoot,
          `corestage_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}.tmp.${process.pid}${ext}`
        );
        this.#activeTempPaths.add(normFsPath(stagePath));
        tempStagePaths.push(stagePath);
        try {
          await fs.link(f.filePath, stagePath);
        } catch {
          await fs.copyFile(f.filePath, stagePath);
        }
        stagedFiles.push({ ...f, filePath: stagePath });
      }
      return { stagedFiles, skippedNotes, cleanup };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  #isImageUploadItem(item) {
    return String(item?.mime_type || "").trim().toLowerCase().startsWith("image/");
  }

  #isOlderImageEligible(item, nowMs, minAgeMs) {
    if (!this.#isImageUploadItem(item)) return false;
    if ((this.#pinnedUploadCounts.get(item.file_id) ?? 0) > 0) return false;
    if ((item.pinUntilMs ?? 0) > nowMs) return false;
    const refTs = Math.max(Number(item.created_at_ms ?? 0), Number(item.lastUsedMs ?? 0));
    return minAgeMs === 0 || nowMs - refTs >= minAgeMs;
  }

  async getStorageStats() {
    const [uploadStats, transferStats, chatThumbsStats, bundleCacheStats] = await Promise.all([
      getDirectoryBytes(this.#uploadRoot),
      getDirectoryBytes(this.#transferRoot),
      getDirectoryBytes(this.#chatThumbsRoot),
      getDirectoryBytes(this.#bundleCacheRoot),
    ]);
    let uploadTracked = 0;
    let uploadRegularBytes = 0;
    let uploadOversizedBytes = 0;
    let uploadRegularTracked = 0;
    let uploadOversizedTracked = 0;
    let uploadImagesItems = 0;
    let uploadImagesBytes = 0;
    let uploadOlderImages24hItems = 0;
    let uploadOlderImages24hBytes = 0;
    let transferTracked = 0;
    let transferRegularBytes = 0;
    let transferOversizedBytes = 0;
    let transferRegularTracked = 0;
    let transferOversizedTracked = 0;
    const cutoff = this.regularCutoffBytes;
    const nowMs = Date.now();
    for (const item of this.#uploadedFiles.values()) {
      const isOversized = item.bytes > cutoff;
      if (normalizeUploadScope(item.scope) === "transfer") {
        transferTracked += 1;
        if (isOversized) {
          transferOversizedTracked += 1;
          transferOversizedBytes += item.bytes;
        } else {
          transferRegularTracked += 1;
          transferRegularBytes += item.bytes;
        }
      } else {
        uploadTracked += 1;
        if (isOversized) {
          uploadOversizedTracked += 1;
          uploadOversizedBytes += item.bytes;
        } else {
          uploadRegularTracked += 1;
          uploadRegularBytes += item.bytes;
        }
        if (this.#isImageUploadItem(item)) {
          uploadImagesItems += 1;
          uploadImagesBytes += item.bytes;
          if (this.#isOlderImageEligible(item, nowMs, DEFAULT_OLDER_IMAGES_MIN_AGE_MS)) {
            uploadOlderImages24hItems += 1;
            uploadOlderImages24hBytes += item.bytes;
          }
        }
      }
    }
    const originRefsCount = this.#pool.ringStore?.isClosed ? 0 : this.#pool.ringStore.countFileOriginRefs();
    return {
      ring_store: this.#pool.ringStore.getStats(),
      uploads_cache: {
        ...uploadStats,
        budget_bytes: this.#uploadCacheBudgetBytes,
        oversized_budget_bytes: this.resolveOversizedBudgetBytes("upload"),
        regular_cutoff_bytes: cutoff,
        regular_bytes: uploadRegularBytes,
        oversized_bytes: uploadOversizedBytes,
        tracked_items: uploadTracked,
        regular_tracked_items: uploadRegularTracked,
        oversized_tracked_items: uploadOversizedTracked,
        images_items: uploadImagesItems,
        images_bytes: uploadImagesBytes,
        older_images_24h_items: uploadOlderImages24hItems,
        older_images_24h_bytes: uploadOlderImages24hBytes,
      },
      transfer_store: {
        ...transferStats,
        budget_bytes: this.#transferBudgetBytes,
        oversized_budget_bytes: this.resolveOversizedBudgetBytes("transfer"),
        regular_cutoff_bytes: cutoff,
        regular_bytes: transferRegularBytes,
        oversized_bytes: transferOversizedBytes,
        tracked_items: transferTracked,
        regular_tracked_items: transferRegularTracked,
        oversized_tracked_items: transferOversizedTracked,
      },
      chat_thumbs: { ...chatThumbsStats, budget_bytes: this.#chatThumbsBudgetBytes, tracked_items: this.#chatThumbs.size },
      bundle_preview_cache: {
        ...bundleCacheStats,
        budget_bytes: this.#bundleCacheBudgetBytes,
        tracked_items: this.#bundleCacheMeta.size,
      },
      origin_refs: {
        tracked_items: originRefsCount,
        max_items: this.#maxFileOriginRefs,
      },
    };
  }

  async clearCache({ clearUploads = false, clearUploadsMode = null, minAgeMs = null } = {}) {
    let effectiveMode;
    if (clearUploadsMode !== null && clearUploadsMode !== undefined) {
      if (typeof clearUploadsMode !== "string") {
        throw createRelayError(
          "INVALID_PARAMS",
          "clear_uploads_mode must be one of: none, older_images, all_uploads"
        );
      }
      const normalized = clearUploadsMode.trim().toLowerCase();
      if (!ALLOWED_CLEAR_UPLOADS_MODES.has(normalized)) {
        const safePreview = clearUploadsMode.slice(0, 64);
        throw createRelayError(
          "INVALID_PARAMS",
          `Invalid clear_uploads_mode "${safePreview}" (allowed: none, older_images, all_uploads)`
        );
      }
      effectiveMode = normalized;
    } else {
      effectiveMode = clearUploads ? "all_uploads" : "none";
    }

    let effectiveMinAgeMs = DEFAULT_OLDER_IMAGES_MIN_AGE_MS;
    if (minAgeMs !== null && minAgeMs !== undefined) {
      let parsed = NaN;
      if (typeof minAgeMs === "number") {
        if (!Number.isSafeInteger(minAgeMs)) {
          throw createRelayError("INVALID_PARAMS", "min_age_ms must be an integer in [0, 31536000000]");
        }
        parsed = minAgeMs;
      } else if (typeof minAgeMs === "string") {
        const trimmed = minAgeMs.trim();
        if (!/^\d{1,12}$/.test(trimmed)) {
          throw createRelayError("INVALID_PARAMS", "min_age_ms must be an integer in [0, 31536000000]");
        }
        parsed = Number(trimmed);
      } else {
        throw createRelayError("INVALID_PARAMS", "min_age_ms must be an integer in [0, 31536000000]");
      }
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_CLEAR_UPLOADS_MIN_AGE_MS) {
        throw createRelayError("INVALID_PARAMS", "min_age_ms must be an integer in [0, 31536000000]");
      }
      effectiveMinAgeMs = parsed;
    }

    let clearedBytes = 0;
    let clearedUploadItems = 0;
    let clearedUploadBytes = 0;
    let keptUploadItems = 0;
    const pinnedPaths = new Set();
    const accountedDeletedPaths = new Set();

    await this.#runSerializedBudget("upload:upload", async () => {
      const nowMs = Date.now();
      for (const [fid, item] of [...this.#uploadedFiles.entries()]) {
        if (normalizeUploadScope(item.scope) === "transfer") continue;
        if (effectiveMode === "none") {
          keptUploadItems += 1;
          continue;
        }
        if ((this.#pinnedUploadCounts.get(fid) ?? 0) > 0) {
          pinnedPaths.add(normFsPath(item.filePath));
          keptUploadItems += 1;
          continue;
        }
        if (effectiveMode === "older_images" && !this.#isOlderImageEligible(item, nowMs, effectiveMinAgeMs)) {
          keptUploadItems += 1;
          continue;
        }
        clearedBytes += item.bytes;
        clearedUploadBytes += item.bytes;
        clearedUploadItems += 1;
        accountedDeletedPaths.add(normFsPath(item.filePath));
        this.#uploadedFiles.delete(fid);
        this.#pool.ringStore.deleteUploadCacheEntry(fid);
        await fs.unlink(item.filePath).catch(() => {});
      }

      const diskUploads = await fs.readdir(this.#uploadRoot, { withFileTypes: true }).catch(() => []);
      for (const ent of diskUploads) {
        const full = path.join(this.#uploadRoot, ent.name);
        const norm = normFsPath(full);
        if (pinnedPaths.has(norm) || this.#isLiveUploadPath(norm)) continue;
        if ((this.#activeUploads > 0 || this.#activeRehydrates > 0) && ent.name.includes(".tmp.")) continue;
        const st = await fs.stat(full).catch(() => null);
        if (pinnedPaths.has(norm) || this.#isLiveUploadPath(norm)) continue;
        if (st?.isFile() && !accountedDeletedPaths.has(norm)) clearedBytes += st.size;
        await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }
    });

    // Only sweep inactive leftover `.tmp.` fragments inside transferRoot (never delete tracked transfer items)
    const diskTransfer = await fs.readdir(this.#transferRoot, { withFileTypes: true }).catch(() => []);
    for (const ent of diskTransfer) {
      if (!ent.isFile() || !ent.name.includes(".tmp.")) continue;
      const full = path.join(this.#transferRoot, ent.name);
      const norm = normFsPath(full);
      if (this.#activeTempPaths.has(norm) || this.#activeUploads > 0) continue;
      const st = await fs.stat(full).catch(() => null);
      if (this.#activeTempPaths.has(norm)) continue;
      if (st?.isFile()) clearedBytes += st.size;
      await fs.unlink(full).catch(() => {});
    }

    const diskThumbs = await fs.readdir(this.#chatThumbsRoot, { withFileTypes: true }).catch(() => []);
    for (const ent of diskThumbs) {
      const full = path.join(this.#chatThumbsRoot, ent.name);
      const norm = normFsPath(full);
      if (this.#isLiveThumbPath(norm)) continue;
      if (this.#activeThumbWrites > 0 && ent.name.includes(".tmp.")) continue;
      const st = await fs.stat(full).catch(() => null);
      if (this.#isLiveThumbPath(norm)) continue;
      if (st?.isFile()) clearedBytes += st.size;
      await fs.rm(full, { recursive: true, force: true }).catch(() => {});
    }

    const pinnedDirs = new Set();
    for (const [key, item] of [...this.#bundleCacheMeta.entries()]) {
      if ((this.#pinnedBundleCounts.get(key) ?? 0) > 0) {
        pinnedDirs.add(normFsPath(item.dir));
        continue;
      }
      clearedBytes += item.bytes;
      this.#bundleCacheMeta.delete(key);
      this.#pool.ringStore.deleteBundleCacheEntry(key);
      await fs.rm(item.dir, { recursive: true, force: true }).catch(() => {});
    }

    const liveBundleDirs = new Set(pinnedDirs);
    for (const item of this.#bundleCacheMeta.values()) liveBundleDirs.add(normFsPath(item.dir));
    const diskBundles = await fs.readdir(this.#bundleCacheRoot, { withFileTypes: true }).catch(() => []);
    for (const ent of diskBundles) {
      const full = path.join(this.#bundleCacheRoot, ent.name);
      const norm = normFsPath(full);
      if (liveBundleDirs.has(norm)) continue;
      if (this.#inflightBundleDownloads.size > 0 && (ent.name.includes(".tmp.") || ent.name.endsWith(".v2"))) continue;
      const dirInfo = ent.isDirectory()
        ? await getDirectoryBytes(full)
        : { bytes: (await fs.stat(full).catch(() => null))?.size ?? 0 };
      clearedBytes += dirInfo.bytes;
      await fs.rm(full, { recursive: true, force: true }).catch(() => {});
    }

    const diskWork = await fs.readdir(this.#bundleWorkDir, { withFileTypes: true }).catch(() => []);
    for (const ent of diskWork) {
      if (!ent.isFile() || !/^(?:(?:imp|exp)_.*\.tmp\..*\.cbin(?:\..*\.part)?|probe1b_.*\.tmp\..*\.bin)$/i.test(ent.name)) continue;
      const full = path.join(this.#bundleWorkDir, ent.name);
      if (this.#activeTempPaths.has(normFsPath(full))) continue;
      const st = await fs.stat(full).catch(() => null);
      if (st?.isFile()) clearedBytes += st.size;
      await fs.unlink(full).catch(() => {});
    }

    return {
      cleared_bytes: clearedBytes,
      cleared_uploads: effectiveMode !== "none",
      clear_uploads_mode: effectiveMode,
      cleared_upload_items: clearedUploadItems,
      cleared_upload_bytes: clearedUploadBytes,
      kept_upload_items: keptUploadItems,
      ...(effectiveMode === "older_images" ? { min_age_ms: effectiveMinAgeMs } : {}),
    };
  }
}
