import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { createRelayError } from "../protocol.mjs";
import { truncateUtf8Bytes } from "./http-utils.mjs";

const execFileAsync = promisify(execFile);

export const MAX_REMOTE_CLIPBOARD_TEXT_BYTES = 256 * 1024; // 256 KiB UTF-8 text
export const MAX_REMOTE_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MiB PNG/JPEG screenshot
export const MAX_INLINE_CLIPBOARD_IMAGE_BYTES = 1_200 * 1024; // 1.2 MiB safe cap for inline JSON/5G RPC

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/bmp"]);

function sha256HexBuf(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256HexStr(str) {
  return crypto.createHash("sha256").update(Buffer.from(String(str ?? ""), "utf8")).digest("hex");
}

export function normalizeClipboardImageMime(raw) {
  const s = String(raw ?? "").split(";")[0].trim().toLowerCase();
  if (s === "image/jpg") return "image/jpeg";
  return ALLOWED_IMAGE_MIMES.has(s) ? s : "image/png";
}

export function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.length >= 24 ? buf.readUInt32BE(16) : null;
    const height = buf.length >= 24 ? buf.readUInt32BE(20) : null;
    return { mime: "image/png", width, height };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: "image/jpeg", width: null, height: null };
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    const width = buf.length >= 26 ? Math.abs(buf.readInt32LE(18)) : null;
    const height = buf.length >= 26 ? Math.abs(buf.readInt32LE(22)) : null;
    return { mime: "image/bmp", width, height };
  }
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { mime: "image/webp", width: null, height: null };
  }
  return null;
}

/**
 * Single-shot STA PowerShell reader for Windows multimodal clipboard (Image PNG + UTF-8 Text).
 * Writes image bytes to a private temp file to avoid huge stdout base64 buffers.
 */
export async function readWin32ClipboardSnapshot({ maxTextBytes = MAX_REMOTE_CLIPBOARD_TEXT_BYTES, maxImageBytes = MAX_REMOTE_CLIPBOARD_IMAGE_BYTES } = {}) {
  if (process.platform !== "win32") {
    return { kind: "empty", mime: "text/plain", text: "", imageBuf: null, bytes: 0, sha256: sha256HexStr(""), width: null, height: null, seqNum: 0 };
  }
  const tmpImg = path.join(os.tmpdir(), `catlink-clip-read-${process.pid}-${crypto.randomBytes(6).toString("hex")}.png`);
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public class CatLinkClipReadSeq {
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
"@
$seq = [CatLinkClipReadSeq]::GetClipboardSequenceNumber()
$outPath = $env:CATLINK_CLIP_OUT
$maxImg = [int]$env:CATLINK_CLIP_MAX_IMG
$maxTxt = [int]$env:CATLINK_CLIP_MAX_TXT
$enc = [System.Text.Encoding]::UTF8
if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
  $img = [System.Windows.Forms.Clipboard]::GetImage()
  if ($null -ne $img) {
    $w = $img.Width
    $h = $img.Height
    $ms = New-Object System.IO.MemoryStream
    try {
      $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $len = $ms.Length
      if ($len -gt 0 -and $len -le $maxImg) {
        [System.IO.File]::WriteAllBytes($outPath, $ms.ToArray())
        @{ kind='image'; mime='image/png'; width=$w; height=$h; bytes=[int]$len; seq=$seq } | ConvertTo-Json -Compress
        exit 0
      } else {
        @{ kind='empty'; oversized=$true; bytes=[int]$len; seq=$seq } | ConvertTo-Json -Compress
        exit 0
      }
    } finally {
      $ms.Dispose()
      $img.Dispose()
    }
  }
}
if ([System.Windows.Forms.Clipboard]::ContainsText()) {
  $t = [System.Windows.Forms.Clipboard]::GetText()
  if ($null -eq $t) { $t = '' }
  $b = $enc.GetBytes([string]$t)
  if ($b.Length -gt $maxTxt) {
    $n = $maxTxt
    while ($n -gt 0 -and (($b[$n] -band 0xC0) -eq 0x80)) { $n-- }
    if ($n -le 0) { $b = [byte[]]@() } else { $b = $b[0..($n-1)] }
  }
  $b64 = [Convert]::ToBase64String($b)
  @{ kind='text'; text_b64=$b64; bytes=$b.Length; seq=$seq } | ConvertTo-Json -Compress
  exit 0
}
@{ kind='empty'; seq=$seq } | ConvertTo-Json -Compress
`.trim();

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-Command", ps],
      {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: Math.ceil((maxTextBytes * 4) / 3) + 16_384,
        windowsHide: true,
        env: {
          ...process.env,
          CATLINK_CLIP_OUT: tmpImg,
          CATLINK_CLIP_MAX_IMG: String(maxImageBytes),
          CATLINK_CLIP_MAX_TXT: String(maxTextBytes),
        },
      }
    );
    const line = String(stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    if (!line) {
      return { kind: "empty", mime: "text/plain", text: "", imageBuf: null, bytes: 0, sha256: sha256HexStr(""), width: null, height: null, seqNum: 0 };
    }
    const meta = JSON.parse(line);
    const seqNum = Number(meta?.seq ?? 0) || 0;
    if (meta?.kind === "image") {
      const buf = await fs.readFile(tmpImg);
      if (buf.length > 0 && buf.length <= maxImageBytes) {
        return {
          kind: "image",
          mime: "image/png",
          text: "",
          imageBuf: buf,
          bytes: buf.length,
          sha256: sha256HexBuf(buf),
          width: Number(meta.width) || null,
          height: Number(meta.height) || null,
          seqNum,
        };
      }
    }
    if (meta?.kind === "text") {
      const text = meta.text_b64 ? truncateUtf8Bytes(Buffer.from(String(meta.text_b64), "base64").toString("utf8"), maxTextBytes) : "";
      return {
        kind: "text",
        mime: "text/plain",
        text,
        imageBuf: null,
        bytes: Buffer.byteLength(text, "utf8"),
        sha256: sha256HexStr(text),
        width: null,
        height: null,
        seqNum,
      };
    }
    return { kind: "empty", mime: "text/plain", text: "", imageBuf: null, bytes: 0, sha256: sha256HexStr(""), width: null, height: null, seqNum };
  } finally {
    await fs.unlink(tmpImg).catch(() => {});
  }
}

/**
 * Writes a PNG/JPEG/BMP image buffer into the Windows system clipboard via STA PowerShell
 * and returns the post-write Win32 GetClipboardSequenceNumber() + decoded dimensions so the
 * multimodal watcher ignores its own write (zero GDI+ PNG re-encode echo loops).
 */
export async function writeWin32ClipboardImage(imageBuf, { maxImageBytes = MAX_REMOTE_CLIPBOARD_IMAGE_BYTES } = {}) {
  if (!Buffer.isBuffer(imageBuf) || imageBuf.length === 0) {
    throw createRelayError("REMOTE_INVALID", "Clipboard image buffer must be non-empty");
  }
  if (imageBuf.length > maxImageBytes) {
    throw createRelayError("CLIPBOARD_TOO_LARGE", `Clipboard image exceeds ${maxImageBytes} bytes limit`);
  }
  const detected = detectImageFormat(imageBuf);
  if (!detected) {
    throw createRelayError("REMOTE_INVALID", "Unsupported clipboard image format (expected PNG/JPEG/BMP)");
  }
  if (process.platform === "win32" && detected.mime === "image/webp") {
    throw createRelayError("REMOTE_INVALID", "Windows GDI+ clipboard does not decode WebP natively; convert to PNG or JPEG first");
  }
  if (process.platform !== "win32") {
    return { seqNum: 0, width: detected.width, height: detected.height };
  }

  const tmpImg = path.join(os.tmpdir(), `catlink-clip-write-${process.pid}-${crypto.randomBytes(6).toString("hex")}.img`);
  await fs.writeFile(tmpImg, imageBuf);
  const ps = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public class CatLinkClipWriteSeq {
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
"@
$bytes = [System.IO.File]::ReadAllBytes($env:CATLINK_CLIP_IN)
$ms = New-Object System.IO.MemoryStream(,$bytes)
$img = $null
try {
  $img = [System.Drawing.Image]::FromStream($ms)
  $w = $img.Width
  $h = $img.Height
  [System.Windows.Forms.Clipboard]::SetImage($img)
  $seq = [CatLinkClipWriteSeq]::GetClipboardSequenceNumber()
  @{ seq=$seq; width=$w; height=$h } | ConvertTo-Json -Compress
} finally {
  if ($img) { $img.Dispose() }
  $ms.Dispose()
}
`.trim();

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-Command", ps],
      {
        encoding: "utf8",
        timeout: 6_000,
        windowsHide: true,
        env: { ...process.env, CATLINK_CLIP_IN: tmpImg },
      }
    );
    const line = String(stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    const meta = line ? JSON.parse(line) : {};
    return {
      seqNum: Number(meta?.seq ?? 0) || 0,
      width: Number(meta?.width ?? detected.width) || null,
      height: Number(meta?.height ?? detected.height) || null,
    };
  } catch (err) {
    if (err?.killed) {
      throw createRelayError("CLIPBOARD_WRITE_TIMEOUT", "Timed out writing image to system clipboard");
    }
    throw createRelayError("CLIPBOARD_WRITE_FAILED", `Failed to write image to system clipboard: ${err?.message ?? err}`);
  } finally {
    await fs.unlink(tmpImg).catch(() => {});
  }
}

/**
 * Starts a single long-lived hidden -STA PowerShell watcher monitoring Win32 GetClipboardSequenceNumber().
 * Emits multimodal samples (`kind: "text" | "image" | "empty"`) including OS `seqNum` for exact anti-echo suppression.
 */
export function startWin32MultimodalClipboardWatcher(
  onSample,
  {
    pollMs = 600,
    maxTextBytes = MAX_REMOTE_CLIPBOARD_TEXT_BYTES,
    maxImageBytes = MAX_REMOTE_CLIPBOARD_IMAGE_BYTES,
  } = {}
) {
  if (process.platform !== "win32" || typeof onSample !== "function") {
    return null;
  }
  const interval = Math.max(200, Math.min(5_000, Math.floor(Number(pollMs) || 600)));
  const scratchDir = path.join(os.tmpdir(), `catlink-clip-watch-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public class CatLinkClipWatchSeq {
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
"@
$scratch = $env:CATLINK_CLIP_DIR
[System.IO.Directory]::CreateDirectory($scratch) | Out-Null
$maxImg = [int]$env:CATLINK_CLIP_MAX_IMG
$maxTxt = [int]$env:CATLINK_CLIP_MAX_TXT
$enc = [System.Text.Encoding]::UTF8
$last = [CatLinkClipWatchSeq]::GetClipboardSequenceNumber()
$idx = 0
while ($true) {
  Start-Sleep -Milliseconds ${interval}
  $cur = [CatLinkClipWatchSeq]::GetClipboardSequenceNumber()
  if ($cur -ne $last) {
    $last = $cur
    $idx++
    if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      if ($null -eq $img) {
        Start-Sleep -Milliseconds 60
        $img = [System.Windows.Forms.Clipboard]::GetImage()
      }
      if ($null -ne $img) {
        $w = $img.Width
        $h = $img.Height
        $ms = New-Object System.IO.MemoryStream
        try {
          $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
          $len = $ms.Length
          if ($len -gt 0 -and $len -le $maxImg) {
            $outFile = Join-Path $scratch ("clip_" + $idx + ".png")
            [System.IO.File]::WriteAllBytes($outFile, $ms.ToArray())
            $line = (@{ kind='image'; mime='image/png'; path=$outFile; width=$w; height=$h; bytes=[int]$len; seq=$cur } | ConvertTo-Json -Compress)
            [Console]::Out.WriteLine($line)
            [Console]::Out.Flush()
          }
        } finally {
          $ms.Dispose()
          $img.Dispose()
        }
      }
    } elseif ([System.Windows.Forms.Clipboard]::ContainsText()) {
      $t = [System.Windows.Forms.Clipboard]::GetText()
      if ($null -eq $t) { $t = '' }
      $b = $enc.GetBytes([string]$t)
      if ($b.Length -gt $maxTxt) {
        $n = $maxTxt
        while ($n -gt 0 -and (($b[$n] -band 0xC0) -eq 0x80)) { $n-- }
        if ($n -le 0) { $b = [byte[]]@() } else { $b = $b[0..($n-1)] }
      }
      $b64 = [Convert]::ToBase64String($b)
      $line = (@{ kind='text'; text_b64=$b64; bytes=$b.Length; seq=$cur } | ConvertTo-Json -Compress)
      [Console]::Out.WriteLine($line)
      [Console]::Out.Flush()
    }
  }
}
`.trim();

  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-Command", ps],
    {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env: {
        ...process.env,
        CATLINK_CLIP_DIR: scratchDir,
        CATLINK_CLIP_MAX_IMG: String(maxImageBytes),
        CATLINK_CLIP_MAX_TXT: String(maxTextBytes),
      },
    }
  );

  let closed = false;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    if (closed) return;
    void (async () => {
      try {
        const meta = JSON.parse(String(line ?? "").trim());
        const seqNum = Number(meta?.seq ?? 0) || 0;
        if (meta?.kind === "image" && typeof meta.path === "string" && meta.path) {
          let buf = null;
          try {
            buf = await fs.readFile(meta.path);
          } finally {
            await fs.unlink(meta.path).catch(() => {});
          }
          if (!closed && buf && buf.length > 0 && buf.length <= maxImageBytes) {
            onSample({
              kind: "image",
              mime: "image/png",
              text: "",
              imageBuf: buf,
              bytes: buf.length,
              sha256: sha256HexBuf(buf),
              width: Number(meta.width) || null,
              height: Number(meta.height) || null,
              seqNum,
            });
          }
          return;
        }
        if (meta?.kind === "text") {
          const text = meta.text_b64
            ? truncateUtf8Bytes(Buffer.from(String(meta.text_b64), "base64").toString("utf8"), maxTextBytes)
            : "";
          if (!closed) {
            onSample({
              kind: "text",
              mime: "text/plain",
              text,
              imageBuf: null,
              bytes: Buffer.byteLength(text, "utf8"),
              sha256: sha256HexStr(text),
              width: null,
              height: null,
              seqNum,
            });
          }
        }
      } catch {
        // Ignore transient parse / temp-file errors
      }
    })();
  });
  child.on("error", () => {});
  child.once("exit", () => {
    closed = true;
    rl.close();
    void fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  });

  return {
    child,
    stop() {
      if (closed) return;
      closed = true;
      rl.close();
      if (child.exitCode === null) {
        try { child.kill(); } catch {}
      }
      void fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
