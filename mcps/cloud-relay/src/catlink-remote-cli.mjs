#!/usr/bin/env node
/**
 * CatLink Remote Operations & OpenSSH ProxyCommand CLI (zero external dependencies).
 *
 * Subcommands:
 *   devices [--json]
 *   exec --device <id> (--ps <script> | --cmd <cmd> [--arg <a1>]... | --script <text> --shell <shell>)
 *        [--cwd <dir>] [--timeout <ms>] [--guard-sec <sec> --rollback-ps <script>] [--json]
 *   guard-confirm --device <id> --guard-id <id> [--json]
 *   guard-rollback --device <id> --guard-id <id> [--json]
 *   guard-status --device <id> [--guard-id <id>] [--json]
 *   ssh-proxy --device <id> [--transport auto|lan|relay] [--relay-node <nodeId>] [--bridge-bin <path>]
 *   ssh-sessions [--device <id>] [--json]
 *   ssh-stop [--device <id>] [--session-id <sid>] [--json]
 *   phone-diag [--dns <h1,h2>] [--wait <ms>] [--json]
 *   adb-request --purpose <text> [--mode connect|pair] [--duration <sec>] [--relay-node <nodeId>] [--wait <ms>]
 *               [--notify-conversation <id>] [--notify-host <host>] [--notify-machine <m>] [--notify-surface <s>] [--json]
 *   adb-sessions [--session-id <sid>] [--json]
 *   adb-revoke [--session-id <sid>] [--reason <text>] [--json]
 *
 * Global connection options (may appear before or after the subcommand):
 *   --url <baseUrl>       Overrides CATLINK_BRIDGE_URL and config
 *   --token <authToken>   Overrides CATLINK_AUTH_TOKEN and config
 *   --config <path>       Overrides CATLINK_BRIDGE_CONFIG and default private bridge config
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RemoteTunnelClient } from "./remote-tunnel.mjs";

const DEFAULT_LAN_PROBE_TIMEOUT_MS = 600;
const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const STOP_TUNNEL_TIMEOUT_MS = 3_000;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const ALLOWED_TRANSPORTS = new Set(["auto", "lan", "relay"]);
const ALLOWED_ADB_MODES = new Set(["connect", "pair"]);
const ADB_PENDING_STATUSES = new Set(["pending_approval", "approved_connecting"]);
const ADB_FAILURE_STATUSES = new Set(["denied", "expired", "failed", "revoked", "closed"]);
const BRIDGE_CHILD_ENV_ALLOWLIST = new Set([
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
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "RUST_LOG",
  "RUST_BACKTRACE",
]);

function buildBridgeChildEnv(sourceEnv, ticket) {
  const out = {};
  if (sourceEnv && typeof sourceEnv === "object") {
    for (const [k, v] of Object.entries(sourceEnv)) {
      if (v === undefined) continue;
      const upper = k.toUpperCase();
      if (upper === "CATLINK_AUTH_TOKEN") continue;
      if (BRIDGE_CHILD_ENV_ALLOWLIST.has(upper)) {
        out[k] = v;
      }
    }
  }
  out.CATLINK_REMOTE_TICKET = String(ticket || "");
  return out;
}

function formatHostForUrl(host) {
  const h = String(host || "127.0.0.1").trim();
  if (!h || h === "0.0.0.0" || h === "::") return "127.0.0.1";
  if (h.includes(":") && !h.startsWith("[")) return `[${h}]`;
  return h;
}

function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

/**
 * Resolves local CatLink Bridge connection parameters.
 * Precedence:
 *   1. Explicit CLI flags (--url / --token)
 *   2. Environment variables (CATLINK_BRIDGE_URL / CATLINK_AUTH_TOKEN)
 *   3. Config file (--config -> CATLINK_BRIDGE_CONFIG -> ~/.gemini/private/catlink/bridge-config.private.json)
 *   4. Runtime state fallback (~/.gemini/workstate/catlink/bridge-runtime.json) -> http://127.0.0.1:19800
 */
export function resolveBridgeConnection({
  url = "",
  token = "",
  configPath = "",
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const cliUrl = String(url ?? "").trim();
  const cliToken = String(token ?? "").trim();
  const cliCfg = String(configPath ?? "").trim();
  const envUrl = String(env?.CATLINK_BRIDGE_URL ?? "").trim();
  const envToken = String(env?.CATLINK_AUTH_TOKEN ?? "").trim();
  const envCfg = String(env?.CATLINK_BRIDGE_CONFIG ?? "").trim();
  const envRuntime = String(env?.CATLINK_BRIDGE_RUNTIME ?? "").trim();

  let baseUrl = cliUrl || envUrl;
  let authToken = cliToken || envToken;

  const defaultCfg = path.join(homeDir, ".gemini", "private", "catlink", "bridge-config.private.json");
  const defaultRuntime = path.join(homeDir, ".gemini", "workstate", "catlink", "bridge-runtime.json");

  if (!baseUrl && envRuntime) {
    const rt = readJsonFileSafe(envRuntime);
    if (typeof rt?.base_url === "string" && rt.base_url.trim()) {
      baseUrl = rt.base_url.trim();
    }
  }

  const resolvedCfgPath = cliCfg || envCfg || defaultCfg;
  const cfg = readJsonFileSafe(resolvedCfgPath);
  if (cfg && typeof cfg === "object") {
    if (!authToken && typeof cfg.auth_token === "string" && cfg.auth_token.trim()) {
      authToken = cfg.auth_token.trim();
    }
    if (!baseUrl && cfg.listen_port) {
      baseUrl = `http://${formatHostForUrl(cfg.listen_host)}:${cfg.listen_port}`;
    }
  }

  if (!baseUrl && !cliCfg && !envCfg && !envRuntime) {
    const rt = readJsonFileSafe(defaultRuntime);
    if (rt?.state === "listening" && typeof rt.base_url === "string" && rt.base_url.trim()) {
      baseUrl = rt.base_url.trim();
    }
  }

  if (!baseUrl) {
    baseUrl = "http://127.0.0.1:19800";
  }
  if (!authToken) {
    throw new Error(
      "Missing CatLink auth_token (pass --token, set CATLINK_AUTH_TOKEN, or provide --config / CATLINK_BRIDGE_CONFIG)"
    );
  }
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    authToken,
    configPath: cfg ? resolvedCfgPath : null,
  };
}

async function apiRequest(conn, method, reqPath, { body = undefined, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${conn.baseUrl}${reqPath}`, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: `Bearer ${conn.authToken}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok || !json?.ok) {
    const code = json?.error_code || `HTTP_${res.status}`;
    const msg = json?.error_message || text.slice(0, 240) || `Request failed with HTTP ${res.status}`;
    const err = new Error(`${code}: ${msg}`);
    err.code = code;
    err.status = res.status;
    err.data = json?.data ?? null;
    throw err;
  }
  return json.data;
}

/**
 * Concurrently probes candidate LAN IPs on `port` and returns the first connected TCP socket
 * (immediately destroying all losing sockets). Returns `null` if none connect within `timeoutMs`.
 */
export function connectFirstLanSocket(lanIps, port, { timeoutMs = DEFAULT_LAN_PROBE_TIMEOUT_MS } = {}) {
  const candidates = [];
  const seen = new Set();
  for (const raw of Array.isArray(lanIps) ? lanIps : []) {
    const ip = String(raw ?? "").trim();
    if (!ip || seen.has(ip)) continue;
    seen.add(ip);
    candidates.push(ip);
  }
  const targetPort = Number(port);
  if (candidates.length === 0 || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    let remaining = candidates.length;
    const sockets = new Set();

    const finish = (winner, winnerHost = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const s of sockets) {
        if (s !== winner) {
          try { s.destroy(); } catch {}
        }
      }
      sockets.clear();
      if (winner) {
        try { winner.setNoDelay(true); } catch {}
        resolve({ socket: winner, host: winnerHost });
      } else {
        resolve(null);
      }
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    for (const host of candidates) {
      let sock;
      try {
        sock = net.createConnection({ host, port: targetPort });
      } catch {
        remaining -= 1;
        if (remaining <= 0) finish(null);
        continue;
      }
      sockets.add(sock);
      const onFail = () => {
        if (settled) return;
        sockets.delete(sock);
        try { sock.destroy(); } catch {}
        remaining -= 1;
        if (remaining <= 0) finish(null);
      };
      sock.once("connect", () => {
        if (settled) {
          try { sock.destroy(); } catch {}
          return;
        }
        sock.off("error", onFail);
        sock.off("close", onFail);
        finish(sock, host);
      });
      sock.once("error", onFail);
      sock.once("close", onFail);
    }
  });
}

export function findCatSshBridgeBinary(explicitPath = "", { env = process.env } = {}) {
  const explicit = String(explicitPath ?? "").trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Specified --bridge-bin not found: ${resolved}`);
    }
    return resolved;
  }

  const exeName = process.platform === "win32" ? "cat-ssh-bridge.exe" : "cat-ssh-bridge";
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    String(env?.CAT_SSH_BRIDGE_BIN ?? "").trim(),
    path.resolve(selfDir, "../relay-server/target/release", exeName),
    path.resolve(selfDir, "../relay-server/target/debug", exeName),
    path.resolve(selfDir, "../bin", exeName),
    path.resolve(selfDir, exeName),
  ].filter(Boolean);

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {}
  }
  return null;
}

function selectRelayNode(prep, preferredNodeId = "") {
  const nodes = Array.isArray(prep?.relay?.nodes) ? prep.relay.nodes : [];
  if (nodes.length === 0) return null;

  const isPinned = (n) => n && typeof n.host === "string" && n.host.trim() && SHA256_HEX_RE.test(String(n.cert_sha256 || ""));
  const hostSpawnedNodeId = prep?.relay_tunnel?.spawned ? String(prep.relay_tunnel.node_id || "").trim() : "";

  if (hostSpawnedNodeId) {
    const exact = nodes.find((n) => n?.node_id === hostSpawnedNodeId && isPinned(n));
    if (exact) return exact;
  }
  if (preferredNodeId) {
    const byPref = nodes.find((n) => n?.node_id === preferredNodeId && isPinned(n));
    if (byPref) return byPref;
  }
  return nodes.find(isPinned) ?? null;
}

function bridgeDuplexToSocket({ socket, input, output, signalSource = null }) {
  return new Promise((resolve) => {
    let settled = false;
    const cleanupAndResolve = (exitCode = 0) => {
      if (settled) return;
      settled = true;
      try { input.unpipe?.(socket); } catch {}
      try { socket.unpipe?.(output); } catch {}
      input.off?.("end", onInputEnd);
      input.off?.("close", onInputClose);
      input.off?.("error", onStreamErr);
      output.off?.("error", onStreamErr);
      output.off?.("close", onOutputClose);
      socket.off?.("close", onSocketClose);
      socket.off?.("error", onSocketErr);
      if (signalSource) {
        signalSource.off?.("close", onTunnelClose);
      }
      try { socket.destroy(); } catch {}
      if (input === process.stdin) {
        try { input.pause(); } catch {}
      }
      resolve(exitCode);
    };

    const onInputEnd = () => {
      try { socket.end(); } catch {}
    };
    const onInputClose = () => {
      try { socket.end(); } catch {}
    };
    const onOutputClose = () => cleanupAndResolve(0);
    const onSocketClose = () => cleanupAndResolve(0);
    const onTunnelClose = () => cleanupAndResolve(0);
    const onStreamErr = (err) => {
      if (err?.code === "EPIPE" || err?.code === "ECONNRESET" || err?.code === "ERR_STREAM_DESTROYED") {
        cleanupAndResolve(0);
        return;
      }
      cleanupAndResolve(1);
    };
    const onSocketErr = (err) => {
      if (err?.code === "EPIPE" || err?.code === "ECONNRESET") {
        cleanupAndResolve(0);
        return;
      }
      cleanupAndResolve(1);
    };

    input.on?.("error", onStreamErr);
    output.on?.("error", onStreamErr);
    input.once?.("end", onInputEnd);
    input.once?.("close", onInputClose);
    output.once?.("close", onOutputClose);
    socket.once("error", onSocketErr);
    socket.once("close", onSocketClose);
    if (signalSource) {
      signalSource.once?.("close", onTunnelClose);
    }

    input.pipe(socket);
    socket.pipe(output);
  });
}

function connectLoopbackSocket(port, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      reject(new Error(`Timed out connecting to local SSH tunnel port 127.0.0.1:${port}`));
    }, timeoutMs);
    timer.unref?.();
    sock.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.setNoDelay(true); } catch {}
      resolve(sock);
    });
    sock.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      reject(err);
    });
  });
}

/**
 * Core OpenSSH ProxyCommand runner:
 * - Calls POST /api/v1/remote/ssh/prepare
 * - Attempts fast concurrent LAN direct TCP connect unless transport === "relay"
 * - Falls back to native `cat-ssh-bridge` binary if present, or zero-dep pure-Node `RemoteTunnelClient`
 * - Always best-effort cleans up remote SSH tunnel via POST /api/v1/remote/ssh/stop
 * - Never writes diagnostic text to `output` (stdout) so the SSH wire stream stays bit-clean.
 */
export async function runSshProxyStream({
  baseUrl,
  authToken,
  deviceId,
  transport = "auto",
  relayNodeId = "",
  bridgeBin = "",
  lanProbeTimeoutMs = DEFAULT_LAN_PROBE_TIMEOUT_MS,
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  fetchImpl = fetch,
  env = process.env,
} = {}) {
  const cleanDeviceId = String(deviceId ?? "").trim();
  if (!cleanDeviceId) {
    throw new Error("ssh-proxy requires --device <id>");
  }
  const cleanTransport = String(transport || "auto").trim().toLowerCase();
  if (!ALLOWED_TRANSPORTS.has(cleanTransport)) {
    throw new Error(`Invalid --transport '${cleanTransport}' (expected auto, lan, or relay)`);
  }

  const conn = { baseUrl: String(baseUrl || "").replace(/\/+$/, ""), authToken: String(authToken || "") };
  const prep = await apiRequest(
    conn,
    "POST",
    "/api/v1/remote/ssh/prepare",
    {
      body: {
        device_id: cleanDeviceId,
        transport: cleanTransport,
        ...(relayNodeId ? { relay_node_id: relayNodeId } : {}),
      },
      timeoutMs: 25_000,
      fetchImpl,
    }
  );

  const resolvedDeviceId = prep?.device_id || cleanDeviceId;
  const sessionId = String(prep?.session_id || "");
  const sshPort = Number(prep?.ssh_port || 22);
  let stopPromise = null;

  const stopRemoteSessionBestEffort = () => {
    if (!sessionId) return Promise.resolve();
    if (!stopPromise) {
      stopPromise = apiRequest(
        conn,
        "POST",
        "/api/v1/remote/ssh/stop",
        {
          body: { device_id: resolvedDeviceId, session_id: sessionId },
          timeoutMs: STOP_TUNNEL_TIMEOUT_MS,
          fetchImpl,
        }
      ).catch(() => {
        // Best-effort cleanup only
      });
    }
    return stopPromise;
  };

  let activeCleanup = null;
  const onTermSignal = () => {
    try { activeCleanup?.(); } catch {}
  };
  const bindSignals = input === process.stdin && output === process.stdout;
  if (bindSignals) {
    process.once("SIGINT", onTermSignal);
    process.once("SIGTERM", onTermSignal);
  }

  try {
    // 1. Try direct LAN TCP when transport !== "relay"
    if (cleanTransport !== "relay" && Array.isArray(prep?.lan_ips) && prep.lan_ips.length > 0) {
      const lanHit = await connectFirstLanSocket(prep.lan_ips, sshPort, { timeoutMs: lanProbeTimeoutMs });
      if (lanHit?.socket) {
        // Release unused cloud relay tunnel immediately while LAN stream runs
        void stopRemoteSessionBestEffort();
        activeCleanup = () => {
          try { lanHit.socket.destroy(); } catch {}
        };
        return await bridgeDuplexToSocket({ socket: lanHit.socket, input, output });
      }
      if (cleanTransport === "lan") {
        throw new Error(`LAN_SSH_UNREACHABLE: Could not connect to ${resolvedDeviceId} over LAN port ${sshPort}`);
      }
    } else if (cleanTransport === "lan") {
      throw new Error(`LAN_SSH_UNREACHABLE: No LAN IPs advertised for ${resolvedDeviceId}`);
    }

    // 2. Cloud relay path
    if (prep?.relay_tunnel && prep.relay_tunnel.spawned === false) {
      const reason = String(prep.relay_tunnel.reason || "tunnel_not_spawned").trim();
      const err = new Error(`RELAY_TUNNEL_UNAVAILABLE: Remote host did not spawn SSH relay tunnel (${reason})`);
      err.code = "RELAY_TUNNEL_UNAVAILABLE";
      err.reason = reason;
      throw err;
    }

    const targetNode = selectRelayNode(prep, relayNodeId);
    if (!targetNode) {
      throw new Error("NO_RELAY_NODE: No pinned cloud relay node available for SSH proxy");
    }
    const relaySni = String(targetNode.sni || prep?.relay?.sni || "catremote-v1.internal").trim();
    const relayPort = Number(targetNode.port || 443);

    // 2a. Use native Rust cat-ssh-bridge binary when explicitly specified via --bridge-bin,
    // or auto-discovered in real stdio mode (never silently ignore an explicit --bridge-bin).
    const explicitBridgeBin = String(bridgeBin ?? "").trim();
    const nativeBridge = explicitBridgeBin
      ? findCatSshBridgeBinary(explicitBridgeBin, { env })
      : bindSignals
        ? findCatSshBridgeBinary("", { env })
        : null;
    if (nativeBridge) {
      const inheritStdinStdout = bindSignals;
      const inheritStderr = stderr === process.stderr;
      const stdioConfig =
        inheritStdinStdout && inheritStderr
          ? "inherit"
          : [
              inheritStdinStdout ? "inherit" : "pipe",
              inheritStdinStdout ? "inherit" : "pipe",
              inheritStderr ? "inherit" : "pipe",
            ];
      const child = spawn(
        nativeBridge,
        [
          "--mode",
          "proxy-command",
          "--relay-host",
          String(targetNode.host),
          "--relay-port",
          String(relayPort),
          "--sni",
          relaySni,
          "--cert-sha256",
          String(targetNode.cert_sha256).toLowerCase(),
          "--target-port",
          String(sshPort),
        ],
        {
          stdio: stdioConfig,
          windowsHide: true,
          env: buildBridgeChildEnv(env, prep.ticket),
        }
      );
      activeCleanup = () => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(); } catch {}
        }
      };

      if (stdioConfig === "inherit") {
        return await new Promise((resolve, reject) => {
          child.once("error", (err) => reject(err));
          child.once("exit", (code, sig) => {
            if (typeof code === "number") resolve(code);
            else resolve(sig ? 1 : 0);
          });
        });
      }

      return await new Promise((resolve, reject) => {
        let settled = false;
        const onPipeErr = () => {};
        const onInputEnd = () => {
          try { child.stdin?.end(); } catch {}
        };
        const onInputClose = () => {
          try { child.stdin?.end(); } catch {}
        };
        const onOutputClose = () => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill(); } catch {}
          }
        };

        const cleanupStreams = () => {
          if (!inheritStdinStdout) {
            try { input.unpipe?.(child.stdin); } catch {}
            try { child.stdout?.unpipe?.(output); } catch {}
            input.off?.("end", onInputEnd);
            input.off?.("close", onInputClose);
            input.off?.("error", onPipeErr);
            output.off?.("error", onPipeErr);
            output.off?.("close", onOutputClose);
            if (input === process.stdin) {
              try { input.pause(); } catch {}
            }
          }
          if (!inheritStderr) {
            try { child.stderr?.unpipe?.(stderr); } catch {}
            stderr?.off?.("error", onPipeErr);
          }
        };

        const finish = (err = null, code = 0) => {
          if (settled) return;
          settled = true;
          cleanupStreams();
          if (err) reject(err);
          else resolve(code);
        };

        child.stdin?.on("error", onPipeErr);
        child.stdout?.on("error", onPipeErr);
        child.stderr?.on("error", onPipeErr);

        if (!inheritStdinStdout) {
          input.on?.("error", onPipeErr);
          output.on?.("error", onPipeErr);
          input.once?.("end", onInputEnd);
          input.once?.("close", onInputClose);
          output.once?.("close", onOutputClose);
          if (child.stdout) {
            child.stdout.pipe(output, { end: output !== process.stdout });
          }
          if (child.stdin) {
            input.pipe(child.stdin);
          }
        }
        if (!inheritStderr && child.stderr) {
          if (stderr && typeof stderr.write === "function") {
            stderr.on?.("error", onPipeErr);
            child.stderr.pipe(stderr, { end: false });
          } else {
            child.stderr.resume();
          }
        }

        child.once("error", (err) => finish(err));
        child.once("close", (code, sig) => {
          const exitCode = typeof code === "number" ? code : sig ? 1 : 0;
          finish(null, exitCode);
        });
      });
    }

    // 2b. Zero-dependency pure-Node RemoteTunnelClient fallback
    const tunnelClient = new RemoteTunnelClient({
      host: String(targetNode.host),
      port: relayPort,
      sni: relaySni,
      certSha256: String(targetNode.cert_sha256).toLowerCase(),
      ticket: String(prep.ticket || ""),
      tcpMappings: [{ targetPort: sshPort, localPort: 0 }],
      udpMappings: [],
    });

    let localSock = null;
    activeCleanup = () => {
      try { localSock?.destroy(); } catch {}
      try { tunnelClient.close(); } catch {}
    };

    try {
      const { boundTcp } = await tunnelClient.start();
      const localPort = boundTcp?.[sshPort];
      if (!localPort) {
        throw new Error(`RemoteTunnelClient failed to bind local loopback port for SSH port ${sshPort}`);
      }
      localSock = await connectLoopbackSocket(localPort);
      return await bridgeDuplexToSocket({
        socket: localSock,
        input,
        output,
        signalSource: tunnelClient,
      });
    } finally {
      try { localSock?.destroy(); } catch {}
      try { tunnelClient.close(); } catch {}
    }
  } catch (err) {
    if (stderr && typeof stderr.write === "function" && err?.message) {
      // Caller prints final error; keep stdout strictly untouched.
    }
    throw err;
  } finally {
    if (bindSignals) {
      process.off("SIGINT", onTermSignal);
      process.off("SIGTERM", onTermSignal);
    }
    await stopRemoteSessionBestEffort();
  }
}

function formatDevicesTable(data) {
  const devices = Array.isArray(data?.devices) ? data.devices : [];
  if (devices.length === 0) {
    return "No CatLink remote devices found.";
  }
  const lines = [];
  for (const d of devices) {
    const status = d.online ? "ONLINE" : "OFFLINE";
    const ssh =
      d.ssh_supported === true
        ? `ssh:${d.ssh_port ?? 22}${d.ssh_user ? ` (${d.ssh_user})` : ""}`
        : d.ssh_supported === false
          ? "ssh:off"
          : "ssh:n/a";
    const apollo = d.apollo_running ? "apollo:running" : d.apollo_installed ? "apollo:ready" : "apollo:none";
    const lans = Array.isArray(d.lan_ips) && d.lan_ips.length > 0 ? d.lan_ips.join(",") : "-";
    const relayCount = Array.isArray(d.relay_nodes) ? d.relay_nodes.length : 0;
    const label = d.display_name || d.hostname || d.machine_id || d.device_id;
    lines.push(
      `${d.device_id}  [${status}]  ${label}  machine=${d.machine_id || "-"}  ${ssh}  ${apollo}  lan=${lans}  relays=${relayCount}`
    );
  }
  return lines.join("\n");
}

function formatGuardSummary(data) {
  if (Array.isArray(data?.guards)) {
    if (data.guards.length === 0) return `No network guards recorded for ${data.device_id || "device"}.`;
    return data.guards
      .map(
        (g) =>
          `${g.guard_id}  status=${g.status}  rollback_sec=${g.rollback_sec ?? "-"}  deadline=${
            g.deadline_ms ? new Date(g.deadline_ms).toISOString() : "-"
          }${g.description ? `  desc=${g.description}` : ""}`
      )
      .join("\n");
  }
  return [
    `guard_id=${data?.guard_id ?? "-"}`,
    `status=${data?.status ?? "-"}`,
    `rollback_sec=${data?.rollback_sec ?? "-"}`,
    `deadline=${data?.deadline_ms ? new Date(data.deadline_ms).toISOString() : "-"}`,
  ].join("  ");
}

function printUsage(stream = process.stdout) {
  stream.write(
    [
      "CatLink Remote Operations & SSH Proxy CLI",
      "",
      "Usage:",
      "  node src/catlink-remote-cli.mjs [global-opts] <command> [command-opts]",
      "",
      "Global options:",
      "  --url <baseUrl>             CatLink Bridge URL (overrides CATLINK_BRIDGE_URL)",
      "  --token <authToken>         CatLink Bridge Bearer token (overrides CATLINK_AUTH_TOKEN)",
      "  --config <path>             Bridge config JSON path (overrides CATLINK_BRIDGE_CONFIG)",
      "",
      "Commands:",
      "  devices [--json]",
      "  exec [--device <id>] (--ps <script> | --cmd <cmd> [--arg <a1>]... | --script <text> --shell <shell>)",
      "       [--cwd <dir>] [--timeout <ms>] [--guard-sec <sec> --rollback-ps <script>] [--json]",
      "  guard-confirm [--device <id>] --guard-id <id> [--json]",
      "  guard-rollback [--device <id>] --guard-id <id> [--json]",
      "  guard-status [--device <id>] [--guard-id <id>] [--json]",
      "  ssh-proxy --device <id> [--transport auto|lan|relay] [--relay-node <nodeId>] [--bridge-bin <path>]",
      "  ssh-sessions [--device <id>] [--json]",
      "  ssh-stop [--device <id>] [--session-id <sid>] [--json]",
      "  phone-diag [--dns <h1,h2>] [--wait <ms>] [--json]",
      "  adb-request --purpose <text> [--mode connect|pair] [--duration <sec>] [--relay-node <nodeId>] [--wait <ms>]",
      "              [--notify-conversation <id>] [--notify-host <host>] [--notify-machine <m>] [--notify-surface <s>] [--json]",
      "              (Android 11+ revokes wireless ADB keys after 7 days unused; if connect fails, upgrade-to-pair or adb-revoke and retry with --mode pair)",
      "  adb-sessions [--session-id <sid>] [--json]",
      "  adb-revoke [--session-id <sid>] [--reason <text>] [--json]",
      "",
    ].join("\n")
  );
}

function parseStrictNonNegInt(raw, flag) {
  const s = String(raw ?? "").trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${flag} must be a safe non-negative integer`);
  }
  return n;
}

function requireNextValue(tokens, idx, flagName) {
  if (idx + 1 >= tokens.length) {
    throw new Error(`Option ${flagName} requires a value`);
  }
  return tokens[idx + 1];
}

function extractGlobalOptsAndSubcommand(argv) {
  let url = "";
  let token = "";
  let configPath = "";
  const rest = [];

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--url") {
      url = requireNextValue(argv, i, "--url");
      i += 1;
    } else if (tok === "--token") {
      token = requireNextValue(argv, i, "--token");
      i += 1;
    } else if (tok === "--config") {
      configPath = requireNextValue(argv, i, "--config");
      i += 1;
    } else {
      rest.push(tok);
    }
  }

  return {
    globalOpts: { url, token, configPath },
    cmd: rest[0] || "",
    cmdArgs: rest.slice(1),
  };
}

export async function main(
  argv = process.argv.slice(2),
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    homeDir = os.homedir(),
    fetchImpl = fetch,
  } = {}
) {
  const { globalOpts, cmd, cmdArgs } = extractGlobalOptsAndSubcommand(Array.isArray(argv) ? argv : []);

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printUsage(stdout);
    return 0;
  }

  const conn = resolveBridgeConnection({
    url: globalOpts.url,
    token: globalOpts.token,
    configPath: globalOpts.configPath,
    env,
    homeDir,
  });

  if (cmd === "devices") {
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      if (cmdArgs[i] === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'devices': ${cmdArgs[i]}`);
      }
    }
    const data = await apiRequest(conn, "GET", "/api/v1/remote/devices?refresh=1", { fetchImpl });
    stdout.write(`${asJson ? JSON.stringify(data, null, 2) : formatDevicesTable(data)}\n`);
    return 0;
  }

  if (cmd === "exec") {
    let deviceId = "";
    let psScript = null;
    let directCmd = null;
    const directArgs = [];
    let rawScript = null;
    let shell = "";
    let cwd = "";
    let timeoutMs = null;
    let guardSec = null;
    let rollbackPs = null;
    let rollbackScript = null;
    let rollbackShell = "";
    let guardDesc = "";
    let asJson = false;

    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--device") {
        deviceId = requireNextValue(cmdArgs, i, "--device");
        i += 1;
      } else if (a === "--ps") {
        psScript = requireNextValue(cmdArgs, i, "--ps");
        i += 1;
      } else if (a === "--cmd") {
        directCmd = requireNextValue(cmdArgs, i, "--cmd");
        i += 1;
      } else if (a === "--arg") {
        directArgs.push(requireNextValue(cmdArgs, i, "--arg"));
        i += 1;
      } else if (a === "--script") {
        rawScript = requireNextValue(cmdArgs, i, "--script");
        i += 1;
      } else if (a === "--shell") {
        shell = requireNextValue(cmdArgs, i, "--shell");
        i += 1;
      } else if (a === "--cwd") {
        cwd = requireNextValue(cmdArgs, i, "--cwd");
        i += 1;
      } else if (a === "--timeout") {
        const parsed = Number(requireNextValue(cmdArgs, i, "--timeout"));
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error("--timeout must be a positive number of milliseconds");
        }
        timeoutMs = Math.floor(parsed);
        i += 1;
      } else if (a === "--guard-sec") {
        const parsed = Number(requireNextValue(cmdArgs, i, "--guard-sec"));
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error("--guard-sec must be a positive number of seconds");
        }
        guardSec = Math.floor(parsed);
        i += 1;
      } else if (a === "--rollback-ps") {
        rollbackPs = requireNextValue(cmdArgs, i, "--rollback-ps");
        i += 1;
      } else if (a === "--rollback-script") {
        rollbackScript = requireNextValue(cmdArgs, i, "--rollback-script");
        i += 1;
      } else if (a === "--rollback-shell") {
        rollbackShell = requireNextValue(cmdArgs, i, "--rollback-shell");
        i += 1;
      } else if (a === "--guard-desc") {
        guardDesc = requireNextValue(cmdArgs, i, "--guard-desc");
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'exec': ${a}`);
      }
    }

    const modeCount = Number(psScript !== null) + Number(directCmd !== null) + Number(rawScript !== null);
    if (modeCount !== 1) {
      throw new Error("exec requires exactly one of --ps <script>, --cmd <cmd>, or --script <text> --shell <shell>");
    }
    if (directArgs.length > 0 && directCmd === null) {
      throw new Error("--arg can only be used together with --cmd");
    }
    if (rawScript !== null && !shell.trim()) {
      throw new Error("--script requires --shell <powershell|cmd|bash|sh>");
    }

    const body = {};
    if (deviceId) body.device_id = deviceId;
    if (psScript !== null) {
      body.shell = "powershell";
      body.script = psScript;
    } else if (directCmd !== null) {
      body.shell = "direct";
      body.cmd = directCmd;
      if (directArgs.length > 0) body.args = directArgs;
    } else {
      body.shell = shell.trim().toLowerCase();
      body.script = rawScript;
    }
    if (cwd) body.cwd = cwd;
    if (timeoutMs !== null) body.timeout_ms = timeoutMs;

    const effectiveRollbackScript = rollbackPs !== null ? rollbackPs : rollbackScript;
    if (guardSec !== null || effectiveRollbackScript !== null) {
      if (!effectiveRollbackScript || !effectiveRollbackScript.trim()) {
        throw new Error("--guard-sec requires --rollback-ps <script> (or --rollback-script <text>)");
      }
      const effectiveRollbackShell = rollbackPs !== null ? "powershell" : rollbackShell.trim();
      body.network_guard = {
        enabled: true,
        rollback_sec: guardSec ?? 60,
        rollback_script: effectiveRollbackScript,
        ...(effectiveRollbackShell ? { rollback_shell: effectiveRollbackShell } : {}),
        ...(guardDesc ? { description: guardDesc } : {}),
      };
    }

    const httpTimeout = timeoutMs !== null ? Math.max(DEFAULT_HTTP_TIMEOUT_MS, timeoutMs + 20_000) : DEFAULT_HTTP_TIMEOUT_MS;
    const data = await apiRequest(conn, "POST", "/api/v1/remote/exec", { body, timeoutMs: httpTimeout, fetchImpl });

    if (asJson) {
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }

    if (typeof data?.stdout === "string" && data.stdout.length > 0) {
      stdout.write(data.stdout);
    }
    if (typeof data?.stderr === "string" && data.stderr.length > 0) {
      stderr.write(data.stderr);
    }
    if (data?.network_guard?.guard_id) {
      stderr.write(
        `[catlink-remote] network_guard armed: guard_id=${data.network_guard.guard_id} rollback_sec=${data.network_guard.rollback_sec}\n`
      );
    }
    if (typeof data?.exit_code === "number") {
      return data.exit_code;
    }
    return data?.timed_out ? 124 : 1;
  }

  if (cmd === "guard-confirm" || cmd === "guard-rollback") {
    let deviceId = "";
    let guardId = "";
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--device") {
        deviceId = requireNextValue(cmdArgs, i, "--device");
        i += 1;
      } else if (a === "--guard-id") {
        guardId = requireNextValue(cmdArgs, i, "--guard-id");
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for '${cmd}': ${a}`);
      }
    }
    if (!guardId.trim()) {
      throw new Error(`${cmd} requires --guard-id <id>`);
    }
    const endpoint =
      cmd === "guard-confirm" ? "/api/v1/remote/exec/guard/confirm" : "/api/v1/remote/exec/guard/rollback";
    const data = await apiRequest(conn, "POST", endpoint, {
      body: { ...(deviceId ? { device_id: deviceId } : {}), guard_id: guardId.trim() },
      timeoutMs: cmd === "guard-rollback" ? 40_000 : 15_000,
      fetchImpl,
    });
    stdout.write(`${asJson ? JSON.stringify(data, null, 2) : formatGuardSummary(data)}\n`);
    return 0;
  }

  if (cmd === "guard-status") {
    let deviceId = "";
    let guardId = "";
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--device") {
        deviceId = requireNextValue(cmdArgs, i, "--device");
        i += 1;
      } else if (a === "--guard-id") {
        guardId = requireNextValue(cmdArgs, i, "--guard-id");
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'guard-status': ${a}`);
      }
    }
    const qs = new URLSearchParams();
    if (deviceId) qs.set("device_id", deviceId);
    if (guardId) qs.set("guard_id", guardId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await apiRequest(conn, "GET", `/api/v1/remote/exec/guard/status${suffix}`, { fetchImpl });
    stdout.write(`${asJson ? JSON.stringify(data, null, 2) : formatGuardSummary(data)}\n`);
    return 0;
  }

  if (cmd === "ssh-proxy") {
    let deviceId = "";
    let transport = "auto";
    let relayNodeId = "";
    let bridgeBin = "";
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--device") {
        deviceId = requireNextValue(cmdArgs, i, "--device");
        i += 1;
      } else if (a === "--transport") {
        transport = requireNextValue(cmdArgs, i, "--transport");
        i += 1;
      } else if (a === "--relay-node") {
        relayNodeId = requireNextValue(cmdArgs, i, "--relay-node");
        i += 1;
      } else if (a === "--bridge-bin") {
        bridgeBin = requireNextValue(cmdArgs, i, "--bridge-bin");
        i += 1;
      } else {
        throw new Error(`Unknown option for 'ssh-proxy': ${a}`);
      }
    }
    return await runSshProxyStream({
      baseUrl: conn.baseUrl,
      authToken: conn.authToken,
      deviceId,
      transport,
      relayNodeId,
      bridgeBin,
      input: stdin,
      output: stdout,
      stderr,
      fetchImpl,
      env,
    });
  }

  if (cmd === "ssh-sessions") {
    let deviceId = "";
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--device") {
        deviceId = requireNextValue(cmdArgs, i, "--device");
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'ssh-sessions': ${a}`);
      }
    }
    const qs = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : "";
    const data = await apiRequest(conn, "GET", `/api/v1/remote/ssh/sessions${qs}`, { fetchImpl });
    if (asJson) {
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    } else {
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      if (list.length === 0) {
        stdout.write(`No active SSH sessions on ${data?.device_id || deviceId || "local"}.\n`);
      } else {
        for (const s of list) {
          stdout.write(
            `${s.session_id}  device=${s.device_id}  transport=${s.transport}  port=${s.ssh_port}  relay=${s.relay_node_id || "-"}  alive=${Boolean(s.tunnel_alive)}\n`
          );
        }
      }
    }
    return 0;
  }

  if (cmd === "ssh-stop") {
    let deviceId = "";
    let sessionId = "";
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--device") {
        deviceId = requireNextValue(cmdArgs, i, "--device");
        i += 1;
      } else if (a === "--session-id") {
        sessionId = requireNextValue(cmdArgs, i, "--session-id");
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'ssh-stop': ${a}`);
      }
    }
    const body = {};
    if (deviceId) body.device_id = deviceId;
    if (sessionId) body.session_id = sessionId;
    const data = await apiRequest(conn, "POST", "/api/v1/remote/ssh/stop", { body, fetchImpl });
    stdout.write(
      `${asJson ? JSON.stringify(data, null, 2) : `stopped_sessions=${data?.stopped_sessions ?? 0}  active_session_count=${data?.active_session_count ?? 0}`}\n`
    );
    return 0;
  }

  if (cmd === "phone-diag") {
    const dnsHosts = [];
    let waitMs = 15_000;
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--dns") {
        const val = requireNextValue(cmdArgs, i, "--dns");
        for (const part of val.split(",")) {
          const h = part.trim();
          if (h) dnsHosts.push(h);
        }
        i += 1;
      } else if (a === "--wait") {
        const parsed = parseStrictNonNegInt(requireNextValue(cmdArgs, i, "--wait"), "--wait");
        waitMs = Math.min(30_000, parsed);
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'phone-diag': ${a}`);
      }
    }
    const data = await apiRequest(conn, "POST", "/api/v1/phone/diagnostics/request", {
      body: { dns_hosts: dnsHosts, wait_timeout_ms: waitMs },
      timeoutMs: Math.max(DEFAULT_HTTP_TIMEOUT_MS, waitMs + 10_000),
      fetchImpl,
    });
    const hasReports = Array.isArray(data?.reports) && data.reports.length > 0;
    if (asJson) {
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    } else {
      const count = hasReports ? data.reports.length : 0;
      stdout.write(
        `request_id=${data?.request_id || "-"}  reports=${count}  timed_out=${Boolean(data?.timed_out)}  clouds=${(data?.cloud_nodes_notified || []).join(",") || "none"}\n`
      );
      if (count > 0 && data.reports[0]?.probe) {
        stdout.write(`${JSON.stringify(data.reports[0].probe, null, 2)}\n`);
      }
    }
    if (waitMs > 0 && data?.timed_out && !hasReports) {
      return 124;
    }
    return 0;
  }

  if (cmd === "adb-request") {
    let purpose = "";
    let mode = "connect";
    let durationSec = 900;
    let relayNodeId = "";
    let waitMs = 0;
    let notifyConversation = String(env?.CATLINK_NOTIFY_CONVERSATION ?? "").trim();
    let notifyHost = String(env?.CATLINK_NOTIFY_HOST ?? "").trim();
    let notifyMachine = String(env?.CATLINK_NOTIFY_MACHINE ?? "").trim();
    let notifySurface = String(env?.CATLINK_NOTIFY_SURFACE ?? "").trim();
    let explicitNotifyAuxFlag = false;
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--purpose") {
        purpose = requireNextValue(cmdArgs, i, "--purpose");
        i += 1;
      } else if (a === "--mode") {
        mode = requireNextValue(cmdArgs, i, "--mode").trim().toLowerCase();
        if (!ALLOWED_ADB_MODES.has(mode)) {
          throw new Error(`Invalid --mode '${mode}' (expected connect or pair)`);
        }
        i += 1;
      } else if (a === "--duration") {
        const parsed = parseStrictNonNegInt(requireNextValue(cmdArgs, i, "--duration"), "--duration");
        if (parsed < 60 || parsed > 3600) {
          throw new Error("--duration must be an integer between 60 and 3600 (seconds)");
        }
        durationSec = parsed;
        i += 1;
      } else if (a === "--relay-node") {
        relayNodeId = requireNextValue(cmdArgs, i, "--relay-node");
        i += 1;
      } else if (a === "--wait") {
        const parsed = parseStrictNonNegInt(requireNextValue(cmdArgs, i, "--wait"), "--wait");
        waitMs = Math.min(200_000, parsed);
        i += 1;
      } else if (a === "--notify-conversation") {
        notifyConversation = requireNextValue(cmdArgs, i, "--notify-conversation").trim();
        i += 1;
      } else if (a === "--notify-host") {
        notifyHost = requireNextValue(cmdArgs, i, "--notify-host").trim();
        explicitNotifyAuxFlag = true;
        i += 1;
      } else if (a === "--notify-machine") {
        notifyMachine = requireNextValue(cmdArgs, i, "--notify-machine").trim();
        explicitNotifyAuxFlag = true;
        i += 1;
      } else if (a === "--notify-surface") {
        notifySurface = requireNextValue(cmdArgs, i, "--notify-surface").trim();
        explicitNotifyAuxFlag = true;
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'adb-request': ${a}`);
      }
    }
    if (!purpose.trim()) {
      throw new Error("adb-request requires --purpose <text>");
    }
    if (explicitNotifyAuxFlag && !notifyConversation) {
      throw new Error(
        "--notify-host / --notify-machine / --notify-surface require --notify-conversation <id> (or CATLINK_NOTIFY_CONVERSATION)"
      );
    }
    const notifyTarget = notifyConversation
      ? {
          conversation_id: notifyConversation,
          ...(notifyHost ? { host: notifyHost } : {}),
          ...(notifyMachine ? { machine_id: notifyMachine } : {}),
          ...(notifySurface ? { surface: notifySurface } : {}),
        }
      : null;
    let session = await apiRequest(conn, "POST", "/api/v1/adb/request", {
      body: {
        purpose: purpose.trim(),
        mode,
        duration_sec: durationSec,
        ...(relayNodeId ? { relay_node_id: relayNodeId } : {}),
        ...(notifyTarget ? { notify_target: notifyTarget } : {}),
      },
      fetchImpl,
    });
    if (waitMs > 0 && session?.session_id) {
      const createdSessionId = session.session_id;
      const deadline = Date.now() + waitMs;
      let consecutiveErrors = 0;
      while (Date.now() < deadline && ADB_PENDING_STATUSES.has(session?.status)) {
        const sleepMs = Math.min(800, Math.max(0, deadline - Date.now()));
        if (sleepMs > 0) {
          await new Promise((r) => setTimeout(r, sleepMs));
        }
        try {
          const pollTimeoutMs = Math.max(
            1_000,
            Math.min(DEFAULT_HTTP_TIMEOUT_MS, Math.max(5_000, deadline - Date.now() + 2_000))
          );
          const polled = await apiRequest(
            conn,
            "GET",
            `/api/v1/adb/sessions?session_id=${encodeURIComponent(createdSessionId)}`,
            { timeoutMs: pollTimeoutMs, fetchImpl }
          );
          if (polled && typeof polled === "object") {
            session = polled;
          }
          consecutiveErrors = 0;
        } catch (err) {
          consecutiveErrors += 1;
          if (consecutiveErrors >= 3) {
            const wrapped = new Error(
              `ADB session poll failed after ${consecutiveErrors} consecutive attempts (session_id=${createdSessionId}): ${err?.message ?? err}`
            );
            wrapped.code = err?.code || "ADB_POLL_FAILED";
            wrapped.session_id = createdSessionId;
            wrapped.cause = err;
            throw wrapped;
          }
        }
      }
    }
    if (asJson) {
      stdout.write(`${JSON.stringify(session, null, 2)}\n`);
    } else {
      stdout.write(
        `session_id=${session?.session_id || "-"}  status=${session?.status || "-"}  mode=${session?.mode || mode}\n`
      );
      if (session?.adb_pair_cmd) stdout.write(`  pair:    ${session.adb_pair_cmd}\n`);
      if (session?.adb_connect_cmd) stdout.write(`  connect: ${session.adb_connect_cmd}\n`);
      if (session?.notify_target_configured) stdout.write("  notify:  configured (agent callback enabled)\n");
      if (session?.auto_pair && typeof session.auto_pair === "object") {
        const ap = session.auto_pair;
        stdout.write(
          `  auto_pair: attempted=${Boolean(ap.attempted)} paired=${Boolean(ap.paired)} connected=${Boolean(ap.connected)}${ap.device_serial ? ` serial=${ap.device_serial}` : ""}${ap.error ? ` error=${ap.error}` : ""}\n`
        );
      }
      if (session?.auto_connect && typeof session.auto_connect === "object") {
        const ac = session.auto_connect;
        stdout.write(
          `  auto_connect: attempted=${Boolean(ac.attempted)} connected=${Boolean(ac.connected)} likely_key_expired=${Boolean(ac.likely_key_expired)}${ac.device_serial ? ` serial=${ac.device_serial}` : ""}${ac.error ? ` error=${ac.error}` : ""}\n`
        );
      }
      const effectiveMode = String(session?.mode || mode || "").toLowerCase();
      if (effectiveMode === "connect" && session?.adb_connect_cmd && session?.auto_connect?.connected !== true) {
        const revokeArg = session?.session_id ? ` --session-id ${session.session_id}` : "";
        stdout.write(
          `  hint:    If the tunnel is up but 'adb connect' fails immediately (Android 11+ auto-revokes wireless debugging keys after 7 days unused / SSLV3_ALERT_CERTIFICATE_UNKNOWN), run 'adb-revoke${revokeArg}' then re-request with '--mode pair' and pair via Android "Wireless debugging -> Pair device with pairing code".\n`
        );
      }
      const displayReason = session?.reason || session?.revoke_reason;
      if (displayReason) stdout.write(`  reason:  ${displayReason}\n`);
      if (session?.error_message) stdout.write(`  error:   ${session.error_message}\n`);
    }
    const finalStatus = String(session?.status || "");
    if (waitMs > 0) {
      if (finalStatus === "active") return 0;
      if (ADB_PENDING_STATUSES.has(finalStatus)) return 124;
      if (ADB_FAILURE_STATUSES.has(finalStatus)) return 1;
      return 1;
    }
    return ADB_FAILURE_STATUSES.has(finalStatus) ? 1 : 0;
  }

  if (cmd === "adb-sessions") {
    let sessionId = "";
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--session-id") {
        sessionId = requireNextValue(cmdArgs, i, "--session-id");
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'adb-sessions': ${a}`);
      }
    }
    const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
    const data = await apiRequest(conn, "GET", `/api/v1/adb/sessions${qs}`, { fetchImpl });
    if (asJson) {
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    } else if (sessionId) {
      stdout.write(
        `${data?.session_id}  status=${data?.status}  mode=${data?.mode}  local_port=${data?.local_port || "-"}  pair_local_port=${data?.pair_local_port || "-"}  relay=${data?.relay_node_id || "-"}\n`
      );
    } else {
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      if (list.length === 0) {
        stdout.write("No ADB sessions.\n");
      } else {
        for (const s of list) {
          stdout.write(
            `${s.session_id}  status=${s.status}  mode=${s.mode}  local_port=${s.local_port || "-"}  pair_local_port=${s.pair_local_port || "-"}  relay=${s.relay_node_id || "-"}\n`
          );
        }
      }
    }
    return 0;
  }

  if (cmd === "adb-revoke") {
    let sessionId = "";
    let hasSessionIdFlag = false;
    let reason = "";
    let asJson = false;
    for (let i = 0; i < cmdArgs.length; i += 1) {
      const a = cmdArgs[i];
      if (a === "--session-id") {
        hasSessionIdFlag = true;
        const rawSid = requireNextValue(cmdArgs, i, "--session-id");
        if (!rawSid.trim()) {
          throw new Error("--session-id requires a non-empty session id (omit --session-id to revoke all sessions)");
        }
        sessionId = rawSid.trim();
        i += 1;
      } else if (a === "--reason") {
        reason = requireNextValue(cmdArgs, i, "--reason");
        i += 1;
      } else if (a === "--json") {
        asJson = true;
      } else {
        throw new Error(`Unknown option for 'adb-revoke': ${a}`);
      }
    }
    if (hasSessionIdFlag && !sessionId) {
      throw new Error("--session-id requires a non-empty session id (omit --session-id to revoke all sessions)");
    }
    const body = {};
    if (sessionId) body.session_id = sessionId;
    if (reason.trim()) body.reason = reason.trim();
    const data = await apiRequest(conn, "POST", "/api/v1/adb/revoke", { body, fetchImpl });
    stdout.write(`${asJson ? JSON.stringify(data, null, 2) : `revoked_count=${data?.revoked_count ?? 0}`}\n`);
    return 0;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const entryPath = path.resolve(process.argv[1]);
    const selfPath = fileURLToPath(import.meta.url);
    return process.platform === "win32"
      ? entryPath.toLowerCase() === selfPath.toLowerCase()
      : entryPath === selfPath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main(process.argv.slice(2))
    .then((code) => {
      if (typeof code === "number" && code !== 0) {
        process.exit(code);
      }
    })
    .catch((err) => {
      process.stderr.write(`CATLINK_REMOTE_CLI_ERROR: ${err?.message ?? err}\n`);
      process.exit(1);
    });
}
