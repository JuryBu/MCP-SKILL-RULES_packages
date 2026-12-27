import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_ADB_PAIR_TIMEOUT_MS = 8_000;
export const DEFAULT_ADB_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_ADB_STATE_TIMEOUT_MS = 2_500;
export const DEFAULT_ADB_DISCONNECT_TIMEOUT_MS = 2_000;
export const ADB_PAIR_CODE_RE = /^\d{6}$/;

const ADB_EXEC_MAX_BUFFER = 256 * 1024;
const DEFAULT_POST_PAIR_RETRY_DELAY_MS = 250;
const DEFAULT_OFFLINE_STATE_RETRY_DELAY_MS = 300;

// Strict environment allowlist so host/bridge secrets never leak into adb.exe or its resident fork-server daemon.
const ADB_CHILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "APPDATA",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "ANDROID_USER_HOME",
  "ANDROID_ADB_SERVER_PORT",
  "ANDROID_ADB_SERVER_ADDRESS",
  "ADB_VENDOR_KEYS",
  "ADB_TRACE",
]);

const CONNECT_FAIL_RE =
  /\b(failed to connect|cannot connect|unable to connect|connection refused|failed to authenticate|empty host name|bad port|protocol fault|timed out|offline|unauthorized|no route to host)\b/i;
const CONNECT_OK_RE = /\b(connected to|already connected to)\b/i;
const PAIR_OK_RE = /\bsuccessfully paired\b/i;
const PAIR_STDOUT_FAIL_RE = /\bfailed\s*:/i;

function isValidLoopbackPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function redactPairCode(text, pairCode = "") {
  let out = String(text ?? "");
  if (typeof pairCode === "string" && pairCode.length > 0) {
    out = out.split(pairCode).join("******");
  }
  return out
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function buildSafeAdbEnv(sourceEnv = process.env) {
  const out = {};
  if (!sourceEnv || typeof sourceEnv !== "object") return out;
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (ADB_CHILD_ENV_ALLOWLIST.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  return out;
}

function defaultPathExists(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isCleanRawPath(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  return true;
}

function isSafeLocalAbsolutePath(candidate, pathMod) {
  if (!isCleanRawPath(candidate)) return false;
  const trimmed = candidate.trim();
  // Reject UNC / network share paths (\\server\share or //server/share)
  if (/^(?:\\\\|\/\/)/.test(trimmed)) return false;
  if (!pathMod.isAbsolute(trimmed)) return false;
  return true;
}

function isSafeAdbExecutablePath(candidate, exeName, pathMod, platform) {
  if (!isSafeLocalAbsolutePath(candidate, pathMod)) return false;
  const base = pathMod.basename(candidate.trim());
  return platform === "win32" ? base.toLowerCase() === exeName.toLowerCase() : base === exeName;
}

function extractNonEmptyPathEnv(env) {
  if (!env || typeof env !== "object") return "";
  for (const key of ["PATH", "Path", "path"]) {
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === "PATH" && typeof v === "string" && v.trim().length > 0) {
      return v;
    }
  }
  return "";
}

function sleepAbortable(ms, signal = null) {
  const safeMs = Math.max(0, Math.min(2_000, Math.floor(Number(ms) || 0)));
  if (safeMs <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve(true);
    }, safeMs);
    timer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * Discovers a managed or host-installed `adb` binary without invoking a shell.
 * All candidates MUST be local absolute paths (never UNC or relative) with exact basename `adb(.exe)`.
 * Preference order:
 *   1. explicitPath
 *   2. CATLINK_ADB_PATH
 *   3. <bundleWorkDir>/tools/platform-tools/adb(.exe) and sibling managed tool paths
 *   4. ADB_PATH
 *   5. ANDROID_HOME / ANDROID_SDK_ROOT / Windows LOCALAPPDATA Android SDK
 *   6. Local absolute directories along PATH
 */
export function resolveAdbBinary({
  explicitPath = "",
  bundleWorkDir = "",
  env = process.env,
  platform = process.platform,
  pathExists = defaultPathExists,
} = {}) {
  const exeName = platform === "win32" ? "adb.exe" : "adb";
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const candidates = [];
  const pushExecutable = (p) => {
    if (!isSafeAdbExecutablePath(p, exeName, pathMod, platform)) return;
    candidates.push(p.trim());
  };

  pushExecutable(explicitPath);
  pushExecutable(env?.CATLINK_ADB_PATH);

  if (isSafeLocalAbsolutePath(bundleWorkDir, pathMod)) {
    const work = bundleWorkDir.trim();
    pushExecutable(pathMod.join(work, "tools", "platform-tools", exeName));
    pushExecutable(pathMod.join(work, "tools", exeName));
    pushExecutable(pathMod.join(work, "platform-tools", exeName));
  }

  pushExecutable(env?.ADB_PATH);

  for (const sdkVar of ["ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
    const sdkRoot = env?.[sdkVar];
    if (isSafeLocalAbsolutePath(sdkRoot, pathMod)) {
      pushExecutable(pathMod.join(sdkRoot.trim(), "platform-tools", exeName));
    }
  }

  if (platform === "win32" && isSafeLocalAbsolutePath(env?.LOCALAPPDATA, pathMod)) {
    pushExecutable(pathMod.join(env.LOCALAPPDATA.trim(), "Android", "Sdk", "platform-tools", exeName));
  }

  const rawPath = extractNonEmptyPathEnv(env);
  if (rawPath) {
    const delim = platform === "win32" ? ";" : ":";
    for (const dirEntry of rawPath.split(delim)) {
      const cleanDir = dirEntry.trim().replace(/^"(.*)"$/, "$1");
      if (!isSafeLocalAbsolutePath(cleanDir, pathMod)) continue;
      pushExecutable(pathMod.join(cleanDir, exeName));
    }
  }

  const seen = new Set();
  for (const cand of candidates) {
    const dedupeKey = platform === "win32" ? cand.toLowerCase() : cand;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (pathExists(cand)) {
      return cand;
    }
  }
  return null;
}

export function execAdbCommand(
  adbBin,
  args,
  { timeoutMs = DEFAULT_ADB_CONNECT_TIMEOUT_MS, env = process.env, redactSecret = "", signal = null } = {}
) {
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      exitCode: -1,
      spawnCode: "ABORT_ERR",
      timedOut: false,
      aborted: true,
      stdout: "",
      stderr: "",
      rawStdout: "",
      combined: "",
      error: "aborted",
    });
  }
  return new Promise((resolve) => {
    const safeTimeout = Math.max(500, Math.min(30_000, Math.floor(Number(timeoutMs) || DEFAULT_ADB_CONNECT_TIMEOUT_MS)));
    execFile(
      adbBin,
      args,
      {
        timeout: safeTimeout,
        killSignal: "SIGKILL",
        maxBuffer: ADB_EXEC_MAX_BUFFER,
        windowsHide: true,
        env: buildSafeAdbEnv(env),
        ...(signal ? { signal } : {}),
      },
      (err, stdout, stderr) => {
        const rawStdout = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const rawStderr = typeof stderr === "string" ? stderr : String(stderr ?? "");
        const scrubbedRawStdout = redactSecret ? rawStdout.split(redactSecret).join("******") : rawStdout;
        const cleanStdout = redactPairCode(rawStdout, redactSecret);
        const cleanStderr = redactPairCode(rawStderr, redactSecret);
        const combined = redactPairCode(`${rawStdout}\n${rawStderr}`, redactSecret);
        const spawnCode = typeof err?.code === "string" ? err.code : null;
        const aborted = Boolean(signal?.aborted || spawnCode === "ABORT_ERR" || err?.name === "AbortError");
        const isMaxBuffer = spawnCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const timedOut = Boolean(
          !aborted &&
            !isMaxBuffer &&
            err &&
            (err.killed === true || err.signal === "SIGTERM" || err.signal === "SIGKILL" || spawnCode === "ETIMEDOUT")
        );
        const exitCode = !err ? 0 : typeof err.code === "number" ? err.code : -1;
        const errText = err ? redactPairCode(err.message || String(err), redactSecret) : null;
        resolve({
          ok: !err,
          exitCode,
          spawnCode,
          timedOut,
          aborted,
          stdout: cleanStdout,
          stderr: cleanStderr,
          rawStdout: scrubbedRawStdout,
          combined,
          error: errText,
        });
      }
    );
  });
}

function summarizeAdbFailure(res, fallback, redactSecret = "") {
  const parts = [];
  if (res?.aborted) parts.push("aborted");
  else if (res?.timedOut) parts.push("timed_out");
  if (res?.combined) parts.push(res.combined);
  else if (res?.error) parts.push(res.error);
  const summary = redactPairCode(parts.join(": "), redactSecret);
  return summary || fallback;
}

function extractLastNonEmptyLine(rawText) {
  const lines = String(rawText ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

async function runAdbConnectProbeDetailed({
  adbBin,
  localPort,
  timeoutMs = DEFAULT_ADB_CONNECT_TIMEOUT_MS,
  stateTimeoutMs = DEFAULT_ADB_STATE_TIMEOUT_MS,
  offlineRetryDelayMs = DEFAULT_OFFLINE_STATE_RETRY_DELAY_MS,
  execFn = execAdbCommand,
  env = process.env,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    return {
      attempted: false,
      connected: false,
      likely_key_expired: false,
      device_serial: null,
      error: "aborted",
      _timedOut: false,
      _aborted: true,
    };
  }
  if (!isValidLoopbackPort(localPort)) {
    return {
      attempted: false,
      connected: false,
      likely_key_expired: false,
      device_serial: null,
      error: "invalid_local_port",
      _timedOut: false,
      _aborted: false,
    };
  }
  if (typeof adbBin !== "string" || !adbBin.trim()) {
    return {
      attempted: false,
      connected: false,
      likely_key_expired: false,
      device_serial: null,
      error: "adb_binary_not_found",
      _timedOut: false,
      _aborted: false,
    };
  }

  const serial = `127.0.0.1:${localPort}`;
  const connRes = await execFn(adbBin, ["connect", serial], { timeoutMs, env, signal });
  if (signal?.aborted || connRes?.aborted) {
    return {
      attempted: true,
      connected: false,
      likely_key_expired: false,
      device_serial: null,
      error: "aborted",
      _timedOut: false,
      _aborted: true,
    };
  }
  if (connRes?.spawnCode === "ENOENT" || connRes?.spawnCode === "EACCES") {
    return {
      attempted: false,
      connected: false,
      likely_key_expired: false,
      device_serial: null,
      error: `adb_binary_unavailable:${connRes.spawnCode}`,
      _timedOut: false,
      _aborted: false,
    };
  }

  const combined = String(connRes?.combined ?? "");
  const connectFailed =
    !connRes?.ok || connRes?.timedOut || CONNECT_FAIL_RE.test(combined) || !CONNECT_OK_RE.test(combined);
  if (connectFailed) {
    return {
      attempted: true,
      connected: false,
      // Do not falsely attribute daemon cold-start or slow 5G timeouts to 7-day key expiry.
      likely_key_expired: !connRes?.timedOut,
      device_serial: null,
      error: summarizeAdbFailure(connRes, "adb_connect_failed"),
      _timedOut: Boolean(connRes?.timedOut),
      _aborted: false,
    };
  }

  const checkState = async () => {
    const stateRes = await execFn(adbBin, ["-s", serial, "get-state"], {
      timeoutMs: stateTimeoutMs,
      env,
      signal,
    });
    const stateLine = extractLastNonEmptyLine(stateRes?.rawStdout ?? stateRes?.stdout ?? "").toLowerCase();
    return { stateRes, stateLine };
  };

  let { stateRes, stateLine } = await checkState();
  if (signal?.aborted || stateRes?.aborted) {
    return {
      attempted: true,
      connected: false,
      likely_key_expired: false,
      device_serial: null,
      error: "aborted",
      _timedOut: false,
      _aborted: true,
    };
  }
  if (stateRes?.ok && !stateRes?.timedOut && stateLine === "device") {
    return {
      attempted: true,
      connected: true,
      likely_key_expired: false,
      device_serial: serial,
      error: null,
      _timedOut: false,
      _aborted: false,
    };
  }

  // On high-latency 5G links, `adb connect` may briefly show `offline` right before TLS handshake completes.
  const transientOffline =
    !stateRes?.timedOut &&
    (stateLine === "offline" || /\boffline\b/i.test(String(stateRes?.combined ?? "")));
  if (transientOffline && offlineRetryDelayMs > 0) {
    const woke = await sleepAbortable(offlineRetryDelayMs, signal);
    if (!woke) {
      return {
        attempted: true,
        connected: false,
        likely_key_expired: false,
        device_serial: null,
        error: "aborted",
        _timedOut: false,
        _aborted: true,
      };
    }
    ({ stateRes, stateLine } = await checkState());
    if (signal?.aborted || stateRes?.aborted) {
      return {
        attempted: true,
        connected: false,
        likely_key_expired: false,
        device_serial: null,
        error: "aborted",
        _timedOut: false,
        _aborted: true,
      };
    }
    if (stateRes?.ok && !stateRes?.timedOut && stateLine === "device") {
      return {
        attempted: true,
        connected: true,
        likely_key_expired: false,
        device_serial: serial,
        error: null,
        _timedOut: false,
        _aborted: false,
      };
    }
  }

  return {
    attempted: true,
    connected: false,
    likely_key_expired: !stateRes?.timedOut,
    device_serial: null,
    error: summarizeAdbFailure(stateRes, stateLine ? `adb_state_${stateLine}` : "adb_state_not_device"),
    _timedOut: Boolean(stateRes?.timedOut),
    _aborted: false,
  };
}

/**
 * Probes `adb connect 127.0.0.1:<localPort>` followed by `adb -s <serial> get-state`.
 * Because this only runs AFTER the encrypted relay tunnel is active, a refused/failed/unauthorized
 * handshake (excluding pure timeouts) strongly indicates Android 11+ revoked the 7-day wireless key.
 */
export async function runAdbConnectProbe(opts = {}) {
  const res = await runAdbConnectProbeDetailed(opts);
  return {
    attempted: Boolean(res.attempted),
    connected: Boolean(res.connected),
    likely_key_expired: Boolean(res.likely_key_expired),
    device_serial: res.connected ? res.device_serial : null,
    error: res.connected ? null : res.error ?? null,
  };
}

/**
 * Executes `adb pair 127.0.0.1:<pairLocalPort> <pairCode>` and, when `connectLocalPort`
 * is provided, follows up with `runAdbConnectProbe`.
 * All returned error strings are scrubbed so `pairCode` can never leak into responses or logs.
 */
export async function runAdbPairAndConnect({
  adbBin,
  pairLocalPort,
  pairCode,
  connectLocalPort = null,
  pairTimeoutMs = DEFAULT_ADB_PAIR_TIMEOUT_MS,
  connectTimeoutMs = DEFAULT_ADB_CONNECT_TIMEOUT_MS,
  stateTimeoutMs = DEFAULT_ADB_STATE_TIMEOUT_MS,
  retryConnectDelayMs = DEFAULT_POST_PAIR_RETRY_DELAY_MS,
  offlineRetryDelayMs = DEFAULT_OFFLINE_STATE_RETRY_DELAY_MS,
  execFn = execAdbCommand,
  env = process.env,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    return {
      attempted: false,
      paired: false,
      connected: false,
      device_serial: null,
      error: "aborted",
    };
  }
  const secret = typeof pairCode === "string" ? pairCode.trim() : "";
  if (!ADB_PAIR_CODE_RE.test(secret)) {
    return {
      attempted: false,
      paired: false,
      connected: false,
      device_serial: null,
      error: "invalid_pair_code",
    };
  }
  if (!isValidLoopbackPort(pairLocalPort)) {
    return {
      attempted: false,
      paired: false,
      connected: false,
      device_serial: null,
      error: "invalid_pair_local_port",
    };
  }
  if (typeof adbBin !== "string" || !adbBin.trim()) {
    return {
      attempted: false,
      paired: false,
      connected: false,
      device_serial: null,
      error: "adb_binary_not_found",
    };
  }

  const pairTarget = `127.0.0.1:${pairLocalPort}`;
  const pairRes = await execFn(adbBin, ["pair", pairTarget, secret], {
    timeoutMs: pairTimeoutMs,
    env,
    redactSecret: secret,
    signal,
  });

  if (signal?.aborted || pairRes?.aborted) {
    return {
      attempted: true,
      paired: false,
      connected: false,
      device_serial: null,
      error: "aborted",
    };
  }
  if (pairRes?.spawnCode === "ENOENT" || pairRes?.spawnCode === "EACCES") {
    return {
      attempted: false,
      paired: false,
      connected: false,
      device_serial: null,
      error: `adb_binary_unavailable:${pairRes.spawnCode}`,
    };
  }

  // Judge pairing success strictly from stdout (or fallback stdout summary) so unrelated daemon/mDNS stderr warnings never cause false failures.
  const pairStdout = redactPairCode(pairRes?.rawStdout ?? pairRes?.stdout ?? pairRes?.combined ?? "", secret);
  const pairedOk =
    Boolean(pairRes?.ok) &&
    !pairRes?.timedOut &&
    PAIR_OK_RE.test(pairStdout) &&
    !PAIR_STDOUT_FAIL_RE.test(pairStdout);
  if (!pairedOk) {
    return {
      attempted: true,
      paired: false,
      connected: false,
      device_serial: null,
      error: summarizeAdbFailure(pairRes, "adb_pair_failed", secret),
    };
  }

  if (!isValidLoopbackPort(connectLocalPort)) {
    return {
      attempted: true,
      paired: true,
      connected: false,
      device_serial: null,
      error: null,
    };
  }
  if (signal?.aborted) {
    return {
      attempted: true,
      paired: true,
      connected: false,
      device_serial: null,
      error: "aborted",
    };
  }

  let connRes = await runAdbConnectProbeDetailed({
    adbBin,
    localPort: connectLocalPort,
    timeoutMs: connectTimeoutMs,
    stateTimeoutMs,
    offlineRetryDelayMs,
    execFn,
    env,
    signal,
  });

  if (!connRes.connected && !connRes._timedOut && !connRes._aborted && !signal?.aborted && retryConnectDelayMs > 0) {
    const woke = await sleepAbortable(retryConnectDelayMs, signal);
    if (woke) {
      connRes = await runAdbConnectProbeDetailed({
        adbBin,
        localPort: connectLocalPort,
        timeoutMs: Math.min(connectTimeoutMs, 3_500),
        stateTimeoutMs,
        offlineRetryDelayMs: 0,
        execFn,
        env,
        signal,
      });
    }
  }

  return {
    attempted: true,
    paired: true,
    connected: Boolean(connRes.connected),
    device_serial: connRes.connected ? connRes.device_serial : null,
    error: connRes.connected ? null : redactPairCode(connRes.error || "adb_connect_failed_after_pair", secret),
  };
}

/**
 * Best-effort host cleanup (`adb disconnect 127.0.0.1:<localPort>`) so revoked or closed
 * loopback tunnels do not leave stale `offline`/`unauthorized` ghosts in `adb devices`.
 */
export async function runAdbDisconnectBestEffort({
  adbBin,
  localPort,
  timeoutMs = DEFAULT_ADB_DISCONNECT_TIMEOUT_MS,
  execFn = execAdbCommand,
  env = process.env,
} = {}) {
  if (!isValidLoopbackPort(localPort) || typeof adbBin !== "string" || !adbBin.trim()) {
    return false;
  }
  try {
    const res = await execFn(adbBin, ["disconnect", `127.0.0.1:${localPort}`], { timeoutMs, env });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}
