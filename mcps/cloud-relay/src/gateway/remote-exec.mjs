import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRelayError } from "../protocol.mjs";

const MAX_CONCURRENT_EXECS = 4;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_ALLOWED_OUTPUT_BYTES = 1024 * 1024;
const MIN_OUTPUT_BYTES = 1024;
const MAX_SCRIPT_BYTES = 64 * 1024;
const MAX_ROLLBACK_SCRIPT_BYTES = 32 * 1024;
const DEFAULT_ROLLBACK_SEC = 60;
const MIN_ROLLBACK_SEC = 3;
const MAX_ROLLBACK_SEC = 300;
const MAX_AUDIT_LOG_BYTES = 2 * 1024 * 1024;
const MAX_RETAINED_GUARDS = 50;
const UNKNOWN_GUARD_PROTECT_MS = 5 * 60 * 1000;
const ALLOWED_SHELLS = new Set(["direct", "powershell", "cmd", "bash", "sh"]);
const ALLOWED_ROLLBACK_SHELLS = new Set(["powershell", "cmd", "bash", "sh"]);
const GUARD_ID_RE = /^ng_[a-z0-9_]{6,64}$/;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENFILE", "EMFILE"]);

function clampedInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeShortToken(raw, maxLen = 64) {
  return String(raw ?? "")
    .replace(/[^a-zA-Z0-9._:@/-]+/g, "")
    .slice(0, maxLen);
}

function redactPreview(text) {
  return String(text ?? "")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
    .replace(/(catlink:\/\/(?:p2|p3|pair|f1|d1|a1)#)[^\s"'`]+/gi, "$1[REDACTED]")
    .replace(/(--?(?:token|auth[-_]?token|password|passwd|secret|api[-_]?key|private[-_]?key|ticket)\s*(?:=|\s)\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[REDACTED]")
    .replace(/\b((?:auth_?token|access_?token|refresh_?token|password|passwd|secret|api_?key|cluster_?secret|private_?key|domain_root_sk|file_key_hex|file_key_b64|recovery_code|device_enroll_token|hook_token|social_read_token|internal_token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s;,&|]+)/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

function buildPowerShellScriptContent(script) {
  const prologue =
    "$ProgressPreference = 'SilentlyContinue'\r\n" +
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\r\n" +
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)\r\n" +
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)\r\n";
  // UTF-8 BOM ensures Windows PowerShell 5.1 parses non-ASCII characters accurately via -File.
  return `\uFEFF${prologue}${String(script ?? "")}`;
}

function isProcessAlive(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return false;
  try {
    process.kill(numPid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function killProcessTree(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return;
  if (process.platform === "win32") {
    try {
      // Do NOT synchronously SIGKILL the parent before taskkill /T enumerates its child tree.
      const killer = execFile(
        "taskkill.exe",
        ["/PID", String(numPid), "/T", "/F"],
        { windowsHide: true, timeout: 4_000 },
        (err) => {
          if (err) {
            try {
              process.kill(numPid, "SIGKILL");
            } catch {}
          }
        }
      );
      killer.unref?.();
    } catch {
      try {
        process.kill(numPid, "SIGKILL");
      } catch {}
    }
    return;
  }
  try {
    process.kill(-numPid, "SIGKILL");
  } catch {
    try {
      process.kill(numPid, "SIGKILL");
    } catch {}
  }
}

async function writeJsonAtomicWithRetry(targetPath, data, { attempts = 8, delayMs = 35 } = {}) {
  const payload = JSON.stringify(data, null, 2);
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    const tmp = `${targetPath}.tmp.${process.pid}.${i}`;
    try {
      await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      await fs.unlink(tmp).catch(() => {});
      if (!RETRYABLE_FS_CODES.has(err?.code) || i === attempts - 1) {
        break;
      }
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  // Best-effort direct overwrite fallback on persistent Windows rename contention
  try {
    await fs.writeFile(targetPath, payload, { encoding: "utf8", mode: 0o600 });
  } catch (directErr) {
    throw lastErr || directErr;
  }
}

async function claimGuardDecision(guardDir, decision) {
  const lockFile = path.join(guardDir, "decision.lock");
  try {
    const fh = await fs.open(lockFile, "wx", 0o600);
    try {
      await fh.writeFile(JSON.stringify({ decision, claimed_at_ms: Date.now(), pid: process.pid }), "utf8");
    } finally {
      await fh.close().catch(() => {});
    }
    return { won: true, decision };
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    for (let i = 0; i < 10; i += 1) {
      try {
        const raw = await fs.readFile(lockFile, "utf8");
        if (raw.trim()) {
          const parsed = JSON.parse(raw);
          if (parsed?.decision === "confirmed" || parsed?.decision === "rollback") {
            return { won: false, decision: parsed.decision };
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    return { won: false, decision: "unknown" };
  }
}

async function buildSpawnSpec({ shell, cmd, args, script, scriptDir, execId }) {
  if (shell === "direct") {
    const cleanCmd = String(cmd ?? "").trim();
    if (!cleanCmd) {
      throw createRelayError("EXEC_INVALID", "Non-empty 'cmd' is required when shell is 'direct'");
    }
    const cleanArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
    return {
      exe: cleanCmd,
      argv: cleanArgs,
      preview: redactPreview([cleanCmd, ...cleanArgs].join(" ")),
      tempFile: null,
    };
  }

  const rawScript = typeof script === "string" && script.length > 0 ? script : typeof cmd === "string" ? cmd : "";
  if (!rawScript.trim()) {
    throw createRelayError("EXEC_INVALID", `Non-empty 'script' (or 'cmd') is required for shell '${shell}'`);
  }
  if (Buffer.byteLength(rawScript, "utf8") > MAX_SCRIPT_BYTES) {
    throw createRelayError("EXEC_INVALID", `Script exceeds ${MAX_SCRIPT_BYTES} bytes limit`);
  }

  if (shell === "powershell") {
    const exe = process.platform === "win32" ? "powershell.exe" : "pwsh";
    await fs.mkdir(scriptDir, { recursive: true, mode: 0o700 });
    const tempFile = path.join(scriptDir, `${execId}.ps1`);
    await fs.writeFile(tempFile, buildPowerShellScriptContent(rawScript), { encoding: "utf8", mode: 0o600 });
    return {
      exe,
      argv: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", tempFile],
      preview: redactPreview(rawScript),
      tempFile,
    };
  }
  if (shell === "cmd") {
    return {
      exe: process.env.ComSpec || "cmd.exe",
      argv: ["/d", "/s", "/c", rawScript],
      preview: redactPreview(rawScript),
      tempFile: null,
    };
  }
  // bash / sh
  return {
    exe: shell,
    argv: ["-lc", rawScript],
    preview: redactPreview(rawScript),
    tempFile: null,
  };
}

function sanitizeEnvOverlay(rawEnv) {
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) return null;
  const out = {};
  const entries = Object.entries(rawEnv).slice(0, 64);
  for (const [k, v] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) continue;
    if (v === undefined || v === null) continue;
    const strVal = String(v);
    if (Buffer.byteLength(strVal, "utf8") > 8192) continue;
    out[k] = strVal;
  }
  return out;
}

/**
 * Generates a self-contained detached Node watchdog script that outlives CatLink-Bridge crashes
 * or network outages, guaranteeing automatic network rollback unless a confirm decision wins
 * the atomic `decision.lock` before the monotonic deadline expires.
 */
function buildDetachedWatchdogSource() {
  return [
    'import { execFile, spawn } from "node:child_process";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    "const guardDir = process.argv[2];",
    "if (!guardDir) process.exit(2);",
    'const stateFile = path.join(guardDir, "state.json");',
    'const scriptFile = path.join(guardDir, "rollback.script");',
    'const psScriptFile = path.join(guardDir, "rollback.ps1");',
    'const confirmFile = path.join(guardDir, "confirm.sentinel");',
    'const rollbackNowFile = path.join(guardDir, "rollback_now.sentinel");',
    'const decisionLockFile = path.join(guardDir, "decision.lock");',
    'const readyFile = path.join(guardDir, "ready.sentinel");',
    'const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENFILE", "EMFILE"]);',
    "const sleepBuf = new Int32Array(new SharedArrayBuffer(4));",
    "",
    "function sleepSync(ms) {",
    "  try { Atomics.wait(sleepBuf, 0, 0, ms); } catch {}",
    "}",
    "function readState() {",
    "  for (let i = 0; i < 4; i += 1) {",
    '    try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch (e) {',
    "      if (!RETRY_CODES.has(e?.code) || i === 3) return null;",
    "      sleepSync(20 * (i + 1));",
    "    }",
    "  }",
    "  return null;",
    "}",
    "function writeStateSafe(next) {",
    "  const payload = JSON.stringify(next, null, 2);",
    "  for (let i = 0; i < 8; i += 1) {",
    '    const tmp = stateFile + ".tmp." + process.pid + "." + i;',
    "    try {",
    '      fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });',
    "      fs.renameSync(tmp, stateFile);",
    "      return true;",
    "    } catch (e) {",
    "      try { fs.unlinkSync(tmp); } catch {}",
    "      if (!RETRY_CODES.has(e?.code) || i === 7) break;",
    "      sleepSync(25 * (i + 1));",
    "    }",
    "  }",
    "  try {",
    '    fs.writeFileSync(stateFile, payload, { encoding: "utf8", mode: 0o600 });',
    "    return true;",
    "  } catch {",
    "    return false;",
    "  }",
    "}",
    "function claimDecisionSync(decision) {",
    "  try {",
    '    const fd = fs.openSync(decisionLockFile, "wx", 0o600);',
    "    try {",
    '      fs.writeFileSync(fd, JSON.stringify({ decision, claimed_at_ms: Date.now(), pid: process.pid }), "utf8");',
    "    } finally {",
    "      try { fs.closeSync(fd); } catch {}",
    "    }",
    "    return { won: true, decision };",
    "  } catch (e) {",
    '    if (e?.code !== "EEXIST") return { won: true, decision };',
    "    for (let i = 0; i < 10; i += 1) {",
    "      try {",
    '        const raw = fs.readFileSync(decisionLockFile, "utf8");',
    "        if (raw.trim()) {",
    "          const parsed = JSON.parse(raw);",
    '          if (parsed?.decision === "confirmed" || parsed?.decision === "rollback") {',
    "            return { won: false, decision: parsed.decision };",
    "          }",
    "        }",
    "      } catch {}",
    "      sleepSync(25);",
    "    }",
    '    return { won: false, decision: "unknown" };',
    "  }",
    "}",
    "function killTree(pid) {",
    "  const n = Number(pid);",
    "  if (!Number.isInteger(n) || n <= 0) return;",
    '  if (process.platform === "win32") {',
    "    try {",
    '      const k = execFile("taskkill.exe", ["/PID", String(n), "/T", "/F"], { windowsHide: true, timeout: 4000 }, (err) => {',
    '        if (err) { try { process.kill(n, "SIGKILL"); } catch {} }',
    "      });",
    "      k.unref?.();",
    "    } catch {",
    '      try { process.kill(n, "SIGKILL"); } catch {}',
    "    }",
    "    return;",
    "  }",
    '  try { process.kill(-n, "SIGKILL"); } catch { try { process.kill(n, "SIGKILL"); } catch {} }',
    "}",
    "",
    "const init = readState();",
    "if (!init) process.exit(3);",
    "const rollbackSec = Math.max(1, Number(init.rollback_sec || 60));",
    "const deadlineNs = process.hrtime.bigint() + BigInt(rollbackSec) * 1_000_000_000n;",
    "init.watchdog_pid = process.pid;",
    "writeStateSafe(init);",
    'try { fs.writeFileSync(readyFile, String(process.pid), { encoding: "utf8", mode: 0o600 }); } catch { process.exit(4); }',
    "",
    "let rollingBack = false;",
    "function executeRollback(reason) {",
    "  if (rollingBack) return;",
    "  rollingBack = true;",
    '  const claim = claimDecisionSync("rollback");',
    '  if (!claim.won && claim.decision === "confirmed") {',
    "    const curC = readState() || init;",
    '    if (curC.status === "armed") {',
    '      curC.status = "confirmed";',
    "      curC.confirmed_at_ms = curC.confirmed_at_ms || Date.now();",
    "      writeStateSafe(curC);",
    "    }",
    "    process.exit(0);",
    "  }",
    '  if (!claim.won && claim.decision === "rollback") {',
    "    process.exit(0);",
    "  }",
    "  const cur = readState() || init;",
    '  if (cur.status === "confirmed" || cur.status === "rolled_back") {',
    "    process.exit(0);",
    "  }",
    '  cur.status = "rolling_back";',
    "  cur.rollback_reason = reason;",
    "  cur.rollback_started_at_ms = Date.now();",
    "  writeStateSafe(cur);",
    "",
    '  const script = fs.existsSync(scriptFile) ? fs.readFileSync(scriptFile, "utf8") : "";',
    '  const shell = cur.rollback_shell || (process.platform === "win32" ? "powershell" : "sh");',
    "  let exe = shell;",
    "  let argv = [];",
    '  if (shell === "powershell") {',
    '    exe = process.platform === "win32" ? "powershell.exe" : "pwsh";',
    "    if (!fs.existsSync(psScriptFile)) {",
    '      const pre = "\\uFEFF$ProgressPreference = \'SilentlyContinue\'\\r\\n[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)\\r\\n[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)\\r\\n$OutputEncoding=[System.Text.UTF8Encoding]::new($false)\\r\\n";',
    '      try { fs.writeFileSync(psScriptFile, pre + script, { encoding: "utf8", mode: 0o600 }); } catch {}',
    "    }",
    '    argv = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", psScriptFile];',
    '  } else if (shell === "cmd") {',
    '    exe = process.env.ComSpec || "cmd.exe";',
    '    argv = ["/d", "/s", "/c", script];',
    "  } else {",
    '    exe = shell === "bash" ? "bash" : "sh";',
    '    argv = ["-lc", script];',
    "  }",
    "",
    "  let child;",
    "  try {",
    "    child = spawn(exe, argv, {",
    "      shell: false,",
    '      stdio: ["ignore", "pipe", "pipe"],',
    "      windowsHide: true,",
    '      detached: process.platform !== "win32",',
    "    });",
    "  } catch (err) {",
    "    const done = readState() || cur;",
    "    done.rollback_finished_at_ms = Date.now();",
    "    done.rollback_exit_code = -1;",
    '    done.rollback_stdout = "";',
    '    done.rollback_stderr = String(err?.message || err).slice(0, 16384);',
    '    done.status = "rollback_failed";',
    "    writeStateSafe(done);",
    "    process.exit(0);",
    "  }",
    "",
    "  const outChunks = [];",
    "  const errChunks = [];",
    "  let outLen = 0;",
    "  let errLen = 0;",
    "  const CAP = 16384;",
    '  child.stdout?.on("data", (c) => { if (outLen < CAP) { const take = c.subarray(0, CAP - outLen); outChunks.push(take); outLen += take.length; } });',
    '  child.stderr?.on("data", (c) => { if (errLen < CAP) { const take = c.subarray(0, CAP - errLen); errChunks.push(take); errLen += take.length; } });',
    "",
    "  let finished = false;",
    "  let forceTimer = null;",
    "  const finalize = (code, spawnErr = null) => {",
    "    if (finished) return;",
    "    finished = true;",
    "    clearTimeout(killTimer);",
    "    if (forceTimer) clearTimeout(forceTimer);",
    "    const done = readState() || cur;",
    "    done.rollback_finished_at_ms = Date.now();",
    '    done.rollback_exit_code = typeof code === "number" ? code : -1;',
    '    done.rollback_stdout = Buffer.concat(outChunks, outLen).toString("utf8").slice(0, CAP);',
    '    const errTxt = spawnErr ? String(spawnErr) : Buffer.concat(errChunks, errLen).toString("utf8");',
    "    done.rollback_stderr = errTxt.slice(0, CAP);",
    '    done.status = done.rollback_exit_code === 0 ? "rolled_back" : "rollback_failed";',
    "    writeStateSafe(done);",
    "    process.exit(0);",
    "  };",
    "  const killTimer = setTimeout(() => {",
    "    killTree(child.pid);",
    '    forceTimer = setTimeout(() => finalize(-1, "rollback timed out after 30s"), 1500);',
    "    forceTimer.unref?.();",
    "  }, 30_000);",
    "  killTimer.unref?.();",
    '  child.once("error", (err) => finalize(-1, err?.message || String(err)));',
    '  child.once("close", (code) => finalize(code));',
    "}",
    "",
    "const timer = setInterval(() => {",
    "  try {",
    "    if (fs.existsSync(confirmFile)) {",
    "      clearInterval(timer);",
    '      const claim = claimDecisionSync("confirmed");',
    '      if (claim.won || claim.decision === "confirmed") {',
    "        const cur = readState() || init;",
    '        if (cur.status === "armed") {',
    '          cur.status = "confirmed";',
    "          cur.confirmed_at_ms = Date.now();",
    "          writeStateSafe(cur);",
    "        }",
    "      }",
    "      process.exit(0);",
    "    }",
    "    if (fs.existsSync(rollbackNowFile)) {",
    "      clearInterval(timer);",
    '      executeRollback("manual_rollback");',
    "      return;",
    "    }",
    "    if (process.hrtime.bigint() >= deadlineNs) {",
    "      clearInterval(timer);",
    '      executeRollback("timeout_auto_rollback");',
    "    }",
    "  } catch {",
    "    // Never let transient filesystem contention kill the safety watchdog.",
    "  }",
    "}, 150);",
  ].join("\n");
}

/**
 * Controlled cross-machine exec engine & detached anti-suicide network-rollback watchdog (Batch 2 / v1.9.0).
 * - Strict separation from CatLinkRemoteControl (zero monolith bloat)
 * - Bounded memory outputs, concurrent execution cap, Windows process-tree kill on timeout/close
 * - Three-phase `arm -> apply -> confirm` network guard that survives Bridge restarts or network loss
 */
export class CatLinkRemoteExec {
  #pool;
  #peerSync = null;
  #deviceId;
  #matchesLocalDevice;
  #workDir;
  #guardRoot;
  #scriptDir;
  #auditLogPath;
  #enabled;
  #rateLimitDisabled;
  #activeChildren = new Map(); // execId -> { child, startedAtMs }
  #pendingExecs = 0;
  #rateBuckets = new Map();
  #auditChain = Promise.resolve();
  #closed = false;

  constructor({
    pool,
    peerSync = null,
    deviceId,
    matchesLocalDevice,
    workDir = null,
    execEnabled = true,
    rateLimitDisabled = false,
  }) {
    this.#pool = pool;
    this.#peerSync = peerSync ?? null;
    this.#deviceId = sanitizeShortToken(deviceId || `dev_${pool?.machineId || "local"}`, 48) || "dev_local";
    this.#matchesLocalDevice =
      typeof matchesLocalDevice === "function"
        ? matchesLocalDevice
        : (id) => !id || id === this.#deviceId || id === this.#pool?.machineId;
    this.#workDir = workDir ? path.resolve(workDir) : path.join(os.tmpdir(), "catlink-remote-exec");
    this.#guardRoot = path.join(this.#workDir, "net-guards");
    this.#scriptDir = path.join(this.#workDir, "exec-scripts");
    this.#auditLogPath = path.join(this.#workDir, "remote-exec-audit.jsonl");
    this.#enabled = execEnabled !== false;
    this.#rateLimitDisabled = rateLimitDisabled === true;
  }

  get enabled() {
    return this.#enabled;
  }

  setPeerSync(peerSync) {
    this.#peerSync = peerSync ?? null;
  }

  resetForStart() {
    this.#closed = false;
  }

  #checkRateLimit(bucket, maxPerWindow, windowMs) {
    if (this.#rateLimitDisabled) return true;
    const now = Date.now();
    const cur = this.#rateBuckets.get(bucket);
    if (!cur || now - cur.windowStartMs >= windowMs) {
      this.#rateBuckets.set(bucket, { windowStartMs: now, count: 1 });
      return true;
    }
    if (cur.count >= maxPerWindow) return false;
    cur.count += 1;
    return true;
  }

  #appendAudit(entry) {
    const line = `${JSON.stringify({ ts_ms: Date.now(), device_id: this.#deviceId, ...entry })}\n`;
    const run = async () => {
      try {
        await fs.mkdir(this.#workDir, { recursive: true, mode: 0o700 });
        await fs.appendFile(this.#auditLogPath, line, { encoding: "utf8", mode: 0o600 });
        const stat = await fs.stat(this.#auditLogPath).catch(() => null);
        if (stat && stat.size > MAX_AUDIT_LOG_BYTES) {
          const buf = await fs.readFile(this.#auditLogPath);
          const half = buf.subarray(Math.floor(buf.length / 2));
          const nl = half.indexOf(0x0a);
          const trimmed = nl >= 0 ? half.subarray(nl + 1) : half;
          const tmp = `${this.#auditLogPath}.tmp.${process.pid}`;
          await fs.writeFile(tmp, trimmed, { mode: 0o600 });
          await fs.rename(tmp, this.#auditLogPath);
        }
      } catch {}
    };
    this.#auditChain = this.#auditChain.then(run, run);
  }

  async #pruneOldGuards() {
    try {
      const dirs = await fs.readdir(this.#guardRoot, { withFileTypes: true }).catch(() => []);
      const guardDirs = dirs.filter((d) => d.isDirectory() && GUARD_ID_RE.test(d.name)).map((d) => d.name);
      if (guardDirs.length <= MAX_RETAINED_GUARDS) return;
      const nowMs = Date.now();
      const stats = await Promise.all(
        guardDirs.map(async (name) => {
          const full = path.join(this.#guardRoot, name);
          const st = await fs.stat(full).catch(() => null);
          const state = await this.#readGuardState(name);
          return { name, full, mtimeMs: st?.mtimeMs ?? 0, status: state?.status ?? "unknown" };
        })
      );
      stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let excess = stats.length - MAX_RETAINED_GUARDS;
      for (const item of stats) {
        if (excess <= 0) break;
        if (item.status === "armed" || item.status === "rolling_back") continue;
        if (item.status === "unknown" && nowMs - item.mtimeMs < UNKNOWN_GUARD_PROTECT_MS) continue;
        await fs.rm(item.full, { recursive: true, force: true }).catch(() => {});
        excess -= 1;
      }
    } catch {}
  }

  async #readGuardState(guardId) {
    if (!GUARD_ID_RE.test(String(guardId ?? ""))) return null;
    const stateFile = path.join(this.#guardRoot, guardId, "state.json");
    for (let i = 0; i < 4; i += 1) {
      try {
        const raw = await fs.readFile(stateFile, "utf8");
        return JSON.parse(raw);
      } catch (err) {
        if (!RETRYABLE_FS_CODES.has(err?.code) || i === 3) {
          return null;
        }
        await new Promise((r) => setTimeout(r, 20 * (i + 1)));
      }
    }
    return null;
  }

  async #executeRollbackFallback(guardId, curState, reason) {
    const guardDir = path.join(this.#guardRoot, guardId);
    const scriptFile = path.join(guardDir, "rollback.script");
    const psScriptFile = path.join(guardDir, "rollback.ps1");
    const stateFile = path.join(guardDir, "state.json");

    const script = await fs.readFile(scriptFile, "utf8").catch(() => "");
    const shell = curState.rollback_shell || (process.platform === "win32" ? "powershell" : "sh");
    let exe = shell;
    let argv = [];
    if (shell === "powershell") {
      exe = process.platform === "win32" ? "powershell.exe" : "pwsh";
      if (!fsSync.existsSync(psScriptFile)) {
        await fs.writeFile(psScriptFile, buildPowerShellScriptContent(script), { encoding: "utf8", mode: 0o600 }).catch(() => {});
      }
      argv = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", psScriptFile];
    } else if (shell === "cmd") {
      exe = process.env.ComSpec || "cmd.exe";
      argv = ["/d", "/s", "/c", script];
    } else {
      exe = shell === "bash" ? "bash" : "sh";
      argv = ["-lc", script];
    }

    const rolling = {
      ...curState,
      status: "rolling_back",
      rollback_reason: reason,
      rollback_started_at_ms: Date.now(),
    };
    await writeJsonAtomicWithRetry(stateFile, rolling).catch(() => {});

    const res = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(exe, argv, {
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
      } catch (err) {
        resolve({ exitCode: -1, stdout: "", stderr: err?.message ?? String(err) });
        return;
      }
      const outChunks = [];
      const errChunks = [];
      let outLen = 0;
      let errLen = 0;
      const cap = 16_384;
      child.stdout?.on("data", (c) => {
        if (outLen < cap) {
          const take = c.subarray(0, cap - outLen);
          outChunks.push(take);
          outLen += take.length;
        }
      });
      child.stderr?.on("data", (c) => {
        if (errLen < cap) {
          const take = c.subarray(0, cap - errLen);
          errChunks.push(take);
          errLen += take.length;
        }
      });
      let done = false;
      let forceTimer = null;
      const finish = (code, errMsg = null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        resolve({
          exitCode: typeof code === "number" ? code : -1,
          stdout: Buffer.concat(outChunks, outLen).toString("utf8").slice(0, cap),
          stderr: (errMsg ? String(errMsg) : Buffer.concat(errChunks, errLen).toString("utf8")).slice(0, cap),
        });
      };
      const timer = setTimeout(() => {
        killProcessTree(child.pid);
        forceTimer = setTimeout(() => finish(-1, "fallback rollback timed out after 30s"), 1_500);
        forceTimer.unref?.();
      }, 30_000);
      timer.unref?.();
      child.once("error", (err) => finish(-1, err?.message ?? String(err)));
      child.once("close", (code) => finish(code));
    });

    const finalState = {
      ...rolling,
      rollback_finished_at_ms: Date.now(),
      rollback_exit_code: res.exitCode,
      rollback_stdout: res.stdout,
      rollback_stderr: res.stderr,
      status: res.exitCode === 0 ? "rolled_back" : "rollback_failed",
    };
    await writeJsonAtomicWithRetry(stateFile, finalState).catch(() => {});
    return finalState;
  }

  async #armNetworkGuard({ rollbackSec, rollbackScript, rollbackShell, description = "" }) {
    const cleanScript = String(rollbackScript ?? "");
    if (!cleanScript.trim()) {
      throw createRelayError("EXEC_INVALID", "network_guard.rollback_script is required when network_guard is enabled");
    }
    if (Buffer.byteLength(cleanScript, "utf8") > MAX_ROLLBACK_SCRIPT_BYTES) {
      throw createRelayError("EXEC_INVALID", `network_guard.rollback_script exceeds ${MAX_ROLLBACK_SCRIPT_BYTES} bytes`);
    }
    const defaultShell = process.platform === "win32" ? "powershell" : "sh";
    const shell = rollbackShell ? String(rollbackShell).trim().toLowerCase() : defaultShell;
    if (!ALLOWED_ROLLBACK_SHELLS.has(shell)) {
      throw createRelayError("EXEC_INVALID", `Unsupported network_guard.rollback_shell: ${sanitizeShortToken(shell, 32)}`);
    }
    const sec = clampedInt(rollbackSec, DEFAULT_ROLLBACK_SEC, MIN_ROLLBACK_SEC, MAX_ROLLBACK_SEC);
    const nowMs = Date.now();
    const guardId = `ng_${nowMs.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const guardDir = path.join(this.#guardRoot, guardId);
    await fs.mkdir(guardDir, { recursive: true, mode: 0o700 });

    const initialState = {
      guard_id: guardId,
      device_id: this.#deviceId,
      status: "armed",
      armed_at_ms: nowMs,
      rollback_sec: sec,
      deadline_ms: nowMs + sec * 1000,
      rollback_shell: shell,
      description: String(description ?? "").slice(0, 200),
      watchdog_pid: null,
    };

    const stateFile = path.join(guardDir, "state.json");
    const scriptFile = path.join(guardDir, "rollback.script");
    const psScriptFile = path.join(guardDir, "rollback.ps1");
    const watchdogFile = path.join(guardDir, "watchdog.mjs");
    const readyFile = path.join(guardDir, "ready.sentinel");

    const writes = [
      fs.writeFile(stateFile, JSON.stringify(initialState, null, 2), { encoding: "utf8", mode: 0o600 }),
      fs.writeFile(scriptFile, cleanScript, { encoding: "utf8", mode: 0o600 }),
      fs.writeFile(watchdogFile, buildDetachedWatchdogSource(), { encoding: "utf8", mode: 0o600 }),
    ];
    if (shell === "powershell") {
      writes.push(fs.writeFile(psScriptFile, buildPowerShellScriptContent(cleanScript), { encoding: "utf8", mode: 0o600 }));
    }
    await Promise.all(writes);

    // Launch fully detached OS watchdog that survives Bridge crash/restart or network outage
    let spawnErr = null;
    const wd = spawn(process.execPath, [watchdogFile, guardDir], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    wd.on("error", (err) => {
      spawnErr = err;
    });
    wd.unref();

    // Wait up to 3s for detached watchdog ready sentinel BEFORE running the risky network command!
    const readyDeadline = Date.now() + 3_000;
    let ready = false;
    while (Date.now() < readyDeadline) {
      if (spawnErr) break;
      if (fsSync.existsSync(readyFile)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    if (!ready) {
      killProcessTree(wd.pid);
      await fs.rm(guardDir, { recursive: true, force: true }).catch(() => {});
      throw createRelayError("NETWORK_GUARD_ARM_FAILED", "Detached rollback watchdog failed to become ready before apply");
    }

    const latest = (await this.#readGuardState(guardId)) || initialState;
    void this.#pruneOldGuards();
    this.#appendAudit({ action: "guard_armed", guard_id: guardId, rollback_sec: sec, description: initialState.description });
    return latest;
  }

  async #cancelGuardQuietly(guardId) {
    if (!GUARD_ID_RE.test(String(guardId ?? ""))) return;
    const guardDir = path.join(this.#guardRoot, guardId);
    try {
      await claimGuardDecision(guardDir, "confirmed");
      await fs.writeFile(path.join(guardDir, "confirm.sentinel"), JSON.stringify({ confirmed_at_ms: Date.now() }), {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {}
  }

  async #resolveProxyTarget(payload) {
    const targetDevice = String(payload?.device_id ?? "").trim() || String(payload?.host_id ?? "").trim();
    if (!targetDevice || this.#matchesLocalDevice(targetDevice)) {
      return { local: true, peer: null };
    }
    const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
    if (remotePeer && !payload._proxied) {
      return { local: false, peer: remotePeer };
    }
    throw createRelayError("DEVICE_NOT_FOUND", `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}`);
  }

  async handleExec({ body }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote exec is shutting down" } };
    }
    if (!this.#checkRateLimit("exec", 30, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many remote exec requests" } };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!payload) {
      return { status: 400, body: { ok: false, error_code: "EXEC_INVALID", error_message: "JSON object body is required" } };
    }

    let routing;
    try {
      routing = await this.#resolveProxyTarget(payload);
    } catch (err) {
      return { status: 404, body: { ok: false, error_code: err.code || "DEVICE_NOT_FOUND", error_message: err.message } };
    }
    if (!routing.local) {
      const reqTimeout = clampedInt(payload.timeout_ms, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
      return await this.#peerSync.callPeerRpc(routing.peer.machine_id, {
        method: "POST",
        path: "/api/v1/remote/exec",
        body: { ...payload, _proxied: true },
        timeoutMs: Math.min(310_000, reqTimeout + 12_000),
      });
    }

    if (!this.#enabled) {
      return { status: 403, body: { ok: false, error_code: "EXEC_DISABLED", error_message: "Remote exec is disabled on this host" } };
    }
    if (this.#activeChildren.size + this.#pendingExecs >= MAX_CONCURRENT_EXECS) {
      return {
        status: 429,
        body: { ok: false, error_code: "EXEC_BUSY", error_message: `Max concurrent remote exec (${MAX_CONCURRENT_EXECS}) reached` },
      };
    }

    const shellRaw = typeof payload.shell === "string" && payload.shell.trim() ? payload.shell.trim().toLowerCase() : "direct";
    if (!ALLOWED_SHELLS.has(shellRaw)) {
      return {
        status: 400,
        body: { ok: false, error_code: "EXEC_INVALID", error_message: `Unsupported shell: ${sanitizeShortToken(shellRaw, 32)}` },
      };
    }

    let cwd = undefined;
    if (typeof payload.cwd === "string" && payload.cwd.trim()) {
      const resolvedCwd = path.resolve(payload.cwd.trim());
      let isDir = false;
      try {
        isDir = fsSync.statSync(resolvedCwd).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) {
        return {
          status: 400,
          body: { ok: false, error_code: "EXEC_INVALID", error_message: "Specified cwd does not exist or is not a directory" },
        };
      }
      cwd = resolvedCwd;
    }

    const timeoutMs = clampedInt(payload.timeout_ms, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const maxOutBytes = clampedInt(payload.max_output_bytes, DEFAULT_MAX_OUTPUT_BYTES, MIN_OUTPUT_BYTES, MAX_ALLOWED_OUTPUT_BYTES);
    const envOverlay = sanitizeEnvOverlay(payload.env);
    const execId = `rexec_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

    // Reserve concurrency slot synchronously BEFORE any await (eliminates TOCTOU across #armNetworkGuard)
    this.#pendingExecs += 1;
    let pendingHeld = true;
    const releasePendingSlot = () => {
      if (pendingHeld) {
        pendingHeld = false;
        this.#pendingExecs = Math.max(0, this.#pendingExecs - 1);
      }
    };
    let tempScriptFile = null;
    try {
      let spec;
      try {
        spec = await buildSpawnSpec({
          shell: shellRaw,
          cmd: payload.cmd,
          args: payload.args,
          script: payload.script,
          scriptDir: this.#scriptDir,
          execId,
        });
        tempScriptFile = spec.tempFile;
      } catch (err) {
        return { status: 400, body: { ok: false, error_code: err.code || "EXEC_INVALID", error_message: err.message } };
      }

      // Phase 1 (ARM): If network_guard requested, arm detached rollback watchdog BEFORE applying command!
      let guardInfo = null;
      if (payload.network_guard && payload.network_guard.enabled === true) {
        try {
          guardInfo = await this.#armNetworkGuard({
            rollbackSec: payload.network_guard.rollback_sec,
            rollbackScript: payload.network_guard.rollback_script,
            rollbackShell: payload.network_guard.rollback_shell,
            description: payload.network_guard.description,
          });
        } catch (err) {
          const status = err?.code === "EXEC_INVALID" ? 400 : 503;
          return {
            status,
            body: { ok: false, error_code: err?.code || "NETWORK_GUARD_ARM_FAILED", error_message: err?.message || String(err) },
          };
        }
      }

      if (this.#closed) {
        if (guardInfo?.guard_id) {
          await this.#cancelGuardQuietly(guardInfo.guard_id);
        }
        return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote exec is shutting down" } };
      }

      // Phase 2 (APPLY): Run controlled child process with bounded capture & process-tree timeout guard
      const startedAtMs = Date.now();
      const result = await new Promise((resolve) => {
        let child;
        try {
          child = spawn(spec.exe, spec.argv, {
            cwd,
            env: envOverlay ? { ...process.env, ...envOverlay } : process.env,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            detached: process.platform !== "win32",
          });
        } catch (err) {
          resolve({
            spawn_error: err?.message ?? String(err),
            exit_code: -1,
            signal: null,
            timed_out: false,
            truncated: false,
            stdout: "",
            stderr: err?.message ?? String(err),
          });
          return;
        }

        // Transition slot from pending -> active
        this.#activeChildren.set(execId, { child, startedAtMs });
        releasePendingSlot();
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let truncated = false;
        let timedOut = false;
        let settled = false;
        let forceFinish = null;

        const appendBounded = (chunks, currentBytes, chunk) => {
          if (currentBytes >= maxOutBytes) {
            truncated = true;
            return currentBytes;
          }
          const remaining = maxOutBytes - currentBytes;
          if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining));
            truncated = true;
            return maxOutBytes;
          }
          chunks.push(chunk);
          return currentBytes + chunk.length;
        };

        child.stdout?.on("data", (chunk) => {
          stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk);
        });
        child.stderr?.on("data", (chunk) => {
          stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk);
        });

        const finish = (exitCode, signal, spawnErr = null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (forceFinish) clearTimeout(forceFinish);
          this.#activeChildren.delete(execId);
          const stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8");
          const stderr = spawnErr
            ? String(spawnErr)
            : Buffer.concat(stderrChunks, stderrBytes).toString("utf8");
          resolve({
            exit_code: typeof exitCode === "number" ? exitCode : spawnErr ? -1 : null,
            signal: signal ?? null,
            timed_out: timedOut,
            truncated,
            stdout,
            stderr,
          });
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child.pid);
          // Hard fallback resolve if OS hangs on closing stdio handles
          forceFinish = setTimeout(() => finish(null, "SIGKILL"), 1_500);
          forceFinish.unref?.();
        }, timeoutMs);
        timer.unref?.();

        child.once("error", (err) => finish(-1, null, err?.message ?? String(err)));
        child.once("close", (code, sig) => finish(code, sig));
      });

      const durationMs = Date.now() - startedAtMs;
      this.#appendAudit({
        action: "exec",
        exec_id: execId,
        shell: shellRaw,
        cmd_preview: spec.preview,
        cwd: cwd || null,
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        truncated: result.truncated,
        duration_ms: durationMs,
        guard_id: guardInfo?.guard_id ?? null,
      });

      return {
        status: 200,
        body: {
          ok: true,
          data: {
            exec_id: execId,
            device_id: this.#deviceId,
            exit_code: result.exit_code,
            signal: result.signal,
            timed_out: result.timed_out,
            truncated: result.truncated,
            duration_ms: durationMs,
            stdout: result.stdout,
            stderr: result.stderr,
            ...(guardInfo
              ? {
                  network_guard: {
                    guard_id: guardInfo.guard_id,
                    armed: guardInfo.status === "armed",
                    status: guardInfo.status,
                    rollback_sec: guardInfo.rollback_sec,
                    deadline_ms: guardInfo.deadline_ms,
                  },
                }
              : {}),
          },
        },
      };
    } finally {
      releasePendingSlot();
      if (tempScriptFile) {
        await fs.unlink(tempScriptFile).catch(() => {});
      }
    }
  }

  async handleGuardConfirm({ body }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote exec is shutting down" } };
    }
    if (!this.#checkRateLimit("guard_confirm", 40, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many guard confirm requests" } };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!payload) {
      return { status: 400, body: { ok: false, error_code: "EXEC_INVALID", error_message: "JSON object body is required" } };
    }
    let routing;
    try {
      routing = await this.#resolveProxyTarget(payload);
    } catch (err) {
      return { status: 404, body: { ok: false, error_code: err.code || "DEVICE_NOT_FOUND", error_message: err.message } };
    }
    if (!routing.local) {
      return await this.#peerSync.callPeerRpc(routing.peer.machine_id, {
        method: "POST",
        path: "/api/v1/remote/exec/guard/confirm",
        body: { ...payload, _proxied: true },
        timeoutMs: 12_000,
      });
    }

    const guardId = String(payload.guard_id ?? "").trim();
    if (!GUARD_ID_RE.test(guardId)) {
      return { status: 400, body: { ok: false, error_code: "EXEC_INVALID", error_message: "Valid guard_id is required" } };
    }
    const cur = await this.#readGuardState(guardId);
    if (!cur) {
      return { status: 404, body: { ok: false, error_code: "GUARD_NOT_FOUND", error_message: `Unknown network guard: ${guardId}` } };
    }
    if (cur.status === "rolled_back" || cur.status === "rolling_back" || cur.status === "rollback_failed") {
      return {
        status: 409,
        body: { ok: false, error_code: "GUARD_ALREADY_ROLLED_BACK", error_message: `Guard ${guardId} already entered ${cur.status}`, data: cur },
      };
    }
    if (cur.status === "confirmed") {
      return { status: 200, body: { ok: true, data: cur } };
    }

    const guardDir = path.join(this.#guardRoot, guardId);
    // Atomic exclusive lock arbitrates confirm vs watchdog timeout_auto_rollback (eliminates split-brain)
    const claim = await claimGuardDecision(guardDir, "confirmed");
    if (!claim.won && claim.decision === "rollback") {
      const latest = (await this.#readGuardState(guardId)) || cur;
      return {
        status: 409,
        body: { ok: false, error_code: "GUARD_ALREADY_ROLLED_BACK", error_message: `Guard ${guardId} already triggered rollback`, data: latest },
      };
    }

    const confirmFile = path.join(guardDir, "confirm.sentinel");
    await fs.writeFile(confirmFile, JSON.stringify({ confirmed_at_ms: Date.now() }), { encoding: "utf8", mode: 0o600 });

    const waitUntil = Date.now() + 1_200;
    let updated = cur;
    while (Date.now() < waitUntil) {
      const next = await this.#readGuardState(guardId);
      if (next && next.status !== "armed") {
        updated = next;
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    if (updated.status === "rolled_back" || updated.status === "rolling_back" || updated.status === "rollback_failed") {
      return {
        status: 409,
        body: { ok: false, error_code: "GUARD_ALREADY_ROLLED_BACK", error_message: `Guard ${guardId} already triggered rollback`, data: updated },
      };
    }
    if (updated.status === "armed") {
      updated = { ...updated, status: "confirmed", confirmed_at_ms: Date.now() };
      const stateFile = path.join(guardDir, "state.json");
      await writeJsonAtomicWithRetry(stateFile, updated).catch(() => {});
    }
    this.#appendAudit({ action: "guard_confirmed", guard_id: guardId });
    return { status: 200, body: { ok: true, data: updated } };
  }

  async handleGuardRollback({ body }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote exec is shutting down" } };
    }
    if (!this.#checkRateLimit("guard_rollback", 20, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many guard rollback requests" } };
    }
    const payload = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    if (!payload) {
      return { status: 400, body: { ok: false, error_code: "EXEC_INVALID", error_message: "JSON object body is required" } };
    }
    let routing;
    try {
      routing = await this.#resolveProxyTarget(payload);
    } catch (err) {
      return { status: 404, body: { ok: false, error_code: err.code || "DEVICE_NOT_FOUND", error_message: err.message } };
    }
    if (!routing.local) {
      return await this.#peerSync.callPeerRpc(routing.peer.machine_id, {
        method: "POST",
        path: "/api/v1/remote/exec/guard/rollback",
        body: { ...payload, _proxied: true },
        timeoutMs: 35_000,
      });
    }

    const guardId = String(payload.guard_id ?? "").trim();
    if (!GUARD_ID_RE.test(guardId)) {
      return { status: 400, body: { ok: false, error_code: "EXEC_INVALID", error_message: "Valid guard_id is required" } };
    }
    const cur = await this.#readGuardState(guardId);
    if (!cur) {
      return { status: 404, body: { ok: false, error_code: "GUARD_NOT_FOUND", error_message: `Unknown network guard: ${guardId}` } };
    }
    if (cur.status === "confirmed") {
      return {
        status: 409,
        body: { ok: false, error_code: "GUARD_ALREADY_CONFIRMED", error_message: `Guard ${guardId} is already confirmed`, data: cur },
      };
    }
    if (cur.status === "rolled_back" || cur.status === "rollback_failed") {
      return { status: 200, body: { ok: true, data: cur } };
    }

    const guardDir = path.join(this.#guardRoot, guardId);
    // If watchdog already died while guard is still armed, immediately claim decision.lock and execute fallback rollback!
    if (cur.status === "armed" && cur.watchdog_pid && !isProcessAlive(cur.watchdog_pid)) {
      const claim = await claimGuardDecision(guardDir, "rollback");
      if (!claim.won && claim.decision === "confirmed") {
        const latest = (await this.#readGuardState(guardId)) || cur;
        return {
          status: 409,
          body: { ok: false, error_code: "GUARD_ALREADY_CONFIRMED", error_message: `Guard ${guardId} is already confirmed`, data: latest },
        };
      }
      if (claim.won) {
        const fallbackState = await this.#executeRollbackFallback(guardId, cur, "manual_rollback_watchdog_dead_fallback");
        this.#appendAudit({ action: "guard_manual_rollback_fallback", guard_id: guardId, status: fallbackState.status });
        return { status: 200, body: { ok: true, data: fallbackState } };
      }
    }

    await fs.writeFile(path.join(guardDir, "rollback_now.sentinel"), String(Date.now()), { encoding: "utf8", mode: 0o600 });

    const waitUntil = Date.now() + 20_000;
    let updated = cur;
    while (Date.now() < waitUntil) {
      const next = await this.#readGuardState(guardId);
      if (next && (next.status === "rolled_back" || next.status === "rollback_failed" || next.status === "confirmed")) {
        updated = next;
        break;
      }
      if (next && next.status === "armed" && next.watchdog_pid && !isProcessAlive(next.watchdog_pid)) {
        const claim = await claimGuardDecision(guardDir, "rollback");
        if (!claim.won && claim.decision === "confirmed") {
          updated = (await this.#readGuardState(guardId)) || { ...next, status: "confirmed" };
          break;
        }
        if (claim.won) {
          updated = await this.#executeRollbackFallback(guardId, next, "manual_rollback_watchdog_dead_fallback");
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    if (updated.status === "confirmed") {
      return {
        status: 409,
        body: { ok: false, error_code: "GUARD_ALREADY_CONFIRMED", error_message: `Guard ${guardId} is already confirmed`, data: updated },
      };
    }
    if (updated.status === "armed") {
      return {
        status: 503,
        body: {
          ok: false,
          error_code: "GUARD_WATCHDOG_DEAD",
          error_message: `Watchdog for guard ${guardId} did not respond within timeout`,
          data: updated,
        },
      };
    }
    this.#appendAudit({ action: "guard_manual_rollback", guard_id: guardId, status: updated.status });
    return { status: 200, body: { ok: true, data: updated } };
  }

  async handleGuardStatus({ getParam }) {
    if (this.#closed) {
      return { status: 503, body: { ok: false, error_code: "GATEWAY_CLOSED", error_message: "Remote exec is shutting down" } };
    }
    if (!this.#checkRateLimit("guard_status", 60, 10_000)) {
      return { status: 429, body: { ok: false, error_code: "RATE_LIMITED", error_message: "Too many guard status requests" } };
    }
    const readParam = typeof getParam === "function" ? getParam : () => "";
    const targetDevice = String(readParam("device_id") ?? "").trim() || String(readParam("host_id") ?? "").trim();
    const guardId = String(readParam("guard_id") ?? "").trim();
    const directOnly = readParam("direct_only") === "1" || readParam("direct_only") === "true";

    if (targetDevice && !this.#matchesLocalDevice(targetDevice)) {
      const remotePeer = this.#peerSync?.getRemotePeer?.(targetDevice);
      if (remotePeer && !directOnly) {
        return await this.#peerSync.callPeerRpc(remotePeer.machine_id, {
          method: "GET",
          path: "/api/v1/remote/exec/guard/status",
          query: { ...(guardId ? { guard_id: guardId } : {}), direct_only: "1" },
          timeoutMs: 10_000,
        });
      }
      return { status: 404, body: { ok: false, error_code: "DEVICE_NOT_FOUND", error_message: `Unknown remote device: ${sanitizeShortToken(targetDevice, 64)}` } };
    }

    if (guardId) {
      const st = await this.#readGuardState(guardId);
      if (!st) {
        return { status: 404, body: { ok: false, error_code: "GUARD_NOT_FOUND", error_message: `Unknown network guard: ${sanitizeShortToken(guardId, 64)}` } };
      }
      return { status: 200, body: { ok: true, data: st } };
    }

    const dirs = await fs.readdir(this.#guardRoot, { withFileTypes: true }).catch(() => []);
    const list = [];
    for (const d of dirs) {
      if (!d.isDirectory() || !GUARD_ID_RE.test(d.name)) continue;
      const st = await this.#readGuardState(d.name);
      if (st) list.push(st);
    }
    list.sort((a, b) => Number(b.armed_at_ms ?? 0) - Number(a.armed_at_ms ?? 0));
    return { status: 200, body: { ok: true, data: { device_id: this.#deviceId, guards: list.slice(0, 20) } } };
  }

  close() {
    this.#closed = true;
    // Note: Intentionally do NOT kill detached network-rollback watchdogs on Bridge shutdown so
    // an armed network guard still recovers the host if Bridge crashes or restarts mid-change!
    for (const { child } of this.#activeChildren.values()) {
      killProcessTree(child?.pid);
    }
    this.#activeChildren.clear();
    this.#rateBuckets.clear();
  }
}
