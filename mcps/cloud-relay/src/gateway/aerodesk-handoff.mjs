import { execFile, spawn } from "node:child_process";
import net from "node:net";
import readline from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const AERODESK_PIPE_PREFIX = "\\\\.\\pipe\\AeroDesk.v1.s";
export const CATLINK_REMOTE_GLOBAL_EVENT_NAME = "Global\\CatLink.RemoteSession.Active";
export const CATLINK_REMOTE_LOCAL_EVENT_NAME = "Local\\CatLink.RemoteSession.Active";
export const DEFAULT_AERODESK_HANDOFF_TIMEOUT_MS = 400;

const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 2_000;
const MAX_REPLY_BYTES = 64 * 1024;
const PIPE_BUSY_RETRY_DELAYS_MS = [20, 50];
const EVENT_STOP_WAIT_MS = 350;
const SESSION_QUERY_TIMEOUT_MS = 2_500;
const ALLOWED_ACTIONS = new Set(["remote_hold", "remote_release"]);

let cachedWin32SessionId = null;
let inflightSessionIdQuery = null;

function clampTimeoutMs(raw, fallback = DEFAULT_AERODESK_HANDOFF_TIMEOUT_MS) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(n)));
}

function sanitizeReason(reason, fallback) {
  const text = String(reason ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 160);
  return text || fallback;
}

function buildMinimalWindowsEnv() {
  const allow = ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "ComSpec", "TEMP", "TMP"];
  const env = {};
  for (const key of allow) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/**
 * Formats the logon-session-scoped AeroDesk Named Pipe path.
 */
export function formatAeroDeskPipePath(sessionId) {
  const n = Number(sessionId);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid Windows session id: ${sessionId}`);
  }
  return `${AERODESK_PIPE_PREFIX}${n}`;
}

/**
 * Builds the single-line UTF-8 JSONL control-channel frame accepted by AeroDesk's fast-lane IPC.
 * Per AeroDesk protocol (`daemon_loop.rs` & `dispatcher.rs`), fast-lane `channel: "control"`
 * MUST NOT be preceded by `hello`, uses `method: "desktop_control"`, and omits `caller`.
 */
export function buildAeroDeskControlFrame(action, { id = 1, reason = null } = {}) {
  if (!ALLOWED_ACTIONS.has(action)) {
    throw new Error(`Unsupported AeroDesk remote handoff action: ${action}`);
  }
  const params = { action };
  if (typeof reason === "string" && reason.trim().length > 0) {
    params.reason = sanitizeReason(reason, action);
  }
  return `${JSON.stringify({
    id: Number.isInteger(id) && id > 0 ? id : 1,
    method: "desktop_control",
    params,
    channel: "control",
  })}\n`;
}

/**
 * Queries and caches the Windows interactive logon session ID for the current Node.js process
 * using .NET's `Process.GetProcessById(pid).SessionId` (backed directly by `ProcessIdToSessionId`).
 */
export async function resolveWindowsSessionId({ forceRefresh = false } = {}) {
  if (process.platform !== "win32") return null;
  if (!forceRefresh && Number.isInteger(cachedWin32SessionId) && cachedWin32SessionId >= 0) {
    return cachedWin32SessionId;
  }
  if (!forceRefresh && inflightSessionIdQuery) {
    return await inflightSessionIdQuery;
  }
  const query = (async () => {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-Command",
          `[System.Diagnostics.Process]::GetProcessById(${process.pid}).SessionId`,
        ],
        {
          encoding: "utf8",
          timeout: SESSION_QUERY_TIMEOUT_MS,
          maxBuffer: 4096,
          windowsHide: true,
          env: buildMinimalWindowsEnv(),
        }
      );
      const line = String(stdout ?? "")
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .pop();
      if (line && /^\d+$/.test(line)) {
        const parsed = Number.parseInt(line, 10);
        if (Number.isInteger(parsed) && parsed >= 0) {
          cachedWin32SessionId = parsed;
          return parsed;
        }
      }
      return null;
    } catch {
      return null;
    }
  })();
  inflightSessionIdQuery = query;
  try {
    return await query;
  } finally {
    if (inflightSessionIdQuery === query) {
      inflightSessionIdQuery = null;
    }
  }
}

function sendControlFrameOnce(pipePath, frame, timeoutMs, { unrefSocket = false } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    let totalBytes = 0;
    let sock = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sock) {
        try {
          sock.destroy();
        } catch {}
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ delivered: false, ok: false, reason: "timeout", code: "ETIMEDOUT" });
    }, Math.max(10, timeoutMs));
    timer.unref?.();

    try {
      sock = net.createConnection({ path: pipePath });
      if (unrefSocket) sock.unref?.();
    } catch (err) {
      finish({
        delivered: false,
        ok: false,
        reason: err?.code === "ENOENT" ? "offline" : "connect_error",
        code: err?.code || "CONNECT_ERROR",
      });
      return;
    }

    sock.once("connect", () => {
      if (settled) return;
      try {
        sock.write(frame, "utf8");
      } catch (err) {
        finish({
          delivered: false,
          ok: false,
          reason: "write_error",
          code: err?.code || "WRITE_ERROR",
        });
      }
    });

    sock.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_REPLY_BYTES) {
        finish({ delivered: false, ok: false, reason: "reply_too_large", code: "ERESP_TOO_LARGE" });
        return;
      }
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      let parsed = null;
      try {
        parsed = line ? JSON.parse(line) : null;
      } catch {
        finish({ delivered: true, ok: false, reason: "invalid_json_reply", code: "EJSON" });
        return;
      }
      const rpcOk = Boolean(parsed && !parsed.error && parsed.result?.ok !== false);
      finish({
        delivered: true,
        ok: rpcOk,
        reason: rpcOk ? "ok" : parsed?.error?.code || "rpc_rejected",
        response: parsed,
      });
    });

    sock.once("error", (err) => {
      const code = String(err?.code || "PIPE_ERROR");
      const reason =
        code === "ENOENT"
          ? "offline"
          : code === "EBUSY" || code === "EAGAIN"
            ? "busy"
            : "pipe_error";
      finish({ delivered: false, ok: false, reason, code });
    });

    sock.once("close", () => {
      if (!settled) {
        const trimmed = buf.trim();
        if (trimmed) {
          try {
            const parsed = JSON.parse(trimmed);
            const rpcOk = Boolean(parsed && !parsed.error && parsed.result?.ok !== false);
            finish({
              delivered: true,
              ok: rpcOk,
              reason: rpcOk ? "ok" : parsed?.error?.code || "rpc_rejected",
              response: parsed,
            });
            return;
          } catch {}
        }
        finish({ delivered: false, ok: false, reason: "closed_before_reply", code: "EPIPE" });
      }
    });
  });
}

/**
 * Sends a single 1-RTT `remote_hold` or `remote_release` frame directly to the AeroDesk
 * Windows Named Pipe over `channel: "control"`.
 * - Never blocks longer than `timeoutMs` (default 400ms).
 * - Immediately ignores `ENOENT` (AeroDesk offline) with zero retries.
 * - Retries transient `EBUSY`/`EAGAIN` within the remaining timeout budget.
 */
export async function sendAeroDeskControl(
  action,
  {
    pipePath,
    reason = null,
    timeoutMs = DEFAULT_AERODESK_HANDOFF_TIMEOUT_MS,
    unrefSocket = false,
  } = {}
) {
  if (!pipePath || typeof pipePath !== "string") {
    return { delivered: false, ok: false, reason: "no_pipe_path", code: "NO_PIPE_PATH" };
  }
  const budgetMs = clampTimeoutMs(timeoutMs);
  const frame = buildAeroDeskControlFrame(action, { id: 1, reason });
  const deadline = Date.now() + budgetMs;

  let lastResult = { delivered: false, ok: false, reason: "offline", code: "ENOENT" };
  for (let attempt = 0; attempt <= PIPE_BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 10) {
      return { delivered: false, ok: false, reason: "timeout", code: "ETIMEDOUT" };
    }
    lastResult = await sendControlFrameOnce(pipePath, frame, remaining, { unrefSocket });
    if (lastResult.delivered || lastResult.reason !== "busy") {
      return lastResult;
    }
    const delayMs = PIPE_BUSY_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) break;
    const waitMs = Math.min(delayMs, Math.max(0, deadline - Date.now() - 15));
    if (waitMs <= 0) break;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, waitMs);
      t.unref?.();
    });
  }
  return lastResult;
}

/**
 * Starts a hidden, crash-safe Windows manual-reset named event holder using .NET's built-in
 * `System.Threading.EventWaitHandle` (zero csc.exe compilation, zero visible window, 0% idle CPU).
 * Tries each candidate event name in order (default: Global\ then Local\ fallback).
 * Closing stdin or killing the parent process immediately resets and releases the kernel handle.
 */
export function startWin32NamedEventHolder({
  eventNames = [CATLINK_REMOTE_GLOBAL_EVENT_NAME, CATLINK_REMOTE_LOCAL_EVENT_NAME],
  onExit = null,
} = {}) {
  if (process.platform !== "win32") return null;
  const candidates = Array.isArray(eventNames)
    ? eventNames.map((n) => String(n ?? "").trim()).filter(Boolean)
    : [];
  if (candidates.length === 0) return null;

  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$names = @($env:CATLINK_EVENT_NAMES -split '\\|' | Where-Object { $_ -and $_.Trim().Length -gt 0 })",
    "$ev = $null",
    "$activeName = ''",
    "foreach ($name in $names) {",
    "  try {",
    "    $created = $false",
    "    $ev = New-Object System.Threading.EventWaitHandle($true, [System.Threading.EventResetMode]::ManualReset, $name, [ref]$created)",
    "    $null = $ev.Set()",
    "    $activeName = $name",
    "    break",
    "  } catch {",
    "    if ($ev) { try { $ev.Dispose() } catch {} ; $ev = $null }",
    "  }",
    "}",
    "if ($null -eq $ev) {",
    "  [Console]::Out.WriteLine('{\"event\":\"failed\"}')",
    "  [Console]::Out.Flush()",
    "  exit 1",
    "}",
    "$readyLine = (@{ event='ready'; name=$activeName } | ConvertTo-Json -Compress)",
    "[Console]::Out.WriteLine($readyLine)",
    "[Console]::Out.Flush()",
    "try {",
    "  while ($true) {",
    "    $line = [Console]::In.ReadLine()",
    "    if ($null -eq $line -or $line.Trim() -eq 'release') { break }",
    "  }",
    "} finally {",
    "  if ($ev) {",
    "    try { $null = $ev.Reset() } catch {}",
    "    try { $ev.Dispose() } catch {}",
    "  }",
    "}",
    "[Console]::Out.WriteLine('{\"event\":\"released\"}')",
    "[Console]::Out.Flush()",
    "exit 0",
  ].join("\n");

  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
    {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: {
        ...buildMinimalWindowsEnv(),
        CATLINK_EVENT_NAMES: candidates.join("|"),
      },
    }
  );
  child.stdin?.on("error", () => {});

  let exited = false;
  let activeEventName = null;
  let resolveReady;
  let resolveExit;
  const readyPromise = new Promise((r) => {
    resolveReady = r;
  });
  const exitPromise = new Promise((r) => {
    resolveExit = r;
  });

  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    try {
      const msg = JSON.parse(String(line ?? "").trim());
      if (msg?.event === "ready") {
        activeEventName = typeof msg.name === "string" ? msg.name : null;
        resolveReady({ ok: true, name: activeEventName });
      } else if (msg?.event === "failed") {
        resolveReady({ ok: false, name: null });
      }
    } catch {
      // Ignore malformed stdout lines
    }
  });

  const markExited = (code) => {
    if (exited) return;
    exited = true;
    try {
      rl.close();
    } catch {}
    resolveReady({ ok: false, name: activeEventName });
    resolveExit({ code });
    if (typeof onExit === "function") {
      try {
        onExit({ code, name: activeEventName });
      } catch {}
    }
  };
  child.once("error", () => markExited(-1));
  child.once("exit", (code) => markExited(code ?? 0));

  let stopPromise = null;
  const stop = async (waitMs = EVENT_STOP_WAIT_MS) => {
    if (exited) return;
    if (stopPromise) return await stopPromise;
    stopPromise = (async () => {
      try {
        child.stdin?.write("release\n", "utf8");
      } catch {}
      try {
        child.stdin?.end();
      } catch {}
      const bounded = Math.max(40, Math.min(2_000, Math.floor(Number(waitMs) || EVENT_STOP_WAIT_MS)));
      let timer = null;
      await Promise.race([
        exitPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, bounded);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!exited && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {}
        let killTimer = null;
        await Promise.race([
          exitPromise,
          new Promise((resolve) => {
            killTimer = setTimeout(resolve, 120);
            killTimer.unref?.();
          }),
        ]);
        if (killTimer) clearTimeout(killTimer);
      }
    })();
    return await stopPromise;
  };

  const killSync = () => {
    try {
      child.stdin?.end();
    } catch {}
    if (!exited && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {}
    }
  };

  return {
    child,
    readyPromise,
    exitPromise,
    get activeEventName() {
      return activeEventName;
    },
    get exited() {
      return exited;
    },
    stop,
    killSync,
  };
}

/**
 * Coordinates CatLink Remote Control -> AeroDesk priority handoff:
 * - Primary channel: 1-RTT direct Named Pipe control frame (`remote_hold` / `remote_release`).
 * - Secondary channel: on-demand hidden Windows manual-reset Named Event (`Global\` -> `Local\` fallback),
 *   active only while remote control is held, reset/closed BEFORE `remote_release` on exit.
 * - Strictly non-blocking and failure-tolerant: timeouts or offline AeroDesk NEVER block remote control.
 */
export class AeroDeskHandoffCoordinator {
  #enabled;
  #timeoutMs;
  #pipePath;
  #sessionId;
  #eventEnabled;
  #eventNames;
  #sendControlFn;
  #resolveSessionIdFn;
  #startEventHolderFn;

  #desiredHeld = false;
  #holdEpoch = 0;
  #pipeHoldMaybeActive = false;
  #eventHolder = null;
  #chain = Promise.resolve();
  #closed = false;

  constructor({
    enabled = process.platform === "win32",
    timeoutMs = DEFAULT_AERODESK_HANDOFF_TIMEOUT_MS,
    pipePath = null,
    sessionId = null,
    eventEnabled = true,
    eventNames = [CATLINK_REMOTE_GLOBAL_EVENT_NAME, CATLINK_REMOTE_LOCAL_EVENT_NAME],
    sendControl = null,
    resolveSessionId = null,
    startEventHolder = null,
  } = {}) {
    this.#enabled = Boolean(enabled);
    this.#timeoutMs = clampTimeoutMs(timeoutMs);
    this.#pipePath = typeof pipePath === "string" && pipePath.trim() ? pipePath.trim() : null;
    this.#sessionId = Number.isInteger(sessionId) && sessionId >= 0 ? sessionId : null;
    this.#eventEnabled = eventEnabled !== false;
    this.#eventNames = Array.isArray(eventNames) && eventNames.length > 0 ? [...eventNames] : [
      CATLINK_REMOTE_GLOBAL_EVENT_NAME,
      CATLINK_REMOTE_LOCAL_EVENT_NAME,
    ];
    this.#sendControlFn = typeof sendControl === "function" ? sendControl : sendAeroDeskControl;
    this.#resolveSessionIdFn = typeof resolveSessionId === "function" ? resolveSessionId : resolveWindowsSessionId;
    this.#startEventHolderFn = typeof startEventHolder === "function" ? startEventHolder : startWin32NamedEventHolder;
  }

  get enabled() {
    return this.#enabled;
  }

  get isHeld() {
    return this.#desiredHeld;
  }

  get holdEpoch() {
    return this.#holdEpoch;
  }

  get activeEventName() {
    return this.#eventHolder?.activeEventName ?? null;
  }

  get eventHolderReadyPromise() {
    return this.#eventHolder?.readyPromise ?? null;
  }

  resetForStart() {
    this.#closed = false;
  }

  #enqueue(fn) {
    const next = this.#chain.then(fn, fn);
    this.#chain = next.then(() => {}, () => {});
    return next;
  }

  warmupSessionId() {
    if (!this.#enabled || this.#closed || this.#pipePath || this.#sessionId !== null) return;
    void Promise.resolve(this.#resolveSessionIdFn())
      .then((sid) => {
        if (Number.isInteger(sid) && sid >= 0) {
          this.#sessionId = sid;
        }
      })
      .catch(() => {});
  }

  async #resolvePipePath() {
    if (this.#pipePath) return this.#pipePath;
    if (this.#sessionId === null) {
      const sid = await Promise.resolve(this.#resolveSessionIdFn()).catch(() => null);
      if (Number.isInteger(sid) && sid >= 0) {
        this.#sessionId = sid;
      }
    }
    if (this.#sessionId === null) return null;
    return formatAeroDeskPipePath(this.#sessionId);
  }

  #ensureEventHolderStarted() {
    if (!this.#enabled || !this.#eventEnabled || this.#closed || !this.#desiredHeld) return;
    if (this.#eventHolder && !this.#eventHolder.exited) return;
    let holder = null;
    try {
      holder = this.#startEventHolderFn({
        eventNames: this.#eventNames,
        onExit: () => {
          if (holder && this.#eventHolder === holder) {
            this.#eventHolder = null;
          }
        },
      });
    } catch {
      holder = null;
    }
    if (!holder) return;
    if (this.#closed || !this.#desiredHeld) {
      try {
        holder.killSync?.();
      } catch {}
      return;
    }
    this.#eventHolder = holder;
  }

  async #stopEventHolder() {
    const holder = this.#eventHolder;
    this.#eventHolder = null;
    if (!holder) return;
    try {
      if (typeof holder.stop === "function") {
        await holder.stop(EVENT_STOP_WAIT_MS);
      } else {
        holder.killSync?.();
      }
    } catch {
      try {
        holder.killSync?.();
      } catch {}
    }
  }

  /**
   * Acquires remote-control priority hold (0-gap Named Pipe + async Named Event backup).
   * Always resolves safely and never throws.
   */
  async hold({ reason = "catlink_remote_session" } = {}) {
    if (!this.#enabled || this.#closed) {
      return { ok: false, skipped: true, reason: "disabled" };
    }
    const myEpoch = ++this.#holdEpoch;
    this.#desiredHeld = true;

    return await this.#enqueue(async () => {
      if (this.#closed || !this.#desiredHeld || myEpoch !== this.#holdEpoch) {
        return { ok: false, skipped: true, reason: "superseded" };
      }

      // Start the secondary crash-safe Named Event holder asynchronously so PowerShell
      // cold-start never delays the 1-3ms Named Pipe primary handshake.
      this.#ensureEventHolderStarted();

      const pipePath = await this.#resolvePipePath();
      if (this.#closed || !this.#desiredHeld) {
        await this.#stopEventHolder();
        return { ok: false, skipped: true, reason: "superseded" };
      }
      if (myEpoch !== this.#holdEpoch) {
        return { ok: false, skipped: true, reason: "superseded" };
      }
      if (!pipePath) {
        return { ok: false, delivered: false, reason: "no_session_id" };
      }
      try {
        const res = await this.#sendControlFn("remote_hold", {
          pipePath,
          reason: sanitizeReason(reason, "catlink_remote_session"),
          timeoutMs: this.#timeoutMs,
        });
        if (
          res?.delivered ||
          (res?.reason !== "offline" && res?.reason !== "no_pipe_path" && res?.reason !== "no_session_id")
        ) {
          this.#pipeHoldMaybeActive = true;
        }
        // Re-check desired state in case release() arrived while pipe I/O was in flight
        if (this.#closed || !this.#desiredHeld) {
          await this.#stopEventHolder();
        }
        return { ...res, epoch: myEpoch };
      } catch {
        this.#pipeHoldMaybeActive = true;
        return { ok: false, delivered: false, reason: "send_failed", epoch: myEpoch };
      }
    });
  }

  /**
   * Releases remote-control priority hold in deterministic order:
   * 1) Reset & stop the Named Event holder first (so AeroDesk's `remote_guard.is_active()`
   *    clears immediately upon receiving `remote_release` without waiting for 2x250ms debounce);
   * 2) Send `remote_release` over the Named Pipe control channel.
   */
  async release({ reason = "catlink_remote_idle", force = false } = {}) {
    if (!this.#enabled) {
      return { ok: false, skipped: true, reason: "disabled" };
    }
    if (!force && !this.#desiredHeld && !this.#eventHolder && !this.#pipeHoldMaybeActive) {
      return { ok: true, skipped: true, reason: "not_held" };
    }
    const myEpoch = ++this.#holdEpoch;
    this.#desiredHeld = false;

    return await this.#enqueue(async () => {
      if (this.#desiredHeld || myEpoch !== this.#holdEpoch) {
        return { ok: false, skipped: true, reason: "reacquired" };
      }

      // Step 1: Reset & dispose Named Event holder BEFORE sending pipe remote_release.
      await this.#stopEventHolder();

      if (this.#desiredHeld || myEpoch !== this.#holdEpoch) {
        return { ok: false, skipped: true, reason: "reacquired" };
      }

      const shouldSendPipe = force || this.#pipeHoldMaybeActive;
      this.#pipeHoldMaybeActive = false;
      if (!shouldSendPipe) {
        return { ok: true, delivered: false, reason: "no_pipe_hold_active", epoch: myEpoch };
      }

      const pipePath = await this.#resolvePipePath();
      if (!pipePath) {
        return { ok: false, delivered: false, reason: "no_session_id", epoch: myEpoch };
      }
      try {
        const res = await this.#sendControlFn("remote_release", {
          pipePath,
          reason: sanitizeReason(reason, "catlink_remote_idle"),
          timeoutMs: this.#timeoutMs,
        });
        return { ...res, epoch: myEpoch };
      } catch {
        return { ok: false, delivered: false, reason: "send_failed", epoch: myEpoch };
      }
    });
  }

  /**
   * Synchronous cleanup for process exit handlers: immediately kills the Named Event holder
   * so the Windows kernel closes the handle and clears the event.
   */
  disposeEventHolderSync() {
    const holder = this.#eventHolder;
    this.#eventHolder = null;
    if (holder) {
      try {
        holder.killSync?.();
      } catch {}
    }
  }

  /**
   * Synchronous shutdown hook for `CatLinkRemoteControl.close()`.
   * Kills the Named Event holder immediately and fires a short, unref'd `remote_release`
   * if a pipe hold was previously delivered.
   */
  closeSync({ reason = "catlink_bridge_closed" } = {}) {
    this.#closed = true;
    this.#holdEpoch += 1;
    this.#desiredHeld = false;
    this.disposeEventHolderSync();

    if (!this.#enabled || !this.#pipeHoldMaybeActive) return;
    this.#pipeHoldMaybeActive = false;
    const pipePath = this.#pipePath || (this.#sessionId !== null ? formatAeroDeskPipePath(this.#sessionId) : null);
    if (!pipePath) return;
    try {
      void Promise.resolve(
        this.#sendControlFn("remote_release", {
          pipePath,
          reason: sanitizeReason(reason, "catlink_bridge_closed"),
          timeoutMs: Math.min(this.#timeoutMs, 250),
          unrefSocket: true,
        })
      ).catch(() => {});
    } catch {}
  }
}
