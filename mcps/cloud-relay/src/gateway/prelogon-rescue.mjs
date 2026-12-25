import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PRELOGON_PEER_ID_SUFFIX = "_prelogon";
const DEFAULT_TASK_PROBE_CACHE_TTL_MS = 60_000;
const DEFAULT_MAX_DRAIN_MS = 4 * 60 * 60 * 1000; // 4h hard safety cap for draining_for_handoff

/** @type {Map<string, { installed: boolean, taskName: string | null, checkedAtMs: number }>} */
const cachedTaskProbes = new Map();
/** @type {Map<string, Promise<boolean>>} */
const inflightTaskProbes = new Map();

export function sanitizeMachineSegment(machineId) {
  const clean = String(machineId ?? "local")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return clean || "local";
}

export function formatLoopbackUrlHost(host) {
  const raw = String(host ?? "127.0.0.1").trim().toLowerCase();
  if (raw === "::1" || raw === "[::1]" || raw === "::" || raw === "[::]") {
    return "[::1]";
  }
  if (raw === "localhost" || raw === "0.0.0.0" || raw === "" || raw === "127.0.0.1") {
    return "127.0.0.1";
  }
  return raw.includes(":") && !raw.startsWith("[") ? `[${raw}]` : raw;
}

export function isPrelogonPeerId(peerId) {
  return typeof peerId === "string" && peerId.trim().endsWith(PRELOGON_PEER_ID_SUFFIX);
}

export function formatPrelogonPeerId(basePeerId) {
  const clean = String(basePeerId ?? "").trim() || "P_local_catlink_bridge";
  return clean.endsWith(PRELOGON_PEER_ID_SUFFIX) ? clean : `${clean}${PRELOGON_PEER_ID_SUFFIX}`;
}

export function getDefaultPrelogonControlFilePath(machineId = "local") {
  const safeMachine = sanitizeMachineSegment(machineId);
  const baseDir =
    process.platform === "win32" && process.env.ProgramData
      ? path.join(process.env.ProgramData, "CatLink-PreLogon", "state")
      : path.join(os.tmpdir(), "catlink-prelogon", "state");
  return path.join(baseDir, `rescue-runtime-${safeMachine}.json`);
}

export function getDefaultPrelogonTaskNames(machineId = "") {
  const norm = String(machineId ?? "").trim().toLowerCase();
  const names = [];
  if (norm === "development" || norm === "dev") {
    names.push("CatLink-Bridge-PreLogon-Dev");
  } else if (norm === "training" || norm === "train") {
    names.push("CatLink-Bridge-PreLogon-Training");
  } else if (norm) {
    names.push(`CatLink-Bridge-PreLogon-${sanitizeMachineSegment(norm)}`);
  }
  if (!names.includes("CatLink-Bridge-PreLogon")) {
    names.push("CatLink-Bridge-PreLogon");
  }
  return names;
}

export function decodeWindowsXmlBuffer(bufOrStr) {
  if (typeof bufOrStr === "string") return bufOrStr.replace(/^\uFEFF/, "");
  if (!Buffer.isBuffer(bufOrStr) || bufOrStr.length === 0) return "";
  // schtasks /XML commonly emits UTF-16LE with BOM (FF FE) or UTF-8 (with or without BOM).
  if (bufOrStr.length >= 2 && bufOrStr[0] === 0xff && bufOrStr[1] === 0xfe) {
    return bufOrStr.slice(2).toString("utf16le");
  }
  if (bufOrStr.length >= 2 && bufOrStr[0] === 0xfe && bufOrStr[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(bufOrStr.length - 2);
    for (let i = 2; i + 1 < bufOrStr.length; i += 2) {
      swapped[i - 2] = bufOrStr[i + 1];
      swapped[i - 1] = bufOrStr[i];
    }
    return swapped.toString("utf16le");
  }
  // Heuristic UTF-16LE without BOM: look for NUL bytes in ASCII XML tags
  if (bufOrStr.length >= 8 && bufOrStr[1] === 0x00 && bufOrStr[3] === 0x00) {
    return bufOrStr.toString("utf16le").replace(/^\uFEFF/, "");
  }
  return bufOrStr.toString("utf8").replace(/^\uFEFF/, "");
}

/**
 * Locale- and codepage-independent parser for `schtasks.exe /Query /TN <name> /XML`.
 * Works identically on Chinese (CP936) and English Windows 11 under standard non-elevated tokens.
 */
export function parseSchtasksXmlEnabled(xmlBufOrStr) {
  const xml = decodeWindowsXmlBuffer(xmlBufOrStr).trim();
  if (!xml || !/<Task\b/i.test(xml)) return false;

  const settingsMatch = xml.match(/<Settings\b[^>]*>([\s\S]*?)<\/Settings>/i);
  if (settingsMatch && /<Enabled>\s*false\s*<\/Enabled>/i.test(settingsMatch[1])) {
    return false;
  }

  // If BootTrigger(s) exist, require at least one enabled BootTrigger (or default enabled when <Enabled> omitted).
  const bootMatches = [...xml.matchAll(/<BootTrigger\b[^>]*>([\s\S]*?)<\/BootTrigger>/gi)];
  if (bootMatches.length > 0) {
    const anyBootEnabled = bootMatches.some((m) => !/<Enabled>\s*false\s*<\/Enabled>/i.test(m[1]));
    if (!anyBootEnabled) return false;
  }

  return true;
}

export function parseSchtasksListEnabled(stdout) {
  const text = String(stdout ?? "");
  if (!text.trim()) return false;
  // Support English ("Status: Ready/Disabled") and Simplified Chinese ("模式: 就绪/已禁用", "状态: ...", "计划任务状态: 已禁用").
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:Status|状态|模式|Scheduled Task State|计划任务状态)\s*[:：]/i.test(trimmed)) {
      if (/(?:Disabled|已禁用)/i.test(trimmed)) {
        return false;
      }
    }
  }
  return /(?:TaskName|任务名)\s*[:：]/i.test(text);
}

function resolveProbeKey(machineId, taskNames) {
  const candidates =
    Array.isArray(taskNames) && taskNames.length > 0
      ? taskNames.filter((n) => typeof n === "string" && /^[A-Za-z0-9._ -]{1,96}$/.test(n.trim())).map((n) => n.trim())
      : getDefaultPrelogonTaskNames(machineId);
  const key = `${sanitizeMachineSegment(machineId)}|${candidates.join(",")}`;
  return { key, candidates };
}

export function getCachedPrelogonRescueInstalled(machineId = "", taskNames = null) {
  const { key } = resolveProbeKey(machineId, taskNames);
  return Boolean(cachedTaskProbes.get(key)?.installed);
}

export function isPrelogonTaskProbeStale(machineId = "", { taskNames = null, cacheTtlMs = DEFAULT_TASK_PROBE_CACHE_TTL_MS } = {}) {
  const { key } = resolveProbeKey(machineId, taskNames);
  const rec = cachedTaskProbes.get(key);
  if (!rec || rec.checkedAtMs <= 0) return true;
  return Date.now() - rec.checkedAtMs >= cacheTtlMs;
}

export async function probePrelogonRescueTaskInstalled({
  machineId = "",
  taskNames = null,
  forceRefresh = false,
  cacheTtlMs = DEFAULT_TASK_PROBE_CACHE_TTL_MS,
  timeoutMs = 2_500,
  override = null,
} = {}) {
  if (typeof override === "boolean") {
    return override;
  }
  if (process.platform !== "win32") {
    return false;
  }
  const { key, candidates } = resolveProbeKey(machineId, taskNames);
  const now = Date.now();
  const cached = cachedTaskProbes.get(key);
  if (!forceRefresh && cached && cached.checkedAtMs > 0 && now - cached.checkedAtMs < cacheTtlMs) {
    return Boolean(cached.installed);
  }
  if (!forceRefresh && inflightTaskProbes.has(key)) {
    return await inflightTaskProbes.get(key);
  }

  const task = (async () => {
    let installed = false;
    let matchedName = null;
    for (const name of candidates) {
      try {
        const { stdout } = await execFileAsync("schtasks.exe", ["/Query", "/TN", name, "/XML"], {
          encoding: "buffer",
          timeout: timeoutMs,
          windowsHide: true,
        });
        if (parseSchtasksXmlEnabled(stdout)) {
          installed = true;
          matchedName = name;
          break;
        }
      } catch {
        // Not found or inaccessible; check next candidate
      }
    }
    cachedTaskProbes.set(key, {
      installed,
      taskName: matchedName,
      checkedAtMs: Date.now(),
    });
    return installed;
  })();

  inflightTaskProbes.set(key, task);
  try {
    return await task;
  } finally {
    if (inflightTaskProbes.get(key) === task) {
      inflightTaskProbes.delete(key);
    }
  }
}

export async function writePrelogonControlFileAtomic(filePath, info) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${resolved}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  // Never persist secrets in the control file; authentication uses the shared private config token.
  const safePayload = {
    version: 2,
    mode: "prelogon_rescue",
    instance_id: String(info.instance_id || crypto.randomBytes(12).toString("hex")),
    machine_id: String(info.machine_id ?? ""),
    peer_id: String(info.peer_id ?? ""),
    pid: Number(info.pid ?? process.pid),
    host: String(info.host ?? "127.0.0.1"),
    port: Number(info.port ?? 0),
    started_at_ms: Number(info.started_at_ms ?? Date.now()),
  };
  try {
    await fs.writeFile(tmp, JSON.stringify(safePayload, null, 2) + "\n", { encoding: "utf8", mode: 0o644 });
    await fs.rename(tmp, resolved);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  return safePayload;
}

export async function readPrelogonControlFile(filePath) {
  if (!filePath) return null;
  try {
    const raw = await fs.readFile(path.resolve(filePath), "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!parsed || typeof parsed !== "object") return null;
    const port = Number(parsed.port);
    const pid = Number(parsed.pid);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return {
      version: Number(parsed.version ?? 1),
      mode: String(parsed.mode ?? "prelogon_rescue"),
      instance_id: typeof parsed.instance_id === "string" ? parsed.instance_id.trim() : "",
      machine_id: String(parsed.machine_id ?? ""),
      peer_id: String(parsed.peer_id ?? ""),
      pid,
      host: parsed.host === "::1" ? "::1" : "127.0.0.1",
      port,
      started_at_ms: Number(parsed.started_at_ms ?? 0),
    };
  } catch {
    return null;
  }
}

export async function removePrelogonControlFileIfOwner(filePath, ownerPid = process.pid, instanceId = "") {
  if (!filePath) return false;
  const cur = await readPrelogonControlFile(filePath);
  if (!cur || cur.pid !== Number(ownerPid)) return false;
  if (instanceId && cur.instance_id && cur.instance_id !== String(instanceId)) {
    return false;
  }
  await fs.unlink(path.resolve(filePath)).catch(() => {});
  return true;
}

export async function probePrimaryBridgeHealth({ host = "127.0.0.1", port = 19800, timeoutMs = 800 } = {}) {
  const safePort = Number(port);
  if (!Number.isInteger(safePort) || safePort < 1 || safePort > 65535) {
    return { running: false, lockscreen_rescue: false };
  }
  const urlHost = formatLoopbackUrlHost(host);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(150, Number(timeoutMs) || 800));
  timer.unref?.();
  try {
    const res = await fetch(`http://${urlHost}:${safePort}/api/v1/health`, {
      method: "GET",
      signal: ac.signal,
    });
    if (!res.ok) return { running: false, lockscreen_rescue: false };
    const json = await res.json().catch(() => null);
    if (json && json.ok === true && json.service === "cloud-relay-app-gateway") {
      return {
        running: true,
        responded: true,
        lockscreen_rescue: Boolean(json.lockscreen_rescue),
        instance_id: typeof json.instance_id === "string" ? json.instance_id : "",
        machine_id: typeof json.machine_id === "string" ? json.machine_id : "",
        peer_id: typeof json.peer_id === "string" ? json.peer_id : "",
        bridge_version: typeof json.bridge_version === "string" ? json.bridge_version : "",
      };
    }
    return { running: false, responded: true, lockscreen_rescue: false };
  } catch {
    return { running: false, responded: false, lockscreen_rescue: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function requestPrelogonHandoff({
  controlFilePath,
  authToken,
  internalToken = null,
  machineId = "",
  reason = "primary_bridge_started",
  timeoutMs = 2_000,
} = {}) {
  const ctrl = await readPrelogonControlFile(controlFilePath);
  if (!ctrl) {
    return { handed_off: false, reason: "no_control_file" };
  }
  if (ctrl.pid === process.pid) {
    return { handed_off: false, reason: "same_process" };
  }
  const token = String(internalToken || authToken || "").trim();
  if (!token) {
    return { handed_off: false, reason: "missing_token" };
  }

  const expectedMachine = String(machineId || ctrl.machine_id || "").trim();
  const totalBudgetMs = Math.max(400, Number(timeoutMs) || 2_000);
  const probeTimeoutMs = Math.min(800, Math.max(250, Math.floor(totalBudgetMs / 2)));

  // Security guard: verify unauthenticated /api/v1/health identity BEFORE sending Bearer token so
  // stale control files + ephemeral port reuse or spoofed files NEVER leak internalToken/authToken.
  const health = await probePrimaryBridgeHealth({
    host: ctrl.host,
    port: ctrl.port,
    timeoutMs: probeTimeoutMs,
  });
  if (
    !health.running ||
    !health.lockscreen_rescue ||
    (expectedMachine && health.machine_id !== expectedMachine) ||
    (ctrl.peer_id && health.peer_id !== ctrl.peer_id) ||
    (ctrl.instance_id && health.instance_id && health.instance_id !== ctrl.instance_id)
  ) {
    return {
      handed_off: false,
      reason: health.running || health.responded ? "identity_mismatch" : "not_running",
      rescue_pid: ctrl.pid,
    };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(300, totalBudgetMs - probeTimeoutMs));
  timer.unref?.();
  try {
    const urlHost = formatLoopbackUrlHost(ctrl.host);
    const res = await fetch(`http://${urlHost}:${ctrl.port}/internal/prelogon-handoff`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        machine_id: expectedMachine,
        primary_pid: process.pid,
        reason,
        ts_ms: Date.now(),
      }),
      signal: ac.signal,
    });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.ok) {
      return {
        handed_off: true,
        status: String(body.data?.status ?? body.status ?? "handoff_accepted"),
        active_tunnels: Number(body.data?.active_tunnels ?? 0),
        rescue_pid: ctrl.pid,
      };
    }
    return {
      handed_off: false,
      reason: body?.error_code || `http_${res.status}`,
      rescue_pid: ctrl.pid,
    };
  } catch (err) {
    return {
      handed_off: false,
      reason: err?.name === "AbortError" ? "timeout" : "not_running",
      rescue_pid: ctrl.pid,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Coordinates the lifecycle of a `--prelogon-rescue` Bridge instance:
 * - Immediately probes and periodically polls the primary Session 1 Bridge port as a fallback safety net.
 * - On explicit handoff POST or primary detection:
 *   1) Immediately yields cloud control-plane ownership (`yieldCloudControl`) so Session 1 takes over 0ms.
 *   2) If zero remote relay tunnels/prepares are active, exits immediately (`onReadyToExit`).
 *   3) If an active pre-logon remote session is streaming (user unlocking Windows), enters
 *      `draining_for_handoff` to preserve the live tunnel with ZERO frame drops, exiting the moment
 *      the tunnel closes (bounded by `maxDrainMs` hard safety cap).
 */
export class PrelogonRescueController {
  #primaryHost;
  #primaryPort;
  #probeIntervalMs;
  #drainPollMs;
  #maxDrainMs;
  #yieldCloudControl;
  #hasActiveRemoteWork;
  #getActiveRemoteWorkCount;
  #enterRemoteHandoffDrain;
  #onReadyToExit;
  #probeTimer = null;
  #drainTimer = null;
  #maxDrainTimer = null;
  #handoffPromise = null;
  #state = "active"; // active | draining_for_handoff | exiting | closed
  #closed = false;

  constructor({
    primaryHost = "127.0.0.1",
    primaryPort = 19800,
    probeIntervalMs = 5_000,
    drainPollMs = 1_500,
    maxDrainMs = DEFAULT_MAX_DRAIN_MS,
    yieldCloudControl,
    hasActiveRemoteWork,
    getActiveRemoteWorkCount = null,
    enterRemoteHandoffDrain = null,
    onReadyToExit,
  }) {
    this.#primaryHost = primaryHost;
    const rawPrimaryPort = Number(primaryPort);
    this.#primaryPort = Number.isInteger(rawPrimaryPort) && rawPrimaryPort >= 0 ? rawPrimaryPort : 19800;
    this.#probeIntervalMs = Math.max(100, Number(probeIntervalMs) || 5_000);
    this.#drainPollMs = Math.max(100, Number(drainPollMs) || 1_500);
    this.#maxDrainMs = Math.max(500, Number(maxDrainMs) || DEFAULT_MAX_DRAIN_MS);
    this.#yieldCloudControl = yieldCloudControl;
    this.#hasActiveRemoteWork = hasActiveRemoteWork;
    this.#getActiveRemoteWorkCount = getActiveRemoteWorkCount;
    this.#enterRemoteHandoffDrain = enterRemoteHandoffDrain;
    this.#onReadyToExit = onReadyToExit;
  }

  get state() {
    return this.#state;
  }

  async checkPrimaryOnce() {
    if (this.#closed || this.#state !== "active" || this.#primaryPort <= 0) return false;
    const res = await probePrimaryBridgeHealth({
      host: this.#primaryHost,
      port: this.#primaryPort,
      timeoutMs: 800,
    });
    if (!this.#closed && this.#state === "active" && res.running && !res.lockscreen_rescue) {
      void this.triggerHandoff({ reason: "primary_health_detected" });
      return true;
    }
    return false;
  }

  start() {
    if (this.#closed || this.#probeTimer || this.#primaryPort <= 0) return;
    // Probe immediately so a primary Bridge that booted during pool.start() is detected right away
    void this.checkPrimaryOnce();
    this.#probeTimer = setInterval(() => {
      void this.checkPrimaryOnce();
    }, this.#probeIntervalMs);
    this.#probeTimer.unref?.();
  }

  notifyRemoteWorkDrained() {
    if (this.#closed || this.#state !== "draining_for_handoff") return;
    if (!this.#safeHasActiveWork()) {
      this.#finishDrainAndExit("handoff_drain_complete");
    }
  }

  #safeHasActiveWork() {
    try {
      return Boolean(this.#hasActiveRemoteWork?.());
    } catch {
      return false;
    }
  }

  #safeActiveCount() {
    try {
      if (typeof this.#getActiveRemoteWorkCount === "function") {
        const n = Number(this.#getActiveRemoteWorkCount());
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
      }
      return this.#safeHasActiveWork() ? 1 : 0;
    } catch {
      return 0;
    }
  }

  #stopTimers() {
    if (this.#probeTimer) {
      clearInterval(this.#probeTimer);
      this.#probeTimer = null;
    }
    if (this.#drainTimer) {
      clearInterval(this.#drainTimer);
      this.#drainTimer = null;
    }
    if (this.#maxDrainTimer) {
      clearTimeout(this.#maxDrainTimer);
      this.#maxDrainTimer = null;
    }
  }

  #finishDrainAndExit(reason) {
    if (this.#closed || this.#state === "exiting") return;
    this.#state = "exiting";
    this.#stopTimers();
    queueMicrotask(() => {
      void Promise.resolve(this.#onReadyToExit?.({ reason })).catch(() => {});
    });
  }

  async triggerHandoff({ reason = "handoff_requested" } = {}) {
    if (this.#closed) {
      return { status: "already_closed", active_tunnels: 0 };
    }
    if (this.#handoffPromise) {
      return await this.#handoffPromise;
    }

    this.#handoffPromise = (async () => {
      this.#stopTimers();
      try {
        this.#enterRemoteHandoffDrain?.();
      } catch {}

      // Step 1: Yield cloud ownership immediately so Session 1 full Bridge handles all RPC/presence cleanly.
      try {
        await this.#yieldCloudControl?.({ reason });
      } catch {}

      if (this.#closed) {
        return { status: "already_closed", active_tunnels: 0 };
      }

      // Step 2: Check whether a live pre-logon remote tunnel is streaming right now.
      const activeCount = this.#safeActiveCount();
      if (activeCount > 0 || this.#safeHasActiveWork()) {
        this.#state = "draining_for_handoff";
        this.#drainTimer = setInterval(() => {
          if (this.#closed || this.#state !== "draining_for_handoff") return;
          if (!this.#safeHasActiveWork()) {
            this.#finishDrainAndExit("handoff_drain_complete");
          }
        }, this.#drainPollMs);
        this.#drainTimer.unref?.();

        this.#maxDrainTimer = setTimeout(() => {
          if (this.#closed || this.#state !== "draining_for_handoff") return;
          this.#finishDrainAndExit("handoff_drain_timeout");
        }, this.#maxDrainMs);
        this.#maxDrainTimer.unref?.();

        return { status: "draining_for_handoff", active_tunnels: Math.max(1, activeCount) };
      }

      // Step 3: Idle -> exit cleanly right away (zero lingering memory).
      this.#finishDrainAndExit(reason);
      return { status: "exiting_immediately", active_tunnels: 0 };
    })();

    return await this.#handoffPromise;
  }

  close() {
    this.#closed = true;
    this.#state = "closed";
    this.#stopTimers();
  }
}
