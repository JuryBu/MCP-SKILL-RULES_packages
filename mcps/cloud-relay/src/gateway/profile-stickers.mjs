import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createRelayError } from "../protocol.mjs";
import {
  MAX_PROFILE_AVATAR_BYTES,
  MAX_PROFILE_STICKERS,
  MAX_PROFILE_SYNC_BYTES,
  mapGatewayErrorToStatus,
} from "../catlink-rpc.mjs";
import { CORE_SENSITIVE_FILE_RE, normFsPath, safeDecodeURIComponent } from "./http-utils.mjs";

const execFileAsync = promisify(execFile);

const MAX_BATCH_ADD_ITEMS = 30;
const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB raw input safety cap
// Target ~20 KiB DataURL (~15 KiB raw WebP) so 60 stickers fit cleanly inside the 1 MiB total profile cap
const TARGET_STICKER_DATA_URL_BYTES = 20 * 1024;
const TARGET_STICKER_RAW_BYTES = Math.floor(((TARGET_STICKER_DATA_URL_BYTES - 32) * 3) / 4);
const HARD_STICKER_DATA_URL_BYTES = MAX_PROFILE_AVATAR_BYTES; // 32 KiB single-sticker hard limit
const DATA_URL_IMG_RE = /^data:(image\/(?:webp|png|jpeg|jpg|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const SENSITIVE_DIR_SEGMENT_RE = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|private)(?:[\\/]|$)/i;
const STICKER_POST_RATE_WINDOW_MS = 10_000;
const STICKER_POST_MAX_PER_WINDOW = 10;
const MAX_CONCURRENT_STICKER_BATCHES = 2;
const MAX_BATCH_ENCODE_BUDGET_MS = 30_000;

let activeStickerBatches = 0;
const stickerPostTimestamps = [];

function checkStickerPostRateLimit() {
  const now = Date.now();
  while (stickerPostTimestamps.length > 0 && now - stickerPostTimestamps[0] >= STICKER_POST_RATE_WINDOW_MS) {
    stickerPostTimestamps.shift();
  }
  if (stickerPostTimestamps.length >= STICKER_POST_MAX_PER_WINDOW) return false;
  stickerPostTimestamps.push(now);
  return true;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sanitizeLabel(raw, fallback = "自定义表情") {
  const cleaned = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return cleaned || fallback;
}

function isPathInsideRoot(candidatePath, rootPath) {
  const cand = normFsPath(candidatePath);
  const root = normFsPath(rootPath);
  if (cand === root) return true;
  const sep = path.sep;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return cand.startsWith(prefix);
}

function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: "image/png", ext: ".png" };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mime: "image/gif", ext: ".gif" };
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mime: "image/bmp", ext: ".bmp" };
  }
  return null;
}

/**
 * Counts GIF Graphic Control Extension blocks (0x21 0xF9 0x04) to detect animated GIFs.
 */
function isAnimatedGif(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return false;
  if (!(buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38)) return false;
  let gceCount = 0;
  for (let i = 13; i < buf.length - 3; i += 1) {
    if (buf[i] === 0x21 && buf[i + 1] === 0xf9 && buf[i + 2] === 0x04) {
      gceCount += 1;
      if (gceCount >= 2) return true;
      i += 6;
    }
  }
  return false;
}

function parseStickerDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") return null;
  const m = DATA_URL_IMG_RE.exec(dataUrl.trim());
  if (!m) return null;
  const declaredMime = m[1].toLowerCase() === "image/jpg" ? "image/jpeg" : m[1].toLowerCase();
  const rawBuf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
  if (rawBuf.length === 0) return null;
  const magic = detectImageMagic(rawBuf);
  const mime = magic && magic.mime !== "image/bmp" ? magic.mime : declaredMime;
  const ext = mime === "image/webp" ? ".webp" : mime === "image/png" ? ".png" : mime === "image/gif" ? ".gif" : ".jpg";
  return { mime, ext, buf: rawBuf, sha256: sha256Hex(rawBuf), magic };
}

function resolveFfmpegCandidates(bundleWorkDir = "") {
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
  return "ffmpeg";
}

function isFatalFfmpegError(err) {
  if (!err) return false;
  if (err.code === "ENOENT" || err.code === "EACCES") return true;
  const stderr = String(err.stderr ?? err.message ?? "");
  return /unknown encoder.*libwebp|not recognized|cannot find the file/i.test(stderr);
}

async function compressStickerWithFfmpeg(srcPath, ffmpegBin, tmpDir, { animated = false, deadlineMs = Date.now() + 25_000 } = {}) {
  // For animated GIFs, first try animated WebP preserving motion within the 32 KiB hard cap
  if (animated) {
    const animTiers = [
      { dim: 192, fps: 10, q: 60 },
      { dim: 160, fps: 8, q: 48 },
      { dim: 128, fps: 8, q: 36 },
    ];
    for (const tier of animTiers) {
      if (Date.now() > deadlineMs) break;
      const outPath = path.join(tmpDir, `stka_${tier.dim}_${tier.q}_${crypto.randomBytes(3).toString("hex")}.webp`);
      try {
        await execFileAsync(
          ffmpegBin,
          [
            "-y",
            "-v", "error",
            "-i", srcPath,
            "-vf", `fps=${tier.fps},scale='min(${tier.dim},iw)':'min(${tier.dim},ih)':force_original_aspect_ratio=decrease`,
            "-c:v", "libwebp",
            "-loop", "0",
            "-preset", "default",
            "-quality", String(tier.q),
            "-compression_level", "4",
            outPath,
          ],
          { timeout: Math.max(2_000, Math.min(10_000, deadlineMs - Date.now())), windowsHide: true }
        );
        const buf = await fs.readFile(outPath);
        await fs.unlink(outPath).catch(() => {});
        const dataUrl = `data:image/webp;base64,${buf.toString("base64")}`;
        if (buf.length > 0 && Buffer.byteLength(dataUrl, "utf8") <= HARD_STICKER_DATA_URL_BYTES) {
          return { dataUrl, mime: "image/webp", approxBytes: buf.length, sha256: sha256Hex(buf), animationFlattened: false };
        }
      } catch (err) {
        await fs.unlink(outPath).catch(() => {});
        if (isFatalFfmpegError(err)) return null;
      }
    }
  }

  const tiers = [
    { dim: 320, q: 78, cap: TARGET_STICKER_DATA_URL_BYTES },
    { dim: 256, q: 72, cap: TARGET_STICKER_DATA_URL_BYTES },
    { dim: 224, q: 62, cap: TARGET_STICKER_DATA_URL_BYTES },
    { dim: 192, q: 52, cap: TARGET_STICKER_DATA_URL_BYTES },
    { dim: 160, q: 42, cap: HARD_STICKER_DATA_URL_BYTES },
    { dim: 128, q: 34, cap: HARD_STICKER_DATA_URL_BYTES },
  ];
  for (const tier of tiers) {
    if (Date.now() > deadlineMs) break;
    const outPath = path.join(tmpDir, `stk_${tier.dim}_${tier.q}_${crypto.randomBytes(3).toString("hex")}.webp`);
    try {
      await execFileAsync(
        ffmpegBin,
        [
          "-y",
          "-v", "error",
          "-i", srcPath,
          "-frames:v", "1",
          "-vf", `scale='min(${tier.dim},iw)':'min(${tier.dim},ih)':force_original_aspect_ratio=decrease`,
          "-c:v", "libwebp",
          "-quality", String(tier.q),
          "-compression_level", "5",
          outPath,
        ],
        { timeout: Math.max(2_000, Math.min(10_000, deadlineMs - Date.now())), windowsHide: true }
      );
      const buf = await fs.readFile(outPath);
      await fs.unlink(outPath).catch(() => {});
      const dataUrl = `data:image/webp;base64,${buf.toString("base64")}`;
      if (buf.length > 0 && Buffer.byteLength(dataUrl, "utf8") <= tier.cap) {
        return {
          dataUrl,
          mime: "image/webp",
          approxBytes: buf.length,
          sha256: sha256Hex(buf),
          animationFlattened: Boolean(animated),
        };
      }
    } catch (err) {
      await fs.unlink(outPath).catch(() => {});
      if (isFatalFfmpegError(err)) return null;
    }
  }
  return null;
}

async function compressStickerWithWindowsDotNet(srcPath, tmpDir, { preserveAlpha = false, animated = false, deadlineMs = Date.now() + 12_000 } = {}) {
  if (process.platform !== "win32") return null;
  if (Date.now() > deadlineMs) return null;
  const outPath = path.join(tmpDir, `stk_win_${crypto.randomBytes(4).toString("hex")}.bin`);
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$srcPath = $env:CATLINK_STK_SRC
$dstPath = $env:CATLINK_STK_DST
$targetBytes = [int]$env:CATLINK_STK_TARGET
$hardBytes = [int]$env:CATLINK_STK_HARD
$tryPng = ($env:CATLINK_STK_ALPHA -eq '1')
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
if ($null -eq $codec) { throw 'no_jpeg_codec' }
$bytes = [System.IO.File]::ReadAllBytes($srcPath)
$ms = New-Object System.IO.MemoryStream(,$bytes)
$img = [System.Drawing.Image]::FromStream($ms)
$writtenMime = ''
try {
  $w = $img.Width; $h = $img.Height
  if ($w -le 0 -or $h -le 0) { throw 'bad_dim' }
  if ($tryPng) {
    foreach ($dim in @(256, 192, 160, 128)) {
      $scale = [Math]::Min(1.0, [Math]::Min([double]$dim / [double]$w, [double]$dim / [double]$h))
      $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))
      $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))
      $bmp = New-Object System.Drawing.Bitmap($nw, $nh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $gfx = [System.Drawing.Graphics]::FromImage($bmp)
      $outMs = New-Object System.IO.MemoryStream
      try {
        $gfx.Clear([System.Drawing.Color]::Transparent)
        $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $gfx.DrawImage($img, 0, 0, $nw, $nh)
        $bmp.Save($outMs, [System.Drawing.Imaging.ImageFormat]::Png)
        if ($outMs.Length -gt 0 -and $outMs.Length -le $hardBytes) {
          [System.IO.File]::WriteAllBytes($dstPath, $outMs.ToArray())
          $writtenMime = 'image/png'
          break
        }
      } finally {
        $outMs.Dispose(); $gfx.Dispose(); $bmp.Dispose()
      }
    }
  }
  if (-not $writtenMime) {
    $tiers = @(@(320,80,$targetBytes), @(256,72,$targetBytes), @(224,60,$targetBytes), @(192,50,$targetBytes), @(160,40,$hardBytes), @(128,32,$hardBytes))
    foreach ($tier in $tiers) {
      $dim = [double]$tier[0]; $qual = [long]$tier[1]; $cap = [int]$tier[2]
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
        if ($outMs.Length -gt 0 -and $outMs.Length -le $cap) {
          [System.IO.File]::WriteAllBytes($dstPath, $outMs.ToArray())
          $writtenMime = 'image/jpeg'
          break
        }
      } finally {
        $outMs.Dispose(); $ep.Dispose(); $gfx.Dispose(); $bmp.Dispose()
      }
    }
  }
} finally {
  $img.Dispose(); $ms.Dispose()
}
if (-not $writtenMime) { exit 2 }
Write-Output $writtenMime
`.trim();

  const hardRawBytes = Math.floor(((HARD_STICKER_DATA_URL_BYTES - 32) * 3) / 4);
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      {
        encoding: "utf8",
        timeout: Math.max(2_000, Math.min(12_000, deadlineMs - Date.now())),
        windowsHide: true,
        env: {
          ...process.env,
          CATLINK_STK_SRC: srcPath,
          CATLINK_STK_DST: outPath,
          CATLINK_STK_TARGET: String(TARGET_STICKER_RAW_BYTES),
          CATLINK_STK_HARD: String(hardRawBytes),
          CATLINK_STK_ALPHA: preserveAlpha ? "1" : "0",
        },
      }
    );
    const outMime = String(stdout ?? "").trim() === "image/png" ? "image/png" : "image/jpeg";
    const buf = await fs.readFile(outPath);
    const dataUrl = `data:${outMime};base64,${buf.toString("base64")}`;
    if (buf.length > 0 && Buffer.byteLength(dataUrl, "utf8") <= HARD_STICKER_DATA_URL_BYTES) {
      return {
        dataUrl,
        mime: outMime,
        approxBytes: buf.length,
        sha256: sha256Hex(buf),
        animationFlattened: Boolean(animated),
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    await fs.unlink(outPath).catch(() => {});
  }
}

async function readRawStickerSource({ filePath = "", dataUrl = "", isLocalHttp = false }) {
  if (filePath) {
    if (!isLocalHttp) {
      throw createRelayError("LOOPBACK_ONLY", "Reading local file_path for stickers is restricted to local loopback");
    }
    const resolved = path.resolve(String(filePath));
    const baseName = path.basename(resolved);
    if (CORE_SENSITIVE_FILE_RE.test(baseName) || SENSITIVE_DIR_SEGMENT_RE.test(resolved)) {
      throw createRelayError("STICKER_INVALID", `Refused sensitive file path: ${baseName}`);
    }
    const st = await fs.stat(resolved).catch(() => null);
    if (!st || !st.isFile()) {
      throw createRelayError("FILE_NOT_FOUND", `Sticker image file not found: ${baseName}`);
    }
    if (st.size <= 0) {
      throw createRelayError("STICKER_INVALID", `Sticker image file is empty: ${baseName}`);
    }
    if (st.size > MAX_SOURCE_IMAGE_BYTES) {
      throw createRelayError("PROFILE_TOO_LARGE", `Source image exceeds ${MAX_SOURCE_IMAGE_BYTES} bytes limit: ${baseName}`);
    }
    const rawBuf = await fs.readFile(resolved);
    const magic = detectImageMagic(rawBuf);
    if (!magic) {
      throw createRelayError("STICKER_INVALID", `Unsupported or corrupt image file: ${baseName}`);
    }
    return { rawBuf, magic, baseName, srcPath: resolved, sourceSha256: sha256Hex(rawBuf) };
  }

  if (dataUrl) {
    const parsed = parseStickerDataUrl(dataUrl);
    if (!parsed || !parsed.magic) {
      throw createRelayError("STICKER_INVALID", "Sticker data_url must be a valid base64 image/webp|png|jpeg|gif DataURL");
    }
    if (parsed.buf.length > MAX_SOURCE_IMAGE_BYTES) {
      throw createRelayError("PROFILE_TOO_LARGE", `Sticker data_url exceeds ${MAX_SOURCE_IMAGE_BYTES} bytes limit`);
    }
    return {
      rawBuf: parsed.buf,
      magic: parsed.magic,
      baseName: `inline${parsed.magic.ext}`,
      srcPath: "",
      sourceSha256: parsed.sha256,
    };
  }

  throw createRelayError("STICKER_INVALID", "Each sticker item requires either file_path or data_url");
}

async function encodePreparedSticker({ rawBuf, magic, baseName, srcPath, sourceSha256, bundleWorkDir, deadlineMs }) {
  // Always trust detected magic MIME (never client-declared MIME) and always transcode BMP
  if (magic.mime !== "image/bmp") {
    const directDataUrl = `data:${magic.mime};base64,${rawBuf.toString("base64")}`;
    if (Buffer.byteLength(directDataUrl, "utf8") <= TARGET_STICKER_DATA_URL_BYTES) {
      return {
        dataUrl: directDataUrl,
        mime: magic.mime,
        approxBytes: rawBuf.length,
        sha256: sourceSha256,
        sourceSha256,
        animationFlattened: false,
      };
    }
  }
  const animated = magic.mime === "image/gif" && isAnimatedGif(rawBuf);
  const preserveAlpha = magic.mime === "image/png" || magic.mime === "image/gif";
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-stk-enc-"));
  try {
    let inputPath = srcPath;
    if (!inputPath) {
      inputPath = path.join(tmpDir, `in${magic.ext}`);
      await fs.writeFile(inputPath, rawBuf);
    }
    const ffmpegBin = resolveFfmpegCandidates(bundleWorkDir);
    const viaFfmpeg = await compressStickerWithFfmpeg(inputPath, ffmpegBin, tmpDir, { animated, deadlineMs });
    if (viaFfmpeg) {
      return { ...viaFfmpeg, sourceSha256 };
    }
    const viaWin = await compressStickerWithWindowsDotNet(inputPath, tmpDir, { preserveAlpha, animated, deadlineMs });
    if (viaWin) {
      return { ...viaWin, sourceSha256 };
    }
    // If input is already <= 32 KiB hard cap (e.g. a 26 KiB WebP on a host without ffmpeg), allow clean pass-through
    if (magic.mime !== "image/bmp") {
      const directDataUrl = `data:${magic.mime};base64,${rawBuf.toString("base64")}`;
      if (Buffer.byteLength(directDataUrl, "utf8") <= HARD_STICKER_DATA_URL_BYTES) {
        return {
          dataUrl: directDataUrl,
          mime: magic.mime,
          approxBytes: rawBuf.length,
          sha256: sourceSha256,
          sourceSha256,
          animationFlattened: false,
        };
      }
    }
    throw createRelayError(
      "PROFILE_TOO_LARGE",
      `Could not compress sticker "${baseName}" within ${HARD_STICKER_DATA_URL_BYTES} bytes cap`
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function summarizeSticker(st, { includeDataUrl = false, exportedPath = null, animationFlattened = false } = {}) {
  const parsed = parseStickerDataUrl(st?.data_url);
  return {
    id: String(st?.id ?? ""),
    label: String(st?.label ?? ""),
    approx_bytes: Number(st?.approx_bytes ?? parsed?.buf?.length ?? 0),
    mime: parsed?.mime ?? null,
    sha256: parsed?.sha256 ?? null,
    ...(typeof st?.source_sha256 === "string" && st.source_sha256 ? { source_sha256: st.source_sha256 } : {}),
    created_at_ms: Number(st?.created_at_ms ?? 0),
    ...(animationFlattened ? { animation_flattened: true } : {}),
    ...(exportedPath ? { exported_path: exportedPath } : {}),
    ...(includeDataUrl && typeof st?.data_url === "string" ? { data_url: st.data_url } : {}),
  };
}

function makeStickerId() {
  return `stk_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
}

function isAllowedExportDir(dirPath, bundleWorkDir = "") {
  const resolved = path.resolve(String(dirPath ?? ""));
  const allowedRoots = [os.tmpdir()];
  if (bundleWorkDir) allowedRoots.push(path.resolve(bundleWorkDir));
  const extraRoot = String(process.env.CATLINK_STICKER_EXPORT_ROOT || "").trim();
  if (extraRoot) allowedRoots.push(path.resolve(extraRoot));
  return allowedRoots.some((root) => isPathInsideRoot(resolved, root));
}

function buildDefaultV2ProfileSkeleton(baseProfile) {
  return {
    version: 2,
    owner_display_name: "",
    entity_aliases: {},
    entity_avatars: {},
    my_contact_ids: [],
    pinned_entities: [],
    theme_mode: "auto",
    ...(baseProfile && typeof baseProfile === "object" && !Array.isArray(baseProfile) ? baseProfile : {}),
  };
}

function indexStickersBySha(list) {
  const map = new Map();
  for (const st of list) {
    const parsed = parseStickerDataUrl(st?.data_url);
    if (parsed?.sha256) map.set(parsed.sha256, st);
    if (typeof st?.source_sha256 === "string" && st.source_sha256) {
      map.set(st.source_sha256, st);
    }
  }
  return map;
}

/**
 * Handles `/api/v1/profile/stickers` CRUD routed through the single backend source of truth
 * (`owner_profile` sync -> SQLite + rolling history + WS broadcast + dual-cloud fanout).
 */
export async function handleProfileStickerRoutes({
  upperMethod,
  pathname,
  getParam,
  body,
  isLocalHttp,
  pool,
  bundleWorkDir,
  commitOwnerProfile,
}) {
  if (pathname !== "/api/v1/profile/stickers" && !pathname.startsWith("/api/v1/profile/stickers/")) {
    return null;
  }

  // 1. GET /api/v1/profile/stickers (?export_dir=<dir>&include_data_url=1)
  if (upperMethod === "GET" && pathname === "/api/v1/profile/stickers") {
    const saved = pool.getOwnerProfileSync();
    const profile = saved?.profile && typeof saved.profile === "object" ? saved.profile : {};
    const rawList = Array.isArray(profile.custom_stickers) ? profile.custom_stickers : [];
    const includeDataUrl =
      typeof getParam === "function" && (getParam("include_data_url") === "1" || getParam("include_data_url") === "true");
    const exportDirRaw = typeof getParam === "function" ? String(getParam("export_dir") ?? "").trim() : "";

    let exportDir = "";
    if (exportDirRaw) {
      if (!isLocalHttp) {
        return {
          status: 403,
          body: { ok: false, error_code: "LOOPBACK_ONLY", error_message: "export_dir is restricted to local loopback" },
        };
      }
      const candidateDir = path.resolve(exportDirRaw);
      if (!isAllowedExportDir(candidateDir, bundleWorkDir)) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: "STICKER_INVALID",
            error_message: "export_dir must reside inside system temp dir or CatLink bridge work_dir",
          },
        };
      }
      const existingStat = await fs.lstat(candidateDir).catch(() => null);
      if (existingStat) {
        if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
          return {
            status: 400,
            body: { ok: false, error_code: "STICKER_INVALID", error_message: "export_dir must be a non-symlink directory" },
          };
        }
        const existingIndexPath = path.join(candidateDir, "index.json");
        if (fsSync.existsSync(existingIndexPath)) {
          try {
            const prevIdx = JSON.parse(await fs.readFile(existingIndexPath, "utf8"));
            if (prevIdx?.catlink_stickers_export !== true) {
              return {
                status: 400,
                body: {
                  ok: false,
                  error_code: "STICKER_INVALID",
                  error_message: "Refusing to overwrite unrelated index.json inside export_dir",
                },
              };
            }
          } catch {
            return {
              status: 400,
              body: {
                ok: false,
                error_code: "STICKER_INVALID",
                error_message: "Refusing to overwrite unrelated index.json inside export_dir",
              },
            };
          }
        }
      }
      exportDir = candidateDir;
      await fs.mkdir(exportDir, { recursive: true });
    }

    const stickers = [];
    for (let i = 0; i < rawList.length; i += 1) {
      const st = rawList[i];
      let exportedPath = null;
      if (exportDir) {
        const parsed = parseStickerDataUrl(st?.data_url);
        if (parsed) {
          const safeId = String(st?.id ?? `item_${i + 1}`).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
          exportedPath = path.join(exportDir, `${String(i + 1).padStart(2, "0")}_${safeId}${parsed.ext}`);
          await fs.writeFile(exportedPath, parsed.buf);
        }
      }
      stickers.push(summarizeSticker(st, { includeDataUrl, exportedPath }));
    }
    if (exportDir) {
      await fs.writeFile(
        path.join(exportDir, "index.json"),
        JSON.stringify(
          {
            catlink_stickers_export: true,
            sync_version: Number(saved?.version ?? 0),
            count: stickers.length,
            stickers,
          },
          null,
          2
        ),
        "utf8"
      );
    }

    const profileBytes = Buffer.byteLength(JSON.stringify(profile), "utf8");
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          sync_version: Number(saved?.version ?? 0),
          updated_at_ms: Number(saved?.updated_at_ms ?? 0),
          count: stickers.length,
          max_stickers: MAX_PROFILE_STICKERS,
          profile_bytes: profileBytes,
          max_profile_bytes: MAX_PROFILE_SYNC_BYTES,
          ...(exportDir ? { export_dir: exportDir } : {}),
          stickers,
        },
      },
    };
  }

  // 2. POST /api/v1/profile/stickers (two-phase: async encode first, then synchronous critical-section merge)
  if (upperMethod === "POST" && pathname === "/api/v1/profile/stickers") {
    if (!checkStickerPostRateLimit() || activeStickerBatches >= MAX_CONCURRENT_STICKER_BATCHES) {
      return {
        status: 429,
        body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many concurrent sticker upload requests" },
      };
    }

    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const rawItems = Array.isArray(payload.items)
      ? payload.items
      : payload.file_path || payload.data_url
        ? [{ file_path: payload.file_path, data_url: payload.data_url, label: payload.label }]
        : [];
    if (rawItems.length === 0) {
      return {
        status: 400,
        body: { ok: false, error_code: "STICKER_INVALID", error_message: "Provide items[] or file_path/data_url" },
      };
    }
    if (rawItems.length > MAX_BATCH_ADD_ITEMS) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "STICKER_INVALID",
          error_message: `Batch size ${rawItems.length} exceeds max ${MAX_BATCH_ADD_ITEMS} per request`,
        },
      };
    }
    const dedupe = payload.dedupe !== false;
    const updateLabelIfDup = payload.update_label_if_duplicate === true;

    // Phase 1 (async): validate inputs, compute sourceSha256, short-circuit pre-existing duplicates before ffmpeg, encode remaining
    activeStickerBatches += 1;
    const preparedItems = [];
    const deadlineMs = Date.now() + MAX_BATCH_ENCODE_BUDGET_MS;
    try {
      const preSnap = pool.getOwnerProfileSync();
      const preExisting = Array.isArray(preSnap?.profile?.custom_stickers) ? preSnap.profile.custom_stickers : [];
      const preShaIndex = dedupe ? indexStickersBySha(preExisting) : new Map();
      const batchSeenSrc = new Set();

      for (const item of rawItems) {
        if (!item || typeof item !== "object") {
          throw createRelayError("STICKER_INVALID", "Each sticker item must be an object");
        }
        const filePath = typeof item.file_path === "string" ? item.file_path.trim() : "";
        const dataUrl = typeof item.data_url === "string" ? item.data_url.trim() : "";
        const fallbackLabel = filePath ? path.basename(filePath, path.extname(filePath)) : "自定义表情";
        const explicitLabel = typeof item.label === "string" && sanitizeLabel(item.label, "") ? sanitizeLabel(item.label, "") : "";
        const label = explicitLabel || sanitizeLabel(fallbackLabel, "自定义表情");
        const rawSource = await readRawStickerSource({ filePath, dataUrl, isLocalHttp });

        // Fast skip encoding if source hash already exists in store or earlier in this same batch
        if (dedupe && (preShaIndex.has(rawSource.sourceSha256) || batchSeenSrc.has(rawSource.sourceSha256))) {
          preparedItems.push({
            filePath,
            label,
            explicitLabel,
            sourceSha256: rawSource.sourceSha256,
            encoded: null,
          });
          continue;
        }
        if (Date.now() > deadlineMs) {
          throw createRelayError("RATE_LIMITED", "Sticker batch encoding time budget exceeded");
        }
        const encoded = await encodePreparedSticker({ ...rawSource, bundleWorkDir, deadlineMs });
        batchSeenSrc.add(rawSource.sourceSha256);
        preparedItems.push({
          filePath,
          label,
          explicitLabel,
          sourceSha256: rawSource.sourceSha256,
          encoded,
        });
      }
    } catch (err) {
      if (err?.code) {
        return {
          status: mapGatewayErrorToStatus(err),
          body: { ok: false, error_code: err.code, error_message: err.message },
        };
      }
      throw err;
    } finally {
      activeStickerBatches = Math.max(0, activeStickerBatches - 1);
    }

    // Phase 2 (purely synchronous, zero awaits): re-read latest owner_profile so concurrent edits are NEVER lost!
    const savedLatest = pool.getOwnerProfileSync();
    const baseProfile = buildDefaultV2ProfileSkeleton(savedLatest?.profile);
    const existingList = Array.isArray(baseProfile.custom_stickers)
      ? baseProfile.custom_stickers.map((s) => ({ ...s }))
      : [];
    const existingBySha = indexStickersBySha(existingList);
    const newEntries = [];
    const newBySha = new Map();
    const addedSummaries = [];
    const skipped = [];
    const updatedDuplicates = [];

    for (const prep of preparedItems) {
      const encSha = prep.encoded?.sha256 ?? null;
      const dupInNew = dedupe ? (newBySha.get(prep.sourceSha256) ?? (encSha ? newBySha.get(encSha) : null)) : null;
      if (dupInNew) {
        if (updateLabelIfDup && prep.explicitLabel && dupInNew.entry.label !== prep.explicitLabel) {
          dupInNew.entry.label = prep.explicitLabel;
          dupInNew.summary.label = prep.explicitLabel;
        } else {
          skipped.push({
            reason: "duplicate",
            existing_id: dupInNew.entry.id,
            existing_label: dupInNew.entry.label,
            sha256: dupInNew.summary.sha256,
            ...(prep.filePath ? { file_path: prep.filePath } : {}),
          });
        }
        continue;
      }

      const dupExisting = dedupe
        ? (existingBySha.get(prep.sourceSha256) ?? (encSha ? existingBySha.get(encSha) : null))
        : null;
      if (dupExisting) {
        if (updateLabelIfDup && prep.explicitLabel && dupExisting.label !== prep.explicitLabel) {
          dupExisting.label = prep.explicitLabel;
          updatedDuplicates.push(summarizeSticker(dupExisting));
        } else {
          skipped.push({
            reason: "duplicate",
            existing_id: dupExisting.id,
            existing_label: dupExisting.label,
            sha256: parseStickerDataUrl(dupExisting.data_url)?.sha256 ?? prep.sourceSha256,
            ...(prep.filePath ? { file_path: prep.filePath } : {}),
          });
        }
        continue;
      }

      if (!prep.encoded) {
        // Rare race: duplicate disappeared during async phase; skip cleanly rather than crashing
        skipped.push({ reason: "race_skipped", sha256: prep.sourceSha256 });
        continue;
      }

      if (existingList.length + newEntries.length >= MAX_PROFILE_STICKERS) {
        return {
          status: 413,
          body: {
            ok: false,
            error_code: "PROFILE_TOO_LARGE",
            error_message: `custom_stickers would exceed max ${MAX_PROFILE_STICKERS} entries`,
          },
        };
      }

      const entry = {
        id: makeStickerId(),
        label: prep.label,
        data_url: prep.encoded.dataUrl,
        approx_bytes: prep.encoded.approxBytes,
        source_sha256: prep.sourceSha256,
        created_at_ms: Date.now(),
      };
      const summary = summarizeSticker(entry, { animationFlattened: prep.encoded.animationFlattened });
      newEntries.push(entry);
      addedSummaries.push(summary);
      const ref = { entry, summary };
      newBySha.set(prep.sourceSha256, ref);
      if (prep.encoded.sha256) newBySha.set(prep.encoded.sha256, ref);
    }

    const baseBytes = Buffer.byteLength(JSON.stringify(baseProfile), "utf8");
    if (newEntries.length === 0 && updatedDuplicates.length === 0) {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            applied: false,
            sync_version: Number(savedLatest?.version ?? 0),
            updated_at_ms: Number(savedLatest?.updated_at_ms ?? 0),
            added: addedSummaries,
            skipped,
            updated_duplicates: updatedDuplicates,
            total_stickers: existingList.length,
            profile_bytes: baseBytes,
          },
        },
      };
    }

    const nextList = [...newEntries, ...existingList];
    const nextUpdatedAtMs = Math.max(Date.now(), Number(savedLatest?.updated_at_ms ?? 0) + 1);
    const nextProfile = {
      ...baseProfile,
      version: Number(baseProfile.version ?? 2) || 2,
      updated_at_ms: nextUpdatedAtMs,
      custom_stickers: nextList,
    };

    const committed = commitOwnerProfile({
      profileObj: nextProfile,
      updatedAtMs: nextUpdatedAtMs,
      forceReplace: true,
      allowDestructiveWipe: false,
    });
    const actualProfile = committed.profile ?? nextProfile;
    const actualStickers = Array.isArray(actualProfile.custom_stickers) ? actualProfile.custom_stickers : [];
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          applied: committed.applied,
          sync_version: committed.sync_version,
          updated_at_ms: committed.updated_at_ms,
          added: committed.applied ? addedSummaries : [],
          skipped,
          updated_duplicates: committed.applied ? updatedDuplicates : [],
          total_stickers: actualStickers.length,
          profile_bytes: Buffer.byteLength(JSON.stringify(actualProfile), "utf8"),
        },
      },
    };
  }

  // 3a. PATCH /api/v1/profile/stickers (batch rename labels atomically in 1 sync_version bump)
  if (upperMethod === "PATCH" && pathname === "/api/v1/profile/stickers") {
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const updates = Array.isArray(payload.updates) ? payload.updates : [];
    if (updates.length === 0 || updates.length > MAX_PROFILE_STICKERS) {
      return {
        status: 400,
        body: {
          ok: false,
          error_code: "STICKER_INVALID",
          error_message: `updates[] with 1..${MAX_PROFILE_STICKERS} items is required`,
        },
      };
    }
    const savedBefore = pool.getOwnerProfileSync();
    const baseProfile =
      savedBefore?.profile && typeof savedBefore.profile === "object" ? { ...savedBefore.profile } : null;
    const existingList = Array.isArray(baseProfile?.custom_stickers)
      ? baseProfile.custom_stickers.map((s) => ({ ...s }))
      : [];
    const byId = new Map(existingList.map((s) => [String(s?.id ?? ""), s]));
    const seenIds = new Set();
    const updated = [];
    let changedCount = 0;

    for (const u of updates) {
      const id = String(u?.id ?? "").trim();
      const cleanedLabel = typeof u?.label === "string" ? sanitizeLabel(u.label, "") : "";
      if (!id || !cleanedLabel) {
        return {
          status: 400,
          body: { ok: false, error_code: "STICKER_INVALID", error_message: "Each update requires non-empty id and label" },
        };
      }
      if (seenIds.has(id)) {
        return {
          status: 400,
          body: { ok: false, error_code: "STICKER_INVALID", error_message: `Duplicate sticker id in batch update: ${id}` },
        };
      }
      seenIds.add(id);
      const target = byId.get(id);
      if (!target) {
        return {
          status: 404,
          body: { ok: false, error_code: "STICKER_NOT_FOUND", error_message: `Sticker not found: ${id}` },
        };
      }
      if (target.label !== cleanedLabel) {
        target.label = cleanedLabel;
        changedCount += 1;
      }
      updated.push(summarizeSticker(target));
    }

    if (changedCount === 0) {
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            applied: false,
            sync_version: Number(savedBefore?.version ?? 0),
            updated_at_ms: Number(savedBefore?.updated_at_ms ?? 0),
            updated,
            total_stickers: existingList.length,
            profile_bytes: Buffer.byteLength(JSON.stringify(baseProfile ?? {}), "utf8"),
          },
        },
      };
    }

    const nextUpdatedAtMs = Math.max(Date.now(), Number(savedBefore?.updated_at_ms ?? 0) + 1);
    const nextProfile = {
      ...baseProfile,
      updated_at_ms: nextUpdatedAtMs,
      custom_stickers: existingList,
    };
    const committed = commitOwnerProfile({
      profileObj: nextProfile,
      updatedAtMs: nextUpdatedAtMs,
      forceReplace: true,
      allowDestructiveWipe: false,
    });
    const actualProfile = committed.profile ?? nextProfile;
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          applied: committed.applied,
          sync_version: committed.sync_version,
          updated_at_ms: committed.updated_at_ms,
          updated,
          total_stickers: Array.isArray(actualProfile.custom_stickers) ? actualProfile.custom_stickers.length : 0,
          profile_bytes: Buffer.byteLength(JSON.stringify(actualProfile), "utf8"),
        },
      },
    };
  }

  // 3b & 4. PATCH / DELETE /api/v1/profile/stickers/:id
  const idMatch = /^\/api\/v1\/profile\/stickers\/([^/]+)$/.exec(pathname);
  if (idMatch && (upperMethod === "PATCH" || upperMethod === "DELETE")) {
    const stickerId = safeDecodeURIComponent(idMatch[1]).trim();
    if (!stickerId) {
      return { status: 400, body: { ok: false, error_code: "STICKER_INVALID", error_message: "Sticker id is required" } };
    }
    const savedBefore = pool.getOwnerProfileSync();
    const baseProfile =
      savedBefore?.profile && typeof savedBefore.profile === "object" ? { ...savedBefore.profile } : null;
    const existingList = Array.isArray(baseProfile?.custom_stickers)
      ? baseProfile.custom_stickers.map((s) => ({ ...s }))
      : [];
    const idx = existingList.findIndex((s) => String(s?.id ?? "") === stickerId);
    if (idx < 0) {
      return {
        status: 404,
        body: { ok: false, error_code: "STICKER_NOT_FOUND", error_message: `Sticker not found: ${stickerId}` },
      };
    }

    if (upperMethod === "PATCH") {
      const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {};
      const cleanedLabel = typeof payload.label === "string" ? sanitizeLabel(payload.label, "") : "";
      if (!cleanedLabel) {
        return {
          status: 400,
          body: { ok: false, error_code: "STICKER_INVALID", error_message: "Non-empty string field 'label' is required" },
        };
      }
      if (existingList[idx].label === cleanedLabel) {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              applied: false,
              sync_version: Number(savedBefore?.version ?? 0),
              updated_at_ms: Number(savedBefore?.updated_at_ms ?? 0),
              sticker: summarizeSticker(existingList[idx]),
              total_stickers: existingList.length,
              profile_bytes: Buffer.byteLength(JSON.stringify(baseProfile ?? {}), "utf8"),
            },
          },
        };
      }
      existingList[idx].label = cleanedLabel;
      const nextUpdatedAtMs = Math.max(Date.now(), Number(savedBefore?.updated_at_ms ?? 0) + 1);
      const nextProfile = {
        ...baseProfile,
        updated_at_ms: nextUpdatedAtMs,
        custom_stickers: existingList,
      };
      const committed = commitOwnerProfile({
        profileObj: nextProfile,
        updatedAtMs: nextUpdatedAtMs,
        forceReplace: true,
        allowDestructiveWipe: false,
      });
      const actualProfile = committed.profile ?? nextProfile;
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            applied: committed.applied,
            sync_version: committed.sync_version,
            updated_at_ms: committed.updated_at_ms,
            sticker: summarizeSticker(existingList[idx]),
            total_stickers: Array.isArray(actualProfile.custom_stickers) ? actualProfile.custom_stickers.length : 0,
            profile_bytes: Buffer.byteLength(JSON.stringify(actualProfile), "utf8"),
          },
        },
      };
    }

    // DELETE single sticker by explicit id (all other profile keys remain 100% intact; fine-grained cloud sync exemption)
    const [removed] = existingList.splice(idx, 1);
    const nextUpdatedAtMs = Math.max(Date.now(), Number(savedBefore?.updated_at_ms ?? 0) + 1);
    const nextProfile = {
      ...baseProfile,
      updated_at_ms: nextUpdatedAtMs,
      custom_stickers: existingList,
    };
    const committed = commitOwnerProfile({
      profileObj: nextProfile,
      updatedAtMs: nextUpdatedAtMs,
      forceReplace: true,
      allowDestructiveWipe: false,
      allowedEmptyCategories: existingList.length === 0 ? ["custom_stickers"] : [],
    });
    const actualProfile = committed.profile ?? nextProfile;
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          applied: committed.applied,
          sync_version: committed.sync_version,
          updated_at_ms: committed.updated_at_ms,
          deleted: summarizeSticker(removed),
          total_stickers: Array.isArray(actualProfile.custom_stickers) ? actualProfile.custom_stickers.length : 0,
          profile_bytes: Buffer.byteLength(JSON.stringify(actualProfile), "utf8"),
        },
      },
    };
  }

  return null;
}
