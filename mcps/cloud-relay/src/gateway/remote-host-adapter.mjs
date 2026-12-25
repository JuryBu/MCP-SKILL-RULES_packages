import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { createRelayError } from "../protocol.mjs";
import { truncateUtf8Bytes } from "./http-utils.mjs";
import { WindowsInputFocusProbe } from "./remote-input-focus.mjs";
import {
  MAX_INLINE_CLIPBOARD_IMAGE_BYTES,
  MAX_REMOTE_CLIPBOARD_IMAGE_BYTES,
  readWin32ClipboardSnapshot,
  startWin32MultimodalClipboardWatcher,
  writeWin32ClipboardImage,
} from "./remote-clipboard-win32.mjs";
import {
  enforceWin32VirtualExclusiveDisplay,
  queryWin32DisplayTopology,
  restoreWin32PhysicalDisplays,
  startWin32PrivacyCurtain,
  syncWin32VirtualDisplayDpi,
} from "./remote-privacy-win32.mjs";

const execFileAsync = promisify(execFile);

export const MAX_WALLPAPER_THUMB_BYTES = 80 * 1024; // 80 KiB strict cap
export const MAX_REMOTE_CLIPBOARD_BYTES = 256 * 1024; // 256 KiB UTF-8 cap
export { MAX_REMOTE_CLIPBOARD_IMAGE_BYTES, MAX_INLINE_CLIPBOARD_IMAGE_BYTES };
// Apollo v0.4.6 full client permission bitmask (_all = inputs + operations + actions including launch=67108864)
export const APOLLO_FULL_CLIENT_PERM = 119480064;
const MAX_APOLLO_RESPONSE_BYTES = 65_536;
const CAPABILITIES_CACHE_TTL_MS = 30_000;
const CAPABILITIES_REFRESH_COOLDOWN_MS = 3_000;
const WALLPAPER_FAIL_CACHE_TTL_MS = 60_000;
const WALLPAPER_PRUNE_GRACE_MS = 60_000;
const APOLLO_DEFAULT_API_URL = "https://127.0.0.1:47990";
const APOLLO_DEFAULT_PORTS = Object.freeze({
  https: 47984,
  http: 47989,
  web: 47990,
  rtsp: 48010,
  video_udp: 47998,
  control_udp: 47999,
  audio_udp: 48000,
});
const GENERIC_CLIENT_NAMES = new Set(["catlink-mobile", "catlink-client", "moonlight", "client"]);

export function clampedFiniteInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function inferGpuEncoders(gpuNames) {
  const encoders = new Set();
  for (const raw of gpuNames ?? []) {
    const lower = String(raw ?? "").toLowerCase();
    if (lower.includes("nvidia") || lower.includes("geforce") || lower.includes("rtx") || lower.includes("gtx")) {
      encoders.add("nvenc");
    } else if (lower.includes("amd") || lower.includes("radeon")) {
      encoders.add("amf");
    } else if (
      lower.includes("intel") &&
      (lower.includes("iris") || lower.includes("uhd") || lower.includes("arc") || lower.includes("hd graphics"))
    ) {
      encoders.add("qsv");
    }
  }
  return [...encoders];
}

function isTcpPortOpen(host, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.connect({ host, port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

function normalizeLoopbackUrl(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw createRelayError("REMOTE_CONFIG_INVALID", "Invalid Apollo API URL");
  }
  if (parsed.protocol !== "https:") {
    throw createRelayError("REMOTE_CONFIG_INVALID", "Apollo admin API URL must use https:");
  }
  if (parsed.search || parsed.hash) {
    throw createRelayError("REMOTE_CONFIG_INVALID", "Apollo admin API URL must not include query or fragment");
  }
  const rawHost = parsed.hostname.toLowerCase();
  let connectHost = null;
  if (rawHost === "127.0.0.1" || rawHost === "localhost") {
    // Pin localhost strictly to 127.0.0.1 to prevent DNS/hosts rebinding credential leaks
    connectHost = "127.0.0.1";
  } else if (rawHost === "::1" || rawHost === "[::1]") {
    connectHost = "::1";
  } else {
    throw createRelayError("LOOPBACK_ONLY", "Apollo admin API calls are strictly restricted to loopback");
  }
  const port = Number(parsed.port) || 47990;
  return { connectHost, port, pathname: parsed.pathname || "/" };
}

function requestLoopbackHttpsJson(
  urlStr,
  { method = "POST", username = "", password = "", cookie = "", bodyObj = null, timeoutMs = 4_000 } = {}
) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = normalizeLoopbackUrl(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const upperMethod = String(method || "POST").toUpperCase();
    const hasBody = bodyObj !== null && bodyObj !== undefined && upperMethod !== "GET" && upperMethod !== "HEAD";
    const payloadBuf = hasBody ? Buffer.from(JSON.stringify(bodyObj), "utf8") : Buffer.alloc(0);
    const headers = {
      Accept: "application/json",
    };
    if (hasBody) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payloadBuf.length);
    }
    if (cookie) {
      headers.Cookie = cookie;
    } else if (username || password) {
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
    }

    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const req = https.request(
      {
        hostname: target.connectHost,
        port: target.port,
        path: target.pathname,
        method: upperMethod,
        headers,
        rejectUnauthorized: false, // Strictly loopback self-signed Apollo/Sunshine WebUI cert
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (c) => {
          total += c.length;
          if (total > MAX_APOLLO_RESPONSE_BYTES) {
            req.destroy(createRelayError("APOLLO_API_UNREACHABLE", "Apollo admin API response exceeded safety cap"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          finish(null, { status: res.statusCode ?? 0, headers: res.headers ?? {}, text, json });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(createRelayError("APOLLO_API_TIMEOUT", "Apollo admin API request timed out"));
    });
    req.on("error", (err) => {
      if (err?.code === "APOLLO_API_TIMEOUT" || err?.code === "APOLLO_API_UNREACHABLE") {
        finish(err);
        return;
      }
      finish(createRelayError("APOLLO_API_UNREACHABLE", "Apollo admin API is unreachable on loopback"));
    });
    if (hasBody) req.write(payloadBuf);
    req.end();
  });
}

function extractCookieHeader(setCookieHeaders) {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : typeof setCookieHeaders === "string"
      ? [setCookieHeaders]
      : [];
  const pairs = [];
  for (const item of list) {
    const first = String(item ?? "").split(";")[0]?.trim();
    if (first && first.includes("=")) pairs.push(first);
  }
  return pairs.join("; ");
}

function isSafeManagedRootDir(dirPath) {
  const resolved = path.resolve(dirPath);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return false;
  const relParts = resolved.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  return relParts.length >= 2;
}

/**
 * Isolated OS & Apollo/Sunshine host adapter for CatLink Remote Control.
 * Encapsulates:
 * - DPI-aware Windows physical display & registry GPU probing (cooldown-guarded)
 * - Cached <=80 KiB WebP wallpaper thumbnailing via ffmpeg (grace-window pruning & failure negative cache)
 * - Safe UTF-8 clipboard I/O + single-process active-session Win32 clipboard sequence watcher
 * - Managed portable Apollo v0.4.6 auto-discovery, Cookie /api/login + Basic fallback, graceful /api/quit & safe stop
 */
export class RemoteHostAdapter {
  #workDir;
  #cacheDir;
  #apolloDir;
  #apolloExe;
  #apolloArgs;
  #apolloApiUrl;
  #apolloUsername;
  #apolloPassword;
  #apolloStateFile;
  #apolloConfigFile;
  #apolloPorts;
  #managedStartCmd;
  #managedStopCmd;
  #apolloServiceName;
  #preferWindowsService;
  #serviceController;
  #startedViaService = false;
  #startupWaitMs;
  #serviceStopWaitMs;
  #ffmpegPath;
  #lanIpsProvider;
  #lockscreenRescue = false;

  #apolloCookie = "";
  #capCache = null;
  #capCacheAtMs = 0;
  #lastForceRefreshAtMs = 0;
  #inflightCapProbe = null;
  #thumbCache = null; // { etag, filePath, bytes, mime }
  #thumbFailCache = null; // { key, failedAtMs }
  #inflightThumb = null;
  #inflightClipRead = null;
  #inflightApolloStart = null;
  #inflightApolloStop = null;
  #inflightApolloLogin = null;
  #configWriteChain = Promise.resolve();
  #clipWatcherChild = null;
  #focusProbe = new WindowsInputFocusProbe();
  #closed = false;

  constructor(options = {}) {
    this.#lockscreenRescue = Boolean(options.lockscreenRescue);
    this.#workDir = options.workDir ? path.resolve(options.workDir) : path.join(os.tmpdir(), "catlink-remote");
    this.#cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : path.join(this.#workDir, "cache");
    const explicitExe = !this.#lockscreenRescue && options.apolloExe ? path.resolve(options.apolloExe) : null;
    this.#apolloDir = options.apolloDir
      ? path.resolve(options.apolloDir)
      : explicitExe
        ? path.dirname(explicitExe)
        : path.join(this.#workDir, "apollo");

    // Auto-load optional managed Apollo manifest (produced by CatLink portable Apollo deployment)
    const managedManifestPath = options.apolloManagedFile
      ? path.resolve(options.apolloManagedFile)
      : path.join(this.#apolloDir, "config", "apollo-managed.private.json");
    let managed = null;
    if (options.loadManagedManifest !== false) {
      try {
        if (fsSync.existsSync(managedManifestPath)) {
          managed = JSON.parse(fsSync.readFileSync(managedManifestPath, "utf8").replace(/^\uFEFF/, ""));
        }
      } catch {
        managed = null;
      }
    }

    if (managed?.apollo_dir && !options.apolloDir && !explicitExe) {
      this.#apolloDir = path.resolve(String(managed.apollo_dir));
    }
    this.#apolloExe =
      explicitExe ??
      (managed?.executable ? path.resolve(String(managed.executable)) : path.join(this.#apolloDir, "sunshine.exe"));

    if (Array.isArray(options.apolloArgs)) {
      this.#apolloArgs = options.apolloArgs.map(String);
    } else if (managed?.config_file) {
      this.#apolloArgs = [path.resolve(String(managed.config_file))];
    } else {
      this.#apolloArgs = [];
    }

    const mergedPorts = {
      ...APOLLO_DEFAULT_PORTS,
      ...(managed?.https_port ? { https: clampedFiniteInt(managed.https_port, 47984, 1, 65535) } : {}),
      ...(managed?.http_port ? { http: clampedFiniteInt(managed.http_port, 47989, 1, 65535) } : {}),
      ...(managed?.webui_port ? { web: clampedFiniteInt(managed.webui_port, 47990, 1, 65535) } : {}),
      ...(managed?.rtsp_port ? { rtsp: clampedFiniteInt(managed.rtsp_port, 48010, 1, 65535) } : {}),
      ...(options.apolloPorts ?? {}),
    };
    this.#apolloPorts = mergedPorts;

    const defaultUrl = `https://127.0.0.1:${mergedPorts.web}`;
    this.#apolloApiUrl = String(options.apolloApiUrl || defaultUrl).replace(/\/+$/, "");
    this.#apolloUsername = String(options.apolloUsername ?? managed?.webui_user ?? "");
    this.#apolloPassword = String(options.apolloPassword ?? managed?.webui_pass ?? "");
    this.#apolloStateFile = options.apolloStateFile
      ? path.resolve(options.apolloStateFile)
      : path.join(this.#apolloDir, "config", "sunshine_state.json");
    this.#apolloConfigFile = options.apolloConfigFile
      ? path.resolve(options.apolloConfigFile)
      : managed?.config_file
        ? path.resolve(String(managed.config_file))
        : path.join(this.#apolloDir, "config", "sunshine.conf");

    this.#managedStartCmd =
      !this.#lockscreenRescue && Array.isArray(options.managedStartCmd) && options.managedStartCmd.length > 0
        ? options.managedStartCmd.map(String)
        : null;
    this.#managedStopCmd =
      !this.#lockscreenRescue && Array.isArray(options.managedStopCmd) && options.managedStopCmd.length > 0
        ? options.managedStopCmd.map(String)
        : null;
    const rawSvcName = this.#lockscreenRescue
      ? "ApolloService"
      : String(options.apolloServiceName ?? managed?.service_name ?? "ApolloService").trim();
    this.#apolloServiceName = /^[A-Za-z0-9._-]{1,64}$/.test(rawSvcName) ? rawSvcName : "ApolloService";
    this.#preferWindowsService = options.preferWindowsService !== false;
    this.#serviceController =
      options.serviceController && typeof options.serviceController === "object" ? options.serviceController : null;
    this.#startupWaitMs = clampedFiniteInt(options.startupWaitMs, 25_000, 1_000, 45_000);
    this.#serviceStopWaitMs = clampedFiniteInt(options.serviceStopWaitMs, 30_000, 500, 45_000);
    this.#ffmpegPath = options.ffmpegPath
      ? String(options.ffmpegPath)
      : RemoteHostAdapter.#resolveDefaultFfmpegPath({ apolloDir: this.#apolloDir, workDir: this.#workDir });
    this.#lanIpsProvider = typeof options.lanIpsProvider === "function" ? options.lanIpsProvider : () => [];
  }

  static #resolveDefaultFfmpegPath({ apolloDir = "", workDir = "" } = {}) {
    if (process.platform === "win32") {
      const candidates = [
        apolloDir ? path.join(apolloDir, "ffmpeg.exe") : "",
        workDir ? path.join(workDir, "tools", "ffmpeg.exe") : "",
        process.env.LOCALAPPDATA
          ? path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe")
          : "",
      ].filter(Boolean);
      for (const candidate of candidates) {
        if (fsSync.existsSync(candidate)) return candidate;
      }
    }
    return "ffmpeg";
  }

  resetForStart() {
    this.#closed = false;
    this.#focusProbe.resetForStart();
  }

  get apolloPorts() {
    return { ...this.#apolloPorts };
  }

  getLanIps() {
    try {
      const ips = this.#lanIpsProvider();
      return Array.isArray(ips) ? ips.filter((x) => typeof x === "string" && x.length > 0) : [];
    } catch {
      return [];
    }
  }

  async getHostCapabilities({ forceRefresh = false } = {}) {
    const now = Date.now();
    const allowForce = forceRefresh && now - this.#lastForceRefreshAtMs >= CAPABILITIES_REFRESH_COOLDOWN_MS;
    if (!allowForce && this.#capCache && now - this.#capCacheAtMs < CAPABILITIES_CACHE_TTL_MS) {
      return this.#capCache;
    }
    if (this.#inflightCapProbe) return await this.#inflightCapProbe;

    if (allowForce) this.#lastForceRefreshAtMs = now;
    this.#inflightCapProbe = (async () => {
      try {
        let result;
        if (this.#serviceController && typeof this.#serviceController.getCapabilities === "function") {
          const override = await this.#serviceController.getCapabilities();
          const base =
            process.platform === "win32"
              ? await this.#probeWindowsHardware()
              : {
                  ok: true,
                  caps: {
                    hostname: os.hostname(),
                    os: `${os.platform()} ${os.release()}`,
                    displays: [],
                    gpus: [],
                    gpu_encoders: [],
                    wallpaper_path: null,
                    uac_service_installed: false,
                    sudovda_installed: false,
                  },
                };
          result = {
            ok: true,
            caps: {
              ...base.caps,
              ...(override && typeof override === "object" ? override : {}),
            },
          };
        } else {
          result =
            process.platform === "win32"
              ? await this.#probeWindowsHardware()
              : {
                  ok: true,
                  caps: {
                    hostname: os.hostname(),
                    os: `${os.platform()} ${os.release()}`,
                    displays: [],
                    gpus: [],
                    gpu_encoders: [],
                    wallpaper_path: null,
                    uac_service_installed: false,
                    sudovda_installed: false,
                  },
                };
        }
        if (result.ok) {
          this.#capCache = result.caps;
          this.#capCacheAtMs = Date.now();
          return result.caps;
        }
        // On transient probe failure, keep previous good cache if present; never poison 30s cache with empty data
        return this.#capCache ?? result.caps;
      } finally {
        this.#inflightCapProbe = null;
      }
    })();

    return await this.#inflightCapProbe;
  }

  async #probeWindowsHardware() {
    // In Session 0 pre-logon rescue mode, skip heavy C# Add-Type compilation (which can hit 5s cold-boot timeout)
    // and skip HKCU/APPDATA wallpaper lookup; query registry GPUs, SudoVDA, and ApolloService directly (<200ms).
    const psScript = this.#lockscreenRescue
      ? `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$gpuProps = @(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*')
$gpus = @($gpuProps | Where-Object { $_.DriverDesc } | ForEach-Object { [string]$_.DriverDesc })
$sudovda = [bool]($gpuProps | Where-Object { ([string]$_.DriverDesc -match 'sudovda|sudomaker') -or ([string]$_.MatchingDeviceId -match 'sudovda|sudomaker') } | Select-Object -First 1)
$svcName = $env:CATLINK_APOLLO_SERVICE_NAME
$apolloRoot = [string]$env:CATLINK_APOLLO_DIR
$uacSvc = $false
if ($svcName -and $apolloRoot) {
  $svcKey = Get-ItemProperty -Path ("HKLM:\\SYSTEM\\CurrentControlSet\\Services\\" + $svcName) -ErrorAction SilentlyContinue
  if ($null -ne $svcKey -and ([int]$svcKey.Start -eq 2 -or [int]$svcKey.Start -eq 3)) {
    $rawImg = [string]$svcKey.ImagePath
    $hasLeadSpace = $rawImg.Length -gt 0 -and [char]::IsWhiteSpace($rawImg[0])
    $imgClean = ($rawImg -replace '"', '').Trim().ToLower()
    $rootPrefix = ($apolloRoot.TrimEnd('\\') + '\\').ToLower()
    if (-not $hasLeadSpace -and $imgClean.StartsWith($rootPrefix) -and ($imgClean -match 'sunshinesvc')) {
      $id = [Security.Principal.WindowsIdentity]::GetCurrent()
      $isSystemOrAdmin = ($id.User.Value -eq 'S-1-5-18') -or (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      if ($isSystemOrAdmin) { $uacSvc = $true }
    }
  }
}
@{ displays = @(); gpus = @($gpus); wallpaper_path = $null; uac_service_installed = $uacSvc; sudovda_installed = $sudovda } | ConvertTo-Json -Depth 4 -Compress
`.trim()
      : `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class CatLinkDisplayProbe {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DISPLAY_DEVICE {
    public int cb;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
    public int StateFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;
    public int dmFields; public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation;
    public int dmDisplayFixedOutput; public short dmColor; public short dmDuplex; public short dmYResolution;
    public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency;
    public int dmICMMethod; public int dmICMIntent; public int dmMediaType; public int dmDitherType;
    public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool EnumDisplaySettingsEx(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode, uint dwFlags);
  public static object[] ListDisplays() {
    var list = new List<object>();
    for (uint i = 0; i < 16; i++) {
      var dd = new DISPLAY_DEVICE(); dd.cb = Marshal.SizeOf(dd);
      if (!EnumDisplayDevices(null, i, ref dd, 0)) break;
      if ((dd.StateFlags & 1) == 0) continue;
      var dm = new DEVMODE(); dm.dmSize = (short)Marshal.SizeOf(dm);
      if (!EnumDisplaySettingsEx(dd.DeviceName, -1, ref dm, 0)) continue;
      list.Add(new {
        id = dd.DeviceName,
        name = dd.DeviceString,
        primary = (dd.StateFlags & 4) != 0,
        width = dm.dmPelsWidth,
        height = dm.dmPelsHeight,
        refresh_hz = dm.dmDisplayFrequency,
        x = dm.dmPositionX,
        y = dm.dmPositionY
      });
    }
    return list.ToArray();
  }
}
"@
$displays = [CatLinkDisplayProbe]::ListDisplays()
$gpuProps = @(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*')
$gpus = @($gpuProps | Where-Object { $_.DriverDesc } | ForEach-Object { [string]$_.DriverDesc })
$sudovda = [bool]($gpuProps | Where-Object { ([string]$_.DriverDesc -match 'sudovda|sudomaker') -or ([string]$_.MatchingDeviceId -match 'sudovda|sudomaker') } | Select-Object -First 1)
$svcName = $env:CATLINK_APOLLO_SERVICE_NAME
$apolloRoot = [string]$env:CATLINK_APOLLO_DIR
$uacSvc = $false
if ($svcName -and $apolloRoot) {
  $svcKey = Get-ItemProperty -Path ("HKLM:\\SYSTEM\\CurrentControlSet\\Services\\" + $svcName) -ErrorAction SilentlyContinue
  if ($null -ne $svcKey -and ([int]$svcKey.Start -eq 3)) {
    $rawImg = [string]$svcKey.ImagePath
    $hasLeadSpace = $rawImg.Length -gt 0 -and [char]::IsWhiteSpace($rawImg[0])
    $imgClean = ($rawImg -replace '"', '').Trim().ToLower()
    $rootPrefix = ($apolloRoot.TrimEnd('\\') + '\\').ToLower()
    if (-not $hasLeadSpace -and $imgClean.StartsWith($rootPrefix) -and ($imgClean -match 'sunshinesvc')) {
      $id = [Security.Principal.WindowsIdentity]::GetCurrent()
      $isAdmin = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      if ($isAdmin) {
        $uacSvc = $true
      } else {
        $curSid = $id.User.Value
        $sddl = ((& sc.exe sdshow $svcName 2>$null) -join '').Trim()
        if ($sddl.StartsWith('D:')) {
          $sIdx = $sddl.IndexOf('S:')
          $dPart = if ($sIdx -ge 0) { $sddl.Substring(0, $sIdx) } else { $sddl }
          $escSid = [regex]::Escape($curSid)
          foreach ($m in [regex]::Matches($dPart, "\\(A;[^;]*;([^;]*);;;$escSid\\)")) {
            $rights = $m.Groups[1].Value
            if (($rights -match 'GA|FA') -or (($rights -match 'RP') -and ($rights -match 'WP'))) {
              $uacSvc = $true
              break
            }
          }
        }
      }
    }
  }
}
$wp = (Get-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name WallPaper).WallPaper
if (-not $wp -or -not (Test-Path -LiteralPath $wp)) {
  $tc = Join-Path $env:APPDATA 'Microsoft\\Windows\\Themes\\TranscodedWallpaper'
  if (Test-Path -LiteralPath $tc) { $wp = $tc } else { $wp = $null }
}
@{ displays = @($displays); gpus = @($gpus); wallpaper_path = $wp; uac_service_installed = $uacSvc; sudovda_installed = $sudovda } | ConvertTo-Json -Depth 4 -Compress
`.trim();

    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
        {
          encoding: "utf8",
          timeout: this.#lockscreenRescue ? 8_000 : 5_000,
          maxBuffer: 512 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            CATLINK_APOLLO_SERVICE_NAME: this.#preferWindowsService ? this.#apolloServiceName : "",
            CATLINK_APOLLO_DIR: path.resolve(this.#apolloDir),
          },
        }
      );
      const parsed = JSON.parse(String(stdout ?? "").replace(/^\uFEFF/, "").trim() || "{}");
      const gpus = Array.isArray(parsed.gpus) ? parsed.gpus : [];
      return {
        ok: true,
        caps: {
          hostname: os.hostname(),
          os: `Windows ${os.release()}`,
          displays: Array.isArray(parsed.displays) ? parsed.displays : [],
          gpus,
          gpu_encoders: inferGpuEncoders(gpus),
          wallpaper_path: typeof parsed.wallpaper_path === "string" && parsed.wallpaper_path ? parsed.wallpaper_path : null,
          uac_service_installed: Boolean(parsed.uac_service_installed),
          sudovda_installed: Boolean(parsed.sudovda_installed),
        },
      };
    } catch {
      return {
        ok: false,
        caps: {
          hostname: os.hostname(),
          os: `Windows ${os.release()}`,
          displays: [],
          gpus: [],
          gpu_encoders: [],
          wallpaper_path: null,
          uac_service_installed: false,
          sudovda_installed: false,
        },
      };
    }
  }

  async #pruneStaleWallpaperFiles(keepBasename) {
    const now = Date.now();
    const ents = await fs.readdir(this.#cacheDir).catch(() => []);
    for (const name of ents) {
      if (name === keepBasename) continue;
      if (!name.startsWith("wallpaper_") && !name.startsWith(".tmp_wp_")) continue;
      const full = path.join(this.#cacheDir, name);
      const st = await fs.stat(full).catch(() => null);
      if (st?.isFile() && now - st.mtimeMs > WALLPAPER_PRUNE_GRACE_MS) {
        await fs.unlink(full).catch(() => {});
      }
    }
  }

  async #generateWindowsNativeWallpaperThumb(wpPath, baseHash, { allowTranscodedFallback = false } = {}) {
    if (process.platform !== "win32") return null;
    const etag = `${baseHash}j`;
    const destPath = path.join(this.#cacheDir, `wallpaper_${etag}.jpg`);
    const tmpPath = path.join(
      this.#cacheDir,
      `.tmp_wp_${etag}_${process.pid}_${crypto.randomBytes(3).toString("hex")}.jpg`
    );
    const ext = path.extname(String(wpPath || "")).toLowerCase();
    const shouldAllowTranscoded =
      allowTranscodedFallback || ext === ".webp" || ext === ".avif" || ext === ".heic" || ext === ".jxl";
    const fallbackTranscoded =
      shouldAllowTranscoded && process.env.APPDATA
        ? path.join(process.env.APPDATA, "Microsoft", "Windows", "Themes", "TranscodedWallpaper")
        : "";
    // Single-process .NET System.Drawing decoder: decodes wallpaper ONCE in memory and steps through
    // bounded (maxW, maxH, quality) tiers into a MemoryStream until <= MAX_WALLPAPER_THUMB_BYTES.
    const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$srcPath = $env:CATLINK_WP_SRC
$altPath = $env:CATLINK_WP_ALT
$dstPath = $env:CATLINK_WP_DST
$maxBytes = [int]$env:CATLINK_WP_MAXBYTES
$candidates = @($srcPath)
if ($altPath -and ($altPath -ne $srcPath) -and (Test-Path -LiteralPath $altPath)) { $candidates += $altPath }
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
if ($null -eq $codec) { throw 'no_jpeg_codec' }
$tiers = @(
  @(720, 720, 78),
  @(560, 560, 62),
  @(420, 420, 48),
  @(320, 320, 36)
)
$written = $false
foreach ($cand in $candidates) {
  $ms = $null
  $img = $null
  try {
    $bytes = [System.IO.File]::ReadAllBytes($cand)
    $ms = New-Object System.IO.MemoryStream(,$bytes)
    $img = [System.Drawing.Image]::FromStream($ms)
    $w = $img.Width
    $h = $img.Height
    if ($w -le 0 -or $h -le 0) { continue }
    foreach ($tier in $tiers) {
      $maxW = [double]$tier[0]
      $maxH = [double]$tier[1]
      $qual = [long]$tier[2]
      $scale = [Math]::Min(1.0, [Math]::Min($maxW / [double]$w, $maxH / [double]$h))
      $newW = [Math]::Max(1, [int][Math]::Round($w * $scale))
      $newH = [Math]::Max(1, [int][Math]::Round($h * $scale))
      $bmp = $null
      $gfx = $null
      $ep = $null
      $outMs = $null
      try {
        $bmp = New-Object System.Drawing.Bitmap($newW, $newH, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
        $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $gfx.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $gfx.DrawImage($img, 0, 0, $newW, $newH)
        $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
        $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $qual)
        $outMs = New-Object System.IO.MemoryStream
        $bmp.Save($outMs, $codec, $ep)
        if ($outMs.Length -gt 0 -and $outMs.Length -le $maxBytes) {
          [System.IO.File]::WriteAllBytes($dstPath, $outMs.ToArray())
          $written = $true
          break
        }
      } finally {
        if ($outMs) { $outMs.Dispose() }
        if ($ep) { $ep.Dispose() }
        if ($gfx) { $gfx.Dispose() }
        if ($bmp) { $bmp.Dispose() }
      }
    }
    if ($written) { break }
  } catch {
    continue
  } finally {
    if ($img) { $img.Dispose() }
    if ($ms) { $ms.Dispose() }
  }
}
if (-not $written) { exit 2 }
`.trim();

    try {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
        {
          timeout: 12_000,
          windowsHide: true,
          env: {
            ...process.env,
            CATLINK_WP_SRC: wpPath,
            CATLINK_WP_ALT: fallbackTranscoded,
            CATLINK_WP_DST: tmpPath,
            CATLINK_WP_MAXBYTES: String(MAX_WALLPAPER_THUMB_BYTES),
          },
        }
      );
      const outStat = await fs.stat(tmpPath).catch(() => null);
      if (outStat?.isFile() && outStat.size > 0 && outStat.size <= MAX_WALLPAPER_THUMB_BYTES) {
        await fs.rename(tmpPath, destPath);
        await fs.unlink(path.join(this.#cacheDir, `wallpaper_${baseHash}w.webp`)).catch(() => {});
        await this.#pruneStaleWallpaperFiles(path.basename(destPath));
        return { etag, filePath: destPath, bytes: outStat.size, mime: "image/jpeg" };
      }
      await fs.unlink(tmpPath).catch(() => {});
    } catch {
      await fs.unlink(tmpPath).catch(() => {});
    }
    return null;
  }

  async getWallpaperThumbnail({ caps = null } = {}) {
    const resolvedCaps = caps ?? (await this.getHostCapabilities());
    const wpPath = resolvedCaps?.wallpaper_path;
    if (!wpPath) return null;

    let st;
    try {
      st = await fs.stat(wpPath);
      if (!st.isFile() || st.size <= 0) return null;
    } catch {
      return null;
    }

    const cacheKey = `${wpPath}|${st.size}|${Math.floor(st.mtimeMs)}`;
    const baseHash = crypto.createHash("sha256").update(cacheKey, "utf8").digest("hex").slice(0, 19);
    const webpEtag = `${baseHash}w`;
    const jpegEtag = `${baseHash}j`;

    if (this.#thumbCache && (this.#thumbCache.etag === webpEtag || this.#thumbCache.etag === jpegEtag)) {
      const ok = await fs
        .stat(this.#thumbCache.filePath)
        .then((s) => s.isFile() && s.size <= MAX_WALLPAPER_THUMB_BYTES)
        .catch(() => false);
      if (ok) return this.#thumbCache;
    }

    // Failure negative cache prevents repeated thumbnail storms on unreadable/oversized wallpaper
    if (
      this.#thumbFailCache &&
      this.#thumbFailCache.key === cacheKey &&
      Date.now() - this.#thumbFailCache.failedAtMs < WALLPAPER_FAIL_CACHE_TTL_MS
    ) {
      return null;
    }

    if (this.#inflightThumb) return await this.#inflightThumb;

    this.#inflightThumb = (async () => {
      try {
        await fs.mkdir(this.#cacheDir, { recursive: true });
        for (const [etag, ext, mime] of [
          [webpEtag, "webp", "image/webp"],
          [jpegEtag, "jpg", "image/jpeg"],
        ]) {
          const cachedPath = path.join(this.#cacheDir, `wallpaper_${etag}.${ext}`);
          const existing = await fs.stat(cachedPath).catch(() => null);
          if (existing?.isFile() && existing.size > 0 && existing.size <= MAX_WALLPAPER_THUMB_BYTES) {
            this.#thumbCache = { etag, filePath: cachedPath, bytes: existing.size, mime };
            this.#thumbFailCache = null;
            return this.#thumbCache;
          }
        }

        const destPath = path.join(this.#cacheDir, `wallpaper_${webpEtag}.webp`);
        const attempts = [
          { scale: "'min(720,iw)':-2", quality: 72 },
          { scale: "'min(560,iw)':-2", quality: 52 },
          { scale: "'min(420,iw)':-2", quality: 38 },
        ];
        for (const step of attempts) {
          const tmpPath = path.join(
            this.#cacheDir,
            `.tmp_wp_${webpEtag}_${process.pid}_${crypto.randomBytes(3).toString("hex")}.webp`
          );
          try {
            await execFileAsync(
              this.#ffmpegPath,
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                wpPath,
                "-vf",
                `scale=${step.scale}`,
                "-pix_fmt",
                "yuv420p",
                "-vframes",
                "1",
                "-c:v",
                "libwebp",
                "-quality",
                String(step.quality),
                tmpPath,
              ],
              { timeout: 8_000, windowsHide: true }
            );
            const outStat = await fs.stat(tmpPath).catch(() => null);
            if (outStat?.isFile() && outStat.size > 0 && outStat.size <= MAX_WALLPAPER_THUMB_BYTES) {
              await fs.rename(tmpPath, destPath);
              await fs.unlink(path.join(this.#cacheDir, `wallpaper_${jpegEtag}.jpg`)).catch(() => {});
              await this.#pruneStaleWallpaperFiles(path.basename(destPath));
              this.#thumbCache = { etag: webpEtag, filePath: destPath, bytes: outStat.size, mime: "image/webp" };
              this.#thumbFailCache = null;
              return this.#thumbCache;
            }
            await fs.unlink(tmpPath).catch(() => {});
          } catch (err) {
            await fs.unlink(tmpPath).catch(() => {});
            if (err?.code === "ENOENT") break;
          }
        }

        // Zero-dependency Windows native fallback when ffmpeg is absent or cannot decode wallpaper
        const nativeThumb = await this.#generateWindowsNativeWallpaperThumb(wpPath, baseHash, {
          allowTranscodedFallback: caps === null,
        });
        if (nativeThumb) {
          this.#thumbCache = nativeThumb;
          this.#thumbFailCache = null;
          return this.#thumbCache;
        }

        await this.#pruneStaleWallpaperFiles("");
        this.#thumbFailCache = { key: cacheKey, failedAtMs: Date.now() };
        return null;
      } finally {
        this.#inflightThumb = null;
      }
    })();

    return await this.#inflightThumb;
  }

  async readClipboardText() {
    if (process.platform !== "win32") return "";
    if (this.#inflightClipRead) return await this.#inflightClipRead;
    this.#inflightClipRead = (async () => {
      try {
        const ps = [
          "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
          "$t = Get-Clipboard -Raw -ErrorAction SilentlyContinue;",
          "if ($null -eq $t) { '' } else {",
          "  $s = [string]$t; $enc = [System.Text.Encoding]::UTF8; $b = $enc.GetBytes($s);",
          `  if ($b.Length -gt ${MAX_REMOTE_CLIPBOARD_BYTES}) {`,
          `    $n = ${MAX_REMOTE_CLIPBOARD_BYTES};`,
          "    while ($n -gt 0 -and (($b[$n] -band 0xC0) -eq 0x80)) { $n-- }",
          "    $b = $b[0..($n-1)];",
          "  }",
          "  [Convert]::ToBase64String($b)",
          "}",
        ].join(" ");
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
          {
            encoding: "utf8",
            timeout: 3_000,
            maxBuffer: Math.ceil((MAX_REMOTE_CLIPBOARD_BYTES * 4) / 3) + 8192,
            windowsHide: true,
          }
        );
        const b64 = String(stdout ?? "").trim();
        if (!b64) return "";
        const text = Buffer.from(b64, "base64").toString("utf8");
        return truncateUtf8Bytes(text, MAX_REMOTE_CLIPBOARD_BYTES);
      } finally {
        this.#inflightClipRead = null;
      }
    })();
    return await this.#inflightClipRead;
  }

  /**
   * Starts a single lightweight hidden PowerShell watcher for active remote sessions.
   * Calls Win32 GetClipboardSequenceNumber() in-process (~0% CPU, zero repeated CLR cold-starts).
   * When `multimodal: true`, emits `{ kind, text, imageBuf, mime, width, height, sha256, seqNum }`.
   */
  startClipboardWatcher(onTextChange, { pollMs = 600, multimodal = false, onExit = null } = {}) {
    if (process.platform !== "win32" || this.#closed || typeof onTextChange !== "function") {
      return null;
    }
    this.stopClipboardWatcher();
    if (multimodal) {
      const handle = startWin32MultimodalClipboardWatcher(
        (sample) => {
          if (this.#closed || this.#clipWatcherChild !== handle.child) return;
          onTextChange(sample);
        },
        {
          pollMs,
          maxTextBytes: MAX_REMOTE_CLIPBOARD_BYTES,
          maxImageBytes: MAX_REMOTE_CLIPBOARD_IMAGE_BYTES,
        }
      );
      if (!handle) return null;
      this.#clipWatcherChild = handle.child;
      handle.child.once("exit", () => {
        if (this.#clipWatcherChild === handle.child) {
          this.#clipWatcherChild = null;
          if (typeof onExit === "function") {
            try { onExit(); } catch {}
          }
        }
      });
      return () => {
        if (this.#clipWatcherChild === handle.child) this.#clipWatcherChild = null;
        handle.stop();
      };
    }
    const interval = clampedFiniteInt(pollMs, 600, 200, 5_000);
    const ps = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public class CatLinkClipSeq {
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
"@
$enc = [System.Text.Encoding]::UTF8
$last = [CatLinkClipSeq]::GetClipboardSequenceNumber()
while ($true) {
  Start-Sleep -Milliseconds ${interval}
  $cur = [CatLinkClipSeq]::GetClipboardSequenceNumber()
  if ($cur -ne $last) {
    $last = $cur
    $t = Get-Clipboard -Raw -ErrorAction SilentlyContinue
    if ($null -eq $t) { $b64 = '' } else {
      $b = $enc.GetBytes([string]$t)
      if ($b.Length -gt ${MAX_REMOTE_CLIPBOARD_BYTES}) {
        $n = ${MAX_REMOTE_CLIPBOARD_BYTES}
        while ($n -gt 0 -and (($b[$n] -band 0xC0) -eq 0x80)) { $n-- }
        $b = $b[0..($n-1)]
      }
      $b64 = [Convert]::ToBase64String($b)
    }
    [Console]::Out.WriteLine($b64)
    [Console]::Out.Flush()
  }
}
`.trim();

    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
    );
    this.#clipWatcherChild = child;
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (this.#closed || this.#clipWatcherChild !== child) return;
      try {
        const trimmed = String(line ?? "").trim();
        const text = trimmed ? truncateUtf8Bytes(Buffer.from(trimmed, "base64").toString("utf8"), MAX_REMOTE_CLIPBOARD_BYTES) : "";
        onTextChange(text);
      } catch {}
    });
    child.on("error", () => {});
    child.once("exit", () => {
      rl.close();
      if (this.#clipWatcherChild === child) {
        this.#clipWatcherChild = null;
        if (typeof onExit === "function") {
          try { onExit(); } catch {}
        }
      }
    });
    return () => {
      rl.close();
      if (this.#clipWatcherChild === child) this.#clipWatcherChild = null;
      if (child.exitCode === null) {
        try { child.kill(); } catch {}
      }
    };
  }

  stopClipboardWatcher() {
    const child = this.#clipWatcherChild;
    this.#clipWatcherChild = null;
    if (child && child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  }

  warmupInputFocus() {
    if (this.#closed) return;
    this.#focusProbe.warmup();
  }

  async queryInputFocus(options = {}) {
    if (this.#closed) {
      return {
        editable: false,
        cursor_kind: "other",
        control_type: "Unknown",
        reason: "adapter_closed",
        has_caret: false,
        caret_blinking: false,
        pointer_in_focus_rect: null,
        point_editable: null,
        focus_rect: null,
        elapsed_ms: 0,
      };
    }
    return await this.#focusProbe.query(options);
  }

  stopInputFocusProbe() {
    this.#focusProbe.stop();
  }

  async readClipboardSnapshot() {
    if (process.platform !== "win32") {
      return { kind: "empty", mime: "text/plain", text: "", imageBuf: null, bytes: 0, sha256: crypto.createHash("sha256").update("").digest("hex"), width: null, height: null, seqNum: 0 };
    }
    return await readWin32ClipboardSnapshot({
      maxTextBytes: MAX_REMOTE_CLIPBOARD_BYTES,
      maxImageBytes: MAX_REMOTE_CLIPBOARD_IMAGE_BYTES,
    });
  }

  async writeClipboardImage(imageBuf) {
    return await writeWin32ClipboardImage(imageBuf, {
      maxImageBytes: MAX_REMOTE_CLIPBOARD_IMAGE_BYTES,
    });
  }

  async writeClipboardText(text) {
    const str = String(text ?? "");
    const buf = Buffer.from(str, "utf8");
    if (buf.length > MAX_REMOTE_CLIPBOARD_BYTES) {
      throw createRelayError("CLIPBOARD_TOO_LARGE", `Clipboard text exceeds ${MAX_REMOTE_CLIPBOARD_BYTES} bytes limit`);
    }
    if (process.platform !== "win32") return { seqNum: 0 };
    const b64 = buf.toString("base64");
    const ps = [
      "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
      "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class CatLinkClipTxtSeq { [DllImport(\"user32.dll\")] public static extern uint GetClipboardSequenceNumber(); }';",
      "$b64 = [Console]::In.ReadToEnd().Trim();",
      "if ([string]::IsNullOrEmpty($b64)) { Set-Clipboard -Value $null } else {",
      "  $txt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64));",
      "  if ($txt.Length -eq 0) { Set-Clipboard -Value $null } else { Set-Clipboard -Value $txt }",
      "};",
      "[CatLinkClipTxtSeq]::GetClipboardSequenceNumber()",
    ].join(" ");
    return await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
      );
      let stdoutStr = "";
      let stderrLen = 0;
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        done(createRelayError("CLIPBOARD_WRITE_TIMEOUT", "Timed out writing system clipboard"));
      }, 4_000);
      timer.unref?.();
      child.stdout.on("data", (d) => {
        if (stdoutStr.length < 256) stdoutStr += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        stderrLen += d.length;
        if (stderrLen > 2048) child.stderr.pause();
      });
      child.stdin.on("error", () => {}); // Prevent unhandled EPIPE crash if PowerShell exits early
      child.once("error", () => done(createRelayError("CLIPBOARD_WRITE_FAILED", "Failed to launch clipboard writer")));
      child.once("exit", (code) => {
        const seqNum = Number(String(stdoutStr).trim().split(/\r?\n/).pop() ?? 0) || 0;
        if (code === 0) done(null, { seqNum });
        else done(createRelayError("CLIPBOARD_WRITE_FAILED", `Clipboard write failed with exit code ${code ?? -1}`));
      });
      child.stdin.end(b64, "utf8");
    });
  }

  isApolloInstalled() {
    if (this.#managedStartCmd) {
      const bin = this.#managedStartCmd[0];
      if (bin.includes("/") || bin.includes("\\")) {
        return fsSync.existsSync(bin);
      }
      return true;
    }
    return fsSync.existsSync(this.#apolloExe);
  }

  async getApolloStatus() {
    const installed = this.isApolloInstalled();
    const [httpUp, webUp] = await Promise.all([
      isTcpPortOpen("127.0.0.1", this.#apolloPorts.http, 200),
      isTcpPortOpen("127.0.0.1", this.#apolloPorts.web, 200),
    ]);
    return {
      installed,
      running: httpUp || webUp,
      http_ready: httpUp,
      web_ready: webUp,
      ports: { ...this.#apolloPorts },
    };
  }

  /**
   * Probes loopback Apollo `/serverinfo` (unauthenticated GameStream XML) and falls back to
   * `/api/clients/list` `connected` flag to determine whether any Moonlight/CatLink client is
   * actively streaming right now. Prevents automatic warmup/idle reclaimers from ever killing a live stream!
   */
  async hasActiveApolloStream({ timeoutMs = 1_500 } = {}) {
    const httpPort = Number(this.#apolloPorts?.http ?? 47989);
    if (Number.isInteger(httpPort) && httpPort >= 1 && httpPort <= 65535) {
      const xml = await new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        const req = http.request(
          { host: "127.0.0.1", port: httpPort, path: "/serverinfo", method: "GET", timeout: timeoutMs },
          (res) => {
            const chunks = [];
            let total = 0;
            res.on("data", (c) => {
              total += c.length;
              if (total <= 32_768) chunks.push(c);
            });
            res.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
            res.on("error", () => finish(""));
          }
        );
        req.on("timeout", () => {
          try { req.destroy(); } catch {}
          finish("");
        });
        req.on("error", () => finish(""));
        req.end();
      });
      if (xml) {
        const gameMatch = /<currentgame>\s*(\d+)\s*<\/currentgame>/i.exec(xml);
        if (gameMatch && Number(gameMatch[1]) > 0) return true;
        if (/<state>[^<]*_BUSY\s*<\/state>/i.test(xml)) return true;
      }
    }
    try {
      const listRes = await this.#callApolloAdminApi("/api/clients/list", { method: "GET", timeoutMs });
      if (listRes.status >= 200 && listRes.status < 300) {
        const certs = Array.isArray(listRes.json?.named_certs) ? listRes.json.named_certs : [];
        if (certs.some((c) => c && c.connected === true)) return true;
      }
    } catch {}
    return false;
  }

  async #loginApolloCookie() {
    if (!this.#apolloUsername && !this.#apolloPassword) return { ok: false, fallbackBasic: false };
    if (this.#inflightApolloLogin) return await this.#inflightApolloLogin;
    this.#inflightApolloLogin = (async () => {
      try {
        const res = await requestLoopbackHttpsJson(`${this.#apolloApiUrl}/api/login`, {
          method: "POST",
          bodyObj: { username: this.#apolloUsername, password: this.#apolloPassword },
          timeoutMs: 4_000,
        });
        if (res.status === 404 || res.status === 405) {
          // Legacy Sunshine without /api/login -> fall back to HTTP Basic Auth
          return { ok: false, fallbackBasic: true };
        }
        const cookie = extractCookieHeader(res.headers["set-cookie"]);
        if (res.status >= 200 && res.status < 300 && cookie) {
          this.#apolloCookie = cookie;
          return { ok: true, fallbackBasic: false };
        }
        return { ok: false, fallbackBasic: false, status: res.status };
      } finally {
        this.#inflightApolloLogin = null;
      }
    })();
    return await this.#inflightApolloLogin;
  }

  /**
   * Calls Apollo v0.4.6+ loopback WebUI API using Cookie auth (/api/login -> Set-Cookie),
   * automatically retrying once on 401 and gracefully falling back to Basic Auth for legacy Sunshine.
   */
  async #callApolloAdminApi(apiPath, { method = "GET", bodyObj = null, timeoutMs = 4_000 } = {}) {
    const cleanPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    const url = `${this.#apolloApiUrl}${cleanPath}`;
    let useBasic = false;

    if (!this.#apolloCookie && (this.#apolloUsername || this.#apolloPassword)) {
      const login = await this.#loginApolloCookie();
      if (login.fallbackBasic) useBasic = true;
    }

    let res = await requestLoopbackHttpsJson(url, {
      method,
      cookie: useBasic ? "" : this.#apolloCookie,
      username: useBasic ? this.#apolloUsername : "",
      password: useBasic ? this.#apolloPassword : "",
      bodyObj,
      timeoutMs,
    });

    if (res.status === 401 && (this.#apolloUsername || this.#apolloPassword)) {
      this.#apolloCookie = "";
      const relogin = await this.#loginApolloCookie();
      const retryBasic = relogin.fallbackBasic;
      if (relogin.ok || retryBasic) {
        res = await requestLoopbackHttpsJson(url, {
          method,
          cookie: retryBasic ? "" : this.#apolloCookie,
          username: retryBasic ? this.#apolloUsername : "",
          password: retryBasic ? this.#apolloPassword : "",
          bodyObj,
          timeoutMs,
        });
      }
    }
    return res;
  }

  async listApolloApps() {
    try {
      const res = await this.#callApolloAdminApi("/api/apps", { method: "GET", timeoutMs: 3_000 });
      if (res.status < 200 || res.status >= 300) return [];
      const rawApps = Array.isArray(res.json?.apps) ? res.json.apps : [];
      return rawApps.map((a) => ({
        name: String(a?.name ?? ""),
        uuid: String(a?.uuid ?? ""),
        virtual_display: Boolean(a?.["virtual-display"] ?? a?.virtual_display ?? false),
      })).filter((a) => a.name.length > 0);
    } catch {
      return [];
    }
  }

  /**
   * Idempotently ensures CatLink paired clients on Apollo v0.4.6+ have full streaming/input permissions
   * (`perm = 119480064`). Apollo grants `_all` only to the 1st paired client and defaults subsequent clients
   * to `_default = 50331648` (list+view only, missing `launch=67108864` & mouse/kbd -> Moonlight Error 403).
   */
  async ensureCatLinkClientsFullPerm({ clientUuid = "", clientName = "", retries = 0 } = {}) {
    const targetUuid = String(clientUuid || "").trim().toLowerCase();
    const targetName = String(clientName || "").trim().toLowerCase();
    const matchesTarget = (c) => {
      const cu = String(c?.uuid ?? "").trim().toLowerCase();
      const cn = String(c?.name ?? "").trim();
      if (targetUuid && cu === targetUuid) return true;
      if (targetName && cn.toLowerCase() === targetName) return true;
      return /^catlink(?:[-_\s]|$)/i.test(cn);
    };

    const maxAttempts = Math.max(1, Math.min(4, Number(retries || 0) + 1));
    let checked = 0;
    let upgraded = 0;
    let failed = 0;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 250));
      }
      let listRes;
      try {
        listRes = await this.#callApolloAdminApi("/api/clients/list", { method: "GET", timeoutMs: 3_000 });
      } catch {
        break;
      }
      if (listRes.status < 200 || listRes.status >= 300) break;
      const certs = Array.isArray(listRes.json?.named_certs) ? listRes.json.named_certs : [];
      checked = certs.length;

      let sawTarget = false;
      for (const c of certs) {
        if (!c || typeof c !== "object" || !c.uuid) continue;
        if (!matchesTarget(c)) continue;
        if (
          (targetUuid && String(c.uuid).trim().toLowerCase() === targetUuid) ||
          (targetName && String(c.name ?? "").trim().toLowerCase() === targetName)
        ) {
          sawTarget = true;
        }
        // Only touch Apollo clients that expose numeric `perm` and lack full bits (legacy Sunshine omits `perm`)
        if (c.perm === undefined || c.perm === null) continue;
        const curPerm = parseInt(String(c.perm), 10);
        if (!Number.isFinite(curPerm) || (curPerm & APOLLO_FULL_CLIENT_PERM) === APOLLO_FULL_CLIENT_PERM) {
          continue;
        }
        const updatePayload = {
          uuid: String(c.uuid),
          name: String(c.name ?? ""),
          display_mode: String(c.display_mode ?? "").trim(),
          allow_client_commands: Boolean(c.allow_client_commands),
          enable_legacy_ordering: Boolean(c.enable_legacy_ordering),
          always_use_virtual_display: Boolean(c.always_use_virtual_display),
          perm: APOLLO_FULL_CLIENT_PERM,
          do: Array.isArray(c.do) ? c.do : [],
          undo: Array.isArray(c.undo) ? c.undo : [],
        };
        try {
          const upRes = await this.#callApolloAdminApi("/api/clients/update", {
            method: "POST",
            bodyObj: updatePayload,
            timeoutMs: 3_000,
          });
          if (upRes.status >= 200 && upRes.status < 300 && upRes.json?.status !== false) {
            upgraded += 1;
          } else {
            failed += 1;
          }
        } catch {
          failed += 1;
        }
      }

      // If caller asked to promote a specific just-paired client not yet persisted in named_certs, retry briefly
      if (upgraded > 0 || (!targetUuid && !targetName) || sawTarget) {
        break;
      }
    }

    return { checked, upgraded, failed };
  }

  async isClientPaired({ clientUuid = "", clientName = "" } = {}) {
    const targetUuid = String(clientUuid || "").trim().toLowerCase();
    const targetName = String(clientName || "").trim().toLowerCase();
    const allowNameMatch = !targetUuid && targetName.length > 0 && !GENERIC_CLIENT_NAMES.has(targetName);
    if (!targetUuid && !allowNameMatch) return false;

    const matchList = (certs) => {
      if (!Array.isArray(certs)) return false;
      return certs.some((c) => {
        const u = String(c?.uuid ?? c?.uniqueid ?? "").trim().toLowerCase();
        const n = String(c?.name ?? "").trim().toLowerCase();
        if (targetUuid) return u === targetUuid;
        return allowNameMatch && n === targetName;
      });
    };

    // 1. Live Apollo v0.4.6 authoritative endpoint (/api/clients/list)
    try {
      const res = await this.#callApolloAdminApi("/api/clients/list", { method: "GET", timeoutMs: 2_500 });
      if (res.status >= 200 && res.status < 300 && res.json) {
        const certs = res.json?.named_certs ?? res.json?.named_devices ?? res.json?.clients ?? [];
        if (matchList(certs)) return true;
      }
    } catch {}

    // 2. Fallback to local sunshine_state.json
    try {
      const raw = await fs.readFile(this.#apolloStateFile, "utf8");
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
      const certs = parsed?.root?.named_devices ?? parsed?.root?.devices ?? parsed?.named_certs ?? [];
      return matchList(certs);
    } catch {
      return false;
    }
  }

  async #queryWindowsServiceState() {
    if (!this.#preferWindowsService || !this.#apolloServiceName) {
      return { installed: false, state: "DISABLED" };
    }
    if (this.#serviceController && typeof this.#serviceController.queryState === "function") {
      try {
        const res = await this.#serviceController.queryState(this.#apolloServiceName);
        if (typeof res === "string") {
          const upper = res.toUpperCase();
          return { installed: upper !== "NOT_INSTALLED" && upper !== "DISABLED", state: upper };
        }
        if (res && typeof res === "object") {
          return {
            installed: Boolean(res.installed),
            state: String(res.state ?? (res.installed ? "UNKNOWN" : "NOT_INSTALLED")).toUpperCase(),
          };
        }
      } catch {
        return { installed: false, state: "ERROR" };
      }
    }
    if (process.platform !== "win32") return { installed: false, state: "UNSUPPORTED" };
    try {
      const { stdout } = await execFileAsync("sc.exe", ["query", this.#apolloServiceName], {
        encoding: "utf8",
        timeout: 3_000,
        windowsHide: true,
      });
      const text = String(stdout ?? "");
      if (/\b4\s+RUNNING\b/i.test(text)) return { installed: true, state: "RUNNING" };
      if (/\b2\s+START_PENDING\b/i.test(text)) return { installed: true, state: "START_PENDING" };
      if (/\b3\s+STOP_PENDING\b/i.test(text)) return { installed: true, state: "STOP_PENDING" };
      if (/\b1\s+STOPPED\b/i.test(text)) return { installed: true, state: "STOPPED" };
      return { installed: true, state: "UNKNOWN" };
    } catch (err) {
      const out = `${err?.stdout ?? ""} ${err?.stderr ?? ""} ${err?.message ?? ""}`;
      if (/\b1060\b/.test(out)) return { installed: false, state: "NOT_INSTALLED" };
      return { installed: false, state: "ERROR" };
    }
  }

  async #startWindowsService() {
    if (this.#serviceController && typeof this.#serviceController.start === "function") {
      try {
        const res = await this.#serviceController.start(this.#apolloServiceName);
        if (res && typeof res === "object") {
          return { ok: res.ok !== false, ...res };
        }
        return { ok: res !== false };
      } catch (err) {
        return { ok: false, error: err?.message ?? String(err) };
      }
    }
    if (process.platform !== "win32") return { ok: false, error: "unsupported" };
    try {
      await execFileAsync("sc.exe", ["start", this.#apolloServiceName], {
        encoding: "utf8",
        timeout: 6_000,
        windowsHide: true,
      });
      return { ok: true };
    } catch (err) {
      const out = `${err?.stdout ?? ""} ${err?.stderr ?? ""} ${err?.message ?? ""}`;
      // 1056 = An instance of the service is already running (Windows SCM ALSO returns 1056 for STOP_PENDING!)
      if (/\b1056\b/.test(out)) {
        const cur = await this.#queryWindowsServiceState();
        if (cur.state === "RUNNING" || cur.state === "START_PENDING") {
          return { ok: true, alreadyRunning: true };
        }
        if (cur.state === "STOP_PENDING") {
          return { ok: false, stopPending: true, error: "1056_stop_pending" };
        }
      }
      return { ok: false, error: out.slice(0, 160) };
    }
  }

  async #stopWindowsService() {
    if (this.#serviceController && typeof this.#serviceController.stop === "function") {
      try {
        const res = await this.#serviceController.stop(this.#apolloServiceName);
        if (res && typeof res === "object") {
          return { ok: res.ok !== false, ...res };
        }
        return { ok: res !== false };
      } catch (err) {
        return { ok: false, error: err?.message ?? String(err) };
      }
    }
    if (process.platform !== "win32") return { ok: false, error: "unsupported" };
    try {
      await execFileAsync("sc.exe", ["stop", this.#apolloServiceName], {
        encoding: "utf8",
        timeout: 6_000,
        windowsHide: true,
      });
      return { ok: true };
    } catch (err) {
      const out = `${err?.stdout ?? ""} ${err?.stderr ?? ""} ${err?.message ?? ""}`;
      // 1062 = Service has not been started
      if (/\b1062\b/.test(out)) return { ok: true, alreadyStopped: true };
      // 1061 = Service cannot accept control messages (typically already in STOP_PENDING)
      if (/\b1061\b/.test(out)) {
        const cur = await this.#queryWindowsServiceState();
        if (cur.state === "STOP_PENDING") return { ok: true, alreadyStopping: true };
        if (cur.state === "STOPPED" || !cur.installed) return { ok: true, alreadyStopped: true };
      }
      return { ok: false, error: out.slice(0, 160) };
    }
  }

  async #waitForApolloStopped({ checkService = false, timeoutMs = 8_000 } = {}) {
    const deadline = Date.now() + Math.max(500, timeoutMs);
    while (Date.now() < deadline) {
      const [st, svc] = await Promise.all([
        this.getApolloStatus(),
        checkService ? this.#queryWindowsServiceState() : Promise.resolve({ installed: false, state: "STOPPED" }),
      ]);
      const svcDown = !checkService || !svc.installed || svc.state === "STOPPED";
      if (!st.running && svcDown) {
        return { stopped: true, service_state: svc.state };
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const [finalSt, finalSvc] = await Promise.all([
      this.getApolloStatus(),
      checkService ? this.#queryWindowsServiceState() : Promise.resolve({ installed: false, state: "STOPPED" }),
    ]);
    const svcDown = !checkService || !finalSvc.installed || finalSvc.state === "STOPPED";
    return { stopped: !finalSt.running && svcDown, service_state: finalSvc.state, timed_out: true };
  }

  async ensureApolloRunning({ displayMode = "primary", width = null, height = null, fps = null } = {}) {
    if (this.#inflightApolloStart) {
      return await this.#inflightApolloStart;
    }
    this.#inflightApolloStart = (async () => {
      try {
        if (this.#inflightApolloStop) {
          await this.#inflightApolloStop.catch(() => {});
        }
        const before = await this.getApolloStatus();
        if (before.http_ready && before.web_ready) {
          return { ...before, launched: false };
        }
        if (!before.installed) {
          return { ...before, launched: false, error_code: "APOLLO_NOT_INSTALLED" };
        }

        let spawnErr = null;
        if (!before.running) {
          if (this.#managedStartCmd) {
            const [cmd, ...args] = this.#managedStartCmd;
            const env = {
              ...process.env,
              CATLINK_REMOTE_DISPLAY_MODE: String(displayMode || "primary"),
              ...(width ? { CATLINK_REMOTE_WIDTH: String(width) } : {}),
              ...(height ? { CATLINK_REMOTE_HEIGHT: String(height) } : {}),
              ...(fps ? { CATLINK_REMOTE_FPS: String(fps) } : {}),
            };
            const child = spawn(cmd, args, {
              cwd: fsSync.existsSync(this.#apolloDir) ? this.#apolloDir : this.#workDir,
              env,
              detached: true,
              stdio: "ignore",
              windowsHide: true,
            });
            child.once("error", (err) => { spawnErr = err; });
            child.unref();
          } else {
            let launchedViaService = false;
            let serviceStillStopping = false;
            let svcState = await this.#queryWindowsServiceState();
            if (svcState.installed) {
              if (svcState.state === "STOP_PENDING") {
                const stopBudget = Math.min(this.#serviceStopWaitMs, Math.max(4_000, Math.min(12_000, this.#startupWaitMs)));
                await this.#waitForApolloStopped({ checkService: true, timeoutMs: stopBudget });
                svcState = await this.#queryWindowsServiceState();
              }
              if (svcState.state === "RUNNING" || svcState.state === "START_PENDING") {
                launchedViaService = true;
                this.#startedViaService = true;
              } else if (svcState.state === "STOP_PENDING") {
                serviceStillStopping = true;
              } else {
                let startRes = await this.#startWindowsService();
                if (!startRes.ok && startRes.stopPending) {
                  const retryBudget = Math.min(this.#serviceStopWaitMs, Math.max(4_000, Math.min(10_000, this.#startupWaitMs)));
                  const waited = await this.#waitForApolloStopped({ checkService: true, timeoutMs: retryBudget });
                  if (waited.stopped) {
                    startRes = await this.#startWindowsService();
                  } else {
                    serviceStillStopping = true;
                  }
                }
                if (startRes.ok) {
                  launchedViaService = true;
                  this.#startedViaService = true;
                }
              }
            }
            if (serviceStillStopping) {
              return { ...before, running: false, launched: false, error_code: "APOLLO_STOP_PENDING" };
            }
            if (!launchedViaService) {
              if (this.#lockscreenRescue) {
                return {
                  ...before,
                  running: false,
                  launched: false,
                  error_code: svcState.installed ? "APOLLO_START_FAILED" : "APOLLO_SERVICE_REQUIRED",
                };
              }
              this.#startedViaService = false;
              const child = spawn(this.#apolloExe, this.#apolloArgs, {
                cwd: path.dirname(this.#apolloExe),
                detached: true,
                stdio: "ignore",
                windowsHide: true,
              });
              child.once("error", (err) => { spawnErr = err; });
              child.unref();
            }
          }
        }

        const deadline = Date.now() + this.#startupWaitMs;
        while (!this.#closed && !spawnErr && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 80));
          if (spawnErr) break;
          const cur = await this.getApolloStatus();
          if (cur.http_ready && cur.web_ready) {
            if (!before.running) {
              await this.ensureCatLinkClientsFullPerm({ retries: 0 }).catch(() => null);
            }
            return { ...cur, launched: !before.running };
          }
        }
        const finalSt = await this.getApolloStatus();
        if (spawnErr) {
          return { ...finalSt, running: false, launched: false, error_code: "APOLLO_START_FAILED" };
        }
        const okReady = finalSt.http_ready && finalSt.web_ready;
        return {
          ...finalSt,
          launched: !before.running,
          ...(okReady || finalSt.running ? {} : { error_code: "APOLLO_START_TIMEOUT" }),
        };
      } finally {
        this.#inflightApolloStart = null;
      }
    })();
    return await this.#inflightApolloStart;
  }

  async pairApolloPin({ pin, clientName = "CatLink-Client" }) {
    const cleanPin = String(pin ?? "").trim();
    if (!/^\d{4}$/.test(cleanPin)) {
      throw createRelayError("PIN_INVALID", "Apollo pairing PIN must be exactly 4 digits");
    }
    const safeName =
      String(clientName ?? "CatLink-Client")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 64) || "CatLink-Client";
    const res = await this.#callApolloAdminApi("/api/pin", {
      method: "POST",
      bodyObj: { pin: cleanPin, name: safeName },
      timeoutMs: 4_000,
    });
    const statusField = res.json?.status;
    const accepted =
      res.status >= 200 &&
      res.status < 300 &&
      (statusField === true || String(statusField).toLowerCase() === "true");
    if (accepted) {
      // Promote newly paired CatLink client from Apollo _default (50331648) to full streaming/input perm (119480064)
      await this.ensureCatLinkClientsFullPerm({ clientName: safeName, retries: 2 }).catch(() => null);
    }
    return {
      accepted,
      status_code: res.status,
      message: res.json?.message ?? res.json?.error ?? (accepted ? "paired" : res.text.slice(0, 120)),
    };
  }

  async stopApollo() {
    if (this.#inflightApolloStop) {
      return await this.#inflightApolloStop;
    }
    this.#inflightApolloStop = (async () => {
      try {
        if (this.#inflightApolloStart) {
          await this.#inflightApolloStart.catch(() => {});
        }
        if (this.#managedStopCmd) {
          const [cmd, ...args] = this.#managedStopCmd;
          try {
            await execFileAsync(cmd, args, {
              cwd: fsSync.existsSync(this.#apolloDir) ? this.#apolloDir : this.#workDir,
              timeout: 8_000,
              windowsHide: true,
            });
            const svcCheck = await this.#queryWindowsServiceState();
            const confirm = await this.#waitForApolloStopped({
              checkService: svcCheck.installed,
              timeoutMs: 6_000,
            });
            this.#apolloCookie = "";
            this.#startedViaService = false;
            return {
              stopped: confirm.stopped,
              via: "managed_script",
              ...(confirm.timed_out ? { timed_out: true } : {}),
            };
          } catch {
            return { stopped: false, via: "managed_script" };
          }
        }

        const svcBefore = await this.#queryWindowsServiceState();
        const svcActive =
          svcBefore.installed &&
          (svcBefore.state === "RUNNING" || svcBefore.state === "START_PENDING" || svcBefore.state === "STOP_PENDING");
        if (svcActive || (this.#startedViaService && svcBefore.installed)) {
          let stopDispatched = svcBefore.state === "STOP_PENDING";
          if (!stopDispatched) {
            const stopSvcRes = await this.#stopWindowsService();
            stopDispatched = Boolean(stopSvcRes.ok);
          }
          if (stopDispatched) {
            const confirm = await this.#waitForApolloStopped({
              checkService: true,
              timeoutMs: this.#serviceStopWaitMs,
            });
            if (confirm.stopped) {
              this.#apolloCookie = "";
              this.#startedViaService = false;
              return { stopped: true, via: "windows_service", service_state: confirm.service_state };
            }
            if (
              confirm.service_state === "RUNNING" ||
              confirm.service_state === "START_PENDING" ||
              confirm.service_state === "STOP_PENDING"
            ) {
              // Never fall through to unprivileged Stop-Process on a live SYSTEM service (Access Denied)
              this.#startedViaService = true;
              return {
                stopped: false,
                via: "windows_service",
                service_state: confirm.service_state,
                timed_out: Boolean(confirm.timed_out),
              };
            }
          } else if (svcActive) {
            // Do not falsely clear service ownership when sc stop could not be delivered to an active service
            return {
              stopped: false,
              via: "windows_service",
              service_state: svcBefore.state,
            };
          }
        }

        const stBefore = await this.getApolloStatus();
        if (!stBefore.running) {
          this.#apolloCookie = "";
          this.#startedViaService = false;
          return { stopped: false, via: "already_stopped" };
        }

        // 1. Try graceful Apollo shutdown (/api/quit or /api/restart? No, /api/quit) so SudoVDA cleans virtual displays cleanly
        if (stBefore.web_ready) {
          try {
            await this.#callApolloAdminApi("/api/quit", { method: "POST", bodyObj: {}, timeoutMs: 2_000 });
            const graceEnd = Date.now() + 2_500;
            while (Date.now() < graceEnd) {
              await new Promise((r) => setTimeout(r, 250));
              const cur = await this.getApolloStatus();
              if (!cur.running) {
                this.#apolloCookie = "";
                return { stopped: true, via: "apollo_api_quit" };
              }
            }
          } catch {}
        }

        if (process.platform !== "win32") return { stopped: false, via: "unsupported" };
        const rootDir = path.resolve(this.#apolloDir);
        if (!isSafeManagedRootDir(rootDir)) {
          return { stopped: false, via: "unsafe_root_refused" };
        }

        // 2. Fallback: strictly stop ONLY the managed Apollo binary passed via env vars (zero PS string interpolation!)
        const ps = [
          "$exe = $env:CATLINK_APOLLO_EXE.ToLower();",
          "$root = ($env:CATLINK_APOLLO_ROOT.TrimEnd('\\') + '\\').ToLower();",
          "$selfPid = [int]$env:CATLINK_SELF_PID;",
          "$allowed = @('sunshine.exe','apollo.exe', [System.IO.Path]::GetFileName($exe));",
          "$procs = Get-CimInstance Win32_Process | Where-Object {",
          "  $_.ProcessId -ne $selfPid -and $_.ExecutablePath -and (",
          "    $_.ExecutablePath.ToLower() -eq $exe -or",
          "    ($_.ExecutablePath.ToLower().StartsWith($root) -and ($allowed -contains [System.IO.Path]::GetFileName($_.ExecutablePath).ToLower()))",
          "  )",
          "};",
          "$cnt = 0;",
          "foreach ($p in $procs) {",
          "  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue;",
          "  if ($?) { $cnt++; }",
          "}",
          "Write-Output $cnt",
        ].join(" ");
        try {
          const { stdout } = await execFileAsync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
            {
              encoding: "utf8",
              timeout: 8_000,
              windowsHide: true,
              env: {
                ...process.env,
                CATLINK_APOLLO_EXE: path.resolve(this.#apolloExe),
                CATLINK_APOLLO_ROOT: rootDir,
                CATLINK_SELF_PID: String(process.pid),
              },
            }
          );
          this.#apolloCookie = "";
          return { stopped: Number(String(stdout).trim()) > 0, via: "managed_dir_process" };
        } catch {
          return { stopped: false, via: "managed_dir_process" };
        }
      } finally {
        this.#inflightApolloStop = null;
      }
    })();
    return await this.#inflightApolloStop;
  }

  #rewriteApolloDdOptionContent(rawContent, opt) {
    const cleanRaw = String(rawContent ?? "").replace(/^\uFEFF/, "");
    const eol = cleanRaw.includes("\r\n") ? "\r\n" : "\n";
    const lines = cleanRaw.split(/\r?\n/);
    let previousOption = null;
    let ddLineCount = 0;
    const filtered = [];
    for (const line of lines) {
      const m = /^\s*dd_configuration_option\s*=\s*(.+?)\s*$/.exec(line);
      if (m) {
        ddLineCount += 1;
        previousOption = m[1].trim();
        continue;
      }
      filtered.push(line);
    }
    const targetLine = `dd_configuration_option = ${opt}`;
    if (filtered.length > 0 && filtered[filtered.length - 1] !== "") {
      filtered.push(targetLine);
    } else {
      filtered.splice(Math.max(0, filtered.length - 1), 0, targetLine);
    }
    const changed = previousOption !== opt;
    const needsWrite = changed || ddLineCount !== 1;
    return { nextText: filtered.join(eol), previousOption, changed, needsWrite };
  }

  /**
   * Atomically updates ONLY `dd_configuration_option` in managed `sunshine.conf`, preserving all
   * other keys verbatim. NEVER POSTs partial JSON to Apollo `/api/config` (which overwrites the
   * entire `sunshine.conf` in Apollo v0.4.6!).
   */
  async setApolloDisplayDeviceOption(option = "disabled") {
    const allowed = new Set(["disabled", "verify_only", "ensure_active", "ensure_primary", "ensure_only_display"]);
    const opt = allowed.has(String(option)) ? String(option) : "disabled";

    const task = async () => {
      if (!this.#apolloConfigFile || !fsSync.existsSync(this.#apolloConfigFile)) {
        return { ok: false, option: opt, changed: false, updated_file: false, error_code: "APOLLO_CONFIG_MISSING" };
      }
      let tmpFile = null;
      try {
        const raw = await fs.readFile(this.#apolloConfigFile, "utf8");
        const { nextText, previousOption, changed, needsWrite } = this.#rewriteApolloDdOptionContent(raw, opt);
        if (!needsWrite) {
          return { ok: true, option: opt, previous_option: previousOption, changed: false, updated_file: true };
        }
        tmpFile = `${this.#apolloConfigFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
        await fs.writeFile(tmpFile, nextText, "utf8");
        let renamed = false;
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await fs.rename(tmpFile, this.#apolloConfigFile);
            renamed = true;
            tmpFile = null;
            break;
          } catch (err) {
            lastErr = err;
            if (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") {
              await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
              continue;
            }
            break;
          }
        }
        if (!renamed) {
          throw lastErr || new Error("Failed to rename sunshine.conf temp file");
        }
        return { ok: true, option: opt, previous_option: previousOption, changed, updated_file: true };
      } catch (err) {
        return {
          ok: false,
          option: opt,
          changed: false,
          updated_file: false,
          error_code: "PRIVACY_CONFIG_FAILED",
          error_message: err?.message ?? String(err),
        };
      } finally {
        if (tmpFile) {
          try { await fs.unlink(tmpFile); } catch {}
        }
      }
    };

    const next = this.#configWriteChain.then(task, task);
    this.#configWriteChain = next.then(() => {}, () => {});
    return await next;
  }

  /**
   * Synchronous atomic fallback used by `close()` / process exit so `dd_configuration_option = disabled`
   * is guaranteed flushed to disk before `process.exit(0)`.
   */
  setApolloDisplayDeviceOptionSync(option = "disabled") {
    const allowed = new Set(["disabled", "verify_only", "ensure_active", "ensure_primary", "ensure_only_display"]);
    const opt = allowed.has(String(option)) ? String(option) : "disabled";
    if (!this.#apolloConfigFile || !fsSync.existsSync(this.#apolloConfigFile)) {
      return { ok: false, option: opt, changed: false, updated_file: false };
    }
    let tmpFile = null;
    try {
      const raw = fsSync.readFileSync(this.#apolloConfigFile, "utf8");
      const { nextText, previousOption, changed, needsWrite } = this.#rewriteApolloDdOptionContent(raw, opt);
      if (!needsWrite) {
        return { ok: true, option: opt, previous_option: previousOption, changed: false, updated_file: true };
      }
      tmpFile = `${this.#apolloConfigFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
      fsSync.writeFileSync(tmpFile, nextText, "utf8");
      fsSync.renameSync(tmpFile, this.#apolloConfigFile);
      tmpFile = null;
      return { ok: true, option: opt, previous_option: previousOption, changed, updated_file: true };
    } catch {
      return { ok: false, option: opt, changed: false, updated_file: false };
    } finally {
      if (tmpFile) {
        try { fsSync.unlinkSync(tmpFile); } catch {}
      }
    }
  }

  async startPrivacyCurtain(opts = {}) {
    return await startWin32PrivacyCurtain(opts);
  }

  async queryDisplayTopology(opts = {}) {
    return await queryWin32DisplayTopology(opts);
  }

  async restorePhysicalDisplays(opts = {}) {
    return await restoreWin32PhysicalDisplays(opts);
  }

  async enforceVirtualExclusiveDisplay(opts = {}) {
    return await enforceWin32VirtualExclusiveDisplay(opts);
  }

  async syncVirtualDisplayDpi(opts = {}) {
    return await syncWin32VirtualDisplayDpi(opts);
  }

  close() {
    this.#closed = true;
    this.stopClipboardWatcher();
    this.#focusProbe.close();
    this.#apolloCookie = "";
  }
}
